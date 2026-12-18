// SPDX-License-Identifier: MPL-2.0
import { ipcMain, shell, type BrowserWindow } from 'electron'
import { existsSync } from 'node:fs'
import { AGENT_HOOK_CHANNELS, AGENT_HOOK_EVENTS, canonicalAgentHookEvent, readAgentHookConfiguration, type AgentHookRunResult, type AgentHooksSnapshot } from '@shared/agents/agentHooks'
import { installPermissionRequestLifecycleHooks } from '../../services/tools/permissions/permission-request-hook-runtime'
import { getConfigPath, loadConfig, onCustomizationSafeModeChanged, updateConfig } from '../../services/config/config-store'
import { getExtensionManager } from '../../services/extensions/extension-manager-instance'
import { deliverPersonalEvent, hasPersonalEvent } from '../../services/extensions/personal-runtime'
import { AgentHookRuntime, installAgentHookRuntime } from '../../services/harness/hooks/agent-hook-runtime'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

let shutdownHooks: (() => Promise<void>) | undefined
let cancelHookDrain: (() => void) | undefined
export async function shutdownAgentHooksHandlers(): Promise<void> { await shutdownHooks?.(); shutdownHooks = undefined }
export function cancelAgentHooksShutdown(): void { cancelHookDrain?.() }
export function registerAgentHooksHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation) {
  const results = new Map<string, AgentHookRunResult>()
  const read = (): AgentHooksSnapshot => ({ configPath: getConfigPath(), hooks: readAgentHookConfiguration(loadConfig(['agentHooks']).agentHooks).hooks.map((hook) => ({ ...hook, supported: AGENT_HOOK_EVENTS.includes(hook.event as typeof AGENT_HOOK_EVENTS[number]), resolvedCommand: process.platform === 'win32' ? hook.commandWindows ?? hook.command : hook.command, ...(results.has(hook.id) ? { lastResult: results.get(hook.id) } : {}) })) })
  const publish = () => { const window = getWindow(); if (window && !window.isDestroyed()) window.webContents.send(AGENT_HOOK_CHANNELS.changed, read()) }
  let subscribeInstallations: (() => void) | undefined, releaseInstallations: (() => void) | undefined
  const runtime = new AgentHookRuntime({
    personal: { has: hasPersonalEvent, deliver: deliverPersonalEvent },
    read: () => readAgentHookConfiguration(loadConfig(['agentHooks']).agentHooks).hooks,
    extensions: {
      read: event => {
        const manager = getExtensionManager()
        if (subscribeInstallations) releaseInstallations ??= manager.onInstallationsChanged(subscribeInstallations)
        return manager.listRuntimeHooksSync(event)
      },
      safeMode: () => loadConfig(['appearance']).appearance?.customizationSafeMode === true,
      subscribe: listener => {
        subscribeInstallations = listener
        const stop = onCustomizationSafeModeChanged(listener)
        return () => { stop(); releaseInstallations?.(); subscribeInstallations = undefined }
      },
    },
    completed: (result, extensionId) => {
      if (extensionId) {
        if (result.status === 'failed') console.warn('[Hooks] Installed command hook failed:', result.hookId, result.error ?? result.exitCode)
      } else { results.set(result.hookId, result); publish() }
    },
  })
  const uninstall = installAgentHookRuntime(runtime)
  const removePermissionHooks = installPermissionRequestLifecycleHooks({
    hasHooks: () => readAgentHookConfiguration(loadConfig(['agentHooks']).agentHooks).hooks.some(hook => hook.enabled && canonicalAgentHookEvent(hook.event) === 'PermissionRequest'),
    run: async input => {
      const outcome = await runtime.evaluate({ event: 'PermissionRequest', cwd: input.cwd, sessionId: input.permissionState.sessionId,
        turnId: input.permissionState.turnId, invocationId: input.runIdSuffix, toolName: input.toolName, details: input.toolInput, signal: input.signal,
        payload: { model: input.model } })
      return outcome.blocked ? { behavior: 'deny', message: outcome.reason ?? 'Hook denied the permission request.' }
        : outcome.permissionDecision === 'allow' ? { behavior: 'allow' } : null
    },
  })
  shutdownHooks = async () => {
    cancelHookDrain = () => runtime.dispose()
    try { await runtime.endSessions() }
    finally {
      cancelHookDrain = undefined
      removePermissionHooks()
      uninstall()
    }
  }
  ipcMain.handle(AGENT_HOOK_CHANNELS.read, (event) => { assertHostPinnedMainFrame(event, getWindow, location); return read() })
  ipcMain.handle(AGENT_HOOK_CHANNELS.setEnabled, (event, input: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('agent_hook_update_invalid')
    const { id, enabled } = input as Record<string, unknown>
    if (typeof id !== 'string' || typeof enabled !== 'boolean') throw new TypeError('agent_hook_update_invalid')
    const config = readAgentHookConfiguration(loadConfig().agentHooks)
    if (!config.hooks.some((hook) => hook.id === id)) throw new Error('agent_hook_not_found')
    updateConfig({ agentHooks: { ...config, hooks: config.hooks.map((hook) => hook.id === id ? { ...hook, enabled } : hook) } })
    publish(); return read()
  })
  ipcMain.handle(AGENT_HOOK_CHANNELS.openConfig, async (event) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const configPath = getConfigPath(); if (!existsSync(configPath)) updateConfig({})
    const error = await shell.openPath(configPath); if (error) throw new Error(error)
  })
}
