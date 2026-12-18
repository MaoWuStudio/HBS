// SPDX-License-Identifier: MPL-2.0
import type { MessageBoxOptions } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { WorkbenchSchemaError } from '../services/persistence/database/workbench-schema'

const SQLITE_SIDE_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const

export type WorkbenchDatabaseArchiveReason = 'legacy-schema' | 'manual-recovery'

export type WorkbenchDatabaseArchiveResult =
  | Readonly<{ status: 'archived'; backupDir: string; files: readonly string[] }>
  | Readonly<{ status: 'nothing_to_archive' }>
  | Readonly<{ status: 'failed'; error: unknown }>

function formatBackupTimestamp(date: Date): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0')
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
    '-',
    pad(date.getMilliseconds(), 3),
  ].join('')
}

function listDatabaseFamilyPaths(databasePath: string): string[] {
  return SQLITE_SIDE_SUFFIXES.map((suffix) => `${databasePath}${suffix}`)
}

function allocateUniqueBackupDir(parentDir: string, baseName: string): string {
  fs.mkdirSync(parentDir, { recursive: true })
  for (let suffix = 0; suffix < 1000; suffix += 1) {
    const candidate = path.join(parentDir, suffix === 0 ? baseName : `${baseName}-${suffix}`)
    try {
      fs.mkdirSync(candidate)
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error('database_backup_directory_exhausted')
}

export function hasArchivableWorkbenchDatabase(databasePath: string | undefined): boolean {
  if (!databasePath) return false
  for (const candidate of listDatabaseFamilyPaths(databasePath)) {
    try {
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false })
      if (stat && stat.isFile() && !stat.isSymbolicLink()) return true
    } catch {
      // Unreadable path is handled by the caller's normal failure dialog.
    }
  }
  return false
}

/**
 * Moves the SQLite database file and any WAL/SHM/journal siblings into a
 * timestamped folder under `<configDir>/backups/` without deleting user data.
 * Rolls back already-moved siblings if any rename fails.
 */
export function archiveWorkbenchDatabaseFiles(options: Readonly<{
  databasePath: string
  reason: WorkbenchDatabaseArchiveReason
  now?: () => Date
  renameFile?: (source: string, destination: string) => void
}>): WorkbenchDatabaseArchiveResult {
  const renameFile = options.renameFile ?? fs.renameSync
  const existingPaths: string[] = []

  try {
    for (const candidate of listDatabaseFamilyPaths(options.databasePath)) {
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false })
      if (!stat) continue
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return Object.freeze({
          status: 'failed',
          error: new Error(`Refusing to archive non-regular database entry: ${path.basename(candidate)}`),
        })
      }
      existingPaths.push(candidate)
    }
  } catch (error) {
    return Object.freeze({ status: 'failed', error })
  }

  if (existingPaths.length === 0) {
    return Object.freeze({ status: 'nothing_to_archive' })
  }

  let backupDir: string
  try {
    const backupsRoot = path.join(path.dirname(options.databasePath), 'backups')
    const stamp = formatBackupTimestamp((options.now ?? (() => new Date()))())
    backupDir = allocateUniqueBackupDir(backupsRoot, `workbench-${options.reason}-${stamp}`)
  } catch (error) {
    return Object.freeze({ status: 'failed', error })
  }

  const moved: Array<{ source: string; destination: string; name: string }> = []
  try {
    for (const source of existingPaths) {
      const name = path.basename(source)
      const destination = path.join(backupDir, name)
      renameFile(source, destination)
      moved.push({ source, destination, name })
    }
    return Object.freeze({
      status: 'archived',
      backupDir,
      files: Object.freeze(moved.map((entry) => entry.name)),
    })
  } catch (error) {
    for (let index = moved.length - 1; index >= 0; index -= 1) {
      const entry = moved[index]!
      try {
        renameFile(entry.destination, entry.source)
      } catch {
        // Best-effort rollback; original failure is surfaced to the caller.
      }
    }
    try {
      fs.rmdirSync(backupDir)
    } catch {
      // Leave directory in place if rollback left any file behind.
    }
    return Object.freeze({ status: 'failed', error })
  }
}

function readErrorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error
    && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/u.test(error.code)
    ? error.code
    : undefined
}

export function formatDatabaseInitDiagnostic(error: unknown): string {
  if (error instanceof WorkbenchSchemaError) {
    if (error.reason === 'newer_than_supported') {
      return '请先更新鸿宝书，再打开会话数据库。\nUpdate HongBaoShu before opening the session database.'
    }
    return '鸿宝书无法识别会话数据库的格式。\nHongBaoShu cannot recognize the session database format.'
  }

  const code = readErrorCode(error)
  if (code === 'SQLITE_FULL' || code === 'ENOSPC') {
    return `磁盘空间不足（${code}）。请退出鸿宝书，腾出磁盘空间后重试。无需重建会话数据库。\nThe disk is full (${code}). Quit HongBaoShu, free up space and retry. You can keep the existing session database.`
  }
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') {
    return `会话数据库文件已损坏（${code}）。\nThe session database file is corrupted (${code}).`
  }
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    return `会话数据库正被其他程序占用或无写入权限（${code}）。\nThe session database is locked by another process or not writable (${code}).`
  }
  if (error instanceof Error && error.message === 'app_storage_root_unavailable') {
    return '应用数据目录不可用或无法访问。\nThe application data folder is unavailable.'
  }

  return code
    ? `无法打开会话数据库（${code}）。\nUnable to open the session database (${code}).`
    : '无法打开会话数据库。\nUnable to open the session database.'
}

