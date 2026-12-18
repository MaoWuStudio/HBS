// SPDX-License-Identifier: MPL-2.0
import { existsSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { shell } from 'electron'
import {
  parseStorageClearCacheRequest,
  parseStorageOpenDirectoryRequest,
  type StorageCategoryDto,
  type StorageClearCacheResultDto,
  type StorageDirectoryTarget,
  type StorageDirectoryUsageDto,
  type StorageOpenDirectoryResultDto,
  type StorageScanIssueDto,
  type StorageUsageSnapshotDto,
} from '@shared/contracts/storageManagement'
import { loadConfig } from '../config/config-store'
import {
  getDefaultDictationRecordingStore,
  type DictationRecordingStore,
} from '../voice/dictation-recording-store'
import {
  getDefaultLiveVoiceRecordingStore,
  type LiveVoiceRecordingStore,
} from '../voice/live-voice-recording-store'
import {
  getDefaultTtsAudioCache,
  type TtsAudioCache,
} from '../voice/tts-audio-cache'
import { resolveLocalSpacePaths } from '../workspace/local-space/local-space'
import { WorktreeStateStore } from '../workspace/registry/worktree-state-store'
import { resolveAppStorageBaseDir } from './app-storage-paths'
import { startSqliteWorker } from './sqlite-worker'

export interface ChatDatabaseStorageSummary {
  readonly sessionStorage?: StorageUsageSnapshotDto['sessionStorage']
  readonly activeSessionCount: number
  readonly subagentSessionCount: number
  readonly archivedSessionCount: number
  readonly trashedSessionCount: number
  readonly activePayloadBytes: number
  readonly subagentPayloadBytes: number
  readonly archivedPayloadBytes: number
  readonly trashedPayloadBytes: number
}

export interface ManagedWorktreeSummary {
  readonly rootPath: string | null
  readonly worktreePaths: readonly string[]
  readonly snapshotCount: number
}

export interface StorageManagementServiceOptions {
  readonly resolveAppDataDir?: (() => string) | undefined
  readonly readRegisteredWorkspacePaths?: (() => readonly string[]) | undefined
  readonly readManagedWorktreeSummary?: ((appDataDir: string) => ManagedWorktreeSummary) | undefined
  readonly readDatabaseSummary?: ((dbFilePath: string) => ChatDatabaseStorageSummary | null | Promise<ChatDatabaseStorageSummary | null>) | undefined
  readonly ttsAudioCache?: Pick<TtsAudioCache, 'clear' | 'resolveDirectory'> | undefined
  readonly liveVoiceRecordingStore?: Pick<LiveVoiceRecordingStore, 'clearAll' | 'resolveDirectory'> | undefined
  readonly dictationRecordingStore?: Pick<DictationRecordingStore, 'clearAll' | 'resolveDirectory'> | undefined
  readonly openPath?: ((absolutePath: string) => Promise<string>) | undefined
  readonly now?: (() => number) | undefined
}

function normalizePathKey(value: string): string {
  const resolved = path.resolve(value).replace(/[\\/]+$/g, '')
  return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved
}

function isSameOrChildPath(parentPath: string, candidatePath: string): boolean {
  const normParent = normalizePathKey(parentPath)
  const normCandidate = normalizePathKey(candidatePath)
  if (normParent === normCandidate) return true
  const relative = path.relative(normParent, normCandidate)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function formatFsError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message
  }
  return String(error)
}

function isTransientMissingError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

async function readDefaultDatabaseSummary(dbFilePath: string): Promise<ChatDatabaseStorageSummary | null> {
  if (!existsSync(dbFilePath)) return null
  const worker = startSqliteWorker(__dirname, 'storage-summary-worker', dbFilePath)
  return new Promise((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('messageerror', reject)
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error(`storage_summary_worker_exited: ${code}`)))
  })
}

function readDefaultWorkspacePaths(): readonly string[] {
  const workspaces = loadConfig().workspaces ?? []
  return workspaces
    .map((entry) => (typeof entry?.path === 'string' ? entry.path.trim() : ''))
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry))
}

