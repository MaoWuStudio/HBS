// SPDX-License-Identifier: MPL-2.0
import { realpath } from 'node:fs/promises'
import os from 'node:os'
import { terminalPlatform } from '../host/platform-composition'
import type { HbsTerminalResponse } from '@hongbaoshu/frontend-api/plugin'
import type { TerminalLaunchOptions, TerminalQuoteRequest, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import type { TerminalShell } from './terminal-command-shell'
import type { ExtensionWorkbenchDomain, ExtensionWorkbenchScope } from '../extensions/extension-workbench-domain'
import { ExtensionOperationError } from '../extensions/extension-manifest'
import { TerminalWorkbenchService } from './terminal-workbench-service'

interface TerminalPluginActions {
  selectExportPath(title: string): Promise<string | null>
  openOutputDirectory(): Promise<void>
  quoteOutput?(input: TerminalQuoteRequest, sessionId: string | null, assertCurrent: () => void): Promise<void>
  bindSelection?(id: string, sessionId: string | null): void
  selectedTerminal?(sessionId: string | null): string | undefined
  launchOptions?(scope: ExtensionWorkbenchScope, workspace: string, refresh: boolean, workspaceCollectionId?: string | null): Promise<TerminalLaunchOptions>
  resolveShell?(id?: string): Promise<TerminalShell>
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('terminal_request_invalid')
  return value as Record<string, unknown>
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('terminal_request_invalid')
  return value
}
function size(value: unknown): number {
  // Windows ConPTY COORD uses signed 16-bit dimensions.
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 32767) throw new Error('terminal_size_invalid')
  return value
}
const { pathKey } = terminalPlatform
function check(scope: ExtensionWorkbenchScope) {
  if (scope.signal.aborted) throw new Error('terminal_request_cancelled')
  scope.assertCurrent()
}
function cancelled<T>(scope: ExtensionWorkbenchScope, operation: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('terminal_request_cancelled'))
    scope.signal.addEventListener('abort', abort, { once: true })
    if (scope.signal.aborted) abort()
    operation.then(value => { try { check(scope); resolve(value) } catch (error) { reject(error) } }, reject)
      .finally(() => scope.signal.removeEventListener('abort', abort))
  })
}

