// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import type { App } from 'electron'
import type { HostEnvironment } from '../services/host/platform-environment'

type GraphicsApp = Pick<App, 'disableHardwareAcceleration'> & {
  commandLine: Pick<App['commandLine'], 'hasSwitch' | 'getSwitchValue' | 'appendSwitch'>
}

function configureWindowsGraphics(app: GraphicsApp, env: NodeJS.ProcessEnv) {
  // Forcing the integrated adapter can stall DXGI Present for hundreds of
  // milliseconds on displays driven by the discrete GPU. Honor explicit overrides.
  if (!app.commandLine.hasSwitch('force_high_performance_gpu') && !app.commandLine.hasSwitch('force_low_power_gpu')) {
    app.commandLine.appendSwitch(env.HBS_HIGH_PERFORMANCE_GPU === '0' ? 'force_low_power_gpu' : 'force_high_performance_gpu')
  }
  // Avoid Vulkan probes that can cause NVIDIA App to show its in-game overlay.
  if (env.HBS_ENABLE_VULKAN !== '1') {
    const existingDisabled = app.commandLine.getSwitchValue('disable-features')
      .split(',')
      .map((feature) => feature.trim())
      .filter(Boolean)
    if (!existingDisabled.includes('Vulkan')) {
      existingDisabled.push('Vulkan')
      app.commandLine.appendSwitch('disable-features', existingDisabled.join(','))
    }
  }
}

function configureMacWebAuthn(app: Pick<App, 'configureWebAuthn'>) {
  if (typeof app.configureWebAuthn !== 'function') return
  try {
    const xml = execFileSync('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', process.execPath], { stdio: ['ignore', 'pipe', 'ignore'] })
    const groups: unknown = JSON.parse(execFileSync('/usr/bin/plutil', ['-extract', 'keychain-access-groups', 'json', '-o', '-', '-'], { input: xml, encoding: 'utf8' }))
    const group = Array.isArray(groups) && groups.find((item: unknown): item is string => typeof item === 'string' && item.endsWith('.webauthn') && !item.includes('*'))
    if (group) app.configureWebAuthn({ touchID: { keychainAccessGroup: group } })
    else throw new Error('missing_webauthn_keychain_group')
  } catch {
    try { (app as { configureWebAuthn?: (options: { touchID?: boolean }) => void }).configureWebAuthn?.({ touchID: true }) }
    catch { /* Runtime requires a signed WebAuthn keychain access group. */ }
  }
}

/** Compose only in the desktop entry. GPU preferences precede app.ready;
 * system WebAuthn and recovery are used after Electron initialization. */
export function createApplicationPlatform({ platform }: HostEnvironment) {
  const windows = platform === 'win32'
  const mac = platform === 'darwin'
  return Object.freeze({
    quitOnLastWindowClosed: !mac,
    configureGraphics(app: GraphicsApp, env: NodeJS.ProcessEnv, enabled = true) {
      if (env.HBS_DISABLE_GPU === '1' || !enabled) app.disableHardwareAcceleration()
      else if (windows) configureWindowsGraphics(app, env)
      return env.HBS_DISABLE_GPU === '1' ? 'disabled-by-environment' as const : enabled
    },
    configureWebAuthn(app: Pick<App, 'configureWebAuthn'>) {
      if (mac) configureMacWebAuthn(app)
    },
    trialProfilePath(packaged: boolean, env: NodeJS.ProcessEnv) {
      const directory = env.LOCALAPPDATA
      return packaged && windows && directory && path.win32.isAbsolute(directory)
        ? path.win32.join(directory, 'HongBaoShu-Trial-Profile')
        : undefined
    },
  })
}
