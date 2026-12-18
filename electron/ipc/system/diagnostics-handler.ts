// SPDX-License-Identifier: MPL-2.0
import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import { promises as fs, writeFileSync } from 'node:fs'
import { DIAGNOSTIC_CHANNELS, type DiagnosticExportResult, type DiagnosticTarget } from '@shared/contracts/diagnostics'
import { resolveHostAppBuildInfo } from '../../main/app-build-info'
import { buildDiagnosticArchive, buildStartupArchive } from '../../services/harness/runtime-events/diagnostic-archive'
import { statusFromCode } from '../../services/harness/runtime-events/diagnostic-events'
import { recordDiagnostic, type createDiagnosticJournal } from '../../services/harness/runtime-events/diagnostic-journal'
import { listProcessDiagnostics } from '../../services/harness/runtime-events/runtime-process-diagnostic-store'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function targetFrom(value: unknown): DiagnosticTarget | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const v = value as Record<string, unknown>
  const sessionId = stringField(v.sessionId)
  if (v.kind === 'recent') return { kind: 'recent' }
  if (v.kind === 'turn') return { kind: 'turn', sessionId, messageId: stringField(v.messageId), httpStatus: statusFromCode(v.httpStatus) }
  if (v.kind === 'tool' && typeof v.tool === 'string' && typeof v.callId === 'string' && v.callId.trim()) {
    if (v.transcriptKey !== undefined && !stringField(v.transcriptKey)) return
    if (v.modelTurn !== undefined && !(typeof v.modelTurn === 'number' && Number.isSafeInteger(v.modelTurn) && v.modelTurn > 0)) return
    return { kind: 'tool', sessionId, tool: v.tool, callId: v.callId, transcriptKey: stringField(v.transcriptKey), modelTurn: v.modelTurn }
  }
}

function buildInfo() {
  return { ...resolveHostAppBuildInfo({ version: app.getVersion() }), packaged: app.isPackaged }
}

function saveOptions() {
  return {
    defaultPath: 'hbs-diagnostics-' + new Date().toISOString().replace(/[:.]/gu, '-') + '.zip',
    filters: [{ name: 'ZIP', extensions: ['zip'] }],
  }
}

function reveal(file: string) {
  try { shell.showItemInFolder(file) } catch { /* Already saved. */ }
}

export function saveStartupDiagnostics(stage: string, code?: string) {
  try {
    const file = dialog.showSaveDialogSync(saveOptions())
    if (!file) return
    writeFileSync(file, buildStartupArchive(buildInfo(), stage, code), { mode: 0o600 })
    reveal(file)
  } catch {
    dialog.showErrorBox('HongBaoShu', '无法保存启动诊断包。\nCould not save startup diagnostics.')
  }
}

export function registerDiagnosticHandlers(
  windowGetter: () => BrowserWindow | null,
  location: HostPinnedAppLocation,
  journal: ReturnType<typeof createDiagnosticJournal> | undefined,
) {
  ipcMain.handle(DIAGNOSTIC_CHANNELS.renderer, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
    const { source, name, line, column, boundary } = payload as Record<string, unknown>
    if (source !== 'boundary' && source !== 'error' && source !== 'rejection') return
    recordDiagnostic({ kind: 'renderer', state: 'failed', source, code: name, line, column, boundary })
  })
  let exporting = false
  ipcMain.handle(DIAGNOSTIC_CHANNELS.export, async (event, payload: unknown): Promise<DiagnosticExportResult> => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    const target = targetFrom(payload)
    const parent = windowGetter()
    if (!target || !parent || exporting) return 'failed'
    exporting = true
    try {
      const { canceled, filePath } = await dialog.showSaveDialog(parent, saveOptions())
      if (canceled || !filePath) return 'cancelled'
      const data = await buildDiagnosticArchive(target, buildInfo(), journal, listProcessDiagnostics)
      await fs.writeFile(filePath, data, { mode: 0o600 })
      reveal(filePath)
      return 'saved'
    } catch {
      return 'failed'
    } finally { exporting = false }
  })
}
