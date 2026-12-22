// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronHarness = vi.hoisted(() => ({
  userDataPath: '',
  appPath: '',
  getPathError: null as Error | null,
  getAppPathError: null as Error | null,
}))

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock({
  app: {
    getPath: vi.fn((name: string) => {
      if (electronHarness.getPathError) throw electronHarness.getPathError
      if (name !== 'userData') throw new Error(`Unexpected Electron path: ${name}`)
      return electronHarness.userDataPath
    }),
    getAppPath: vi.fn(() => {
      if (electronHarness.getAppPathError) throw electronHarness.getAppPathError
      return electronHarness.appPath
    }),
  },
}).electronMock)

import { createDictationRecordingStore } from '../voice/dictation-recording-store'
import { createLiveVoiceRecordingStore } from '../voice/live-voice-recording-store'
import { createTtsAudioCache } from '../voice/tts-audio-cache'
import { resolveAppStorageBaseDir, resolveAppStorageBaseDirAsync } from './app-storage-paths'
import { openChatStoredFile, retainChatStoredBytes } from './chat-stored-file'
import { resolveDatabasePath } from './database/app-database'
import { HbsHarnessStorage } from './database/hbs-harness-storage'
import { ensureWorkbenchSchema, needsWorkbenchMigration } from './database/workbench-schema'
import { ExpiringLruCache } from './expiring-lru-cache'
import {
  hardenOwnerOnlySecretFile,
  OWNER_ONLY_PERMISSION_PROOF_MAX_ENTRIES,
  ownerOnlySecretStoreTestHooks,
  readOwnerOnlySecretStoreDocument,
  updateOwnerOnlySecretStoreDocument,
} from './owner-only-secret-store'
import * as sqliteWorkers from './sqlite-worker'
import { createStorageManagementService } from './storage-management-service'
import {
  backupWorkbench,
  checkWorkbench,
  restoreWorkbench,
  restoreWorkbenchSnapshot,
} from './workbench-maintenance'

