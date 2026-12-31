// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { assertObjectJsonSchema, validateObjectJsonSchema } from '@hongbaoshu/harness-core'
import { afterEach, expect, it, vi } from 'vitest'
import type { ComputerUseToolDefinition } from '@shared/computer-use/computerUseTools'
import { linuxDesktopLaunch, linuxDesktopTool } from './linux-desktop'
import { computerUseActionEvidence, isSensitiveComputerUseExecutable } from './computer-use-action-approval'
import { desktopPlatform } from '../host/platform-composition'

function load(id: string): ComputerUseToolDefinition {
  return JSON.parse(readFileSync('plugins/computer-use/tools/' + id + '.json', 'utf8'))
}
const devices = { pointer: true, keyboard: true, sources: ['window', 'monitor'] }
const noDevices = { pointer: false, keyboard: false, sources: [] }
afterEach(() => { vi.unstubAllEnvs() })

it.runIf(desktopPlatform.kind === 'wayland' || desktopPlatform.kind === 'x11')(
  'recognizes Linux system shortcuts even inside a batch for an ordinary app', () => {
    for (const keys of [['Alt', 'F2'], ['Ctrl', 'Alt', 'T'], ['Control', 'Alt', 'F12']]) {
      const evidence = computerUseActionEvidence('act', { batch: [{ action: 'hotkey', keys }] }, {
        title: 'Editor', windowId: 'window', exeName: 'editor', className: null, elevated: false,
      })
      expect(evidence).toMatchObject({ kind: 'high_risk', riskReason: 'system_hotkey' })
    }
  },
)

it.each(['x11', 'wayland'] as const)('projects valid single and batched %s actions without changing Windows', session => {
  const original = load('act')
  const act = linuxDesktopTool(original, session, devices)!
  const fields = act.parameters.properties
  expect(fields).toMatchObject({
    action: { enum: expect.arrayContaining(['click', 'check', 'uncheck', 'set_value', 'type_text',
      'double_click', 'right_click', 'hover', 'scroll', 'drag', 'hotkey']) },
    batch: { items: { properties: { point: { type: 'array' }, keys: { type: 'array' } } } },
  })
  for (const key of ['keep_foreground', 'post_observe_ref', 'live_frame', 'post_wait', 'annotation_frame']) {
    expect(fields).not.toHaveProperty(key)
  }
  for (const key of ['hold_ms', 'relative_delta']) {
    expect(fields).not.toHaveProperty(key)
    expect(fields).not.toHaveProperty('batch.items.properties.' + key)
  }
  expect(fields).toHaveProperty('unique_points')
  expect(act.parameters.required).toContain('window_id')
  expect(original).toEqual(load('act'))
  const observe = linuxDesktopTool(load('observe'), session, devices)!.parameters.properties
  expect(observe).toHaveProperty('ocr')
  expect(observe).not.toHaveProperty('skip_ocr')
  expect(observe).not.toHaveProperty('screenshot_resolution')
  expect(observe).not.toHaveProperty('resolution')
  for (const id of ['window-manage', 'observe', 'inspect-visual', 'act']) {
    expect(() => assertObjectJsonSchema(linuxDesktopTool(load(id), session, devices)!.parameters)).not.toThrow()
  }
})

it.each(['x11', 'wayland'] as const)('keeps %s camera commands independent from desktop crop parameters', session => {
  const original = load('inspect-visual')
  const schema = linuxDesktopTool(original, session, devices)!.parameters
  assertObjectJsonSchema(schema)
  for (const args of [
    { snapshot_id: 'snap_1', region: [0, 0, 800, 800] },
    { camera: 'list' },
    { camera: 'camera-1', action: 'record_clip', audio: 'none' },
    { camera: 'camera-1', action: 'record_start' },
    { action: 'record_checkpoint' },
    { action: 'record_stop' },
  ]) expect(validateObjectJsonSchema(schema, args).valid).toBe(true)
  for (const audio of ['process', 'system_exclude_hbs']) {
    expect(validateObjectJsonSchema(schema, { camera: 'camera-1', action: 'record_clip', audio }).valid).toBe(false)
  }
  expect(validateObjectJsonSchema(schema, { snapshot_id: 'snap_1', target_ref: '@snap_1:2' }).valid).toBe(session === 'x11')
  expect(original).toEqual(load('inspect-visual'))
})

