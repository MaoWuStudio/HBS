// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import type { BrowserWindow, OnBeforeSendHeadersListenerDetails, Session } from 'electron'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ensureWorkbenchSchema,
  isPreReleaseWorkbenchError,
  WorkbenchSchemaError,
} from '../services/persistence/database/workbench-schema'
import { issueSessionImagePreviewUrls } from '../services/workspace/media/session-image-preview-capability'
import {
  archiveWorkbenchDatabaseFiles,
  formatDatabaseInitDiagnostic,
  hasArchivableWorkbenchDatabase,
  recoverDatabaseStartupFailure,
} from './main-database-recovery'
import { createMainProcessLogger, redactMainLogText } from './main-process-log'
import {
  createMainWindowRendererRecovery,
  loadMainWindowDocument,
  type MainWindowDocumentLoader,
} from './main-window-document-loader'
import { installSessionImageRequestOrigin } from './session-image-request-origin'

describe('main database recovery', () => {
  const tempDirs: string[] = []

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-db-recovery-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('archives workbench.db together with WAL and SHM siblings without deleting data', () => {
    const root = makeTempDir()
    const configDir = path.join(root, '.config')
    fs.mkdirSync(configDir, { recursive: true })
    const dbPath = path.join(configDir, 'workbench.db')
    fs.writeFileSync(dbPath, 'legacy-db-bytes')
    fs.writeFileSync(`${dbPath}-wal`, 'legacy-wal-bytes')
    fs.writeFileSync(`${dbPath}-shm`, 'legacy-shm-bytes')
    fs.writeFileSync(path.join(configDir, 'settings.json'), '{"theme":"dark"}')

    expect(hasArchivableWorkbenchDatabase(dbPath)).toBe(true)

    const result = archiveWorkbenchDatabaseFiles({
      databasePath: dbPath,
      reason: 'legacy-schema',
      now: () => new Date(2026, 11, 11, 23, 20, 15, 42),
    })

    expect(result.status).toBe('archived')
    if (result.status !== 'archived') return
    expect(result.files).toEqual(['workbench.db', 'workbench.db-wal', 'workbench.db-shm'])
    expect(path.dirname(result.backupDir)).toBe(path.join(configDir, 'backups'))
    expect(path.basename(result.backupDir)).toBe('workbench-legacy-schema-20261211-232015-042')
    expect(fs.existsSync(dbPath)).toBe(false)
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false)
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false)
    expect(fs.readFileSync(path.join(result.backupDir, 'workbench.db'), 'utf8')).toBe('legacy-db-bytes')
    expect(fs.readFileSync(path.join(result.backupDir, 'workbench.db-wal'), 'utf8')).toBe('legacy-wal-bytes')
    expect(fs.readFileSync(path.join(result.backupDir, 'workbench.db-shm'), 'utf8')).toBe('legacy-shm-bytes')
    expect(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}')
  })

  it('rolls back already-moved files when renaming a sibling fails', () => {
    const root = makeTempDir()
    const dbPath = path.join(root, 'workbench.db')
    fs.writeFileSync(dbPath, 'db-data')
    fs.writeFileSync(`${dbPath}-wal`, 'wal-data')

    let moveCount = 0
    const result = archiveWorkbenchDatabaseFiles({
      databasePath: dbPath,
      reason: 'manual-recovery',
      renameFile: (source, destination) => {
        moveCount += 1
        if (moveCount === 2 && source.endsWith('-wal')) {
          throw Object.assign(new Error('file is locked'), { code: 'EBUSY' })
        }
        fs.renameSync(source, destination)
      },
    })

    expect(result.status).toBe('failed')
    expect(fs.readFileSync(dbPath, 'utf8')).toBe('db-data')
    expect(fs.readFileSync(`${dbPath}-wal`, 'utf8')).toBe('wal-data')
  })

  it('returns nothing_to_archive when no database files exist', () => {
    const root = makeTempDir()
    const dbPath = path.join(root, 'workbench.db')
    expect(hasArchivableWorkbenchDatabase(dbPath)).toBe(false)
    expect(archiveWorkbenchDatabaseFiles({ databasePath: dbPath, reason: 'legacy-schema' })).toEqual({
      status: 'nothing_to_archive',
    })
  })

  it('offers backup-and-reset before trial profile and relaunches into the default profile', async () => {
    const root = makeTempDir()
    const dbPath = path.join(root, 'workbench.db')
    fs.writeFileSync(dbPath, 'corrupt-or-incompatible')
    const showMessageBox = vi.fn().mockResolvedValue({ response: 0 })
    const showErrorBox = vi.fn()
    const ensureDirectory = vi.fn()
    const relaunch = vi.fn()

    const action = await recoverDatabaseStartupFailure({
      error: Object.assign(new Error('SQLite failed at C:\\Users\\alice\\workbench.db'), { code: 'SQLITE_CORRUPT' }),
      databasePath: dbPath,
      logPath: path.join(root, 'logs', 'main.log'),
      trialProfilePath: path.join(root, 'Trial'),
      currentUserDataPath: root,
      isExplicitQuit: () => false,
      showMessageBox,
      showErrorBox,
      ensureDirectory,
      relaunch,
    })

    expect(action).toBe('archived_and_relaunched')
    expect(showMessageBox).toHaveBeenCalledOnce()
    const dialogOpts = showMessageBox.mock.calls[0]?.[0]
    expect(dialogOpts.buttons).toEqual([
      '备份并重建会话数据库 / Back up & reset',
      '用独立试用资料启动 / Start trial',
      '退出 / Quit',
    ])
    expect(dialogOpts.detail).toContain('SQLITE_CORRUPT')
    expect(dialogOpts.detail).not.toContain('C:\\Users\\alice')
    expect(dialogOpts.detail).toContain(path.join(root, 'logs', 'main.log'))
    expect(relaunch).toHaveBeenCalledWith([])
    expect(fs.existsSync(dbPath)).toBe(false)
    expect(showErrorBox).not.toHaveBeenCalled()
  })

  it('can export before a database exists without resetting or changing the recovery choice', async () => {
    const showMessageBox = vi.fn().mockResolvedValueOnce({ response: 0 }).mockResolvedValue({ response: 1 })
    const exportDiagnostics = vi.fn()
    const relaunch = vi.fn()
    const action = await recoverDatabaseStartupFailure({
      error: new Error('unavailable'),
      isExplicitQuit: () => false,
      showMessageBox,
      showErrorBox: vi.fn(),
      ensureDirectory: vi.fn(),
      relaunch,
      exportDiagnostics,
    })
    expect(action).toBe('quit')
    expect(exportDiagnostics).toHaveBeenCalledOnce()
    expect(showMessageBox).toHaveBeenCalledTimes(2)
    expect(relaunch).not.toHaveBeenCalled()
  })

  it('omits backup-and-reset when the database file does not exist and still allows trial launch', async () => {
    const root = makeTempDir()
    const trialDir = path.join(root, 'Trial')
    const showMessageBox = vi.fn().mockResolvedValue({ response: 0 })
    const ensureDirectory = vi.fn()
    const relaunch = vi.fn()

    const action = await recoverDatabaseStartupFailure({
      error: new Error('app_storage_root_unavailable'),
      databasePath: path.join(root, 'missing.db'),
      trialProfilePath: trialDir,
      currentUserDataPath: root,
      isExplicitQuit: () => false,
      showMessageBox,
      showErrorBox: vi.fn(),
      ensureDirectory,
      relaunch,
    })

    expect(action).toBe('trial_relaunched')
    expect(showMessageBox.mock.calls[0]?.[0].buttons).toEqual([
      '用独立试用资料启动 / Start trial',
      '退出 / Quit',
    ])
    expect(ensureDirectory).toHaveBeenCalledWith(trialDir)
    expect(relaunch).toHaveBeenCalledWith([`--user-data-dir=${trialDir}`])
  })

  it('formats user-friendly reasons without exposing internal generation wording or file paths', () => {
    const schemaError = new WorkbenchSchemaError('internal mismatch', 'newer_than_supported')
    const schemaText = formatDatabaseInitDiagnostic(schemaError)
    expect(schemaText).toContain('请先更新鸿宝书，再打开会话数据库')
    expect(schemaText).not.toMatch(/版本|第.+代|generation|cutover|session-ledger|\bv\d+\b/iu)

    const formatted = formatDatabaseInitDiagnostic(
      Object.assign(new Error('Failed opening "secret" at C:\\Users\\test\\workbench.db'), { code: 'SQLITE_CANTOPEN' }),
    )
    expect(formatted).toContain('SQLITE_CANTOPEN')
    expect(formatted).not.toContain('secret')
    expect(formatted).not.toContain('C:\\Users\\test')
  })

  it.each(['ENOSPC', 'SQLITE_FULL'])('explains how to retry %s without resetting the session database', (code) => {
    const diagnostic = formatDatabaseInitDiagnostic(Object.assign(new Error('private path'), { code }))
    expect(diagnostic).toContain('腾出磁盘空间后重试')
    expect(diagnostic).toContain('无需重建会话数据库')
    expect(diagnostic).not.toContain('private path')
  })

  it('archives a real unmarked legacy SQLite database and bootstraps a fresh current database at the same path', () => {
    const root = makeTempDir()
    const dbPath = path.join(root, '.config', 'workbench.db')
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })

    // Simulate an unmarked legacy SQLite database left on disk.
    const legacy = new Database(dbPath)
    legacy.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER,
        message_count INTEGER, metadata TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT, content TEXT, timestamp INTEGER, is_complete INTEGER);
      INSERT INTO sessions (id) VALUES ('old-1');
    `)
    legacy.close()

    const failing = new Database(dbPath)
    let caught: unknown
    try {
      ensureWorkbenchSchema(failing)
    } catch (error) {
      caught = error
    } finally {
      failing.close()
    }

    expect(isPreReleaseWorkbenchError(caught)).toBe(true)

    const archived = archiveWorkbenchDatabaseFiles({ databasePath: dbPath, reason: 'legacy-schema' })
    expect(archived.status).toBe('archived')
    if (archived.status !== 'archived') return
    expect(fs.existsSync(path.join(archived.backupDir, 'workbench.db'))).toBe(true)

    // Reopening the default path now bootstraps cleanly without blocking startup.
    const fresh = new Database(dbPath)
    try {
      ensureWorkbenchSchema(fresh)
      expect(fresh.prepare('SELECT storage FROM workbench_format').pluck().all()).toEqual(['session-ledger/5'])
    } finally {
      fresh.close()
    }
  })
})

describe('main process logger and fatal error guard', () => {
  const tempDirs: string[] = []

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-main-log-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    vi.useRealTimers()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes boot stages and mirrored console errors to userData/logs/main.log with secret redaction', () => {
    const userDataDir = makeTempDir()
    const logger = createMainProcessLogger({
      userDataDir,
      pid: 4242,
      now: () => new Date('2026-12-11T15:00:00.000Z'),
    })

    expect(logger.logPath).toBe(path.join(userDataDir, 'logs', 'main.log'))
    logger.recordBootStage('app_ready', 'version=0.1.0')

    const fakeConsole = {
      log: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }
    const restoreConsole = logger.installConsoleMirror(fakeConsole)
    try {
      fakeConsole.error('[Main] request failed', new Error('Authorization: Bearer super_secret_token_12345 sk-ant-abcdefghijklmnop'))
    } finally {
      restoreConsole()
    }

    const content = fs.readFileSync(logger.logPath!, 'utf8')
    expect(content).toContain('[pid:4242] [INFO] [Boot] stage=app_ready version=0.1.0')
    expect(content).toContain('[pid:4242] [ERROR] [Main] request failed')
    expect(content).not.toContain('super_secret_token_12345')
    expect(content).not.toContain('sk-ant-abcdefghijklmnop')
    expect(content).toContain('[REDACTED]')
    expect(content).toContain('[REDACTED_API_KEY]')
  })

  it('rotates an oversized main.log to main.prev.log at startup', () => {
    const userDataDir = makeTempDir()
    const logsDir = path.join(userDataDir, 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    const logPath = path.join(logsDir, 'main.log')
    fs.writeFileSync(logPath, 'x'.repeat(256), 'utf8')

    const logger = createMainProcessLogger({ userDataDir, maxBytes: 128 })
    logger.recordBootStage('fresh_run')

    const prevPath = path.join(logsDir, 'main.prev.log')
    expect(fs.existsSync(prevPath)).toBe(true)
    expect(fs.readFileSync(prevPath, 'utf8')).toBe('x'.repeat(256))
    expect(fs.readFileSync(logPath, 'utf8')).toContain('stage=fresh_run')
  })

  it('shows a native error box and exits on fatal startup errors, including pre-ready unhandled rejections', () => {
    const userDataDir = makeTempDir()
    const logger = createMainProcessLogger({ userDataDir })
    logger.recordBootStage('register_handlers')

    const emitter = new EventEmitter()
    const showErrorBox = vi.fn()
    const exitProcess = vi.fn()
    const dispose = logger.installFatalErrorHandlers({
      processEmitter: emitter,
      showErrorBox,
      exitProcess,
    })

    try {
      emitter.emit('unhandledRejection', new Error('bootstrap exploded'))
      // Second fatal error must not pop a duplicate dialog.
      emitter.emit('uncaughtException', new Error('secondary cascade'), 'uncaughtException')
    } finally {
      dispose()
    }

    expect(showErrorBox).toHaveBeenCalledOnce()
    const [title, content] = showErrorBox.mock.calls[0]!
    expect(title).toContain('鸿宝书')
    expect(content).toContain('bootstrap exploded')
    expect(content).toContain('register_handlers')
    expect(content).toContain(logger.logPath!)
    expect(exitProcess).toHaveBeenCalledWith(1)

    const logContent = fs.readFileSync(logger.logPath!, 'utf8')
    expect(logContent).toContain('[Fatal:unhandledRejection]')
    expect(logContent).toContain('bootstrap exploded')
  })

  it('logs post-startup unhandled rejections without terminating the running app', () => {
    const userDataDir = makeTempDir()
    const logger = createMainProcessLogger({ userDataDir })
    logger.markStartupReady()

    const emitter = new EventEmitter()
    const showErrorBox = vi.fn()
    const exitProcess = vi.fn()
    const dispose = logger.installFatalErrorHandlers({
      processEmitter: emitter,
      showErrorBox,
      exitProcess,
    })

    try {
      emitter.emit('unhandledRejection', new Error('transient network timeout'))
    } finally {
      dispose()
    }

    expect(showErrorBox).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(fs.readFileSync(logger.logPath!, 'utf8')).toContain('transient network timeout')
  })

  it('logs slow startup warning via watchdog without interrupting startup', () => {
    vi.useFakeTimers()
    const userDataDir = makeTempDir()
    const logger = createMainProcessLogger({ userDataDir })
    logger.recordBootStage('secret_store_init')

    const stopWatchdog = logger.startStartupWatchdog(5000)
    vi.advanceTimersByTime(5000)
    stopWatchdog()

    expect(fs.readFileSync(logger.logPath!, 'utf8')).toContain(
      'Startup still pending after 5000ms (lastStage=secret_store_init)',
    )
  })

  it('redacts common secret formats', () => {
    const redacted = redactMainLogText(
      'token=abcdef123456 key AIzaSyD1234567890abcdefghijk ghp_1234567890abcdefghijklmno',
    )
    expect(redacted).not.toContain('AIzaSyD1234567890abcdefghijk')
    expect(redacted).not.toContain('ghp_1234567890abcdefghijklmno')
    expect(redacted).toContain('[REDACTED_API_KEY]')
    expect(redacted).toContain('[REDACTED_TOKEN]')
  })
})

describe('main window document loader and renderer recovery', () => {
  function createWindow(overrides: Partial<MainWindowDocumentLoader> = {}): MainWindowDocumentLoader {
    return {
      isDestroyed: () => false,
      loadURL: vi.fn(async () => undefined),
      loadFile: vi.fn(async () => undefined),
      ...overrides,
    }
  }

  it('loads the packaged file without touching the fallback document', async () => {
    const window = createWindow()

    await expect(loadMainWindowDocument({
      window,
      target: { kind: 'file', value: 'D:\\app\\dist\\index.html' },
      fallbackUrl: 'data:text/html,fallback',
    })).resolves.toEqual({ status: 'loaded' })

    expect(window.loadFile).toHaveBeenCalledWith('D:\\app\\dist\\index.html')
    expect(window.loadURL).not.toHaveBeenCalled()
  })

  it('replaces a failed navigation with a visible non-privileged fallback', async () => {
    const loadFailure = new Error('renderer entry unavailable')
    const onLoadFailure = vi.fn()
    const window = createWindow({
      loadURL: vi.fn(async () => undefined),
      loadFile: vi.fn(async () => { throw loadFailure }),
    })

    await expect(loadMainWindowDocument({
      window,
      target: { kind: 'file', value: 'D:\\app\\dist\\index.html' },
      fallbackUrl: 'data:text/html,fallback',
      onLoadFailure,
    })).resolves.toEqual({ status: 'fallback_loaded' })

    expect(onLoadFailure).toHaveBeenCalledWith(loadFailure)
    expect(window.loadURL).toHaveBeenCalledWith('data:text/html,fallback')
  })

  it('does not navigate a window that was destroyed after the primary failure', async () => {
    let destroyed = false
    const loadURL = vi.fn(async () => undefined)
    const window = createWindow({
      isDestroyed: () => destroyed,
      loadURL,
      loadFile: vi.fn(async () => {
        destroyed = true
        throw new Error('window closed')
      }),
    })

    await expect(loadMainWindowDocument({
      window,
      target: { kind: 'file', value: 'D:\\app\\dist\\index.html' },
      fallbackUrl: 'data:text/html,fallback',
    })).resolves.toEqual({ status: 'window_destroyed' })

    expect(loadURL).not.toHaveBeenCalled()
  })

  it('still loads the fallback when diagnostics throw', async () => {
    const window = createWindow({
      loadFile: vi.fn(async () => { throw new Error('renderer entry unavailable') }),
    })

    await expect(loadMainWindowDocument({
      window,
      target: { kind: 'file', value: 'D:\\app\\dist\\index.html' },
      fallbackUrl: 'data:text/html,fallback',
      onLoadFailure: () => { throw new Error('logger unavailable') },
    })).resolves.toEqual({ status: 'fallback_loaded' })

    expect(window.loadURL).toHaveBeenCalledWith('data:text/html,fallback')
  })

  it('reports a window closed during fallback navigation as destroyed', async () => {
    let destroyed = false
    const window = createWindow({
      isDestroyed: () => destroyed,
      loadFile: vi.fn(async () => { throw new Error('renderer entry unavailable') }),
      loadURL: vi.fn(async () => {
        destroyed = true
        throw new Error('window closed')
      }),
    })

    await expect(loadMainWindowDocument({
      window,
      target: { kind: 'file', value: 'D:\\app\\dist\\index.html' },
      fallbackUrl: 'data:text/html,fallback',
    })).resolves.toEqual({ status: 'window_destroyed' })
  })

  it('recovers once automatically, waits for a single user decision on recurrence and respects shutdown', async () => {
    let available = true
    let decide!: (retry: boolean) => void
    const input = {
      canRecover: () => available,
      reload: vi.fn(),
      quit: vi.fn(),
      confirmRetry: vi.fn(() => new Promise<boolean>((resolve) => { decide = resolve })),
    }
    const recover = createMainWindowRendererRecovery(input)
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000)
    try {
      await recover('clean-exit')
      expect(input.reload).not.toHaveBeenCalled()
      await recover('oom')
      const pending = recover('crashed')
      await recover('crashed')
      expect(input.reload).toHaveBeenCalledTimes(1)
      expect(input.confirmRetry).toHaveBeenCalledTimes(1)
      decide(true)
      await pending
      expect(input.reload).toHaveBeenCalledTimes(2)
      now.mockReturnValue(71_000)
      await recover('abnormal-exit')
      expect(input.reload).toHaveBeenCalledTimes(3)
      const shutdown = recover('crashed')
      available = false
      decide(true)
      await shutdown
      expect(input.reload).toHaveBeenCalledTimes(3)
      expect(input.quit).not.toHaveBeenCalled()
    } finally {
      now.mockRestore()
    }
  })
})

describe('session image request origin', () => {
  it('supplies the packaged origin only for the pinned top-level document using an issued image', () => {
    const frame = { url: 'file:///workbench/index.html#/agent' }
    const webContents = { id: 8, mainFrame: frame, isDestroyed: () => false }
    const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow
    const onBeforeSendHeaders = vi.fn()
    const session = { webRequest: { onBeforeSendHeaders } } as unknown as Session
    installSessionImageRequestOrigin(session, () => win, { kind: 'packaged-file', url: 'file:///workbench/index.html' }, 'file://')
    const handler = onBeforeSendHeaders.mock.calls[0]![1]
    const owner = new AbortController()
    const { src } = issueSessionImagePreviewUrls({
      owner: owner.signal,
      sessionId: 's',
      messageId: 'm',
      digest: 'a'.repeat(64),
      isCurrent: () => true,
      open: async () => null,
    })
    const details = { url: src, frame, webContentsId: 8, requestHeaders: {} }
    function result(override: Partial<OnBeforeSendHeadersListenerDetails> = {}) {
      const reply = vi.fn()
      handler({ ...details, ...override }, reply)
      return reply.mock.calls[0]![0]
    }
    try {
      expect(result()).toEqual({ requestHeaders: { Origin: 'file://' } })
      expect(result({ webContentsId: 9 })).toEqual({ cancel: true })
      expect(result({ frame: null })).toEqual({ cancel: true })
      expect(result({ requestHeaders: { Origin: 'https://example.invalid' } })).toEqual({ cancel: true })
      frame.url = 'file:///workbench/other.html'
      expect(result()).toEqual({ cancel: true })
      expect(result({ url: 'hbs-media://preview/ordinary-file' })).toEqual({})
    } finally {
      owner.abort()
    }
  })
})
