// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { detectHostEnvironment, type HostEnvironment } from '../host/platform-environment'
import { selectDesktopPlatform } from './desktop-platform'
import {
  computerUsePluginStatus,
  computerUseUnavailableReason,
  ensureComputerUsePlugin,
  getComputerUseToolDefinition,
  resetComputerUsePluginForTesting,
} from './computer-use-plugin'
import { ComputerUseSidecarClient } from './sidecar-client'

const fixture = vi.hoisted(() => ({
  environment: undefined as HostEnvironment | undefined,
  probe: vi.fn(),
  contributions: vi.fn(),
  tools: vi.fn(),
  manager: vi.fn(),
  invalidate: vi.fn(),
}))
vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock().electronMock)
vi.mock('../config/config-store', () => ({ loadConfig: () => ({}) }))
vi.mock('../extensions/extension-manager-instance', () => ({ getExtensionManager: fixture.manager }))
vi.mock('../host/platform-composition', () => ({
  get hostEnvironment() { return fixture.environment! },
  get desktopPlatform() { return selectDesktopPlatform(fixture.environment!) },
}))
vi.mock('./linux-desktop', async original => ({
  ...await original<typeof import('./linux-desktop')>(),
  probeLinuxDesktop: fixture.probe,
}))

const installation = {
  id: 'fixture', enabled: true, contributes: { tools: [{ capability: 'desktopAutomationV1' }] },
}
const definitions = ['act', 'inspect-visual', 'observe', 'window-manage'].map(name => ({
  definition: JSON.parse(readFileSync('plugins/computer-use/tools/' + name + '.json', 'utf8')),
}))

beforeEach(() => {
  vi.stubEnv('DISPLAY', ':17')
  vi.stubEnv('XDG_SESSION_TYPE', 'x11')
  fixture.environment = detectHostEnvironment('desktop', 'linux', 'x64', process.env)
  fixture.probe.mockReset().mockResolvedValue({ pointer: true, keyboard: true, sources: [] })
  fixture.contributions.mockReset().mockResolvedValue([installation])
  fixture.tools.mockReset().mockResolvedValue({ id: installation.id, revision: 1, tools: definitions, settings: {} })
  fixture.manager.mockReset().mockReturnValue({
    hostRuntimeRevision: 1,
    isHostRuntimeRevisionCurrent: (revision: number) => revision === 1,
    onHostRuntimesChanged(listener: () => Promise<void>) { fixture.invalidate.mockImplementation(listener); return () => {} },
    listControlContributions: fixture.contributions,
    resolveToolContributions: fixture.tools,
  })
})
afterEach(() => {
  resetComputerUsePluginForTesting()
  vi.unstubAllEnvs()
})

it('isolates the headless host even if X11 variables are present', async () => {
  fixture.environment = detectHostEnvironment('headless', 'linux', 'x64', process.env)
  expect(await ensureComputerUsePlugin()).toBe(false)
  expect(fixture.manager).not.toHaveBeenCalled()
  expect(getComputerUseToolDefinition('act')).toBeNull()
  await expect(new ComputerUseSidecarClient().callTool('act', {})).rejects.toThrow('computer_use_platform_unsupported')
})

it('probes Wayland independently of XWayland and keeps semantic actions when there is no portal', async () => {
  vi.stubEnv('XDG_SESSION_TYPE', 'wayland')
  fixture.environment = detectHostEnvironment('desktop', 'linux', 'x64', process.env)
  fixture.probe.mockRejectedValueOnce(new Error('Wayland unavailable'))
  expect(await ensureComputerUsePlugin()).toBe(false)
  expect(computerUsePluginStatus()).toMatchObject({ installed: true, enabled: true, supported: true })
  expect(computerUseUnavailableReason()).toContain('Wayland')
  expect(fixture.probe).toHaveBeenCalledWith('wayland')
  expect(await ensureComputerUsePlugin()).toBe(true)
  expect(getComputerUseToolDefinition('act')?.parameters.properties).not.toHaveProperty('point')
  expect(await ensureComputerUsePlugin('inspect_visual')).toBe(false)
  expect(computerUseUnavailableReason('inspect_visual')).toContain('PipeWire')
  expect(fixture.probe).not.toHaveBeenCalledWith('x11')
  await fixture.invalidate()
  fixture.probe.mockResolvedValue({ pointer: true, keyboard: true, sources: ['window', 'monitor'] })
  expect(await ensureComputerUsePlugin('inspect_visual')).toBe(true)
  expect(getComputerUseToolDefinition('window_manage')?.parameters.properties).toHaveProperty('source')
  expect(getComputerUseToolDefinition('act')?.parameters.properties).toHaveProperty('point')
  expect(getComputerUseToolDefinition('act')?.parameters.properties).not.toHaveProperty('post_visual_region')
})

