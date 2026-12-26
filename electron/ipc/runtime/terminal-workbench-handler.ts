// SPDX-License-Identifier: MPL-2.0
import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { TerminalWorkbenchService } from '../../services/terminal/terminal-workbench-service'
import { createTerminalPluginPort } from '../../services/terminal/terminal-plugin-port'
import { installTerminalOutputReferences, TerminalOutputReferences } from '../../services/terminal/terminal-output-references'
import type { TerminalQuoteEvent, TerminalQuoteRequest } from '@shared/terminal/terminalWorkbench'
import { installExtensionWorkbenchDomain } from '../../services/extensions/extension-workbench-domain'
import { isWorkbenchDeviceEnabled, subscribeBuiltinModuleChanges } from '../../services/extensions/builtin-module-manager'
import { loadConfig, loadTerminalDefaultShell, updateConfig } from '../../services/config/config-store'
import { selectTerminalShell, TerminalShellCatalog } from '../../services/terminal/terminal-shell-catalog'
import { terminalSourceDirectories } from '../../services/terminal/terminal-source-directories'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from './host-pinned-app-trust'
import type { TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import { getMainTranslator } from '../../i18n/main-locale'

function record(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('terminal_request_invalid')
  return value as Record<string, unknown>
}
function string(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error('terminal_request_invalid')
  return value
}
function size(value: unknown): number {
  // COORD uses signed 16-bit integers in the Windows pseudoconsole API.
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 32767) throw new Error('terminal_size_invalid')
  return value
}