it('does not offer share in X11 or assume XTEST exists', () => {
  const act = linuxDesktopTool(load('act'), 'x11', noDevices)!
  expect(act.parameters.properties).not.toHaveProperty('point')
  expect(act.parameters.properties).not.toHaveProperty('keys')
  expect(act.parameters.properties).not.toHaveProperty('unique_points')
  expect(linuxDesktopTool(load('window-manage'), 'x11', devices)?.parameters.properties).toMatchObject({
    op: { enum: ['list', 'focus', 'restore', 'launch'] },
  })
  expect(isSensitiveComputerUseExecutable('/usr/libexec/gnome-terminal-server')).toBe(true)
  expect(isSensitiveComputerUseExecutable('org.kde.konsole.desktop')).toBe(true)
  expect(isSensitiveComputerUseExecutable('org.gnome.Terminal.desktop')).toBe(true)
})

it('distinguishes accessibility-only, capture-only and control-capable Wayland sessions', () => {
  const capture = { ...noDevices, sources: ['monitor'] }
  expect(linuxDesktopTool(load('inspect-visual'), 'wayland', noDevices)).toBeNull()
  expect(linuxDesktopTool(load('observe'), 'wayland', noDevices)!.parameters.properties).not.toHaveProperty('screenshot_resolution')
  expect(linuxDesktopTool(load('window-manage'), 'wayland', noDevices)?.parameters.properties).not.toHaveProperty('source')
  expect(linuxDesktopTool(load('window-manage'), 'wayland', capture)?.parameters.properties).toMatchObject({
    source: { enum: ['monitor'] }, access: { enum: ['view'] },
  })
  expect(linuxDesktopTool(load('act'), 'wayland', capture)?.parameters.properties).not.toHaveProperty('point')
  expect(linuxDesktopTool(load('act'), 'wayland', { ...devices, keyboard: false })?.parameters.properties).not.toHaveProperty('keys')
  const portal = linuxDesktopTool(load('inspect-visual'), 'wayland', devices)!
  expect(portal.description).toContain('both snapshot_id and region')
  expect(portal.parameters.properties).not.toHaveProperty('target_ref')
  expect(linuxDesktopTool(load('act'), 'wayland', devices)?.parameters.properties).not.toHaveProperty('post_visual_region')
  expect(linuxDesktopTool(load('window-manage'), 'wayland', devices)?.parameters.properties).toMatchObject({
    op: { enum: expect.arrayContaining(['share', 'unshare']) }, access: { enum: ['view', 'control'] },
  })
})

it.runIf(process.platform === 'linux')('isolates the packaged Wayland helper even when XWayland and Python settings are present', () => {
  vi.stubEnv('XDG_SESSION_TYPE', 'wayland')
  vi.stubEnv('WAYLAND_DISPLAY', 'wayland-test')
  vi.stubEnv('DISPLAY', ':17')
  vi.stubEnv('XAUTHORITY', '/tmp/xauth')
  vi.stubEnv('PYTHONPATH', '/tmp/injected')
  const { args, env } = linuxDesktopLaunch('wayland', { isPackaged: true, resourcesPath: '/opt/鸿宝书/resources' })
  expect(args).toEqual(['-I', '-B', '-u', '/opt/鸿宝书/resources/linux-desktop/desktop.py', 'wayland'])
  expect(env.WAYLAND_DISPLAY).toBe('wayland-test')
  for (const key of ['DISPLAY', 'XAUTHORITY', 'PYTHONPATH']) expect(env).not.toHaveProperty(key)
  expect(() => linuxDesktopLaunch('x11')).toThrow('computer_use_platform_unsupported')
  expect(linuxDesktopLaunch('wayland', { isPackaged: false, moduleDir: path.resolve('dist-electron') }).args)
    .toContain(path.resolve('native/linux-desktop/desktop.py'))
})
