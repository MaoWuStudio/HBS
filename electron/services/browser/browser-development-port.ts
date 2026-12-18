// SPDX-License-Identifier: MPL-2.0
import type { BrowserDevServer, BrowserDevServerStartResult } from '@shared/browser/browserUserActions'
import type { HbsTerminalOutput, HbsTerminalState } from '@hongbaoshu/frontend-api/plugin'
import { applyTerminalOutputUpdate, type TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import type { ExtensionWorkbenchScope } from '../extensions/extension-workbench-domain'
import type { TerminalWorkbenchService } from '../terminal/terminal-workbench-service'
import { BrowserDevelopmentServers } from './browser-development-servers'

export interface BrowserDevelopmentPort {
  list(scope: ExtensionWorkbenchScope): Promise<BrowserDevServer[]>
  start(scope: ExtensionWorkbenchScope, id: string): Promise<BrowserDevServerStartResult>
  readOutput(scope: ExtensionWorkbenchScope, id: string, offset: number): Promise<HbsTerminalOutput>
  subscribe(scope: ExtensionWorkbenchScope, listener: (state: HbsTerminalState) => void): () => void
}

let installed: BrowserDevelopmentPort | undefined
export function getBrowserDevelopmentPort(): BrowserDevelopmentPort {
  if (!installed) throw new Error('browser_development_host_unavailable')
  return installed
}

/** Workspace registration supplies the same filesystem authority and shell owner as the existing UI. */
export function installBrowserDevelopmentPort(input: {
  servers: BrowserDevelopmentServers
  terminals: () => Pick<TerminalWorkbenchService, 'create' | 'getState' | 'readOutput' | 'subscribe'> | undefined
  readPackage(scope: ExtensionWorkbenchScope): Promise<{ workspacePath: string; source: string } | null>
  isEnabled: () => boolean
}): void {
  const assert = (scope: ExtensionWorkbenchScope) => {
    scope.signal.throwIfAborted(); scope.assertCurrent()
    if (!input.isEnabled()) throw new Error('browser_module_disabled')
    if (!scope.workspacePath) throw new Error('browser_development_workspace_required')
  }
  const terminals = () => { const owner = input.terminals(); if (!owner) throw new Error('terminal_owner_unavailable'); return owner }
  const owns = (scope: ExtensionWorkbenchScope, id: string) => {
    assert(scope)
    if (!input.servers.ownsTerminal(scope.workspacePath!, id)) throw new Error('browser_development_terminal_out_of_scope')
  }
  installed = {
    async list(scope) {
      assert(scope)
      const source = await input.readPackage(scope)
      assert(scope)
      return source ? input.servers.list(source.workspacePath, source.source) : []
    },
    async start(scope, id) {
      assert(scope)
      if (scope.access !== 'read-write') throw new Error('extension_workbench_read_only')
      if (typeof id !== 'string' || !id) throw new Error('browser_development_id_invalid')
      const source = await input.readPackage(scope)
      assert(scope)
      if (!source) throw new Error('browser_development_package_missing')
      const result = await input.servers.start(source.workspacePath, source.source, id, { assertCurrent: () => assert(scope), signal: scope.signal })
      assert(scope)
      return result
    },
    async readOutput(scope, id, offset) {
      owns(scope, id)
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('terminal_output_offset_invalid')
      const result = await terminals().readOutput(id, offset)
      owns(scope, id)
      return { ...result, data: Array.from(result.data) }
    },
    subscribe(scope, listener) {
      assert(scope)
      const owner = input.terminals()
      if (!owner) return () => {}
      let unsubscribe = () => {}
      const close = () => { unsubscribe(); scope.signal.removeEventListener('abort', close) }
      let visible: TerminalWorkbenchState | undefined
      const publish = (state: TerminalWorkbenchState) => {
        try { assert(scope) } catch { close(); return }
        visible = { ...state, sessions: state.sessions.filter(session => input.servers.ownsTerminal(scope.workspacePath!, session.id)) }
        listener(visible)
      }
      unsubscribe = owner.subscribe(publish, update => {
        try { assert(scope) } catch { close(); return }
        const offsets = update.offsets.filter(([id]) => input.servers.ownsTerminal(scope.workspacePath!, id))
        if (!offsets.length) {
          if (visible) visible = { ...visible, revision: update.revision }
          return
        }
        const next = visible && offsets.every(([id]) => visible!.sessions.some(session => session.id === id))
          ? applyTerminalOutputUpdate(visible, { ...update, offsets }) : undefined
        if (next) { visible = next; listener(next) }
        else publish(owner.getState())
      })
      scope.signal.addEventListener('abort', close, { once: true })
      return close
    },
  }
}