function readDefaultManagedWorktreeSummary(appDataDir: string): ManagedWorktreeSummary {
  const store = new WorktreeStateStore(path.join(appDataDir, 'worktree-management.json'))
  const { state } = store.observe()
  let defaultRoot: string | null = null
  try {
    defaultRoot = path.join(
      resolveLocalSpacePaths({ config: loadConfig().localSpace }).workspacesPath,
      '.hongbaoshu-worktrees',
    )
  } catch {
    defaultRoot = null
  }
  const rootPath = state.preferences.rootPath ?? defaultRoot
  const worktreePaths = state.worktrees
    .filter((wt) => normalizePathKey(wt.path) !== normalizePathKey(wt.basePath))
    .map((wt) => path.resolve(wt.path))
  return {
    rootPath,
    worktreePaths,
    snapshotCount: state.snapshots.filter((snap) => snap.state === 'ready').length,
  }
}

async function scanDirectoryTree(
  rootPath: string,
  scope: string,
  issues: StorageScanIssueDto[],
  onFile: (absolutePath: string, size: number) => void,
): Promise<{ readonly exists: boolean; readonly totalBytes: number }> {
  let rootStat
  try {
    rootStat = await lstat(rootPath)
  } catch (error) {
    if (!isTransientMissingError(error)) {
      issues.push({ scope, path: rootPath, message: formatFsError(error) })
    }
    return { exists: false, totalBytes: 0 }
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { exists: false, totalBytes: 0 }
  }

  let totalBytes = 0
  const stack: string[] = [rootPath]

  while (stack.length > 0) {
    const currentDir = stack.pop()!
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch (error) {
      if (!isTransientMissingError(error)) {
        issues.push({ scope, path: currentDir, message: formatFsError(error) })
      }
      continue
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue
      }
      const childPath = path.join(currentDir, entry.name)
      let childStat
      try {
        childStat = await lstat(childPath)
      } catch (error) {
        if (!isTransientMissingError(error)) {
          issues.push({ scope, path: childPath, message: formatFsError(error) })
        }
        continue
      }
      if (childStat.isSymbolicLink()) {
        continue
      }
      if (childStat.isDirectory()) {
        stack.push(childPath)
      } else if (childStat.isFile()) {
        const size = Math.max(0, childStat.size)
        totalBytes += size
        onFile(childPath, size)
      }
    }
  }

  return { exists: true, totalBytes }
}

function allocateProportionalShares(
  totalPoolBytes: number,
  rawWeights: readonly number[],
): readonly number[] {
  const rawSum = rawWeights.reduce((sum, val) => sum + Math.max(0, val), 0)
  if (totalPoolBytes <= 0 || rawSum <= 0) {
    return rawWeights.map(() => 0)
  }
  if (rawSum <= totalPoolBytes) {
    return rawWeights.map((val) => Math.max(0, Math.trunc(val)))
  }
  const scale = totalPoolBytes / rawSum
  const floored = rawWeights.map((val) => Math.floor(Math.max(0, val) * scale))
  let remainder = totalPoolBytes - floored.reduce((sum, val) => sum + val, 0)
  const order = rawWeights
    .map((val, idx) => ({ idx, frac: Math.max(0, val) * scale - floored[idx]! }))
    .sort((a, b) => b.frac - a.frac)
  for (const item of order) {
    if (remainder <= 0) break
    floored[item.idx] = (floored[item.idx] ?? 0) + 1
    remainder -= 1
  }
  return floored
}

export class StorageManagementService {
  private readonly resolveAppDataDir: () => string
  private readonly readRegisteredWorkspacePaths: () => readonly string[]
  private readonly readManagedWorktreeSummary: (appDataDir: string) => ManagedWorktreeSummary
  private readonly readDatabaseSummary: NonNullable<StorageManagementServiceOptions['readDatabaseSummary']>
  private readonly ttsAudioCache: Pick<TtsAudioCache, 'clear' | 'resolveDirectory'>
  private readonly liveVoiceRecordingStore: Pick<LiveVoiceRecordingStore, 'clearAll' | 'resolveDirectory'>
  private readonly dictationRecordingStore: Pick<DictationRecordingStore, 'clearAll' | 'resolveDirectory'>
  private readonly openPath: (absolutePath: string) => Promise<string>
  private readonly now: () => number