it('does not probe or activate disabled desktop tools', async () => {
  fixture.contributions.mockResolvedValue([{ ...installation, enabled: false }])
  fixture.tools.mockResolvedValue(null)
  expect(await ensureComputerUsePlugin()).toBe(false)
  expect(computerUsePluginStatus()).toMatchObject({ installed: true, enabled: false, supported: true })
  expect(fixture.probe).not.toHaveBeenCalled()
  expect(getComputerUseToolDefinition('observe')).toBeNull()
})

it('retries a failed dependency probe and publishes only the operations of the selected backend', async () => {
  fixture.probe.mockRejectedValueOnce(new Error('missing_dependency'))
  expect(await ensureComputerUsePlugin()).toBe(false)
  expect(computerUseUnavailableReason()).toBe('missing_dependency')
  expect(getComputerUseToolDefinition('act')).toBeNull()
  expect(await Promise.all([ensureComputerUsePlugin(), ensureComputerUsePlugin()])).toEqual([true, true])
  expect(fixture.probe).toHaveBeenCalledTimes(2)
  expect(getComputerUseToolDefinition('act')?.parameters.properties).toHaveProperty('point')
  expect(getComputerUseToolDefinition('act')?.parameters.properties).toHaveProperty('post_visual_region')
  expect(getComputerUseToolDefinition('window_manage')?.parameters.properties).toMatchObject({
    op: { enum: ['list', 'focus', 'restore', 'launch'] },
    wait_ms: { maximum: 5000 },
  })
  expect(getComputerUseToolDefinition('observe')?.parameters.properties).toHaveProperty('wait_ms.maximum', 5000)
  vi.stubEnv('XDG_SESSION_TYPE', 'wayland')
  expect(getComputerUseToolDefinition('act')).toBeNull()
  expect(await ensureComputerUsePlugin()).toBe(false)
  vi.stubEnv('XDG_SESSION_TYPE', 'x11')
  expect(await ensureComputerUsePlugin()).toBe(true)
  expect(fixture.probe).toHaveBeenCalledTimes(3)
})

it('discards a stale dependency probe when a plugin is disabled during discovery', async () => {
  let finish!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  let started!: () => void
  const probing = new Promise<void>(resolve => { started = resolve })
  fixture.probe.mockImplementationOnce(async () => { started(); await waiting })
  const pending = ensureComputerUsePlugin()
  await probing
  fixture.contributions.mockResolvedValue([{ ...installation, enabled: false }])
  fixture.tools.mockResolvedValue(null)
  await fixture.invalidate()
  expect(await ensureComputerUsePlugin()).toBe(false)
  finish()
  expect(await pending).toBe(false)
  expect(getComputerUseToolDefinition('act')).toBeNull()
  expect(computerUsePluginStatus()).toMatchObject({ installed: true, enabled: false, error: null })
})

it('retains the full Windows plugin schema without loading Linux dependencies', async () => {
  fixture.environment = detectHostEnvironment('desktop', 'win32', 'x64', {})
  expect(await ensureComputerUsePlugin()).toBe(true)
  for (const tool of ['window_manage', 'observe']) {
    expect(getComputerUseToolDefinition(tool)?.parameters.properties).toHaveProperty('wait_ms.maximum', 5000)
  }
  expect(getComputerUseToolDefinition('act')?.parameters.properties).toHaveProperty('point')
  expect(getComputerUseToolDefinition('act')?.parameters.properties).toHaveProperty('post_visual_region')
  expect(fixture.probe).not.toHaveBeenCalled()
})
