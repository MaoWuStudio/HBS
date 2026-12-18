// SPDX-License-Identifier: MPL-2.0
export const STORAGE_MANAGEMENT_CHANNELS = {
  inspect: 'storage:inspect',
  clearCache: 'storage:clear-cache',
  openDirectory: 'storage:open-directory',
} as const

export const STORAGE_CATEGORY_IDS = [
  'chats',
  'voiceMedia',
  'worktrees',
  'browserExtensions',
  'other',
] as const

export type StorageCategoryId = (typeof STORAGE_CATEGORY_IDS)[number]

export type StorageChatBreakdownItemId =
  | 'activeChats'
  | 'subagents'
  | 'archivedChats'
  | 'chatAttachments'
  | 'generativeUi'
  | 'sharedDatabase'

export type StorageVoiceBreakdownItemId =
  | 'ttsCache'
  | 'liveVoiceRecordings'
  | 'dictationRecordings'

export type StorageBrowserExtensionsBreakdownItemId =
  | 'installedExtensions'
  | 'authoredPluginSources'
  | 'browserRuntimeData'

export type StorageBreakdownItemId =
  | StorageChatBreakdownItemId
  | StorageVoiceBreakdownItemId
  | StorageBrowserExtensionsBreakdownItemId

export interface StorageBreakdownItemDto {
  readonly id: StorageBreakdownItemId
  readonly bytes: number
  readonly itemCount?: number
}

export interface StorageCategoryDto {
  readonly id: StorageCategoryId
  readonly bytes: number
  readonly items?: readonly StorageBreakdownItemDto[]
}

export const STORAGE_DIRECTORY_TARGETS = [
  'app_data',
  'extensions_root',
  'authoring_plugins_root',
  'voice_cache',
  'worktrees_root',
] as const

export type StorageDirectoryTarget = (typeof STORAGE_DIRECTORY_TARGETS)[number]

export interface StorageDirectoryUsageDto {
  readonly target: StorageDirectoryTarget
  readonly path: string
  readonly bytes: number
  readonly exists: boolean
}

export interface StorageScanIssueDto {
  readonly scope: string
  readonly path: string
  readonly message: string
}

export interface StorageGovernanceCountsDto {
  readonly activeSessionCount: number
  readonly subagentSessionCount: number
  readonly archivedSessionCount: number
  readonly trashedSessionCount: number
  readonly managedWorktreeCount: number
  readonly worktreeSnapshotCount: number
  readonly dictationRecordingCount: number
}

export interface StorageUsageSnapshotDto {
  /** Physical payload counters, already included in database file usage. */
  readonly sessionStorage?: {
    readonly historyBytes: number
    readonly rewindBytes: number
    readonly imageBytes: number
    readonly textBytes: number
    readonly compressionSavingsBytes: number
  }
  readonly scannedAt: number
  readonly totalBytes: number
  readonly appDataPath: string
  readonly appDataBytes: number
  readonly categories: readonly StorageCategoryDto[]
  readonly directories: readonly StorageDirectoryUsageDto[]
  readonly counts: StorageGovernanceCountsDto
  readonly issues: readonly StorageScanIssueDto[]
}

export const STORAGE_CLEANUP_TARGETS = [
  'tts_cache',
  'dictation_recordings',
  'live_voice_recordings',
  'voice_recordings',
] as const

export type StorageCleanupTarget = (typeof STORAGE_CLEANUP_TARGETS)[number]

export interface StorageClearCacheRequestDto {
  readonly target: StorageCleanupTarget
}

export interface StorageClearCacheResultDto {
  readonly ok: boolean
  readonly target?: StorageCleanupTarget
  readonly deletedFiles: number
  readonly freedBytes: number
  readonly snapshot?: StorageUsageSnapshotDto
  readonly error?: string
}

export interface StorageOpenDirectoryRequestDto {
  readonly target: StorageDirectoryTarget
}

export interface StorageOpenDirectoryResultDto {
  readonly ok: boolean
  readonly path?: string
  readonly error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isStorageCleanupTarget(value: unknown): value is StorageCleanupTarget {
  return typeof value === 'string' && (STORAGE_CLEANUP_TARGETS as readonly string[]).includes(value)
}

export function isStorageDirectoryTarget(value: unknown): value is StorageDirectoryTarget {
  return typeof value === 'string' && (STORAGE_DIRECTORY_TARGETS as readonly string[]).includes(value)
}

export function parseStorageClearCacheRequest(raw: unknown): StorageClearCacheRequestDto | null {
  if (!isRecord(raw) || !isStorageCleanupTarget(raw.target)) {
    return null
  }
  return { target: raw.target }
}

export function parseStorageOpenDirectoryRequest(raw: unknown): StorageOpenDirectoryRequestDto | null {
  if (!isRecord(raw) || !isStorageDirectoryTarget(raw.target)) {
    return null
  }
  return { target: raw.target }
}