describe('Main app-owned storage root', () => {
  const runDirectories: string[] = []

  function createRunDirectory() {
    const directory = mkdtempSync(path.join(tmpdir(), 'hbs-app-storage-test-'))
    runDirectories.push(directory)
    return directory
  }

  function createSiblingRoots() {
    const runDirectory = createRunDirectory()
    const appPath = path.join(runDirectory, 'workspace')
    const userDataPath = path.join(runDirectory, 'user-data')
    mkdirSync(appPath, { recursive: true })
    mkdirSync(userDataPath, { recursive: true })
    electronHarness.appPath = appPath
    electronHarness.userDataPath = userDataPath
    return { appPath, userDataPath }
  }

  beforeEach(() => {
    electronHarness.getPathError = null
    electronHarness.getAppPathError = null
    electronHarness.appPath = process.cwd()
    electronHarness.userDataPath = createRunDirectory()
  })

  afterEach(() => {
    for (const directory of runDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('keeps development Main state outside the repository workspace and ignores legacy workspace DBs', () => {
    const storageRoot = resolveAppStorageBaseDir()
    expect(storageRoot).toBe(path.resolve(electronHarness.userDataPath))
    expect(storageRoot).not.toBe(path.resolve(process.cwd()))
    const repositoryRelative = path.relative(process.cwd(), storageRoot)
    expect(
      repositoryRelative === ''
      || (!repositoryRelative.startsWith('..') && !path.isAbsolute(repositoryRelative)),
    ).toBe(false)
    expect(resolveDatabasePath()).toBe(path.join(storageRoot, '.config', 'workbench.db'))

    const { appPath, userDataPath } = createSiblingRoots()
    const legacyConfigDirectory = path.join(appPath, '.config')
    mkdirSync(legacyConfigDirectory, { recursive: true })
    const legacyDatabasePath = path.join(legacyConfigDirectory, 'workbench.db')
    writeFileSync(legacyDatabasePath, 'legacy-database-authority', 'utf8')
    expect(resolveDatabasePath()).toBe(path.join(userDataPath, '.config', 'workbench.db'))
    expect(readFileSync(legacyDatabasePath, 'utf8')).toBe('legacy-database-authority')
  })

  it('rejects overlapping roots, initializes missing userData, and resolves file-based app paths', async () => {
    const runDirectory = createRunDirectory()
    electronHarness.appPath = path.join(runDirectory, 'workspace')
    electronHarness.userDataPath = path.join(electronHarness.appPath, '.config')
    mkdirSync(electronHarness.appPath, { recursive: true })
    expect(() => resolveAppStorageBaseDir()).toThrow(
      'Refusing to overlap HongBaoShu app storage with the application code tree.',
    )

    electronHarness.userDataPath = path.join(runDirectory, 'owned', 'user-data')
    expect(resolveAppStorageBaseDir()).toBe(electronHarness.userDataPath)

    const { appPath, userDataPath } = createSiblingRoots()
    electronHarness.appPath = path.join(appPath, 'app.js')
    writeFileSync(electronHarness.appPath, 'application-file-fixture', 'utf8')
    expect(resolveAppStorageBaseDir()).toBe(userDataPath)
    await expect(resolveAppStorageBaseDirAsync()).resolves.toBe(userDataPath)

    electronHarness.userDataPath = path.join(appPath, 'profile')
    await expect(resolveAppStorageBaseDirAsync()).rejects.toThrow('overlap')
    expect(() => resolveAppStorageBaseDir()).toThrow(
      'Refusing to overlap HongBaoShu app storage with the application code tree.',
    )
  })

  it('rechecks canonical non-link application and userData paths', async () => {
    const { appPath, userDataPath } = createSiblingRoots()
    expect(resolveAppStorageBaseDir()).toBe(userDataPath)
    const movedPath = `${appPath}-moved`
    renameSync(appPath, movedPath)
    try {
      symlinkSync(movedPath, appPath, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return
      throw error
    }

    expect(() => resolveAppStorageBaseDir()).toThrow('application path must be canonical and non-link')
    await expect(resolveAppStorageBaseDirAsync()).rejects.toThrow('application path must be canonical and non-link')

    const runDirectory = createRunDirectory()
    electronHarness.appPath = path.join(runDirectory, 'workspace')
    const targetPath = path.join(electronHarness.appPath, 'redirected-user-data')
    electronHarness.userDataPath = path.join(runDirectory, 'user-data-alias')
    mkdirSync(targetPath, { recursive: true })
    try {
      symlinkSync(targetPath, electronHarness.userDataPath, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return
      throw error
    }

    expect(() => resolveAppStorageBaseDir()).toThrow('userData directory must be a canonical non-link directory')
    await expect(resolveAppStorageBaseDirAsync()).rejects.toThrow('userData directory must be a canonical non-link directory')
  })

  it('fails closed when Electron cannot provide trusted absolute paths', () => {
    electronHarness.userDataPath = 'relative-user-data'
    expect(() => resolveAppStorageBaseDir()).toThrow('is not an absolute Host path')

    electronHarness.userDataPath = path.parse(process.cwd()).root
    expect(() => resolveAppStorageBaseDir()).toThrow('Refusing to use filesystem root')

    electronHarness.getPathError = new Error('unavailable')
    expect(() => resolveAppStorageBaseDir()).toThrow('app-owned storage paths are unavailable')
  })
})

describe('owner-only permission proof cache lifecycle and ExpiringLruCache', () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts')
  let testRoot: string
  const hardener = vi.fn()

  beforeEach(() => {
    mkdirSync(artifactRoot, { recursive: true })
    testRoot = mkdtempSync(path.join(artifactRoot, 'owner-secret-proof-'))
    hardener.mockReset()
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(hardener)
  })

  afterEach(async () => {
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(undefined)
    ownerOnlySecretStoreTestHooks.setSecretStorePath()
    vi.useRealTimers()
    if (path.dirname(path.resolve(testRoot)) !== artifactRoot) throw new Error('Invalid fixture cleanup path')
    await rm(testRoot, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 })
  })

  it('expires dead keys and enforces fixed LRU capacity with recency refresh', () => {
    let now = 10
    const cache = new ExpiringLruCache<number>({ maxEntries: 2, now: () => now })
    cache.set('old', 1, 5)
    now = 15
    expect(cache.get('old')).toBeUndefined()
    cache.set('left', 1, 100)
    cache.set('right', 2, 100)
    expect(cache.get('left')).toBe(1)
    cache.set('new', 3, 100)
    expect(cache.get('right')).toBeUndefined()
    expect(cache.get('left')).toBe(1)
    expect(cache.get('new')).toBe(3)
  })

  it.runIf(process.platform === 'linux')('preserves owner-read-only permissions and rechecks changed POSIX permissions', () => {
    const file = path.join(testRoot, 'readonly.json')
    writeFileSync(file, '{}', { mode: 0o400 })
    hardenOwnerOnlySecretFile(file)
    expect(statSync(file).mode & 0o777).toBe(0o400)
    chmodSync(file, 0o644)
    hardenOwnerOnlySecretFile(file)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it.runIf(process.platform === 'win32')('bounds 300+ path proofs and revalidates an evicted owner', () => {
    const paths = Array.from(
      { length: OWNER_ONLY_PERMISSION_PROOF_MAX_ENTRIES + 64 },
      (_, index) => path.join(testRoot, `secret-${index}.json`),
    )
    paths.forEach((filePath) => {
      writeFileSync(filePath, '{}')
      hardenOwnerOnlySecretFile(filePath)
    })

    expect(ownerOnlySecretStoreTestHooks.permissionProofCount()).toBe(OWNER_ONLY_PERMISSION_PROOF_MAX_ENTRIES)
    expect(hardener).toHaveBeenCalledTimes(paths.length)
    hardenOwnerOnlySecretFile(paths.at(-1)!)
    expect(hardener).toHaveBeenCalledTimes(paths.length)
    hardenOwnerOnlySecretFile(paths[0]!)
    expect(hardener).toHaveBeenCalledTimes(paths.length + 1)
  })

  it.runIf(process.platform === 'win32')('installs a protected DACL containing only the current user', () => {
    const file = path.join(testRoot, 'test secret.json')
    ownerOnlySecretStoreTestHooks.setSecretStorePath(file)
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener()
    updateOwnerOnlySecretStoreDocument(() => ({ providers: {} }))
    const system32 = path.join(process.env.SystemRoot!, 'System32')
    const sid = execFileSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).match(/S-1-[\d-]+/u)?.[0]
    expect(sid).toBeDefined()
    const aclTool = path.join(system32, 'cacls.exe')
    const readAcl = () => {
      const acl = execFileSync(aclTool, [file, '/S'], { encoding: 'utf8' })
      if (!acl.includes(';;;LA)')) return acl
      const localAdmin = execFileSync(path.join(system32, 'WindowsPowerShell/v1.0/powershell.exe'), [
        '-NoProfile', '-NonInteractive', '-Command', "[Security.Principal.SecurityIdentifier]::new('LA').Value",
      ], { encoding: 'utf8' }).trim()
      return acl.replace(';;;LA)', `;;;${localAdmin})`)
    }
    const ownerOnly = new RegExp(`"D:P(?:AI)?\\(A;;FA;;;${sid}\\)"`, 'u')
    expect(readAcl()).toMatch(ownerOnly)
    execFileSync(aclTool, [file, '/L', `/S:D:P(A;;FR;;;${sid})`], { input: 'Y\r\n' })
    expect(readAcl()).not.toMatch(ownerOnly)
    hardenOwnerOnlySecretFile(file)
    expect(readAcl()).toMatch(ownerOnly)
  })

  it.runIf(process.platform === 'win32')('reuses the same file proof across idle intervals and detects external writes', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-31T00:00:00.000Z'))
    const filePath = path.join(testRoot, 'expiring-secret.json')
    writeFileSync(filePath, '{}')
    hardenOwnerOnlySecretFile(filePath)
    hardenOwnerOnlySecretFile(filePath)
    expect(hardener).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(11 * 60_000)
    hardenOwnerOnlySecretFile(filePath)
    expect(hardener).toHaveBeenCalledOnce()
    ownerOnlySecretStoreTestHooks.setSecretStorePath(filePath)
    writeFileSync(filePath, '{"entry":{"version":1}}')
    const first = readOwnerOnlySecretStoreDocument()
    const firstEntry = first.entry as { version: number }
    firstEntry.version = 99
    const parse = vi.spyOn(JSON, 'parse')
    try {
      expect(readOwnerOnlySecretStoreDocument().entry).toEqual({ version: 1 })
      expect(parse).not.toHaveBeenCalled()
    } finally { parse.mockRestore() }
    writeFileSync(filePath, '{"entry":{"version":20}}')
    expect(readOwnerOnlySecretStoreDocument().entry).toEqual({ version: 20 })
  })
})

describe('StorageManagementService', () => {
  const createdRoots: string[] = []

  async function createTempRoot(): Promise<string> {
    const dir = path.resolve(process.cwd(), '.tmp', 'test-artifacts', `storage-mgmt-${randomUUID()}`)
    await mkdir(dir, { recursive: true })
    createdRoots.push(dir)
    return dir
  }

  afterEach(async () => {
    while (createdRoots.length > 0) {
      const dir = createdRoots.pop()!
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('counts committed WAL data and multibyte overflow text on a separate SQLite worker', async () => {
    const root = await createTempRoot()
    await mkdir(path.join(root, '.config'))
    const db = new Database(path.join(root, '.config', 'workbench.db'))
    const start = vi.spyOn(sqliteWorkers, 'startSqliteWorker')
    try {
      db.pragma('journal_mode = WAL')
      db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, metadata TEXT);
        CREATE TABLE messages(session_id TEXT, content TEXT, thinking TEXT, segments TEXT, tool_calls TEXT, attachments TEXT, metadata TEXT);
        INSERT INTO sessions VALUES('id','会话','{}')`)
      const content = '中🎉'.repeat(200_000)
      db.prepare('INSERT INTO messages(session_id,content) VALUES(?,?)').run('id', content)
      db.exec("BEGIN IMMEDIATE; INSERT INTO sessions VALUES('pending','不可见','{}')")
      const snapshot = await createStorageManagementService({
        resolveAppDataDir: () => root, readRegisteredWorkspacePaths: () => [],
        readManagedWorktreeSummary: () => ({ rootPath: null, worktreePaths: [], snapshotCount: 0 }),
      }).inspect()
      expect(start).toHaveBeenCalledWith(expect.any(String), 'storage-summary-worker', db.name)
      expect(snapshot.issues.filter(issue => issue.scope === 'database')).toEqual([])
      expect(snapshot.categories.find(category => category.id === 'chats')?.items?.find(item => item.id === 'activeChats'))
        .toMatchObject({ itemCount: 1, bytes: Buffer.byteLength('会话{}' + content) })
    } finally { start.mockRestore(); db.close() }
  })

  it('counts retained history and shared text once and reports lossless compression savings separately', async () => {
    const root = await createTempRoot()
    await mkdir(path.join(root, '.config'))
    const db = new Database(path.join(root, '.config', 'workbench.db'))
    try {
      db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, metadata TEXT);
        INSERT INTO sessions VALUES ('a','a',NULL),('b','b',NULL);
        CREATE TABLE session_history_rollouts(rollout_id TEXT,session_id TEXT);
        INSERT INTO session_history_rollouts VALUES ('r','a');
        CREATE TABLE session_history_entries(rollout_id TEXT,payload_json TEXT);
        INSERT INTO session_history_entries VALUES ('r','历史');
        CREATE TABLE session_history_rewinds(session_id TEXT,auxiliary_json TEXT);
        INSERT INTO session_history_rewinds VALUES ('b','{}');
        CREATE TABLE session_text_blobs(digest TEXT,raw_byte_length INTEGER,bytes BLOB);
        INSERT INTO session_text_blobs VALUES ('t',1500,zeroblob(100));
        CREATE TABLE message_text_refs(owner TEXT,digest TEXT);
        INSERT INTO message_text_refs VALUES ('a','t'),('b','t');
        CREATE TABLE history_text_refs(owner TEXT,digest TEXT);
        INSERT INTO history_text_refs VALUES ('r','t');`)
      const snapshot = await createStorageManagementService({
        resolveAppDataDir: () => root, readRegisteredWorkspacePaths: () => [],
        readManagedWorktreeSummary: () => ({ rootPath: null, worktreePaths: [], snapshotCount: 0 }),
      }).inspect()
      expect(snapshot.sessionStorage).toEqual({
        historyBytes: 6, rewindBytes: 2, imageBytes: 0, textBytes: 100, compressionSavingsBytes: 1400,
      })
      expect(snapshot.categories.find(category => category.id === 'chats')?.items?.find(item => item.id === 'activeChats'))
        .toMatchObject({ itemCount: 2, bytes: 110 })
    } finally { db.close() }
  })

  it('computes non-overlapping storage breakdown across appData, worktrees, and workspace file recovery', async () => {
    const root = await createTempRoot()
    const appDataDir = path.join(root, 'app-data')
    const workspaceA = path.join(root, 'workspace-a')
    const worktreesRoot = path.join(root, 'worktrees')
    const managedWorktree1 = path.join(worktreesRoot, 'wt-feature-1')

    for (const dir of [
      path.join(appDataDir, '.config'),
      path.join(appDataDir, 'chat-original-files'),
      path.join(appDataDir, '.cache', 'voice-tts'),
      path.join(appDataDir, '.cache', 'voice-call-recordings', `s-${'a'.repeat(64)}`),
      path.join(appDataDir, '.cache', 'dictation-recordings'),
      path.join(appDataDir, 'worktree-snapshots', 'snap-1'),
      path.join(appDataDir, 'extensions', 'ext-1'),
      path.join(appDataDir, 'authoring', 'plugins', 'my-theme', 'src'),
      path.join(appDataDir, 'browser', 'extensions'),
      path.join(appDataDir, 'ui-bundles', 'b'.repeat(64)),
      path.join(appDataDir, 'ui-state', 'rollouts'),
      path.join(appDataDir, 'session-ui-drafts', 's'.repeat(64), 'widget'),
      path.join(appDataDir, 'instruction-prediction'),
      path.join(workspaceA, '.hongbaoshu', 'file-recovery', 'items'),
      path.join(workspaceA, 'src'),
      path.join(managedWorktree1, '.hongbaoshu', 'file-recovery', 'items'),
    ]) {
      await mkdir(dir, { recursive: true })
    }

    await writeFile(path.join(appDataDir, '.config', 'workbench.db'), Buffer.alloc(1000, 1))
    await writeFile(path.join(appDataDir, '.config', 'workbench.db-wal'), Buffer.alloc(200, 2))
    await writeFile(path.join(appDataDir, 'chat-original-files', 'att1.png'), Buffer.alloc(300, 3))
    await writeFile(path.join(appDataDir, '.cache', 'voice-tts', `${'b'.repeat(64)}.bin`), Buffer.alloc(400, 4))
    await writeFile(path.join(appDataDir, '.cache', 'voice-call-recordings', `s-${'a'.repeat(64)}`, `c-${'c'.repeat(64)}.audio.bin`), Buffer.alloc(250, 5))
    await writeFile(path.join(appDataDir, '.cache', 'dictation-recordings', `d-${'d'.repeat(32)}.audio.bin`), Buffer.alloc(150, 6))
    await writeFile(path.join(appDataDir, 'worktree-snapshots', 'snap-1', 'head.pack'), Buffer.alloc(350, 7))
    await writeFile(path.join(appDataDir, 'extensions', 'ext-1', 'bundle.js'), Buffer.alloc(500, 8))
    await writeFile(path.join(appDataDir, 'authoring', 'plugins', 'my-theme', 'src', 'plugin.json'), Buffer.alloc(220, 14))
    await writeFile(path.join(appDataDir, 'browser', 'extensions', 'state.json'), Buffer.alloc(180, 15))
    await writeFile(path.join(appDataDir, 'ui-bundles', 'b'.repeat(64), 'index.html'), Buffer.alloc(160, 16))
    await writeFile(path.join(appDataDir, 'ui-state', 'rollouts', 'r1.json'), Buffer.alloc(90, 17))
    await writeFile(path.join(appDataDir, 'session-ui-drafts', 's'.repeat(64), 'widget', 'index.html'), Buffer.alloc(50, 18))
    await writeFile(path.join(appDataDir, 'instruction-prediction', 'profile.json'), Buffer.alloc(120, 9))
    await writeFile(path.join(workspaceA, 'src', 'index.ts'), Buffer.alloc(9999, 10))
    await writeFile(path.join(workspaceA, '.hongbaoshu', 'file-recovery', 'items', 'r1.bin'), Buffer.alloc(450, 11))
    await writeFile(path.join(managedWorktree1, 'README.md'), Buffer.alloc(500, 12))
    await writeFile(path.join(managedWorktree1, '.hongbaoshu', 'file-recovery', 'items', 'wt-rec.bin'), Buffer.alloc(100, 13))

    const openPath = vi.fn(async () => '')
    const service = createStorageManagementService({
      resolveAppDataDir: () => appDataDir,
      readRegisteredWorkspacePaths: () => [workspaceA, managedWorktree1],
      readManagedWorktreeSummary: () => ({ rootPath: worktreesRoot, worktreePaths: [managedWorktree1], snapshotCount: 1 }),
      readDatabaseSummary: () => ({
        activeSessionCount: 4, subagentSessionCount: 2, archivedSessionCount: 1, trashedSessionCount: 1,
        activePayloadBytes: 400, subagentPayloadBytes: 200, archivedPayloadBytes: 100, trashedPayloadBytes: 100,
      }),
      openPath,
      now: () => 1700000000000,
    })

    const snapshot = await service.inspect()
    expect(snapshot.appDataBytes).toBe(3970)
    expect(snapshot.totalBytes).toBe(4570)
    const byCategory = Object.fromEntries(snapshot.categories.map((c) => [c.id, c]))
    expect(byCategory.chats?.bytes).toBe(1800)
    expect(byCategory.chats?.items?.find((item) => item.id === 'archivedChats')).toEqual({ id: 'archivedChats', bytes: 200, itemCount: 2 })
    expect(byCategory.chats?.items?.find((item) => item.id === 'generativeUi')?.bytes).toBe(300)
    expect(byCategory.voiceMedia?.bytes).toBe(800)
    expect(byCategory.worktrees?.bytes).toBe(600)
    expect(byCategory).not.toHaveProperty('recoveryTrash')
    expect(byCategory.browserExtensions?.bytes).toBe(900)
    expect(byCategory.browserExtensions?.items).toEqual([
      { id: 'installedExtensions', bytes: 500 },
      { id: 'authoredPluginSources', bytes: 220 },
      { id: 'browserRuntimeData', bytes: 180 },
    ])
    expect(byCategory.other?.bytes).toBe(470)
    expect(snapshot.directories).toEqual([
      { target: 'app_data', path: path.resolve(appDataDir), bytes: 3970, exists: true },
      { target: 'extensions_root', path: path.join(path.resolve(appDataDir), 'extensions'), bytes: 500, exists: true },
      { target: 'authoring_plugins_root', path: path.join(path.resolve(appDataDir), 'authoring', 'plugins'), bytes: 220, exists: true },
      { target: 'worktrees_root', path: path.resolve(worktreesRoot), bytes: 600, exists: true },
    ])
    expect(await service.openDirectory({ target: 'extensions_root' })).toEqual({ ok: true, path: path.join(path.resolve(appDataDir), 'extensions') })
    expect(await service.openDirectory({ target: 'authoring_plugins_root' })).toEqual({ ok: true, path: path.join(path.resolve(appDataDir), 'authoring', 'plugins') })
    expect(snapshot.categories.reduce((sum, item) => sum + item.bytes, 0)).toBe(snapshot.totalBytes)
    expect(snapshot.counts).toEqual({
      activeSessionCount: 4, subagentSessionCount: 2, archivedSessionCount: 2, trashedSessionCount: 1,
      managedWorktreeCount: 1, worktreeSnapshotCount: 1, dictationRecordingCount: 1,
    })
  })

  it('skips symlinks/junctions and clears only owned TTS and voice recording caches while preserving unrecognized files', async () => {
    const root = await createTempRoot()
    const appDataDir = path.join(root, 'app-data')
    const outsideSecretDir = path.join(root, 'outside-secret')
    await mkdir(outsideSecretDir, { recursive: true })
    await writeFile(path.join(outsideSecretDir, 'huge.bin'), Buffer.alloc(50_000, 1))

    const ttsDir = path.join(appDataDir, '.cache', 'voice-tts')
    const liveDir = path.join(appDataDir, '.cache', 'voice-call-recordings')
    const dictDir = path.join(appDataDir, '.cache', 'dictation-recordings')
    await mkdir(ttsDir, { recursive: true })
    await mkdir(liveDir, { recursive: true })
    await mkdir(dictDir, { recursive: true })
    await mkdir(path.join(appDataDir, '.config'), { recursive: true })
    try {
      await symlink(outsideSecretDir, path.join(appDataDir, 'linked-outside'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch { /* ignore when OS disallows symlinks/junctions */ }

    const ttsCache = createTtsAudioCache({ resolveCacheDir: () => ttsDir })
    const liveStore = createLiveVoiceRecordingStore({ resolveBaseDir: () => liveDir, resolveDefaultMode: () => 'persistent' })
    const dictStore = createDictationRecordingStore({ resolveBaseDir: () => dictDir, isBufferEnabled: () => true })
    await ttsCache.write('persistent', { provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'alloy', text: '你好世界' }, {
      bytes: Buffer.alloc(512, 7), mimeType: 'audio/mpeg', provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'alloy',
    })
    await writeFile(path.join(ttsDir, 'keep-me.txt'), 'do not delete', 'utf8')
    await writeFile(path.join(appDataDir, '.config', 'auth.json'), '{"token":"secret"}', 'utf8')
    await liveStore.save({ sessionId: 'sess-1', callId: 'call-1', mimeType: 'audio/webm', audioBase64: Buffer.alloc(320, 8).toString('base64'), durationMs: 1500 })
    await dictStore.save({ id: 'dict-1', mimeType: 'audio/wav', audioBase64: Buffer.alloc(240, 9).toString('base64'), durationMs: 900, status: 'transcribed', transcript: '测试听写' })

    const openPath = vi.fn(async () => '')
    const service = createStorageManagementService({
      resolveAppDataDir: () => appDataDir,
      readRegisteredWorkspacePaths: () => [],
      readManagedWorktreeSummary: () => ({ rootPath: null, worktreePaths: [], snapshotCount: 0 }),
      readDatabaseSummary: () => null,
      ttsAudioCache: ttsCache, liveVoiceRecordingStore: liveStore, dictationRecordingStore: dictStore, openPath,
    })

    expect((await service.inspect()).totalBytes).toBeLessThan(10_000)
    const clearTts = await service.clearCache({ target: 'tts_cache' })
    expect(clearTts.ok).toBe(true)
    expect(clearTts.deletedFiles).toBe(2)
    expect(clearTts.freedBytes).toBeGreaterThan(512)
    expect(await ttsCache.read('persistent', { provider: 'openai', model: 'gpt-4o-mini-tts', voice: 'alloy', text: '你好世界' })).toBeNull()

    const clearRec = await service.clearCache({ target: 'voice_recordings' })
    expect(clearRec.ok).toBe(true)
    expect(clearRec.deletedFiles).toBeGreaterThanOrEqual(4)
    expect((await dictStore.list()).items).toHaveLength(0)
    expect((await liveStore.load({ sessionId: 'sess-1', callId: 'call-1' })).found).toBe(false)
    expect(clearRec.snapshot!.categories.find((c) => c.id === 'voiceMedia')?.bytes).toBe(Buffer.byteLength('do not delete', 'utf8'))
    expect((await service.clearCache({ target: 'delete_everything' })).ok).toBe(false)
    expect((await service.openDirectory({ target: 'app_data' })).ok).toBe(true)
    expect(openPath).toHaveBeenCalledWith(path.resolve(appDataDir))
    expect((await service.openDirectory({ target: 'C:\\Windows\\System32' })).ok).toBe(false)
    expect(openPath).toHaveBeenCalledTimes(1)
  })

  it('isolates per-source failures into issues without failing the overall storage snapshot', async () => {
    const root = await createTempRoot()
    const appDataDir = path.join(root, 'app-data')
    await mkdir(path.join(appDataDir, '.config'), { recursive: true })
    await writeFile(path.join(appDataDir, '.config', 'settings.json'), Buffer.alloc(256, 3))

    const snapshot = await createStorageManagementService({
      resolveAppDataDir: () => appDataDir,
      readRegisteredWorkspacePaths: () => [],
      readManagedWorktreeSummary: () => { throw new Error('worktree_state_unreadable') },
      readDatabaseSummary: () => { throw new Error('sqlite_busy') },
    }).inspect()
    expect(snapshot.appDataBytes).toBe(256)
    expect(snapshot.totalBytes).toBe(256)
    expect(snapshot.issues.map((issue) => issue.scope)).toEqual(['worktrees', 'database'])
  })
})

describe('offline workbench maintenance', () => {
  let root: string
  let source: string
  let backup: string
  let restored: string
  const filename = (directory: string) => path.join(directory, '.config/workbench.db')
  function modify(sql: string) {
    const db = new Database(filename(source))
    try { db.exec(sql) } finally { db.close() }
  }

  beforeEach(() => {
    electronHarness.getPathError = null
    electronHarness.getAppPathError = null
    electronHarness.appPath = realpathSync.native(process.cwd())
    root = realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'hbs-maintenance-')))
    source = path.join(root, 'profile')
    electronHarness.userDataPath = source
    backup = path.join(root, 'backup')
    restored = path.join(root, 'restored')
    fs.mkdirSync(path.dirname(filename(source)), { recursive: true })
    modify(fs.readFileSync(path.join(__dirname, 'database/test-support/session-ledger-v0.sql'), 'utf8'))
  })
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  it('restores a portable archive, including verified attachments, without copying credentials', async () => {
    fs.writeFileSync(path.join(source, '.config/auth.json'), 'not for export')
    fs.mkdirSync(path.join(source, 'ui-bundles/example'), { recursive: true })
    fs.writeFileSync(path.join(source, 'ui-bundles/example/index.html'), 'example')
    const bytes = Buffer.from('portable document')
    const file = await retainChatStoredBytes(bytes, new AbortController().signal)
    const report = await backupWorkbench(source, backup)
    expect(report).toEqual({ sessions: 1, violations: 0, issues: [] })
    expect(fs.readdirSync(path.join(backup, '.config'))).toEqual(['workbench.db'])
    expect(await restoreWorkbench(backup, restored)).toEqual(report)
    expect(checkWorkbench(source)).toEqual(report)
    expect(checkWorkbench(backup)).toEqual(report)
    expect(fs.readFileSync(path.join(restored, 'ui-bundles/example/index.html'), 'utf8')).toBe('example')
    electronHarness.userDataPath = restored
    const reopened = await openChatStoredFile(file)
    try {
      expect(await reopened.handle.readFile()).toEqual(bytes)
      await reopened.verify()
    } finally { await reopened.handle.close() }
    await expect(restoreWorkbench(backup, source)).rejects.toThrow('destination_exists')
    await expect(backupWorkbench(source, path.join(source, 'ui-bundles', 'backup'))).rejects.toThrow('inside_source')
  })

  it('checks session recording references and original digests through backup and restore', async () => {
    const file = await retainChatStoredBytes(Buffer.from('test recording'), new AbortController().signal, 'video')
    const db = new Database(filename(source))
    try {
      ensureWorkbenchSchema(db)
      db.prepare('INSERT INTO session_recordings(session_id, attachment_id, stored_file) VALUES (?, ?, ?)')
        .run('release-fixture', 'recording-' + 'a'.repeat(32), JSON.stringify(file))
    } finally { db.close() }
    expect((await backupWorkbench(source, backup)).issues).toEqual([])
    expect((await restoreWorkbench(backup, restored)).issues).toEqual([])
    const original = path.join(restored, 'chat-original-files', file.id)
    fs.writeFileSync(original, Buffer.alloc(file.byteLength))
    expect(checkWorkbench(restored).issues).toEqual([{ sessionId: 'release-fixture', issue: 'session_recording_invalid' }])
    expect(checkWorkbench(source).issues).toEqual([])
  })

  it('retains broken originals without granting them a fresh identity or losing healthy attachments', async () => {
    const signal = new AbortController().signal
    const bad = await retainChatStoredBytes(Buffer.from('bad'), signal)
    const good = await retainChatStoredBytes(Buffer.from('good'), signal)
    fs.writeFileSync(path.join(source, 'chat-original-files', bad.id), 'new')
    expect((await backupWorkbench(source, backup)).unavailableAttachments).toBe(1)
    expect((await restoreWorkbench(backup, restored)).unavailableAttachments).toBe(1)
    electronHarness.userDataPath = restored
    await expect(openChatStoredFile(bad)).rejects.toThrow('chat_attachment_original_unavailable')
    const reopened = await openChatStoredFile(good)
    try { expect(await reopened.handle.readFile('utf8')).toBe('good') }
    finally { await reopened.handle.close() }
  })

  it('restores the standalone pre-migration SQLite snapshot without modifying the source', async () => {
    expect(await restoreWorkbenchSnapshot(filename(source), restored)).toEqual({ sessions: 1, violations: 0, issues: [] })
    for (const directory of [source, restored]) {
      const db = new Database(filename(directory), { readonly: true })
      try { expect(needsWorkbenchMigration(db)).toBe(directory === source) } finally { db.close() }
    }
  })

  it('rebuilds one projection from retained history on a new copy, leaving both inputs untouched', async () => {
    modify("PRAGMA foreign_keys=OFF; DELETE FROM messages WHERE id='u1'")
    const report = await backupWorkbench(source, backup)
    expect(report.issues).toEqual([{ sessionId: 'release-fixture', issue: 'foreign_key_check:hbs_harness_core_turns' }])
    expect(await restoreWorkbench(backup, restored, 'release-fixture')).toEqual({ sessions: 1, violations: 0, issues: [] })
    expect(checkWorkbench(source)).toEqual(report)
    expect(checkWorkbench(backup)).toEqual(report)
    const database = new Database(filename(restored))
    try {
      const storage = new HbsHarnessStorage({ resolveDatabase: () => database })
      const session = await storage.load('release-fixture')
      expect(session?.messages[0]).toMatchObject({ id: 'u1', content: [{ text: 'archived' }] })
      expect(session?.messages[4]?.toolResult?.status).toBe('completed')
      expect(session?.contextCheckpoints[0]?.id).toBe('cp')
    } finally { database.close() }
  })

  it('reports and repairs a missing activity key only on a new copy', async () => {
    const activitySource = path.join(root, 'activity-source')
    await restoreWorkbenchSnapshot(filename(source), activitySource)
    source = activitySource
    modify("DELETE FROM session_activity WHERE session_id='release-fixture'")
    const activityReport = await backupWorkbench(source, backup)
    expect(activityReport.issues).toEqual([{ sessionId: 'release-fixture', issue: 'session_activity_invalid' }])
    expect((await restoreWorkbench(backup, restored, 'release-fixture')).issues).toEqual([])
    expect(checkWorkbench(source)).toEqual(activityReport)
  })

  it('retains damaged history if the immutable source cannot repair the requested session', async () => {
    modify("UPDATE session_history_entries SET payload_json='invalid' WHERE message_id='u1'")
    expect((await backupWorkbench(source, backup)).issues).toEqual([{ sessionId: 'release-fixture', issue: 'session_history_invalid' }])
    await expect(restoreWorkbench(backup, restored, 'release-fixture')).rejects.toThrow()
    expect(fs.existsSync(restored)).toBe(false)
    expect(fs.existsSync(filename(backup))).toBe(true)
  })

  it.each(['.config/workbench.db', 'ui-state/sample'])('rejects a changed archive file %s before publishing', async relative => {
    fs.mkdirSync(path.join(source, 'ui-state'))
    fs.writeFileSync(path.join(source, 'ui-state/sample'), 'original')
    await backupWorkbench(source, backup)
    fs.appendFileSync(path.join(backup, relative), 'changed')
    await expect(restoreWorkbench(backup, restored)).rejects.toThrow('checksum_mismatch')
    expect(fs.existsSync(restored)).toBe(false)
  })

  it('rejects links and never follows an asset directory out of the profile', async () => {
    fs.symlinkSync(path.join(source, '.config'), path.join(source, 'ui-state'), 'junction')
    await expect(backupWorkbench(source, backup)).rejects.toThrow()
    expect(fs.existsSync(backup)).toBe(false)
    expect(fs.existsSync(filename(source))).toBe(true)
  })
})