/** Existing terminal owner exposed through a document-bound workspace capability. */
export function createTerminalPluginPort(terminals: TerminalWorkbenchService, actions: TerminalPluginActions): ExtensionWorkbenchDomain {
  const roots = new WeakMap<AbortSignal, Promise<string>>()
  const offsetSubscriptions = new WeakSet<AbortSignal>()
  const root = (scope: ExtensionWorkbenchScope) => {
    check(scope)
    if (!scope.workspacePath && scope.resourceScope !== 'workbench') {
      throw new Error('terminal_workspace_required')
    }
    let value = roots.get(scope.signal)
    if (!value) { value = realpath(scope.workspacePath || os.homedir()); roots.set(scope.signal, value) }
    return value
  }
  const project = (state: TerminalWorkbenchState, workspace: string, scope: ExtensionWorkbenchScope) => {
    if (scope.resourceScope === 'workbench') return state
    const sessions = state.sessions.filter(session => pathKey(session.workspacePath ?? session.cwd) === pathKey(workspace))
    return { ...state, sessions, selectedId: sessions.some(session => session.id === state.selectedId) ? state.selectedId : undefined }
  }
  return {
    async request(scope, request): Promise<HbsTerminalResponse> {
      try {
      check(scope)
      const envelope = record(request), input = record(envelope.input ?? {})
      const method = envelope.method
      if (scope.access !== 'read-write' && method !== 'getState' && method !== 'readOutput' && method !== 'getLaunchOptions') throw new Error('terminal_permission_denied')
      const workspace = await root(scope)
      check(scope)
      const current = () => project(terminals.getState(), workspace, scope)
      const session = () => {
        check(scope)
        const selected = terminals.getSessionBinding(id(input.id))
        if (scope.resourceScope !== 'workbench' && pathKey(selected.workspace) !== pathKey(workspace)) throw new Error('terminal_session_not_found')
        return selected
      }
      const execute = async (): Promise<HbsTerminalResponse> => {
        switch (method) {
          case 'getState':
            if (input.outputEvents === 'offsets') offsetSubscriptions.add(scope.signal)
            return current()
          case 'getLaunchOptions': {
            if (input.refresh !== undefined && typeof input.refresh !== 'boolean') throw new Error('terminal_request_invalid')
            if (!actions.launchOptions) throw new Error('terminal_launch_options_unavailable')
            return actions.launchOptions(scope, workspace, input.refresh === true, input.workspaceCollectionId == null ? null : id(input.workspaceCollectionId))
          }
          case 'ensureOpened': {
            const state = await terminals.ensureOpened({ cwd: workspace, requestId: id(input.requestId), sessionId: scope.sessionId,
              preferredTerminalId: actions.selectedTerminal?.(scope.sessionId), columns: size(input.columns), rows: size(input.rows) }, { signal: scope.signal, assertCurrent: () => check(scope) })
            if (state.selectedId) actions.bindSelection?.(state.selectedId, scope.sessionId)
            return current()
          }
          case 'changeDirectory': {
            const selected = session()
            if (!actions.launchOptions) throw new Error('terminal_launch_options_unavailable')
            const options = await actions.launchOptions(scope, workspace, false, input.workspaceCollectionId == null ? null : id(input.workspaceCollectionId))
            const directory = options.directories.find(value => value.id === id(input.directoryId))
            if (!directory) throw new Error('terminal_source_directory_unavailable')
            await terminals.changeDirectory(selected.id, directory.path, () => { check(scope); session() })
            return current()
          }
          case 'select': {
            const selected = session()
            terminals.select(selected.id)
            actions.bindSelection?.(selected.id, scope.sessionId)
            return current()
          }
          case 'quoteOutput': {
            const selected = session()
            if (!actions.quoteOutput) throw new Error('terminal_quote_unavailable')
            if (input.selection !== undefined && typeof input.selection !== 'string' || input.toAi !== undefined && typeof input.toAi !== 'boolean') throw new Error('terminal_reference_invalid')
            await actions.quoteOutput({ id: selected.id, selection: input.selection as string | undefined, toAi: input.toAi as boolean | undefined }, scope.sessionId, () => { check(scope); session() })
            return null
          }
          case 'create': {
            if (Object.keys(input).some(name => !['columns', 'rows', 'shellId'].includes(name))) throw new Error('terminal_request_invalid')
            const shell = input.shellId === undefined ? undefined : await actions.resolveShell?.(id(input.shellId))
            if (input.shellId !== undefined && !shell) throw new Error('terminal_shell_unavailable')
            const created = await terminals.create({ cwd: workspace, columns: size(input.columns), rows: size(input.rows), conversationId: scope.sessionId, ...(shell ? { shell } : {}) }, { signal: scope.signal, assertCurrent: () => check(scope) })
            if (created.selectedId) actions.bindSelection?.(created.selectedId, scope.sessionId)
            return current()
          }
          case 'input': {
            const selected = session()
            if (typeof input.data !== 'string') throw new Error('terminal_input_invalid')
            await terminals.input(selected.id, input.data, () => check(scope)); return null
          }
          case 'resize': await terminals.resize(session().id, size(input.columns), size(input.rows), () => check(scope)); return null
          case 'close': await terminals.close(session().id); return current()
          case 'remove': await terminals.remove(session().id); return current()
          case 'readOutput': {
            const selected = session()
            if (typeof input.offset !== 'number' || !Number.isSafeInteger(input.offset) || input.offset < 0) throw new Error('terminal_output_offset_invalid')
            const output = await terminals.readOutput(selected.id, input.offset)
            return { ...output, data: [...output.data] }
          }
          case 'exportOutput': {
            const selected = session()
            const destination = await actions.selectExportPath(selected.title)
            check(scope)
            if (!destination) return null
            session()
            await terminals.exportOutput(selected.id, destination, () => check(scope))
            return destination
          }
          case 'openOutputDirectory': await actions.openOutputDirectory(); return null
          default: throw new Error('terminal_method_unsupported')
        }
      }
      return await cancelled(scope, execute())
      }
      catch (error) {
        // These established domain codes select the existing recovery guidance
        // in the terminal UI. Do not turn an unknown exit into a generic retry.
        if (error instanceof ExtensionOperationError) throw error
        throw new ExtensionOperationError('unavailable', error instanceof Error ? error.message : '终端操作未完成。')
      }
    },
    subscribe(scope, listener) {
      let active = true
      let stop: (() => void) | undefined
      const dispose = () => { active = false; stop?.(); scope.signal.removeEventListener('abort', dispose) }
      scope.signal.addEventListener('abort', dispose, { once: true })
      void root(scope).then(workspace => {
        if (!active) return
        let visibleIds = new Set<string>()
        const publish = (state: TerminalWorkbenchState) => {
          if (!active) return
          try {
            check(scope)
            const visible = project(state, workspace, scope)
            visibleIds = new Set(visible.sessions.map(session => session.id))
            listener(visible)
          } catch { dispose() }
        }
        stop = terminals.subscribe(publish, update => {
          if (!active) return
          try {
            check(scope)
            if (offsetSubscriptions.has(scope.signal)) listener({ ...update, offsets: update.offsets.filter(([id]) => visibleIds.has(id)) })
            else publish(terminals.getState())
          } catch { dispose() }
        })
        publish(terminals.getState())
      }).catch(dispose)
      return dispose
    },
  }
}