export type DatabaseRecoveryAction =
  | 'archived_and_relaunched'
  | 'trial_relaunched'
  | 'quit'
  | 'error_shown'

export async function recoverDatabaseStartupFailure(options: Readonly<{
  error: unknown
  databasePath?: string
  logPath?: string
  trialProfilePath?: string
  currentUserDataPath?: string
  isExplicitQuit: () => boolean
  showMessageBox: (dialogOptions: MessageBoxOptions) => Promise<{ response: number }>
  showErrorBox: (title: string, content: string) => void
  exportDiagnostics?: (code?: string) => void
  ensureDirectory: (directoryPath: string) => void
  relaunch: (args: string[]) => void
  archiveDatabase?: (databasePath: string) => WorkbenchDatabaseArchiveResult
  logError?: (message: string, error?: unknown) => void
}>): Promise<DatabaseRecoveryAction> {
  const title = '鸿宝书 · HongBaoShu'
  const message = '无法打开会话数据库 / Unable to open the session database'
  const diagnostic = formatDatabaseInitDiagnostic(options.error)
  const logLine = options.logPath ? `日志文件 / Log file:\n${options.logPath}` : ''
  const diagnosticSuffix = [diagnostic, logLine].filter(Boolean).join('\n\n')
  const tail = diagnosticSuffix ? `\n\n${diagnosticSuffix}` : ''

  const canArchive = Boolean(options.databasePath && hasArchivableWorkbenchDatabase(options.databasePath))
  const canTrial = Boolean(
    options.trialProfilePath
    && (!options.currentUserDataPath || path.relative(options.currentUserDataPath, options.trialProfilePath) !== ''),
  )

  if (!canArchive && !canTrial && !options.exportDiagnostics) {
    options.showErrorBox(title, `${message}${tail}`)
    return 'error_shown'
  }

  type ActionTag = 'archive_reset' | 'trial' | 'diagnostics' | 'quit'
  const buttons: string[] = []
  const actions: ActionTag[] = []
  const detailLines: string[] = []

  if (canArchive) {
    buttons.push('备份并重建会话数据库 / Back up & reset')
    actions.push('archive_reset')
    detailLines.push(
      '重建会将会话数据库移入 backups 文件夹，重启后会话列表将为空。设置与 API 密钥会保留。',
      'Reset moves the session database to the backups folder and restarts with an empty conversation list. Settings and API keys are kept.',
    )
  }
  if (canTrial) {
    buttons.push('用独立试用资料启动 / Start trial')
    actions.push('trial')
    detailLines.push(
      '试用产生的聊天和设置保存在独立目录。',
      'Trial chats and settings are stored in a separate folder.',
    )
  }
  if (options.exportDiagnostics) {
    buttons.push('导出诊断包 / Export diagnostics')
    actions.push('diagnostics')
  }
  buttons.push('退出 / Quit')
  actions.push('quit')

  const quitIndex = actions.length - 1
  const { response } = await options.showMessageBox({
    type: 'error',
    title,
    message,
    detail: [diagnostic, detailLines.join('\n'), logLine].filter(Boolean).join('\n\n'),
    buttons,
    defaultId: quitIndex,
    cancelId: quitIndex,
    noLink: true,
  })

  if (options.isExplicitQuit()) return 'quit'

  const chosen = actions[response] ?? 'quit'
  if (chosen === 'diagnostics') {
    options.exportDiagnostics?.(readErrorCode(options.error))
    return recoverDatabaseStartupFailure(options)
  }
  if (chosen === 'archive_reset' && options.databasePath) {
    const archiveResult = (options.archiveDatabase ?? ((dbPath) => archiveWorkbenchDatabaseFiles({
      databasePath: dbPath,
      reason: 'manual-recovery',
    })))(options.databasePath)

    if (archiveResult.status === 'failed') {
      options.logError?.('[Main] Manual database backup failed:', archiveResult.error)
      const archiveDiagnostic = formatDatabaseInitDiagnostic(archiveResult.error)
      const failDetail = [
        '无法备份会话数据库。',
        'Unable to back up the session database.',
        archiveDiagnostic,
        logLine,
      ].filter(Boolean).join('\n\n')
      options.showErrorBox(title, failDetail)
      return 'error_shown'
    }
    options.relaunch([])
    return 'archived_and_relaunched'
  }

  if (chosen === 'trial' && options.trialProfilePath) {
    options.ensureDirectory(options.trialProfilePath)
    options.relaunch([`--user-data-dir=${options.trialProfilePath}`])
    return 'trial_relaunched'
  }

  return 'quit'
}