  constructor(options: StorageManagementServiceOptions = {}) {
    this.resolveAppDataDir = options.resolveAppDataDir ?? resolveAppStorageBaseDir
    this.readRegisteredWorkspacePaths = options.readRegisteredWorkspacePaths ?? readDefaultWorkspacePaths
    this.readManagedWorktreeSummary = options.readManagedWorktreeSummary ?? readDefaultManagedWorktreeSummary
    this.readDatabaseSummary = options.readDatabaseSummary ?? readDefaultDatabaseSummary
    this.ttsAudioCache = options.ttsAudioCache ?? getDefaultTtsAudioCache()
    this.liveVoiceRecordingStore = options.liveVoiceRecordingStore ?? getDefaultLiveVoiceRecordingStore()
    this.dictationRecordingStore = options.dictationRecordingStore ?? getDefaultDictationRecordingStore()
    this.openPath = options.openPath ?? ((target) => shell.openPath(target))
    this.now = options.now ?? Date.now
  }

  async inspect(): Promise<StorageUsageSnapshotDto> {
    const appDataPath = path.resolve(this.resolveAppDataDir())
    const issues: StorageScanIssueDto[] = []

    let worktreeSummary: ManagedWorktreeSummary = {
      rootPath: null,
      worktreePaths: [],
      snapshotCount: 0,
    }
    try {
      worktreeSummary = this.readManagedWorktreeSummary(appDataPath)
    } catch (error) {
      issues.push({
        scope: 'worktrees',
        path: path.join(appDataPath, 'worktree-management.json'),
        message: formatFsError(error),
      })
    }

    try {
      this.readRegisteredWorkspacePaths()
    } catch (error) {
      issues.push({
        scope: 'workspaces',
        path: appDataPath,
        message: formatFsError(error),
      })
    }

    const sortedWorktreePaths = [...new Set(worktreeSummary.worktreePaths.map((p) => path.resolve(p)))]
      .sort((a, b) => a.length - b.length)
    const dedupedWorktreePaths: string[] = []
    for (const candidate of sortedWorktreePaths) {
      if (dedupedWorktreePaths.some((existing) => isSameOrChildPath(existing, candidate))) {
        continue
      }
      dedupedWorktreePaths.push(candidate)
    }

    const inAppDataWorktrees = dedupedWorktreePaths.filter((p) => isSameOrChildPath(appDataPath, p))
    const externalWorktrees = dedupedWorktreePaths.filter((p) => !isSameOrChildPath(appDataPath, p))

    let dbFileBytes = 0
    let chatAttachmentBytes = 0
    let generativeUiBytes = 0
    let ttsCacheBytes = 0
    let liveVoiceRecordingBytes = 0
    let dictationRecordingBytes = 0
    let dictationClipCount = 0
    let managedWorktreesBytes = 0
    let extensionsFolderBytes = 0
    let installedExtensionsBytes = 0
    let authoredPluginSourcesBytes = 0
    let browserRuntimeDataBytes = 0
    let otherAppDataBytes = 0

    const appDataScan = await scanDirectoryTree(
      appDataPath,
      'app_data',
      issues,
      (filePath, size) => {
        if (inAppDataWorktrees.some((wt) => isSameOrChildPath(wt, filePath))) {
          managedWorktreesBytes += size
          return
        }

        const relPosix = path.relative(appDataPath, filePath).replace(/\\/g, '/').toLowerCase()

        if (
          relPosix === '.config/workbench.db'
          || relPosix === '.config/workbench.db-wal'
          || relPosix === '.config/workbench.db-shm'
        ) {
          dbFileBytes += size
          return
        }
        if (
          relPosix.startsWith('chat-original-files/')
          || relPosix.startsWith('annotation-attachment-drafts/')
        ) {
          chatAttachmentBytes += size
          return
        }
        if (
          relPosix.startsWith('ui-bundles/')
          || relPosix.startsWith('ui-state/')
          || relPosix.startsWith('session-ui-drafts/')
        ) {
          generativeUiBytes += size
          return
        }
        if (relPosix.startsWith('.cache/voice-tts/')) {
          ttsCacheBytes += size
          return
        }
        if (relPosix.startsWith('.cache/voice-call-recordings/')) {
          liveVoiceRecordingBytes += size
          return
        }
        if (relPosix.startsWith('.cache/dictation-recordings/')) {
          dictationRecordingBytes += size
          if (/^d-[a-f0-9]{32}\.audio\.bin$/iu.test(path.basename(filePath))) {
            dictationClipCount += 1
          }
          return
        }
        if (relPosix.startsWith('extensions/')) {
          extensionsFolderBytes += size
          installedExtensionsBytes += size
          return
        }
        if (relPosix.startsWith('package-preparation/')) {
          installedExtensionsBytes += size
          return
        }
        if (relPosix.startsWith('authoring/plugins/')) {
          authoredPluginSourcesBytes += size
          return
        }
        if (
          relPosix.startsWith('browser/')
          || relPosix === 'browser-preferences.json'
          || relPosix === '.config/browser-user-data.enc'
          || relPosix === '.config/browser-translations.json'
        ) {
          browserRuntimeDataBytes += size
          return
        }
        otherAppDataBytes += size
      },
    )

    for (const wtPath of externalWorktrees) {
      const result = await scanDirectoryTree(wtPath, 'worktrees', issues, (_filePath, size) => {
        managedWorktreesBytes += size
      })
      void result
    }

    const dbFilePath = path.join(appDataPath, '.config', 'workbench.db')
    let dbSummary: ChatDatabaseStorageSummary | null = null
    try {
      dbSummary = await this.readDatabaseSummary(dbFilePath)
    } catch (error) {
      issues.push({
        scope: 'database',
        path: dbFilePath,
        message: formatFsError(error),
      })
    }

    const [activeDbBytes = 0, subagentDbBytes = 0, archivedDbBytes = 0, trashedDbBytes = 0] = dbSummary
      ? allocateProportionalShares(dbFileBytes, [
          dbSummary.activePayloadBytes,
          dbSummary.subagentPayloadBytes,
          dbSummary.archivedPayloadBytes,
          dbSummary.trashedPayloadBytes,
        ])
      : [0, 0, 0, 0]

    const attributedDbBytes = activeDbBytes + subagentDbBytes + archivedDbBytes + trashedDbBytes
    const sharedDatabaseBytes = Math.max(0, dbFileBytes - attributedDbBytes)
    const totalArchivedDbBytes = archivedDbBytes + trashedDbBytes
    const totalArchivedSessionCount = (dbSummary?.archivedSessionCount ?? 0) + (dbSummary?.trashedSessionCount ?? 0)

    const chatsBytes =
      activeDbBytes + subagentDbBytes + totalArchivedDbBytes + chatAttachmentBytes + generativeUiBytes + sharedDatabaseBytes
    const voiceMediaBytes = ttsCacheBytes + liveVoiceRecordingBytes + dictationRecordingBytes
    const browserExtensionsBytes =
      installedExtensionsBytes + authoredPluginSourcesBytes + browserRuntimeDataBytes

    const categories: readonly StorageCategoryDto[] = [
      {
        id: 'chats',
        bytes: chatsBytes,
        items: [
          {
            id: 'activeChats',
            bytes: activeDbBytes,
            itemCount: dbSummary?.activeSessionCount ?? 0,
          },
          {
            id: 'subagents',
            bytes: subagentDbBytes,
            itemCount: dbSummary?.subagentSessionCount ?? 0,
          },
          {
            id: 'archivedChats',
            bytes: totalArchivedDbBytes,
            itemCount: totalArchivedSessionCount,
          },
          {
            id: 'chatAttachments',
            bytes: chatAttachmentBytes,
          },
          {
            id: 'generativeUi',
            bytes: generativeUiBytes,
          },
          {
            id: 'sharedDatabase',
            bytes: sharedDatabaseBytes,
          },
        ],
      },
      {
        id: 'voiceMedia',
        bytes: voiceMediaBytes,
        items: [
          {
            id: 'ttsCache',
            bytes: ttsCacheBytes,
          },
          {
            id: 'liveVoiceRecordings',
            bytes: liveVoiceRecordingBytes,
          },
          {
            id: 'dictationRecordings',
            bytes: dictationRecordingBytes,
            itemCount: dictationClipCount,
          },
        ],
      },
      {
        id: 'worktrees',
        bytes: managedWorktreesBytes,
      },
      {
        id: 'browserExtensions',
        bytes: browserExtensionsBytes,
        items: [
          {
            id: 'installedExtensions',
            bytes: installedExtensionsBytes,
          },
          {
            id: 'authoredPluginSources',
            bytes: authoredPluginSourcesBytes,
          },
          {
            id: 'browserRuntimeData',
            bytes: browserRuntimeDataBytes,
          },
        ],
      },
      {
        id: 'other',
        bytes: otherAppDataBytes,
      },
    ]

    const totalBytes = categories.reduce((sum, category) => sum + category.bytes, 0)

    const extensionsRootPath = path.join(appDataPath, 'extensions')
    const extensionsRootExists = await this.isRegularDirectory(extensionsRootPath)
    const authoringPluginsRootPath = path.join(appDataPath, 'authoring', 'plugins')
    const authoringPluginsRootExists = await this.isRegularDirectory(authoringPluginsRootPath)

    const directories: StorageDirectoryUsageDto[] = [
      {
        target: 'app_data',
        path: appDataPath,
        bytes: appDataScan.totalBytes,
        exists: appDataScan.exists,
      },
      {
        target: 'extensions_root',
        path: extensionsRootPath,
        bytes: extensionsFolderBytes,
        exists: extensionsRootExists,
      },
    ]

    if (authoringPluginsRootExists || authoredPluginSourcesBytes > 0) {
      directories.push({
        target: 'authoring_plugins_root',
        path: authoringPluginsRootPath,
        bytes: authoredPluginSourcesBytes,
        exists: authoringPluginsRootExists,
      })
    }

    if (worktreeSummary.rootPath) {
      const resolvedWorktreeRoot = path.resolve(worktreeSummary.rootPath)
      let worktreeRootExists = false
      try {
        const rootStat = await lstat(resolvedWorktreeRoot)
        worktreeRootExists = rootStat.isDirectory() && !rootStat.isSymbolicLink()
      } catch {
        worktreeRootExists = false
      }
      if (worktreeRootExists || dedupedWorktreePaths.length > 0) {
        directories.push({
          target: 'worktrees_root',
          path: resolvedWorktreeRoot,
          bytes: managedWorktreesBytes,
          exists: worktreeRootExists,
        })
      }
    }

    return {
      scannedAt: this.now(),
      totalBytes,
      appDataPath,
      appDataBytes: appDataScan.totalBytes,
      ...(dbSummary?.sessionStorage ? { sessionStorage: dbSummary.sessionStorage } : {}),
      categories,
      directories,
      counts: {
        activeSessionCount: dbSummary?.activeSessionCount ?? 0,
        subagentSessionCount: dbSummary?.subagentSessionCount ?? 0,
        archivedSessionCount: totalArchivedSessionCount,
        trashedSessionCount: dbSummary?.trashedSessionCount ?? 0,
        managedWorktreeCount: dedupedWorktreePaths.length,
        worktreeSnapshotCount: worktreeSummary.snapshotCount,
        dictationRecordingCount: dictationClipCount,
      },
      issues,
    }
  }

