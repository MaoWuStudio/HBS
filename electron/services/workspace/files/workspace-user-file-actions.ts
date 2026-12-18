// SPDX-License-Identifier: MPL-2.0
import { dialog, shell, type BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import { copyFile } from 'node:fs/promises'
import path from 'node:path'
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceUserFileActionRequest, WorkspaceUserFileActionResult } from '@shared/workspace/workspaceSystemPath'
import type { WorkspaceFilesystemAuthorityPort } from './workspace-filesystem-authority-port'

/** The source is authorized by Main; program and export destinations come from native pickers. */
export async function performWorkspaceUserFileAction({ action, context, target, filesystemAuthority, window: win }: {
  action: WorkspaceUserFileActionRequest['action']; context: ToolExecutionContext; target: ResolvedToolExecutionPath; filesystemAuthority: WorkspaceFilesystemAuthorityPort; window: BrowserWindow | null
}): Promise<WorkspaceUserFileActionResult> {
  const identity = filesystemAuthority.captureHostReadableFileIdentity({ context, target })
  if (action === 'open-editor') {
    const url = new URL('vscode://file/')
    url.pathname = `/${target.absolutePath.replace(/\\/gu, '/').replace(/^\//u, '')}`
    await shell.openExternal(url.href)
    return { ok: true }
  }
  if (action === 'open-with') {
    const options = { title: '选择用于打开文件的应用', properties: ['openFile' as const], ...(process.platform === 'win32' ? { filters: [{ name: '应用程序', extensions: ['exe'] }] } : {}) }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    const executable = result.filePaths[0]
    if (result.canceled || !executable) return { ok: true, cancelled: true }
    filesystemAuthority.captureHostReadableFileIdentity({ context, target })
    await new Promise<void>((resolve, reject) => {
      const child = spawn(executable, [target.absolutePath], { windowsHide: true, detached: true, stdio: 'ignore' })
      child.once('error', reject)
      child.once('spawn', () => { child.unref(); resolve() })
    })
    return { ok: true }
  }
  const options = { title: '另存为', defaultPath: path.basename(target.absolutePath), properties: ['showOverwriteConfirmation' as const] }
  const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return { ok: true, cancelled: true }
  if (filesystemAuthority.normalizeFilesystemPathForComparison(result.filePath) === filesystemAuthority.normalizeFilesystemPathForComparison(target.absolutePath)) return { ok: true, savedPath: result.filePath }
  const snapshot = await filesystemAuthority.createHostReadableFileSnapshot({ context, source: target, expectedSourceIdentity: identity, fileExtension: path.extname(target.absolutePath), maxBytes: Number(identity.byteLength) })
  try { await copyFile(snapshot.absolutePath, result.filePath) }
  finally { snapshot.dispose() }
  return { ok: true, savedPath: result.filePath }
}