export function registerTerminalWorkbenchHandlers(windowGetter: () => BrowserWindow | null, hostPinnedAppLocation: HostPinnedAppLocation) {
  const storageRoot = path.join(app.getPath('userData'), 'terminal-output')
  let persistCoordinates: (state: TerminalWorkbenchState) => void = () => {}
  let bindingPersistenceError: unknown
  const shells = new TerminalShellCatalog()
  const shellChoices = async (refresh = false) => {
    const available = await shells.list(refresh)
    const defaultShellId = loadConfig().terminalDefaultShell ?? 'auto'
    return { shells: available, defaultShellId, resolvedDefaultShellId: selectTerminalShell(available, defaultShellId)?.id }
  }
  const terminals = new TerminalWorkbenchService({
    storageRoot,
    isEnabled: () => isWorkbenchDeviceEnabled('terminal'),
    resolveCommandMode: () => 'reuse',
    preferredShellId: loadTerminalDefaultShell,
    resolveShell: () => shells.resolve(loadTerminalDefaultShell()),
    describeShell: shell => shells.describe(shell),
    publish: (state) => {
      try { persistCoordinates(state); bindingPersistenceError = undefined }
      catch (error) {
        if (String(error) !== String(bindingPersistenceError)) console.error('[Terminal] Could not preserve output binding:', error)
        bindingPersistenceError = error
      }
      const window = windowGetter(); if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('terminal-workbench:changed', state)
    },
    publishOutput: update => {
      const window = windowGetter()
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('terminal-workbench:output', update)
    },
  })
  const unsubscribe = subscribeBuiltinModuleChanges(() => terminals.notifyChanged())
  const references = new TerminalOutputReferences(path.join(storageRoot, 'references'), terminals)
  persistCoordinates = state => references.observeState(state)
  const uninstallReferences = installTerminalOutputReferences(references)
  const quoteOutput = async (input: TerminalQuoteRequest, sessionId: string | null, assertCurrent: () => void = () => {}) => {
    if (input.selection !== undefined && typeof input.selection !== 'string' || input.toAi !== undefined && typeof input.toAi !== 'boolean') throw new Error('terminal_reference_invalid')
    if (input.executionId !== undefined && typeof input.executionId !== 'string') throw new Error('terminal_reference_invalid')
    const reference = await references.capture(input.id, input.selection, assertCurrent, false, input.executionId)
    assertCurrent()
    const event: TerminalQuoteEvent = { reference, sessionId, toAi: input.toAi === true }
    const window = windowGetter()
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) throw new Error('terminal_owner_closed')
    window.webContents.send('terminal-workbench:quote', event)
  }
  const openOutputDirectory = async () => {
    await mkdir(storageRoot, { recursive: true })
    const error = await shell.openPath(storageRoot)
    if (error) throw new Error(error)
  }
  const selectExportPath = async (title: string) => {
    const window = windowGetter()
    if (!window) throw new Error('terminal_owner_closed')
    const t = getMainTranslator()
    const selected = await dialog.showSaveDialog(window, { title: t('electronUi.dialogExportTerminal'), defaultPath: `${title}.log`, filters: [{ name: t('electronUi.filterRawTerminalOutput'), extensions: ['log'] }] })
    return selected.canceled || !selected.filePath ? null : selected.filePath
  }
  const bindSelection = (id: string, sessionId: string | null) => references.bindSelection(id, sessionId)
  const uninstallDomain = installExtensionWorkbenchDomain('terminalV1', createTerminalPluginPort(terminals, {
    selectExportPath, openOutputDirectory, quoteOutput, bindSelection,
    selectedTerminal: sessionId => references.getSelectedTerminalId(sessionId),
    resolveShell: id => shells.resolve(id ?? loadTerminalDefaultShell()),
    launchOptions: async (scope, workspace, refresh, collectionId) => ({ ...await shellChoices(refresh), directories: terminalSourceDirectories(scope, workspace, collectionId) }),
  }))
  const register = (channel: string, handler: (payload: Record<string, unknown>) => unknown) => ipcMain.handle(channel, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return handler(record(payload))
  })
  register('terminal-workbench:get-state', () => terminals.getState())
  register('terminal-workbench:shells', input => shellChoices(input.refresh === true))
  register('terminal-workbench:set-default-shell', async input => {
    const id = string(input.id)
    if (id !== 'auto') await shells.resolve(id)
    updateConfig({ terminalDefaultShell: id })
    const window = windowGetter()
    window?.webContents.send('settings:changed', { keys: ['terminalDefaultShell'], values: { terminalDefaultShell: id } })
    return id
  })
  register('terminal-workbench:open-output-directory', openOutputDirectory)
  register('terminal-workbench:promote-draft', input => {
    const sessionId = string(input.sessionId)
    references.promoteDraft(sessionId)
  })
  register('terminal-workbench:create', (input) => terminals.create({ cwd: input.cwd === undefined ? undefined : string(input.cwd), columns: size(input.columns), rows: size(input.rows) }))
  register('terminal-workbench:execute', async (input) => {
    const sessionId = input.sessionId == null ? null : string(input.sessionId)
    if (input.mode !== undefined && input.mode !== 'reuse' && input.mode !== 'new') throw new Error('terminal_request_invalid')
    const state = await terminals.execute({ cwd: input.cwd === undefined ? undefined : string(input.cwd), columns: size(input.columns), rows: size(input.rows), sourceKey: string(input.sourceKey), command: string(input.command), language: string(input.language), sessionId, mode: input.mode, preferredTerminalId: references.getSelectedTerminalId(sessionId) })
    const selected = [...state.sessions].reverse()
      .filter(session => session.execution?.sourceKey === input.sourceKey)
      .sort((left, right) => (right.execution?.sequence ?? 0) - (left.execution?.sequence ?? 0))[0]
    if (selected) bindSelection(selected.id, sessionId)
    return state
  })
  register('terminal-workbench:select', (input) => {
    const sessionId = input.sessionId == null ? null : string(input.sessionId)
    const state = terminals.select(string(input.id))
    bindSelection(string(input.id), sessionId)
    return state
  })
  register('terminal-workbench:quote', (input) => {
    if (input.selection !== undefined && typeof input.selection !== 'string' || input.toAi !== undefined && typeof input.toAi !== 'boolean') throw new Error('terminal_reference_invalid')
    return quoteOutput({ id: string(input.id), selection: input.selection as string | undefined, toAi: input.toAi as boolean | undefined, executionId: input.executionId === undefined ? undefined : string(input.executionId) }, input.sessionId == null ? null : string(input.sessionId))
  })
  register('terminal-workbench:input', (input) => {
    if (typeof input.data !== 'string') throw new Error('terminal_input_invalid')
    return terminals.input(string(input.id), input.data, undefined, input.executionId === undefined ? undefined : string(input.executionId))
  })
  register('terminal-workbench:resize', (input) => terminals.resize(string(input.id), size(input.columns), size(input.rows)))
  register('terminal-workbench:close', (input) => terminals.close(string(input.id)))
  register('terminal-workbench:remove', (input) => terminals.remove(string(input.id)))
  register('terminal-workbench:read-output', (input) => {
    if (typeof input.offset !== 'number' || !Number.isSafeInteger(input.offset) || input.offset < 0) throw new Error('terminal_output_offset_invalid')
    return terminals.readOutput(string(input.id), input.offset)
  })
  register('terminal-workbench:export-output', async (input) => {
    const id = string(input.id)
    const state = terminals.getState().sessions.find((session) => session.id === id)
    if (!state) throw new Error('terminal_session_not_found')
    const destination = await selectExportPath(state.title)
    if (!destination) return null
    await terminals.exportOutput(id, destination)
    return destination
  })
  return { terminals, shutdown: async () => {
    unsubscribe()
    uninstallDomain()
    uninstallReferences()
    await terminals.dispose()
  } }
}