  async clearCache(rawInput: unknown): Promise<StorageClearCacheResultDto> {
    const parsed = parseStorageClearCacheRequest(rawInput)
    if (!parsed) {
      return {
        ok: false,
        deletedFiles: 0,
        freedBytes: 0,
        error: 'Invalid storage cache cleanup target.',
      }
    }

    let deletedFiles = 0
    let freedBytes = 0
    try {
      if (parsed.target === 'tts_cache') {
        const res = await this.ttsAudioCache.clear()
        deletedFiles += res.deletedFiles
        freedBytes += res.freedBytes
      } else if (parsed.target === 'dictation_recordings') {
        const res = await this.dictationRecordingStore.clearAll()
        deletedFiles += res.deletedFiles
        freedBytes += res.freedBytes
      } else if (parsed.target === 'live_voice_recordings') {
        const res = await this.liveVoiceRecordingStore.clearAll()
        deletedFiles += res.deletedFiles
        freedBytes += res.freedBytes
      } else if (parsed.target === 'voice_recordings') {
        const [dictRes, liveRes] = await Promise.all([
          this.dictationRecordingStore.clearAll(),
          this.liveVoiceRecordingStore.clearAll(),
        ])
        deletedFiles += dictRes.deletedFiles + liveRes.deletedFiles
        freedBytes += dictRes.freedBytes + liveRes.freedBytes
      }

      const snapshot = await this.inspect()
      return {
        ok: true,
        target: parsed.target,
        deletedFiles,
        freedBytes,
        snapshot,
      }
    } catch (error) {
      return {
        ok: false,
        target: parsed.target,
        deletedFiles,
        freedBytes,
        error: formatFsError(error),
      }
    }
  }

  async openDirectory(rawInput: unknown): Promise<StorageOpenDirectoryResultDto> {
    const parsed = parseStorageOpenDirectoryRequest(rawInput)
    if (!parsed) {
      return {
        ok: false,
        error: 'Invalid storage directory target.',
      }
    }

    let candidatePath: string | null = null
    try {
      const appDataPath = path.resolve(this.resolveAppDataDir())
      candidatePath = await this.resolveOpenableDirectoryPath(appDataPath, parsed.target)
    } catch (error) {
      return {
        ok: false,
        error: formatFsError(error),
      }
    }

    if (!candidatePath) {
      return {
        ok: false,
        error: 'Target storage directory does not exist on this device.',
      }
    }

    try {
      const openError = await this.openPath(candidatePath)
      if (openError) {
        return {
          ok: false,
          path: candidatePath,
          error: openError,
        }
      }
      return {
        ok: true,
        path: candidatePath,
      }
    } catch (error) {
      return {
        ok: false,
        path: candidatePath,
        error: formatFsError(error),
      }
    }
  }

  private async resolveOpenableDirectoryPath(
    appDataPath: string,
    target: StorageDirectoryTarget,
  ): Promise<string | null> {
    if (target === 'app_data') {
      return (await this.isRegularDirectory(appDataPath)) ? appDataPath : null
    }
    if (target === 'extensions_root') {
      const extensionsDir = path.join(appDataPath, 'extensions')
      if (await this.isRegularDirectory(extensionsDir)) {
        return extensionsDir
      }
      return (await this.isRegularDirectory(appDataPath)) ? appDataPath : null
    }
    if (target === 'authoring_plugins_root') {
      const authoringPluginsDir = path.join(appDataPath, 'authoring', 'plugins')
      if (await this.isRegularDirectory(authoringPluginsDir)) {
        return authoringPluginsDir
      }
      const authoringDir = path.join(appDataPath, 'authoring')
      if (await this.isRegularDirectory(authoringDir)) {
        return authoringDir
      }
      return (await this.isRegularDirectory(appDataPath)) ? appDataPath : null
    }
    if (target === 'voice_cache') {
      const cacheDir = path.join(appDataPath, '.cache')
      if (await this.isRegularDirectory(cacheDir)) {
        return cacheDir
      }
      return (await this.isRegularDirectory(appDataPath)) ? appDataPath : null
    }
    if (target === 'worktrees_root') {
      const summary = this.readManagedWorktreeSummary(appDataPath)
      if (!summary.rootPath) return null
      const rootDir = path.resolve(summary.rootPath)
      if (await this.isRegularDirectory(rootDir)) {
        return rootDir
      }
      const parentDir = path.dirname(rootDir)
      if (await this.isRegularDirectory(parentDir)) {
        return parentDir
      }
      return null
    }
    return null
  }

  private async isRegularDirectory(targetPath: string): Promise<boolean> {
    try {
      const stat = await lstat(targetPath)
      return stat.isDirectory() && !stat.isSymbolicLink()
    } catch {
      return false
    }
  }
}

export function createStorageManagementService(
  options: StorageManagementServiceOptions = {},
): StorageManagementService {
  return new StorageManagementService(options)
}

let defaultStorageManagementService: StorageManagementService | undefined

export function getDefaultStorageManagementService(): StorageManagementService {
  if (!defaultStorageManagementService) {
    defaultStorageManagementService = new StorageManagementService()
  }
  return defaultStorageManagementService
}

export function resetDefaultStorageManagementServiceForTests(): void {
  defaultStorageManagementService = undefined
}
