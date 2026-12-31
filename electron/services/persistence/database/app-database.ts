// SPDX-License-Identifier: MPL-2.0
import { releaseRegexVault } from '../../harness/regex/session-regex-vaults'
/**
 * Database — SQLite 持久化服务
 *
 * 使用 better-sqlite3（同步 API，在主进程中调用不阻塞渲染进程）。
 * 负责会话和消息的 CRUD，替代 localStorage 持久化。
 */

import { reviewImagesForUserRow, type ApprovalReviewMessageRow } from './approval-review-images'
import type { SessionHistoryRewindStatus } from '@shared/chat/chatHistoryRewind'
import {
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  type HbsNewSessionPermissionModeId,
} from '@shared/permissions/permissionProfiles'
import type { ProvisionalSessionMetadata } from '@shared/chat/provisionalSessionLifecycle'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import {
  countTranscriptVisualUnits,
  readSerializedDbMessageCoalescedVoiceCallId,
} from '@shared/chat/transcriptVisualUnits'
import {
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
} from '@shared/providers/providerSessionStateMetadata'
import { RUNTIME_TURN_CHECKPOINT_METADATA_KEY } from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import type Database from 'better-sqlite3'
import fs from 'fs'
import { scheduleWalCheckpoints } from './wal-checkpoint-maintenance'
import { ensureAgentUsageLedger } from '../agent-usage-ledger'
import path from 'path'
import { resolveAppStorageBaseDir } from '../app-storage-paths'
import { revokeMainSessionRuntimeAuthority } from '../session-runtime-authority-lifecycle'
import {
  terminalizeInterruptedAssistantTurnInDatabase,
  type ActiveTurnInterruptionInput,
} from './active-turn-interruption'
import { ensureAgentTaskSchema } from './agent-task-store'
import { ensureChatTurnControlSchema } from './chat-turn-control-store'
import { deleteSessionComposerDrafts, ensureChatComposerDraftSchema } from './chat-composer-draft-store'
import {
  clearSessionMessagesAndContextCompactionCheckpoints,
  CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
  ensureContextCompactionSessionSchema,
  initializeContextCompactionSessionHistoryState,
  invalidateContextCompactionCheckpointsFromSequence,
  MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
  requireContextCompactionSessionHistoryState,
} from './context-compaction-schema'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  assertHarnessSessionTranscriptOwnerAllowsGenericDeletionInDatabase,
  assertHarnessSessionTranscriptOwnerInDatabase,
  HarnessSessionTranscriptOwnerIntegrityError,
  prepareHarnessSessionMetadataWriteInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
  primeTranscriptOwnerSchema,
  stringifyHarnessTranscriptOwnerSeededMetadata,
  type HarnessSessionTranscriptOwnerSeed,
} from './harness-session-transcript-owner'
import type { HbsHarnessCoreSessionProfileSeed } from './hbs-harness-core-session-profile'
import { bumpSessionHistoryRevision } from './legacy-session-history-revision'
import {
  hashMainProviderUserContent,
  MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY,
  MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION,
} from './main-provider-user-content-projection-contract'
import {
  ensureMessageReadIndexes,
  LATEST_USER_MESSAGE_INDEX,
} from './message-read-indexes'
import { initializeNewSessionInfrastructureInDatabase } from './new-session-infrastructure'
import {
  stringifyNewSessionMetadata,
  withInitialPermissionModeSeed,
} from './new-session-metadata-seeds'
import { hasValidPersistedUserTurnAttachments } from './persisted-user-turn-attachments'
import {
  PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE,
  updateSessionMessageCountAfterHistoryMutation,
} from './product-visible-message-count'
import {
  assertSelectionAiPersistedRunGenericDeletionAllowed as assertSelectionAiDeletionBoundary,
  assertSelectionAiPersistedRunGenericHistoryRewriteAllowed as assertSelectionAiHistoryBoundary,
} from './selection-ai-persisted-run-session-boundary'
import { rebindSessionBranchContextCompaction } from './session-branch-context-compaction'
import {
  insertPortableSessionBranchUserContent,
  loadPortableSessionBranchUserContent,
} from './session-branch-user-content-projection'
import {
  assertSessionCompleteDeletionAuthority,
  consumeSessionCompleteDeletionAuthority,
} from './session-complete-deletion-authority'
import {
  clearOrphanedSessionGroupChatsAfterDelete,
  clearSessionDerivedDataBeforeDelete,
} from './session-derived-data-lifecycle'
import {
  appendSessionHistoryMessageSnapshot,
  assertSessionHistoryLineageDeletable,
  forkSessionHistoryRollout,
  garbageCollectUnreachableSessionHistoryRollouts,
  getSessionHistoryLineageHead,
  initializeSessionHistoryLineageFromHistoryPosition,
  materializeSessionHistoryRollout,
  rebuildCompletedMessageProjectionFromCurrentRollout,
  resetSessionHistoryLineage,
  resolveSessionHistoryPrefixBeforeSequence,
} from './session-history-lineage'
import {
  releaseDeletedSessionImageRefs,
  unpackSessionImages,
  ensureVerifiedImageCache,
  type UnpackSessionImagesOptions,
} from './session-image-storage'
import { unpackMessageRow, unpackMessageRows } from './session-message-reader'
import {
  ensureVerifiedTextCache,
  releaseDeletedSessionTextRefs,
  STORED_TEXT_SLOTS_MANIFEST_KEY,
  unpackSessionTexts,
} from './session-text-storage'
import { INHERITED_PLAIN_MESSAGE_METADATA_KEY } from './session-branch-plain-projection'
import { closeToolResultReader } from '../renderer-tool-result-reader'
import { closeSessionImageReader } from '../session-image-preview-reader'
import { rendererHistoryReader } from '../renderer-history-reader'
import { closeSessionStateWriter } from '../session-state-writer'
import { scheduleSessionCompression } from './session-compression'
import { ensurePlainTranscriptIndex } from './plain-transcript-read'
import { ensureSessionHistoryLineageSchema } from './session-history-lineage-schema'
import { hasPersistedUserTurnQuoteContent, readSessionHistoryRewindStatusInDatabase } from './session-history-rewind-state'
import { ensureWorkbenchSchema, needsWorkbenchMigration } from './workbench-schema'
import {
  patchMainSessionMetadataFieldsInDatabase,
  preserveMainReservedSessionMetadataInDatabase,
  updateSessionMetadataInDatabase,
  type MainSessionMetadataFieldPatch,
  type MainSessionMetadataFieldPatchResult,
} from './session-metadata-write'
import {
  ensureSessionReadIndexes,
  TRASHED_SESSION_SQL_PREDICATE,
} from './session-read-indexes'
import {
  getSessionsByIdsFromDatabase,
  listLiveSessionIndexFromDatabase,
  listTrashedSessionsFromDatabase,
  listSessionTrashCandidatesFromDatabase,
} from './session-read-model'
import {
  restoreSessionFromTrashWithTranscriptOwnerInDatabase,
  type RestoredSessionTranscriptState,
} from './session-trash-restore'
import { ensureStageWorkflowSchema } from './stage-workflow-store'
import { parseMetadata, recoverInterruptedMessagesAfterHostRestartInDatabase } from './startup-interrupted-message-recovery'

export { bumpSessionHistoryRevision } from './legacy-session-history-revision'

// ---------------------------------------------------------------------------
// Types（与 renderer 的 ChatMessage / SessionInfo 保持兼容）
// ---------------------------------------------------------------------------

export interface DbSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  lastMessageAt?: number | null
  messageCount: number
  metadata?: Record<string, unknown> | null
}

export interface DbMessage {
  id: string
  sessionId: string
  role: string
  content: string
  backendType?: string | null
  modelId?: string | null
  modelLabel?: string | null
  providerLabel?: string | null
  thinking?: string
  timestamp: number
  historySequence?: number
  isComplete: boolean
  agentName?: string
  segments?: string   // JSON string
  toolCalls?: string  // JSON string
  attachments?: string // JSON string
  metadata?: string | null // JSON string
}

export interface DbSessionHistoryMutationResult {
  sessionId: string
  messageCount: number
  historyRevision: number
  messagePage: DbMessagePage
}

export interface DbSessionHistoryMutationWithSessionResult
extends DbSessionHistoryMutationResult {
  session: DbSession
}

export interface DbSessionHistoryReplayUser {
  id: string
  content: string
  modelContent?: string
  attachments?: string | null
}

export interface DbSessionHistoryTruncateResult extends DbSessionHistoryMutationResult {
  replayUser?: DbSessionHistoryReplayUser
}

export interface DbSessionHistoryBranchResult extends DbSessionHistoryMutationResult {
  sourceSessionId: string
  throughMessageId: string
  session: DbSession
}

export interface DbSessionBranchCreateTarget {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  metadata?: Record<string, unknown> | null
}

export interface SessionDeletePreTransactionContext {
  readonly database: Database.Database
  readonly sessionIds: readonly string[]
}

export type SessionDeletePreTransactionCallback = (
  context: Readonly<SessionDeletePreTransactionContext>,
) => void

export interface SessionDeleteOptions {
  /**
   * Synchronous Main-only hook for deleting exact database-external state.
   * Runtime authority has already been revoked, while every session-owned row
   * is still available and no SQLite delete transaction has started.
   */
  readonly beforeDeleteTransaction?: SessionDeletePreTransactionCallback
  /**
   * Opaque one-shot authority issued only to the complete-deletion service
   * after it owns every history-mutation lease and revokes each runtime.
   */
  readonly completeDeletionAuthority?: unknown
}

// ---------------------------------------------------------------------------
// Database class
// ---------------------------------------------------------------------------

let db: Database.Database | null = null
let closing: Promise<void> | undefined
let stopSessionCompression: ReturnType<typeof scheduleSessionCompression> | undefined
let stopCheckpoints: ReturnType<typeof scheduleWalCheckpoints> | undefined
let DatabaseConstructor: typeof Database | null = null

function getDatabaseConstructor(): typeof Database {
  if (!DatabaseConstructor) {
    // Native modules are loaded lazily so Plan-only CLI MCP tools can run under
    // a plain Node runtime even when Electron has rebuilt native deps for its ABI.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    DatabaseConstructor = require('better-sqlite3') as typeof Database
  }
  return DatabaseConstructor
}

/** 获取数据库文件路径 */
export function resolveDatabasePath(): string {
  // Main-owned database state always lives under Electron userData.
  const dir = path.join(resolveAppStorageBaseDir(), '.config')

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  return path.join(dir, 'workbench.db')
}

/** 判断当前进程是否已经初始化打开了 SQLite 数据库（不触发惰性建库）。 */
export function hasInitializedDatabase(): boolean {
  return db !== null && !closing
}

// VACUUM INTO includes committed WAL frames, unlike copying an open .db.
// Publish only a verified standalone file. Never reuse a partial backup.
function snapshotBeforeMigration(database: Database.Database): void {
  const parent = path.join(path.dirname(database.name), 'backups')
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(parent).isDirectory()) throw new Error('database_backup_directory_invalid')
  const directory = fs.mkdtempSync(path.join(parent, `workbench-before-upgrade-${Date.now()}-`))
  const candidate = path.join(directory, 'workbench.db.partial')
  try {
    database.prepare('VACUUM main INTO ?').run(candidate)
    const snapshot = new (getDatabaseConstructor())(candidate, { readonly: true, fileMustExist: true })
    try {
      if (snapshot.pragma('quick_check', { simple: true }) !== 'ok' || !needsWorkbenchMigration(snapshot)) {
        throw new Error('database_migration_backup_invalid')
      }
    } finally { snapshot.close() }
    fs.renameSync(candidate, path.join(directory, 'workbench.db'))
  } catch (error) {
    // Reclaim only this attempt's unpublished file. Preserve the original failure
    // and any other files in the directory, including earlier complete backups.
    try {
      fs.rmSync(candidate, { force: true })
      fs.rmdirSync(directory)
    } catch (cleanupError) { console.warn('[Database] 未能清理未完成的快照', cleanupError) }
    throw error
  }
}

/** 初始化数据库（创建表） */
export function initDatabase(): void {
  if (closing) throw new Error('database_closing')
  if (db) return

  const dbPath = resolveDatabasePath()
  const database = new (getDatabaseConstructor())(dbPath)

  try {
    if (needsWorkbenchMigration(database)) snapshotBeforeMigration(database)
    // 性能优化
    database.pragma('journal_mode = WAL')
    // Map read-only pages on demand; SQLite reads pages beyond the mapping through its pager.
    database.pragma('mmap_size = 1073741824')
    database.pragma('journal_size_limit = 67108864')
    database.pragma('cache_size = -65536')
    database.pragma('temp_store = MEMORY')
    // Sync each acknowledged WAL commit, including migrations, before returning.
    database.pragma('synchronous = FULL')
    database.pragma('foreign_keys = ON')
    stopCheckpoints = scheduleWalCheckpoints(database)

    ensureWorkbenchSchema(database)
    ensureVerifiedImageCache(database)

    // 创建表
    database.exec(`
    CREATE TABLE IF NOT EXISTS hbs_tool_prefix_request_bindings (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      declaration_request_id TEXT NOT NULL, source_request_id TEXT NOT NULL
    );
    `)

    ensureMessageReadIndexes(database)
    ensureSessionReadIndexes(database)
    ensureContextCompactionSessionSchema(database)
    ensureSessionHistoryLineageSchema(database)
    ensureVerifiedTextCache(database)
    ensureChatTurnControlSchema(database)
    ensureChatComposerDraftSchema(database)
    ensureAgentTaskSchema(database)
    ensureStageWorkflowSchema(database)
    if (!database.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='sqlite_stat1'").get()) {
      database.exec('ANALYZE main.sqlite_schema')
    }
    if (database.prepare(`
      SELECT count(*) = 3 FROM main.sqlite_schema
      WHERE type = 'table' AND name IN ('session_history_plain_pairs', 'hbs_harness_core_session_state', 'session_history_heads')
    `).pluck().get() === 1) {
      ensurePlainTranscriptIndex(database)
    }
    // History reads and writes verify the exact session's head and revision.
    // A damaged session must not prevent the database from opening.
    // Publish the handle only after schema initialization succeeds.
    try { ensureAgentUsageLedger(database) }
    catch (error) { console.error('[AgentUsage] Statistics initialization failed:', error) }
    // Prime after the usage ledger has finished creating its tables and indexes.
    primeTranscriptOwnerSchema(database)
    stopSessionCompression = scheduleSessionCompression(database)
    db = database
    console.log('[Database] 已初始化:', dbPath)
  } catch (error) {
    stopSessionCompression?.()
    stopSessionCompression = undefined
    stopCheckpoints?.()
    stopCheckpoints = undefined
    database.close()
    throw error
  }
}

const closingObservers = new WeakMap<Database.Database, Set<() => void>>()
export function onDatabaseClosing(database: Database.Database, callback: () => void) {
  const observers=closingObservers.get(database) ?? new Set<() => void>()
  observers.add(callback)
  closingObservers.set(database, observers)
  return () => { observers.delete(callback) }
}

/** 关闭数据库 */
export function closeDatabase(): Promise<void> {
  if (closing) return closing
  if (!db) return Promise.resolve()
  const database = db
  for (const stop of closingObservers.get(database) ?? []) stop()
  closingObservers.delete(database)
  const compressionExit = stopSessionCompression?.()
  stopSessionCompression = undefined
  const checkpointExit = stopCheckpoints?.()
  stopCheckpoints = undefined
  const readerExit = closeToolResultReader(database)
  const previewExit = closeSessionImageReader(database)
  const historyExit = rendererHistoryReader.close(database)
  const writerExit = closeSessionStateWriter(database)
  const finish = () => {
    // Let SQLite refresh planner statistics for tables used by this connection.
    // Maintenance is best-effort so a busy database can still shut down normally.
    try { database.pragma('optimize') } catch (error) { console.warn('[Database] 查询统计维护未完成:', error) }
    database.close()
    db = null
    console.log('[Database] 已关闭')
  }
  if (!compressionExit && !readerExit && !checkpointExit && !previewExit && !historyExit && !writerExit) { finish(); return Promise.resolve() }
  closing = Promise.all([compressionExit, readerExit, checkpointExit, previewExit, historyExit, writerExit]).then(finish).finally(() => { closing = undefined })
  return closing
}

export function getDb(): Database.Database {
  if (closing) throw new Error('database_closing')
  if (!db) {
    initDatabase()
  }
  if (!db) throw new Error('Database not initialized')
  return db
}

// ---------------------------------------------------------------------------
// Sessions CRUD
// ---------------------------------------------------------------------------

type RawSessionRow = Omit<DbSession, 'metadata'> & { metadata?: string | null }

const SQLITE_READ_BIND_CHUNK_SIZE = 400

function normalizeReadIds(ids: readonly string[]): string[] {
  return [...new Set(ids
    .map((id) => typeof id === 'string' ? id.trim() : '')
    .filter(Boolean))]
}

function readIdChunks(ids: readonly string[]): string[][] {
  const result: string[][] = []
  for (let index = 0; index < ids.length; index += SQLITE_READ_BIND_CHUNK_SIZE) {
    result.push(ids.slice(index, index + SQLITE_READ_BIND_CHUNK_SIZE))
  }
  return result
}

const DURABLE_PROVIDER_TRANSCRIPT_TABLES = Object.freeze([
  'openai_compatible_provider_transcripts',
  'anthropic_messages_provider_transcripts',
  'openai_responses_provider_transcripts',
])

export function clearLegacyProviderTranscriptRowsForSession(
  database: Database.Database,
  sessionId: string,
): void {
  for (const table of DURABLE_PROVIDER_TRANSCRIPT_TABLES) {
    const exists = database.prepare(`
      SELECT 1 AS present
      FROM sqlite_master
      WHERE type = 'table' AND name = ?
    `).get(table) as { present: 1 } | undefined
    if (exists) {
      database.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId)
    }
  }
}

export function clearDurableProviderHistoryAuthorityForMutation(
  database: Database.Database,
  sessionId: string,
): void {
  const row = database.prepare('SELECT metadata FROM sessions WHERE id = ?')
    .get(sessionId) as { metadata: string | null } | undefined
  if (row) resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)

  clearLegacyProviderTranscriptRowsForSession(database, sessionId)

  const metadata = parseMetadata(row?.metadata)
  if (!metadata) return
  const hadRevokedState = Object.prototype.hasOwnProperty.call(
    metadata,
    PROVIDER_RUNTIME_STATE_KEY,
  ) || Object.prototype.hasOwnProperty.call(metadata, PROVIDER_SESSION_STATE_KEY)
    || Object.prototype.hasOwnProperty.call(metadata, RUNTIME_TURN_CHECKPOINT_METADATA_KEY)
  if (!hadRevokedState) return
  delete metadata[PROVIDER_RUNTIME_STATE_KEY]
  delete metadata[PROVIDER_SESSION_STATE_KEY]
  delete metadata[RUNTIME_TURN_CHECKPOINT_METADATA_KEY]
  const prepared = prepareHarnessSessionMetadataWriteInDatabase(
    database,
    sessionId,
    metadata,
  )
  const updated = database.prepare(`
    UPDATE sessions
    SET metadata = ?
    WHERE id = ? AND metadata IS ?
  `).run(prepared.metadataJson, sessionId, prepared.expectedRawMetadata)
  if (updated.changes !== 1) {
    throw new Error('harness_session_metadata_write_conflict')
  }
}

function withInheritedEnvironmentAttachments(
  sourceSessionId: string,
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!metadata
    || Object.prototype.hasOwnProperty.call(
      metadata,
      HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
    )) return metadata
  const source = getSessionMetadata(sourceSessionId)
  if (!source || !Object.prototype.hasOwnProperty.call(
    source,
    HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  )) return metadata
  return {
    ...metadata,
    [HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY]:
      source[HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY],
  }
}

function assertSelectionAiPersistedRunGenericDeletionAllowed(...sessionIds: string[]): void {
  assertSelectionAiDeletionBoundary({
    database: getDb(),
    sessionIds,
    readMetadata: getSessionMetadata,
  })
}

function assertSelectionAiPersistedRunGenericHistoryRewriteAllowed(sessionId: string): void {
  assertSelectionAiHistoryBoundary(getSessionMetadata(sessionId))
}

const SESSION_TRASH_KIND = 'session'
const SESSION_TRASH_ITEM_PREFIX = 'session:'

function toDbSession(row: RawSessionRow): DbSession {
  return {
    ...row,
    metadata: parseMetadata(row.metadata ?? null),
  }
}

export function getSessionByIdFromDatabase(database: Database.Database, id: string): DbSession | null {
  const row = database
    .prepare(`
      SELECT id, title, created_at as createdAt, updated_at as updatedAt,
             (SELECT MAX(timestamp) FROM messages WHERE messages.session_id = sessions.id) as lastMessageAt,
             message_count as messageCount, metadata
      FROM sessions WHERE id = ?
    `)
    .get(id) as RawSessionRow | undefined
  return row ? toDbSession(row) : null
}

export function getSessionUpdatedAt(id: string): number | undefined {
  return getDb().prepare('SELECT updated_at FROM sessions WHERE id = ?').pluck().get(id) as number | undefined
}

export function getSessionById(id: string): DbSession | null {
  return getSessionByIdFromDatabase(getDb(), id)
}

function createSessionTrashItemId(sessionId: string) {
  return `${SESSION_TRASH_ITEM_PREFIX}${sessionId}`
}

function normalizeSessionTrashItemId(value: unknown) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized) {
    throw new Error('Trash item id is required')
  }
  return normalized
}

export function isSessionTrashedMetadata(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.trashKind === SESSION_TRASH_KIND && typeof metadata.trashedAt === 'string'
}

function sessionTrashFields(session: DbSession): Record<string, unknown> {
  const metadata = session.metadata ?? {}
  return {
    trashKind: SESSION_TRASH_KIND,
    trashedAt: typeof metadata.trashedAt === 'string' ? metadata.trashedAt : new Date().toISOString(),
    trashItemId: typeof metadata.trashItemId === 'string' ? metadata.trashItemId : createSessionTrashItemId(session.id),
    trashOriginalUpdatedAt: typeof metadata.trashOriginalUpdatedAt === 'number' ? metadata.trashOriginalUpdatedAt : session.updatedAt,
  }
}

export function findTrashedSessionId(itemIdOrSessionId: string, expectedId?: string): string | null {
  const id = normalizeSessionTrashItemId(itemIdOrSessionId)
  const database = getDb()
  const select = `SELECT id FROM sessions WHERE ${TRASHED_SESSION_SQL_PREDICATE} AND `
  const directId = id.startsWith(SESSION_TRASH_ITEM_PREFIX) ? id.slice(SESSION_TRASH_ITEM_PREFIX.length) : id
  if (expectedId !== undefined) {
    const exact = database.prepare(select + `id = @expected AND
      (id = @id OR id = @direct OR json_extract(metadata, '$.trashItemId') = @id)`).pluck()
      .get({ expected: expectedId, id, direct: directId })
    return typeof exact === 'string' ? exact : null
  }
  const byId = database.prepare(select + 'id = ?').pluck()
  const direct = byId.get(id)
  if (typeof direct === 'string') return direct
  const storedId = database.prepare(select + "json_extract(metadata, '$.trashItemId') = ?").pluck().get(id)
  if (typeof storedId === 'string') return storedId
  // Older records can predate the separate trashItemId field.
  const legacy = directId !== id ? byId.get(directId) : undefined
  return typeof legacy === 'string' ? legacy : null
}

export function listSessionTrashCandidates(ids?: readonly string[]): DbSession[] {
  return listSessionTrashCandidatesFromDatabase(getDb(), ids)
}

export function listLiveSessionIndexCandidates(ids?: readonly string[]): DbSession[] {
  return listLiveSessionIndexFromDatabase(getDb(), ids)
}

export function listTrashedSessions(): DbSession[] {
  return listTrashedSessionsFromDatabase(getDb())
}

export function getSessionsByIds(ids: readonly string[]): DbSession[] {
  const normalizedIds = normalizeReadIds(ids)
  if (normalizedIds.length === 0) return []
  return getSessionsByIdsFromDatabase(getDb(), normalizedIds)
}

function requireExistingSessionHistory(
  database: Database.Database,
  sessionId: string,
): void {
  getSessionHistoryLineageHead(database, sessionId)
  requireContextCompactionSessionHistoryState(database, sessionId)
  const securityInstance = database.prepare(`
    SELECT 1 AS present
    FROM session_security_instances
    WHERE session_id = ?
  `).get(sessionId) as { present: 1 } | undefined
  if (!securityInstance) {
    throw new Error(`Session "${sessionId}" is missing its security instance.`)
  }
}

export function createSession(session: {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  metadata?: Record<string, unknown> | null
  permissionModeSeed?: HbsNewSessionPermissionModeId
  hbsHarnessCoreSessionProfileSeed?: HbsHarnessCoreSessionProfileSeed
  harnessSessionTranscriptOwnerSeed?: HarnessSessionTranscriptOwnerSeed
}): void {
  const database = getDb()
  database.transaction(() => {
    const metadata = session.metadata && preserveMainReservedSessionMetadataInDatabase(database, session.id, session.metadata)
    const status = initializeNewSessionInfrastructureInDatabase(database, {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      metadataJson: stringifyNewSessionMetadata(metadata, {
        permissionMode: session.permissionModeSeed,
        harnessCoreProfile: session.hbsHarnessCoreSessionProfileSeed,
        transcriptOwner: session.harnessSessionTranscriptOwnerSeed,
      }),
    })
    if (status === 'existing') {
      requireExistingSessionHistory(database, session.id)
      const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, session.id)
      if (owner === 'unassigned_v1') {
        assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, session.id)
      }
      if (metadata === null || metadata === undefined) {
        database.prepare(`
          UPDATE sessions
          SET title = ?, updated_at = ?
          WHERE id = ?
        `).run(session.title, session.updatedAt, session.id)
        return
      }
      const prepared = prepareHarnessSessionMetadataWriteInDatabase(
        database,
        session.id,
        metadata,
      )
      const updated = database.prepare(`
        UPDATE sessions
        SET title = ?, updated_at = ?, metadata = ?
        WHERE id = ? AND metadata IS ?
      `).run(
        session.title,
        session.updatedAt,
        prepared.metadataJson,
        session.id,
        prepared.expectedRawMetadata,
      )
      if (updated.changes !== 1) {
        throw new Error('harness_session_metadata_write_conflict')
      }
      return
    }
  }).immediate()
}

/**
 * Main-owned create primitive. Unlike the legacy CRUD helper above, an ID
 * collision is never interpreted as an update or infrastructure repair.
 */
export function createSessionOnly(session: {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  metadata?: Record<string, unknown> | null
  permissionModeSeed?: HbsNewSessionPermissionModeId
  hbsHarnessCoreSessionProfileSeed?: HbsHarnessCoreSessionProfileSeed
  harnessSessionTranscriptOwnerSeed?: HarnessSessionTranscriptOwnerSeed
  provisionalSessionMetadataSeed?: ProvisionalSessionMetadata
}): void {
  const database = getDb()
  const metadata = session.metadata && preserveMainReservedSessionMetadataInDatabase(
    database,
    session.id,
    session.metadata,
  )
  database.transaction(() => {
    const status = initializeNewSessionInfrastructureInDatabase(database, {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      metadataJson: stringifyNewSessionMetadata(metadata, {
        permissionMode: session.permissionModeSeed,
        harnessCoreProfile: session.hbsHarnessCoreSessionProfileSeed,
        transcriptOwner: session.harnessSessionTranscriptOwnerSeed,
        provisionalSession: session.provisionalSessionMetadataSeed,
      }),
    })
    if (status === 'existing') throw new Error('session_already_exists')
  }).immediate()
}

/** Main-owned, read-only session incarnation used by runtime authority tokens. */
export function getSessionSecurityInstanceId(sessionId: string): string | null {
  const row = getDb().prepare(`
    SELECT session_security_instances.instance_id AS instanceId
    FROM session_security_instances
    INNER JOIN sessions
      ON sessions.id = session_security_instances.session_id
    WHERE session_security_instances.session_id = ?
  `).get(sessionId) as { instanceId?: unknown } | undefined
  return typeof row?.instanceId === 'string' && /^[0-9a-f]{32}$/u.test(row.instanceId)
    ? row.instanceId
    : null
}

export function ensureSessionExists(session: {
  id: string
  title?: string
  createdAt?: number
  updatedAt?: number
  metadata?: Record<string, unknown> | null
  permissionModeSeed?: HbsNewSessionPermissionModeId
  hbsHarnessCoreSessionProfileSeed?: HbsHarnessCoreSessionProfileSeed
  harnessSessionTranscriptOwnerSeed?: HarnessSessionTranscriptOwnerSeed
}): void {
  const now = Date.now()
  const database = getDb()
  const metadata = session.metadata && preserveMainReservedSessionMetadataInDatabase(
    database,
    session.id,
    session.metadata,
  )
  database.transaction(() => {
    const createdAt = session.createdAt ?? now
    const status = initializeNewSessionInfrastructureInDatabase(database, {
      id: session.id,
      title: session.title ?? '',
      createdAt,
      updatedAt: session.updatedAt ?? now,
      metadataJson: stringifyNewSessionMetadata(metadata, {
        permissionMode: session.permissionModeSeed,
        harnessCoreProfile: session.hbsHarnessCoreSessionProfileSeed,
        transcriptOwner: session.harnessSessionTranscriptOwnerSeed,
      }),
    })
    if (status === 'existing') {
      requireExistingSessionHistory(database, session.id)
      return
    }
  })()
}

function runSessionDeletePreTransactionCallback(
  database: Database.Database,
  sessionIds: readonly string[],
  callback: SessionDeletePreTransactionCallback | undefined,
): void {
  if (!callback) return
  const result: unknown = callback(Object.freeze({
    database,
    sessionIds: Object.freeze([...sessionIds]),
  }))
  if (
    result
    && (typeof result === 'object' || typeof result === 'function')
    && typeof (result as { then?: unknown }).then === 'function'
  ) {
    throw new Error('Session pre-delete callback must be synchronous.')
  }
}

function assertTranscriptOwnersBeforeGenericDeletion(
  database: Database.Database,
  sessionIds: readonly string[],
): void {
  const sessionExists = database.prepare('SELECT 1 AS present FROM sessions WHERE id = ?')
  for (const sessionId of sessionIds) {
    if (!sessionExists.get(sessionId)) continue
    assertHarnessSessionTranscriptOwnerAllowsGenericDeletionInDatabase(database, sessionId)
  }
}

function assertTranscriptOwnersBeforeSessionDeletion(
  database: Database.Database,
  sessionIds: readonly string[],
  completeDeletionAuthority: unknown,
): boolean {
  if (completeDeletionAuthority === undefined) {
    assertTranscriptOwnersBeforeGenericDeletion(database, sessionIds)
    return false
  }
  assertSessionCompleteDeletionAuthority(database, sessionIds, completeDeletionAuthority)
  const sessionExists = database.prepare('SELECT 1 AS present FROM sessions WHERE id = ?')
  for (const sessionId of sessionIds) {
    if (!sessionExists.get(sessionId)) continue
    try {
      const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
      if (owner === 'unassigned_v1') {
        assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
      }
    } catch (error) {
      if (!(error instanceof HarnessSessionTranscriptOwnerIntegrityError)) throw error
      console.warn(`[Database] Allowing authorized complete deletion of damaged session "${sessionId}":`, error)
    }
  }
  return true
}

export function deleteSession(id: string, options: SessionDeleteOptions = {}): void {
  const database = getDb()
  const completeDeletionAuthorized = assertTranscriptOwnersBeforeSessionDeletion(
    database,
    [id],
    options.completeDeletionAuthority,
  )
  assertSelectionAiPersistedRunGenericDeletionAllowed(id)
  assertSessionHistoryLineageDeletable(database, [id])
  if (!completeDeletionAuthorized) {
    revokeMainSessionRuntimeAuthority(id, 'session_deleted')
  }
  runSessionDeletePreTransactionCallback(
    database,
    [id],
    options.beforeDeleteTransaction,
  )
  database.transaction(() => {
    assertTranscriptOwnersBeforeSessionDeletion(
      database,
      [id],
      options.completeDeletionAuthority,
    )
    if (completeDeletionAuthorized) {
      consumeSessionCompleteDeletionAuthority(
        database,
        [id],
        options.completeDeletionAuthority,
      )
    }
    assertSessionHistoryLineageDeletable(database, [id])
    const derivedData = clearSessionDerivedDataBeforeDelete(database, [id])
    deleteSessionComposerDrafts(database, id)
    // CASCADE removes the materialized projection and direct children. Rollout
    // GC retains any immutable prefix still referenced by another active head.
    database.prepare('DELETE FROM sessions WHERE id = ?').run(id)
    garbageCollectUnreachableSessionHistoryRollouts(database)
    releaseDeletedSessionImageRefs(database, [id])
    releaseDeletedSessionTextRefs(database, [id])
    clearOrphanedSessionGroupChatsAfterDelete(database, derivedData)
  }).immediate()
  releaseRegexVault(id)
}

export function deleteSessions(ids: string[], options: SessionDeleteOptions = {}): number {
  const sessionIds = [...new Set(
    ids
      .map((id) => typeof id === 'string' ? id.trim() : '')
      .filter(Boolean),
  )]
  if (sessionIds.length === 0) {
    return 0
  }

  const d = getDb()
  const completeDeletionAuthorized = assertTranscriptOwnersBeforeSessionDeletion(
    d,
    sessionIds,
    options.completeDeletionAuthority,
  )
  assertSelectionAiPersistedRunGenericDeletionAllowed(...sessionIds)
  assertSessionHistoryLineageDeletable(d, sessionIds)
  if (!completeDeletionAuthorized) {
    for (const sessionId of sessionIds) {
      revokeMainSessionRuntimeAuthority(sessionId, 'sessions_deleted')
    }
  }
  runSessionDeletePreTransactionCallback(
    d,
    sessionIds,
    options.beforeDeleteTransaction,
  )
  const stmt = d.prepare('DELETE FROM sessions WHERE id = ?')
  const tx = d.transaction((targets: string[]) => {
    assertTranscriptOwnersBeforeSessionDeletion(
      d,
      targets,
      options.completeDeletionAuthority,
    )
    if (completeDeletionAuthorized) {
      consumeSessionCompleteDeletionAuthority(
        d,
        targets,
        options.completeDeletionAuthority,
      )
    }
    assertSessionHistoryLineageDeletable(d, targets)
    const derivedData = clearSessionDerivedDataBeforeDelete(d, targets)
    let deleted = 0
    for (const id of targets) {
      deleteSessionComposerDrafts(d, id)
      deleted += stmt.run(id).changes
    }
    garbageCollectUnreachableSessionHistoryRollouts(d)
    releaseDeletedSessionImageRefs(d, targets)
    releaseDeletedSessionTextRefs(d, targets)
    clearOrphanedSessionGroupChatsAfterDelete(d, derivedData)
    return deleted
  })
  const deleted = tx.immediate(sessionIds) as number
  for (const id of sessionIds) releaseRegexVault(id)
  return deleted
}

export function trashSession(id: string): DbSession {
  const database = getDb()
  return database.transaction(() => {
    const [session] = listSessionTrashCandidatesFromDatabase(database, [id])
    if (!session) throw new Error(`Session not found: ${id}`)
    assertSelectionAiPersistedRunGenericDeletionAllowed(id)
    if (!isSessionTrashedMetadata(session.metadata)) {
      patchMainSessionMetadataFieldsInDatabase(database, id, { set: sessionTrashFields(session) })
    }
    const trashed = getSessionByIdFromDatabase(database, id)
    if (!trashed || !isSessionTrashedMetadata(trashed.metadata)) throw new Error('session_trash_projection_failed')
    return trashed
  }).immediate()
}

export function restoreSessionFromTrashWithTranscriptOwner(
  itemIdOrSessionId: string, options?: { admittedSessionId: string; restoredAt?: number },
): RestoredSessionTranscriptState {
  const database = getDb()
  return database.transaction(() => {
    const id = findTrashedSessionId(itemIdOrSessionId, options?.admittedSessionId)
    if (!id) throw new Error('Trash item not found')
    return restoreSessionFromTrashWithTranscriptOwnerInDatabase(database, id, options?.restoredAt)
  }).immediate()
}

export function restoreSessionFromTrash(itemIdOrSessionId: string): DbSession {
  return restoreSessionFromTrashWithTranscriptOwner(itemIdOrSessionId).session
}

export function renameSession(id: string, title: string, updatedAt = Date.now()): void {
  getDb()
    .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?')
    .run(title, updatedAt, id)
}

export function updateSessionMeta(
  id: string,
  updates: { updatedAt?: number; messageCount?: number; metadata?: Record<string, unknown> | null },
): void {
  updateSessionMetadataInDatabase(getDb(), id, updates)
}

/** Main-only, latest-row field patch for authority and runtime metadata. */
export function patchMainSessionMetadataFields(
  id: string,
  patch: Readonly<MainSessionMetadataFieldPatch>,
): MainSessionMetadataFieldPatchResult {
  return patchMainSessionMetadataFieldsInDatabase(getDb(), id, patch)
}

export function getSessionMetadata(id: string): Record<string, unknown> | null {
  const row = getDb()
    .prepare('SELECT metadata FROM sessions WHERE id = ?')
    .get(id) as { metadata?: string | null } | undefined
  return parseMetadata(row?.metadata ?? null)
}

// ---------------------------------------------------------------------------
// Messages CRUD
// ---------------------------------------------------------------------------

const DB_MESSAGE_SELECT_COLUMNS = `
  id, session_id as sessionId, role, content, thinking, timestamp,
  history_sequence as historySequence,
  backend_type as backendType, model_id as modelId, model_label as modelLabel,
  provider_label as providerLabel, is_complete as isComplete,
  agent_name as agentName, segments, tool_calls as toolCalls, attachments, metadata
`

export interface DbMessageHistoryPosition {
  readonly messageId: string
  readonly historySequence: number
}

type PersistedMessageMutationRow = {
  id: string
  sessionId: string
  role: string
  content: string
  backendType: string | null
  modelId: string | null
  modelLabel: string | null
  providerLabel: string | null
  thinking: string | null
  timestamp: number
  historySequence: number
  isComplete: number
  agentName: string | null
  segments: string | null
  toolCalls: string | null
  attachments: string | null
  metadata: string | null
}

function persistedMessageMutationRow(
  database: Database.Database,
  sessionId: string,
  messageId: string,
): PersistedMessageMutationRow | undefined {
  const row = database.prepare(`
    SELECT
      id,
      session_id AS sessionId,
      role,
      content,
      backend_type AS backendType,
      model_id AS modelId,
      model_label AS modelLabel,
      provider_label AS providerLabel,
      thinking,
      timestamp,
      history_sequence AS historySequence,
      is_complete AS isComplete,
      agent_name AS agentName,
      segments,
      tool_calls AS toolCalls,
      attachments,
      metadata
    FROM messages
    WHERE session_id = ? AND id = ?
  `).get(sessionId, messageId) as PersistedMessageMutationRow | undefined
  return row && unpackMessageRow(database, row)
}

export function getMessagesFromDatabase(
  database: Database.Database,
  sessionId: string,
  options?: UnpackSessionImagesOptions,
): DbMessage[] {
  getSessionHistoryLineageHead(database, sessionId)
  requireContextCompactionSessionHistoryState(database, sessionId)
  const rows = database
    .prepare(`
      SELECT ${DB_MESSAGE_SELECT_COLUMNS}
      FROM messages
      WHERE session_id = ? ${options?.imageRead === 'user_only' ? "AND role <> 'tool'" : ''}
      ORDER BY history_sequence ASC, rowid ASC
    `)
    .all(sessionId) as DbMessage[]
  return unpackMessageRows(database, rows, options)
}

export function getMessages(sessionId: string, options?: UnpackSessionImagesOptions): DbMessage[] {
  return getMessagesFromDatabase(getDb(), sessionId, options)
}

/** Bounded conversational excerpts for prediction, newest visible rows first in SQLite.
 * Fork stubs resolve only the selected ancestor rows through the verified text reader. */
export function getRecentPredictionMessages(sessionId: string, limit: number, excerptChars: number): Pick<DbMessage, 'role' | 'content'>[] {
  const db = getDb()
  return db.transaction(() => {
    getSessionHistoryLineageHead(db, sessionId)
    requireContextCompactionSessionHistoryState(db, sessionId)
    const marker = `{"${INHERITED_PLAIN_MESSAGE_METADATA_KEY}":`
    const select = db.prepare(`SELECT id, role, history_sequence AS sequence,
      substr(content, 1, @width) AS head, substr(content, -@width) AS tail,
      length(content) > @width AS shortened, substr(metadata, 1, length(@marker)) = @marker AS inherited
      FROM messages WHERE session_id = @sessionId AND history_sequence < @before
      AND role IN ('user', 'assistant') AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
      AND (trim(content) <> '' OR substr(metadata, 1, length(@marker)) = @marker)
      ORDER BY history_sequence DESC LIMIT @remaining`)
    const result: Pick<DbMessage, 'role' | 'content'>[] = []
    let before = Number.MAX_SAFE_INTEGER
    while (result.length < limit) {
      const rows = select.all({ sessionId, before, marker, width: excerptChars + 1, remaining: limit - result.length }) as
        { id: string; role: string; sequence: number; head: string; tail: string; shortened: number; inherited: number }[]
      if (!rows.length) break
      for (const row of rows) {
        before = row.sequence
        const content = row.inherited
          ? getMessagesByIdsFromDatabase(db, sessionId, [row.id], { imageRead: 'text' })[0]?.content
          : row.head + (row.shortened && row.role === 'assistant' ? row.tail : '')
        if (content?.trim()) result.push({ role: row.role, content: content.length > 2 * (excerptChars + 1)
          ? content.slice(0, excerptChars + 1) + content.slice(-excerptChars - 1) : content })
      }
    }
    return result.reverse()
  }).deferred()
}

/** Review binds exact text and tool evidence, including every historical user.
 * Only inherited rows, attached user messages and delegated messages need their envelopes. */
export function getApprovalReviewMessageRows(sessionId: string): ApprovalReviewMessageRow[] {
  const db = getDb()
  return db.transaction(() => {
    getSessionHistoryLineageHead(db, sessionId)
    requireContextCompactionSessionHistoryState(db, sessionId)
    const marker = `{"${INHERITED_PLAIN_MESSAGE_METADATA_KEY}":`
    const textMarker = `"${STORED_TEXT_SLOTS_MANIFEST_KEY}":`
    const rows = db.prepare(`SELECT id, session_id AS sessionId, role, content, timestamp, history_sequence AS historySequence,
      is_complete AS isComplete, tool_calls AS toolCalls,
      (substr(metadata, 1, length(@marker)) = @marker OR instr(metadata, @textMarker) > 0 OR (role = 'user' AND id GLOB 'agent-message:*')) AS needsEnvelope,
      (role = 'user' AND (instr(attachments, '"image"') > 0 OR attachments LIKE '%"image/%'
        OR (attachments IS NULL AND metadata LIKE '%"type":"image"%'))) AS mayHaveImages
      FROM messages WHERE session_id = @sessionId ORDER BY history_sequence, rowid`).all({ sessionId, marker, textMarker }) as (DbMessage & { needsEnvelope: number | null; mayHaveImages: number | null })[]
    const ids = rows.filter(row => row.needsEnvelope || row.mayHaveImages).map(row => row.id)
    if (!ids.length) return rows
    const expanded = getMessagesByIdsFromDatabase(db, sessionId, ids, { imageRead: 'text' })
    const byId = new Map(expanded.map(row => [row.id, row]))
    return rows.map(row => {
      if (!row.needsEnvelope && !row.mayHaveImages) return row
      const resolved = byId.get(row.id)
      if (!resolved) throw new Error('approval_review_history_projection_missing')
      const reviewImages = reviewImagesForUserRow(db, resolved)
      const evidenceRow = row.needsEnvelope ? resolved : row
      return reviewImages.length ? { ...evidenceRow, reviewImages } : evidenceRow
    })
  }).deferred()
}

export function getLatestUserMessageFromDatabase(
  database: Database.Database,
  sessionId: string,
): DbMessage | null {
  getSessionHistoryLineageHead(database, sessionId)
  requireContextCompactionSessionHistoryState(database, sessionId)
  const row = database.prepare(`
    SELECT ${DB_MESSAGE_SELECT_COLUMNS}
    FROM messages INDEXED BY ${LATEST_USER_MESSAGE_INDEX}
    WHERE session_id = ? AND role = 'user'
    ORDER BY history_sequence DESC
    LIMIT 1
  `).get(sessionId) as DbMessage | undefined
  return row ? unpackMessageRow(database, row) : null
}

export function getLatestUserMessage(sessionId: string): DbMessage | null {
  return getLatestUserMessageFromDatabase(getDb(), sessionId)
}

export function getSessionHistoryRevisionFromDatabase(
  database: Database.Database,
  sessionId: string,
): number {
  getSessionHistoryLineageHead(database, sessionId)
  return requireContextCompactionSessionHistoryState(database, sessionId).revision
}

export function getSessionHistoryRevision(sessionId: string): number {
  return getSessionHistoryRevisionFromDatabase(getDb(), sessionId)
}

export function getMessagesAfterHistorySequence(
  sessionId: string,
  afterSequence: number,
  options?: UnpackSessionImagesOptions,
): DbMessage[] {
  const normalizedSequence = Number.isSafeInteger(afterSequence)
    ? Math.max(0, Math.floor(afterSequence))
    : 0
  const database = getDb()
  getSessionHistoryLineageHead(database, sessionId)
  requireContextCompactionSessionHistoryState(database, sessionId)
  const rows = database.prepare(`
    SELECT ${DB_MESSAGE_SELECT_COLUMNS}
    FROM messages
    WHERE session_id = ? AND history_sequence > ? ${options?.imageRead === 'user_only' ? "AND role <> 'tool'" : ''}
    ORDER BY history_sequence ASC, rowid ASC
  `).all(sessionId, normalizedSequence) as DbMessage[]
  return unpackMessageRows(database, rows, options)
}

export function getMessagesByIdsFromDatabase(
  database: Database.Database,
  sessionId: string,
  ids: readonly string[],
  options?: UnpackSessionImagesOptions,
): DbMessage[] {
  getSessionHistoryLineageHead(database, sessionId)
  requireContextCompactionSessionHistoryState(database, sessionId)
  const normalizedIds = normalizeReadIds(ids)
  if (normalizedIds.length === 0) return []
  const messages: DbMessage[] = []
  for (const idChunk of readIdChunks(normalizedIds)) {
    const placeholders = idChunk.map(() => '?').join(', ')
    messages.push(...database.prepare(`
      SELECT ${DB_MESSAGE_SELECT_COLUMNS}
      FROM messages
      WHERE session_id = ? AND id IN (${placeholders})
      ORDER BY history_sequence ASC, rowid ASC
    `).all(sessionId, ...idChunk) as DbMessage[])
  }
  return unpackMessageRows(database, messages, options).sort((left, right) => (
    (left.historySequence ?? 0) - (right.historySequence ?? 0)
  ))
}

export function getMessagesByIds(
  sessionId: string,
  ids: readonly string[],
  options?: UnpackSessionImagesOptions,
): DbMessage[] {
  const db = getDb()
  if (options?.imageRead === 'text' && !db.inTransaction) {
    return db.transaction(() => getMessagesByIdsFromDatabase(db, sessionId, ids, options)).deferred()
  }
  return getMessagesByIdsFromDatabase(db, sessionId, ids, options)
}

export function getMessageHistoryPosition(
  sessionId: string,
  messageId: string,
): DbMessageHistoryPosition | null {
  const database = getDb()
  getSessionHistoryLineageHead(database, sessionId)
  requireContextCompactionSessionHistoryState(database, sessionId)
  const row = database.prepare(`
    SELECT id AS messageId, history_sequence AS historySequence
    FROM messages
    WHERE session_id = ? AND id = ?
  `).get(sessionId, messageId) as DbMessageHistoryPosition | undefined
  return row ?? null
}

export interface DbMessagePage {
  messages: DbMessage[]
  hasMore: boolean
  hasNewer?: boolean
  historyRevision: number
  firstHistorySequence: number | null
  lastHistorySequence: number | null
  rewindStatus?: SessionHistoryRewindStatus
}

export interface DbMessagePageRead {
  page: DbMessagePage
  canonicalRange: DbMessage[]
}

interface DbMessagePageInput {
  sessionId: string
  limit?: number
  beforeMessageId?: string | null
  afterMessageId?: string
  aroundMessageId?: string
}

function readAnchoredMessagePage(
  database: Database.Database,
  sessionId: string,
  anchorId: string,
  around: boolean,
  limit: number,
  projection: 'visible' | 'with_hidden',
  historyRevision: number,
  rewindStatus: SessionHistoryRewindStatus,
  imageOptions?: UnpackSessionImagesOptions,
): DbMessagePageRead {
  const visible = `session_id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}`
  const anchor = database.prepare(`SELECT history_sequence FROM messages WHERE ${visible} AND id = ?`)
    .pluck().get(sessionId, anchorId) as number | undefined
  const page = (positions: number[], after: number | undefined, hasMore: boolean): DbMessagePageRead => {
    const first = positions[0]
    const last = positions.at(-1)
    const includeHidden = projection === 'with_hidden'
    const rows = first === undefined ? [] : database.prepare(`
      SELECT ${DB_MESSAGE_SELECT_COLUMNS} FROM messages
      WHERE ${includeHidden ? 'session_id = ?' : visible} AND history_sequence >= ?
        ${after !== undefined ? 'AND history_sequence < ?' : ''}
      ORDER BY history_sequence ASC, rowid ASC
    `).all(sessionId, first, ...(after === undefined ? [] : [after])) as DbMessage[]
    const canonicalRange = unpackMessageRows(database, rows, { ...imageOptions, degradeCorrupted: true })
    const selected = new Set(positions)
    const messages = includeHidden ? canonicalRange.filter(row => selected.has(row.historySequence!)) : canonicalRange
    return { page: { messages, hasMore, hasNewer: after !== undefined, historyRevision,
      firstHistorySequence: first ?? null, lastHistorySequence: last ?? null, rewindStatus }, canonicalRange }
  }
  if (anchor === undefined) return page([], undefined, false)
  const readNewer = (sequence: number, count: number) => database.prepare(`
    SELECT history_sequence FROM messages WHERE ${visible} AND history_sequence > ?
    ORDER BY history_sequence ASC LIMIT ?
  `).pluck().all(sessionId, sequence, count) as number[]
  const readEarlier = (sequence: number, count: number, inclusive: boolean) => database.prepare(`
    SELECT history_sequence FROM messages WHERE ${visible} AND history_sequence ${inclusive ? '<=' : '<'} ?
    ORDER BY history_sequence DESC LIMIT ?
  `).pluck().all(sessionId, sequence, count).reverse() as number[]

  const readTurnBoundaryProbe = (
    direction: 'older' | 'newer',
    boundarySeq: number,
    batchLimit: number,
  ) => database.prepare(`
    SELECT history_sequence AS historySequence, role, metadata, tool_calls AS toolCalls, attachments
    FROM messages
    WHERE ${visible} AND history_sequence ${direction === 'older' ? '<' : '>'} ?
    ORDER BY history_sequence ${direction === 'older' ? 'DESC' : 'ASC'}, rowid ${direction === 'older' ? 'DESC' : 'ASC'}
    LIMIT ?
  `).all(sessionId, boundarySeq, batchLimit) as Array<{
    historySequence: number
    role: string
    metadata: string | null
    toolCalls: string | null
    attachments: string | null
  }>

  const extendBoundaryForTurnAndVoiceCall = (
    positions: number[],
    after: number | undefined,
    hasMore: boolean,
    extendHead: boolean,
  ): { positions: number[]; after: number | undefined; hasMore: boolean } => {
    if (limit < RENDERER_MESSAGE_PAGE_SIZE || positions.length === 0) {
      return { positions, after, hasMore }
    }
    let nextPositions = [...positions]
    let nextAfter = after
    let nextHasMore = hasMore
    const edgeRow = (seq: number) => database.prepare(`
      SELECT history_sequence AS historySequence, role, metadata, tool_calls AS toolCalls, attachments
      FROM messages WHERE ${visible} AND history_sequence = ? LIMIT 1
    `).get(sessionId, seq) as {
      historySequence: number
      role: string
      metadata: string | null
      toolCalls: string | null
      attachments: string | null
    } | undefined

    const batchSize = RENDERER_MESSAGE_PAGE_SIZE * 2
    if (extendHead && nextHasMore) {
      const headEdge = edgeRow(nextPositions[0]!)
      let headRole = headEdge?.role
      let headCallId = readSerializedDbMessageCoalescedVoiceCallId(headEdge ?? {})
      while (nextHasMore && (headCallId !== null || headRole !== 'user')) {
        const probe = readTurnBoundaryProbe('older', nextPositions[0]!, batchSize + 1)
        const moreBefore = probe.length > batchSize
        const slice = probe.slice(0, batchSize)
        const extra: number[] = []
        let stoppedOnBoundary = false
        for (const row of slice) {
          const rowCallId = readSerializedDbMessageCoalescedVoiceCallId(row)
          const continuesHeadCall = headCallId !== null && rowCallId === headCallId
          const needsOwningUser = headRole !== 'user'
          if (!continuesHeadCall && !needsOwningUser) {
            stoppedOnBoundary = true
            break
          }
          extra.push(row.historySequence)
          headRole = row.role
          headCallId = rowCallId
        }
        if (extra.length > 0) nextPositions = [...extra.reverse(), ...nextPositions]
        if (stoppedOnBoundary) {
          nextHasMore = true
          break
        }
        nextHasMore = moreBefore
        if (!moreBefore) break
      }
    }

    if (nextAfter !== undefined) {
      const tailEdge = edgeRow(nextPositions.at(-1)!)
      let tailCallId = readSerializedDbMessageCoalescedVoiceCallId(tailEdge ?? {})
      while (nextAfter !== undefined) {
        const probe = readTurnBoundaryProbe('newer', nextPositions.at(-1)!, batchSize + 1)
        const moreAfter = probe.length > batchSize
        const slice = probe.slice(0, batchSize)
        const extra: number[] = []
        let nextBoundary: number | undefined
        for (const row of slice) {
          const rowCallId = readSerializedDbMessageCoalescedVoiceCallId(row)
          const continuesTailCall = tailCallId !== null && rowCallId === tailCallId
          const continuesTurn = row.role !== 'user'
          if (continuesTailCall || continuesTurn) {
            extra.push(row.historySequence)
            if (!continuesTailCall) tailCallId = rowCallId
          } else {
            nextBoundary = row.historySequence
            break
          }
        }
        if (extra.length > 0) nextPositions = [...nextPositions, ...extra]
        if (nextBoundary !== undefined) {
          nextAfter = nextBoundary
          break
        } else if (moreAfter) {
          nextAfter = probe[batchSize]!.historySequence
        } else {
          nextAfter = undefined
          break
        }
      }
    }

    return { positions: nextPositions, after: nextAfter, hasMore: nextHasMore }
  }

  if (!around) {
    const newer = readNewer(anchor, limit + 1)
    const extended = extendBoundaryForTurnAndVoiceCall(newer.slice(0, limit), newer[limit], true, false)
    return page(extended.positions, extended.after, extended.hasMore)
  }
  const earlier = readEarlier(anchor, Math.ceil(limit / 2), true)
  const newer = readNewer(anchor, limit - earlier.length + 1)
  const next = newer.length > limit - earlier.length ? newer.pop() : undefined
  const fill = limit - earlier.length - newer.length
  const before = readEarlier(earlier[0]!, fill + 1, false)
  const extended = extendBoundaryForTurnAndVoiceCall(
    [...before.slice(before.length > fill ? 1 : 0), ...earlier, ...newer],
    next,
    before.length > fill,
    true,
  )
  return page(extended.positions, extended.after, extended.hasMore)
}

export function getMessagePageReadFromDatabase(database: Database.Database, input: DbMessagePageInput, projection: 'visible' | 'with_hidden', imageOptions?: UnpackSessionImagesOptions): DbMessagePageRead {
  const limit = Math.max(1, Math.min(RENDERER_MESSAGE_PAGE_SIZE, Math.trunc(
    input.limit ?? RENDERER_MESSAGE_PAGE_SIZE,
  )))
  // The projection is maintained atomically by every history mutation and is
  // rebuilt during startup recovery. Re-materializing the immutable rollout
  // here would parse the complete transcript before every bounded page read.
  getSessionHistoryLineageHead(database, input.sessionId)
  const historyRevision = requireContextCompactionSessionHistoryState(
    database,
    input.sessionId,
  ).revision
  const rewindStatus = readSessionHistoryRewindStatusInDatabase(database, input.sessionId)
  const anchor = input.aroundMessageId ?? input.afterMessageId
  if (anchor) return readAnchoredMessagePage(database, input.sessionId, anchor, input.aroundMessageId !== undefined,
    limit, projection, historyRevision, rewindStatus, imageOptions)
  const cursor = input.beforeMessageId
    ? database
        .prepare(`
          SELECT history_sequence AS historySequence
          FROM messages
          WHERE session_id = ? AND id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
        `)
        .get(input.sessionId, input.beforeMessageId) as { historySequence: number } | undefined
    : undefined
  if (input.beforeMessageId && !cursor) {
    return {
      page: {
        messages: [],
        hasMore: false,
        historyRevision,
        firstHistorySequence: null,
        lastHistorySequence: null,
        rewindStatus,
      },
      canonicalRange: [],
    }
  }
  const before = cursor ? 'AND history_sequence < ?' : ''
  const upperBound = cursor ? [cursor.historySequence] : []
  const selectVisible = (columns: string) => database.prepare(`
    SELECT ${columns} FROM messages
    WHERE session_id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE} ${before}
    ORDER BY history_sequence DESC, rowid DESC LIMIT ?
  `).all(input.sessionId, ...upperBound, limit + 1)

  let messages: DbMessage[]
  let canonicalRange: DbMessage[]
  let hasMore: boolean
  if (projection === 'with_hidden') {
    // Find the visible window from the index, then fetch each body (including hidden tool results) once.
    const positions = selectVisible('history_sequence AS sequence') as { sequence: number }[]
    hasMore = positions.length > limit
    const visible = new Set(positions.slice(0, limit).map(row => row.sequence))
    const first = positions[Math.min(positions.length, limit) - 1]?.sequence
    const rows = first === undefined ? [] : database.prepare(`
      SELECT ${DB_MESSAGE_SELECT_COLUMNS} FROM messages
      WHERE session_id = ? AND history_sequence >= ? ${before}
      ORDER BY history_sequence ASC, rowid ASC
    `).all(input.sessionId, first, ...upperBound) as DbMessage[]
    canonicalRange = unpackMessageRows(database, rows, { ...imageOptions, degradeCorrupted: true })
    messages = canonicalRange.filter(row => visible.has(row.historySequence!))
  } else {
    const rows = selectVisible(DB_MESSAGE_SELECT_COLUMNS) as DbMessage[]
    hasMore = rows.length > limit
    messages = unpackMessageRows(database, rows.slice(0, limit).reverse(), { degradeCorrupted: true })
    canonicalRange = messages
  }
  const shouldCoalesceTurnsAndVoice = input.limit === undefined || Math.trunc(input.limit) >= RENDERER_MESSAGE_PAGE_SIZE
  if (shouldCoalesceTurnsAndVoice && hasMore && messages.length > 0
    && (messages[0]!.role !== 'user' || messages.some(row => readSerializedDbMessageCoalescedVoiceCallId(row) !== null))) {
    const originalFirstSeq = messages[0]!.historySequence!
    let earliestSeq = originalFirstSeq
    let currentUnits = countTranscriptVisualUnits(messages, readSerializedDbMessageCoalescedVoiceCallId)
    let headRole = messages[0]!.role
    let activeHeadCallId = readSerializedDbMessageCoalescedVoiceCallId(messages[0]!)
    const extraVisibleSequences: number[] = []
    const batchSize = RENDERER_MESSAGE_PAGE_SIZE * 2
    const probeStmt = database.prepare(`
      SELECT history_sequence AS historySequence, role, metadata, tool_calls AS toolCalls, attachments
      FROM messages
      WHERE session_id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE} AND history_sequence < ?
      ORDER BY history_sequence DESC, rowid DESC
      LIMIT ?
    `)

    while (hasMore && (currentUnits < limit || activeHeadCallId !== null || headRole !== 'user')) {
      const probe = probeStmt.all(input.sessionId, earliestSeq, batchSize + 1) as Array<{
        historySequence: number
        role: string
        metadata: string | null
        toolCalls: string | null
        attachments: string | null
      }>
      const moreBeforeBatch = probe.length > batchSize
      const batch = probe.slice(0, batchSize)
      if (batch.length === 0) {
        hasMore = false
        break
      }
      let stoppedEarly = false
      for (const row of batch) {
        const rowCallId = readSerializedDbMessageCoalescedVoiceCallId(row)
        const continuesHeadCall = rowCallId !== null && rowCallId === activeHeadCallId
        const needsOwningUser = headRole !== 'user'
        if (!continuesHeadCall && !needsOwningUser && currentUnits >= limit) {
          stoppedEarly = true
          break
        }
        if (!continuesHeadCall) {
          currentUnits += 1
          activeHeadCallId = rowCallId
        }
        headRole = row.role
        extraVisibleSequences.push(row.historySequence)
        earliestSeq = row.historySequence
      }
      if (stoppedEarly) {
        hasMore = true
        break
      }
      hasMore = moreBeforeBatch
    }

    if (extraVisibleSequences.length > 0) {
      const extraVisibleSet = new Set(extraVisibleSequences)
      if (projection === 'with_hidden') {
        const extraCanonical = unpackMessageRows(database, database.prepare(`
          SELECT ${DB_MESSAGE_SELECT_COLUMNS} FROM messages
          WHERE session_id = ? AND history_sequence >= ? AND history_sequence < ?
          ORDER BY history_sequence ASC, rowid ASC
        `).all(input.sessionId, earliestSeq, originalFirstSeq) as DbMessage[], { ...imageOptions, degradeCorrupted: true })
        canonicalRange = [...extraCanonical, ...canonicalRange]
        messages = [...extraCanonical.filter(row => extraVisibleSet.has(row.historySequence!)), ...messages]
      } else {
        const extraRows = unpackMessageRows(database, database.prepare(`
          SELECT ${DB_MESSAGE_SELECT_COLUMNS} FROM messages
          WHERE session_id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE} AND history_sequence >= ? AND history_sequence < ?
          ORDER BY history_sequence ASC, rowid ASC
        `).all(input.sessionId, earliestSeq, originalFirstSeq) as DbMessage[], { degradeCorrupted: true })
        messages = [...extraRows, ...messages]
        canonicalRange = messages
      }
    }
  }
  return {
    page: {
      messages,
      hasMore,
      historyRevision,
      firstHistorySequence: messages[0]?.historySequence ?? null,
      lastHistorySequence: messages.at(-1)?.historySequence ?? null,
      rewindStatus,
    },
    canonicalRange,
  }
}

export function getMessagePageFromDatabase(database: Database.Database, input: DbMessagePageInput): DbMessagePage {
  return getMessagePageReadFromDatabase(database, input, 'visible').page
}

export function getMessagePage(input: DbMessagePageInput): DbMessagePage {
  return getMessagePageFromDatabase(getDb(), input)
}

/**
 * One-shot Main startup repair. No renderer bytes are accepted: Main discovers
 * incomplete assistant rows and deterministically changes only completion,
 * interrupted tool state, and the host-restart marker.
 */
export function recoverInterruptedMessagesAfterHostRestart(): DbSessionHistoryMutationResult[] {
  const database = getDb()
  return recoverInterruptedMessagesAfterHostRestartInDatabase(database, {
    messageSelectColumns: DB_MESSAGE_SELECT_COLUMNS,
    synchronizeCompletedProjection: rebuildCompletedMessageProjectionFromCurrentRollout,
    clearDurableProviderHistoryAuthority: clearDurableProviderHistoryAuthorityForMutation,
    bumpSessionHistoryRevision,
    updateSessionMessageCount: updateSessionMessageCountAfterHistoryMutation,
    recordCompletedMessage: (target, sessionId, messageId) => {
      const message = persistedMessageMutationRow(target, sessionId, messageId)
      if (!message) throw new Error(`Cannot record recovered message "${messageId}" in history.`)
      appendSessionHistoryMessageSnapshot(target, { sessionId, message })
    },
    buildSessionHistoryMutationResult: sessionHistoryMutationResult,
  })
}

export type { ActiveTurnInterruptionInput }

export function terminalizeInterruptedAssistantTurn(
  input: ActiveTurnInterruptionInput,
): DbSessionHistoryMutationWithSessionResult | null {
  const database = getDb()
  return database.transaction(() => {
    assertHarnessSessionTranscriptOwnerInDatabase(database, input.sessionId, 'legacy')
    getSessionHistoryLineageHead(database, input.sessionId)
    const result = terminalizeInterruptedAssistantTurnInDatabase(database, input, {
      synchronizeCompletedProjection: rebuildCompletedMessageProjectionFromCurrentRollout,
      ensureHistoryState: requireContextCompactionSessionHistoryState,
      clearDurableProviderHistoryAuthority: clearDurableProviderHistoryAuthorityForMutation,
      recordCompletedMessage: (target, sessionId, messageId) => {
        const message = persistedMessageMutationRow(target, sessionId, messageId)
        if (!message) {
          throw new Error(`Cannot record interrupted message "${messageId}" in history.`)
        }
        appendSessionHistoryMessageSnapshot(target, { sessionId, message })
      },
      bumpSessionHistoryRevision,
      updateSessionMessageCount: updateSessionMessageCountAfterHistoryMutation,
      buildSessionHistoryMutationResult: sessionHistoryMutationResult,
    })
    if (!result) return null
    const session = getSessionByIdFromDatabase(database, input.sessionId)
    if (!session) {
      throw new Error(`Cannot load session "${input.sessionId}" after interrupted turn mutation.`)
    }
    return { ...result, session }
  })()
}

function requireSessionMessageForHistoryMutation(
  database: Database.Database,
  sessionId: string,
  messageId: string,
): PersistedMessageMutationRow {
  const normalizedSessionId = sessionId.trim()
  const normalizedMessageId = messageId.trim()
  if (!normalizedSessionId || !normalizedMessageId) {
    throw new Error('Session history mutation requires non-empty session and message identities.')
  }
  const message = persistedMessageMutationRow(
    database,
    normalizedSessionId,
    normalizedMessageId,
  )
  if (!message) {
    throw new Error(
      `Message "${normalizedMessageId}" does not belong to session "${normalizedSessionId}".`,
    )
  }
  if (!Number.isSafeInteger(message.historySequence) || message.historySequence < 1) {
    throw new Error(`Message "${normalizedMessageId}" has no durable history position.`)
  }
  return message
}

function parseMessageMetadataForHistoryMutation(
  raw: string | null,
  messageId: string,
): Record<string, unknown> {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Message "${messageId}" has invalid metadata JSON.`, { cause: error })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Message "${messageId}" metadata is not an object.`)
  }
  return { ...(parsed as Record<string, unknown>) }
}

function sessionHistoryMutationResult(
  database: Database.Database,
  sessionId: string,
  messageCount: number,
): DbSessionHistoryMutationResult {
  const state = requireContextCompactionSessionHistoryState(database, sessionId)
  return {
    sessionId,
    messageCount,
    historyRevision: state.revision,
    messagePage: getMessagePageFromDatabase(database, {
      sessionId,
      limit: RENDERER_MESSAGE_PAGE_SIZE,
    }),
  }
}

/**
 * Main-owned edit-and-resend boundary. Only the current `messages` projection
 * is edited in place; immutable lineage keeps the previous head and publishes
 * the edited transcript on a child rollout.
 */
export function editSessionUserMessageAndTruncate(input: {
  sessionId: string
  messageId: string
  content: string
  timestamp?: number
}): DbSessionHistoryMutationResult {
  const sessionId = input.sessionId.trim()
  const messageId = input.messageId.trim()
  const content = input.content.trim()
  const timestamp = typeof input.timestamp === 'number' && Number.isFinite(input.timestamp)
    ? Math.max(0, Math.floor(input.timestamp))
    : Date.now()
  const database = getDb()
  assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
  rebuildCompletedMessageProjectionFromCurrentRollout(database, sessionId)
  const preflightTarget = requireSessionMessageForHistoryMutation(database, sessionId, messageId)
  if (preflightTarget.role !== 'user') {
    throw new Error(`Message "${messageId}" is not an editable user message.`)
  }
  if (!content && !hasValidPersistedUserTurnAttachments(preflightTarget.attachments) && !hasPersistedUserTurnQuoteContent(preflightTarget.metadata)) {
    throw new Error('Edited user message content cannot be empty.')
  }
  parseMessageMetadataForHistoryMutation(preflightTarget.metadata, messageId)
  revokeMainSessionRuntimeAuthority(sessionId, 'messages_cleared')
  return database.transaction(() => {
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
    const target = requireSessionMessageForHistoryMutation(database, sessionId, messageId)
    if (target.role !== 'user') {
      throw new Error(`Message "${messageId}" is not an editable user message.`)
    }
    if (!content && !hasValidPersistedUserTurnAttachments(target.attachments) && !hasPersistedUserTurnQuoteContent(target.metadata)) {
      throw new Error('Edited user message content cannot be empty.')
    }
    forkSessionHistoryRollout(database, {
      sessionId,
      baseHistorySequenceExclusive: target.historySequence,
      operation: 'edit_resend',
      boundaryMessageId: messageId,
    })
    clearDurableProviderHistoryAuthorityForMutation(database, sessionId)
    const metadata = parseMessageMetadataForHistoryMutation(target.metadata, messageId)
    // Renderer-owned modelContent is never Provider history authority.
    delete metadata.modelContent
    database.prepare(`
      DELETE FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
      WHERE session_id = ? AND message_id = ?
    `).run(sessionId, messageId)
    database.prepare(`
      DELETE FROM messages
      WHERE session_id = ? AND history_sequence > ?
    `).run(sessionId, target.historySequence)
    const updated = database.prepare(`
      UPDATE messages
      SET content = ?, timestamp = ?, is_complete = 1, metadata = ?
      WHERE session_id = ? AND id = ? AND history_sequence = ?
    `).run(
      content,
      timestamp,
      Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null,
      sessionId,
      messageId,
      target.historySequence,
    )
    if (updated.changes !== 1) {
      throw new Error(`Cannot edit durable user message "${messageId}".`)
    }
    const editedMessage = persistedMessageMutationRow(database, sessionId, messageId)
    if (!editedMessage) throw new Error(`Cannot record edited message "${messageId}" in history.`)
    appendSessionHistoryMessageSnapshot(database, {
      sessionId,
      message: editedMessage,
      now: timestamp,
    })
    invalidateContextCompactionCheckpointsFromSequence(
      database,
      sessionId,
      target.historySequence,
    )
    bumpSessionHistoryRevision(database, sessionId)
    const messageCount = updateSessionMessageCountAfterHistoryMutation(
      database,
      sessionId,
      timestamp,
    )
    return sessionHistoryMutationResult(database, sessionId, messageCount)
  })()
}

/** Truncates the current projection and publishes the prefix on a child rollout. */
export function truncateSessionMessagesFrom(input: {
  sessionId: string
  messageId: string
  timestamp?: number
  prepareReplayUser?: boolean
}, verifiedLastSequence?: number): DbSessionHistoryTruncateResult {
  const sessionId = input.sessionId.trim()
  const messageId = input.messageId.trim()
  const timestamp = typeof input.timestamp === 'number' && Number.isFinite(input.timestamp)
    ? Math.max(0, Math.floor(input.timestamp))
    : Date.now()
  const database = getDb()
  assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
  // A rewind has already synchronized this projection inside its enclosing transaction.
  if (verifiedLastSequence === undefined) rebuildCompletedMessageProjectionFromCurrentRollout(database, sessionId)
  const preflightTarget = requireSessionMessageForHistoryMutation(database, sessionId, messageId)
  if (input.prepareReplayUser && preflightTarget.role !== 'assistant') {
    throw new Error(`Message "${messageId}" is not an assistant response that can be regenerated.`)
  }
  if (input.prepareReplayUser) {
    const preflightReplayUser = database.prepare(`
      SELECT id, metadata
      FROM messages
      WHERE session_id = ? AND role = 'user' AND history_sequence < ?
      ORDER BY history_sequence DESC, rowid DESC
      LIMIT 1
    `).get(sessionId, preflightTarget.historySequence) as {
      id: string
      metadata: string | null
    } | undefined
    if (!preflightReplayUser) {
      throw new Error(`Assistant message "${messageId}" has no durable user turn to replay.`)
    }
    parseMessageMetadataForHistoryMutation(
      preflightReplayUser.metadata,
      preflightReplayUser.id,
    )
  }
  revokeMainSessionRuntimeAuthority(sessionId, 'messages_cleared')
  return database.transaction(() => {
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
    const target = requireSessionMessageForHistoryMutation(database, sessionId, messageId)
    if (input.prepareReplayUser && target.role !== 'assistant') {
      throw new Error(`Message "${messageId}" is not an assistant response that can be regenerated.`)
    }
    clearDurableProviderHistoryAuthorityForMutation(database, sessionId)
    const storedUser = database.prepare(`
      SELECT id, content, attachments, metadata, history_sequence AS historySequence
      FROM messages
      WHERE session_id = ?
        AND role = 'user'
        AND history_sequence < ?
      ORDER BY history_sequence DESC, rowid DESC
      LIMIT 1
    `).get(sessionId, target.historySequence) as (DbSessionHistoryReplayUser & {
      metadata?: string | null
      historySequence: number
    }) | undefined
    const replayUser = storedUser && unpackSessionImages(
      database,
      [sessionId, storedUser.id],
      unpackSessionTexts(database, [sessionId, storedUser.id], storedUser),
    )
    if (input.prepareReplayUser && !replayUser) {
      throw new Error(`Assistant message "${messageId}" has no durable user turn to replay.`)
    }
    const lineageOperation = input.prepareReplayUser ? 'regenerate' : 'revert'
    forkSessionHistoryRollout(database, {
      sessionId,
      baseHistorySequenceExclusive: target.historySequence,
      verifiedLastSequence,
      operation: lineageOperation,
      boundaryMessageId: messageId,
    })
    let replayModelContent: string | undefined
    if (input.prepareReplayUser && replayUser) {
      const metadata = parseMessageMetadataForHistoryMutation(
        replayUser.metadata ?? null,
        replayUser.id,
      )
      const projection = database.prepare(`
        SELECT
          history_sequence AS historySequence,
          schema_version AS schemaVersion,
          projection_key AS projectionKey,
          persisted_content_hash AS persistedContentHash,
          summary_safe_content AS summarySafeContent,
          summary_safe_content_hash AS summarySafeContentHash
        FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
        WHERE session_id = ? AND message_id = ?
      `).get(sessionId, replayUser.id) as {
        historySequence: number
        schemaVersion: number
        projectionKey: string
        persistedContentHash: string
        summarySafeContent: string
        summarySafeContentHash: string
      } | undefined
      const validProjectionSummary = projection
        && projection.historySequence === replayUser.historySequence
        && projection.schemaVersion === MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION
        && projection.projectionKey === MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY
        && projection.persistedContentHash === hashMainProviderUserContent(replayUser.content)
        && projection.summarySafeContentHash
          === hashMainProviderUserContent(projection.summarySafeContent)
        ? projection.summarySafeContent
        : undefined
      replayModelContent = validProjectionSummary ?? replayUser.content
      delete metadata.modelContent
      database.prepare(`
        UPDATE messages
        SET metadata = ?
        WHERE session_id = ? AND id = ? AND history_sequence = ?
      `).run(
        Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null,
        sessionId,
        replayUser.id,
        replayUser.historySequence,
      )
      database.prepare(`
        DELETE FROM ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}
        WHERE session_id = ? AND message_id = ?
      `).run(sessionId, replayUser.id)
    }
    invalidateContextCompactionCheckpointsFromSequence(
      database,
      sessionId,
      input.prepareReplayUser && replayUser
        ? replayUser.historySequence
        : target.historySequence,
    )
    const deleted = database.prepare(`
      DELETE FROM messages
      WHERE session_id = ? AND history_sequence >= ?
    `).run(sessionId, target.historySequence)
    if (deleted.changes < 1) {
      throw new Error(`Cannot truncate session history from message "${messageId}".`)
    }
    if (input.prepareReplayUser && replayUser) {
      const replayMessage = persistedMessageMutationRow(database, sessionId, replayUser.id)
      if (!replayMessage) {
        throw new Error(`Cannot record replay message "${replayUser.id}" in history.`)
      }
      appendSessionHistoryMessageSnapshot(database, {
        sessionId,
        message: replayMessage,
        now: timestamp,
      })
    }
    bumpSessionHistoryRevision(database, sessionId)
    const messageCount = updateSessionMessageCountAfterHistoryMutation(
      database,
      sessionId,
      timestamp,
    )
    return {
      ...sessionHistoryMutationResult(database, sessionId, messageCount),
      ...(input.prepareReplayUser && replayUser
        ? {
            replayUser: {
              id: replayUser.id,
              content: replayUser.content,
              ...(replayModelContent ? { modelContent: replayModelContent } : {}),
              attachments: replayUser.attachments,
            },
          }
        : {}),
    }
  })()
}

function requireBranchableMessageForHistoryMutation(
  database: Database.Database,
  sessionId: string,
  messageId: string,
): PersistedMessageMutationRow {
  const boundary = requireSessionMessageForHistoryMutation(database, sessionId, messageId)
  if (boundary.role !== 'user' && boundary.role !== 'assistant') {
    throw new Error(`Message "${messageId}" cannot be used as a session branch boundary.`)
  }
  if (boundary.isComplete !== 1) {
    throw new Error(`Message "${messageId}" must be complete before it can be branched.`)
  }
  return boundary
}

function loadBranchSourcePrefix(
  database: Database.Database,
  sourceSessionId: string,
  boundary: PersistedMessageMutationRow,
): DbMessage[] {
  const messages = database.prepare(`
    SELECT ${DB_MESSAGE_SELECT_COLUMNS}
    FROM messages
    WHERE session_id = ? AND history_sequence <= ?
    ORDER BY history_sequence ASC, rowid ASC
  `).all(sourceSessionId, boundary.historySequence) as DbMessage[]
  if (messages.length === 0 || messages.at(-1)?.id !== boundary.id) {
    throw new Error(`Cannot resolve complete branch prefix through "${boundary.id}".`)
  }
  return messages.map(row => unpackMessageRow(database, row))
}

function loadCanonicalBranchSourcePrefix(
  database: Database.Database,
  sourceSessionId: string,
  boundary: PersistedMessageMutationRow,
): DbMessage[] {
  const messages = materializeSessionHistoryRollout(database, {
    sessionId: sourceSessionId,
  }).filter((message) => message.historySequence <= boundary.historySequence)
  if (messages.length === 0 || messages.at(-1)?.id !== boundary.id) {
    throw new Error(`Cannot resolve canonical branch prefix through "${boundary.id}".`)
  }
  return messages.map((message) => ({
    id: message.id,
    sessionId: message.sessionId,
    role: message.role,
    content: message.content,
    backendType: message.backendType,
    modelId: message.modelId,
    modelLabel: message.modelLabel,
    providerLabel: message.providerLabel,
    thinking: message.thinking ?? undefined,
    timestamp: message.timestamp,
    historySequence: message.historySequence,
    isComplete: true,
    agentName: message.agentName ?? undefined,
    segments: message.segments ?? undefined,
    toolCalls: message.toolCalls ?? undefined,
    attachments: message.attachments ?? undefined,
    metadata: message.metadata,
  }))
}

function assertBranchSourceExists(database: Database.Database, sourceSessionId: string): void {
  const source = database.prepare('SELECT 1 AS present FROM sessions WHERE id = ?')
    .get(sourceSessionId) as { present: 1 } | undefined
  if (!source) throw new Error(`Branch source session "${sourceSessionId}" does not exist.`)
  assertHarnessSessionTranscriptOwnerInDatabase(database, sourceSessionId, 'legacy')
  requireExistingSessionHistory(database, sourceSessionId)
}

function assertBranchTargetDoesNotExist(database: Database.Database, targetSessionId: string): void {
  const target = database.prepare('SELECT 1 AS present FROM sessions WHERE id = ?')
    .get(targetSessionId) as { present: 1 } | undefined
  if (target) throw new Error(`Branch target session "${targetSessionId}" already exists.`)
}

function normalizeBranchSessionTimestamp(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : fallback
}

/**
 * Atomically creates a new branch session whose canonical history shares the
 * immutable source prefix through a HistoryPosition. The messages table is a
 * target-owned projection; the canonical ancestor is not copied or rewritten.
 * The target id is create-only: an existing row is always a conflict.
 */
function resolveBranchBoundaryMessageId(
  database: Database.Database,
  sourceSessionId: string,
  explicitThroughMessageId: string | undefined,
): string {
  if (explicitThroughMessageId !== undefined) return explicitThroughMessageId
  const latest = database.prepare(`
    SELECT id
    FROM messages
    WHERE session_id = ?
    ORDER BY history_sequence DESC, rowid DESC
    LIMIT 1
  `).get(sourceSessionId) as { id?: unknown } | undefined
  if (typeof latest?.id !== 'string' || !latest.id.trim()) {
    throw new Error(`Session "${sourceSessionId}" has no messages to branch.`)
  }
  return latest.id
}

export function createSessionBranchThrough(input: {
  sourceSessionId: string
  targetSession: DbSessionBranchCreateTarget
  throughMessageId?: string
  timestamp?: number
  permissionModeSeed?: HbsNewSessionPermissionModeId
}): DbSessionHistoryBranchResult {
  const sourceSessionId = input.sourceSessionId.trim()
  const targetSessionId = input.targetSession.id.trim()
  const explicitThroughMessageId = input.throughMessageId === undefined
    ? undefined
    : input.throughMessageId.trim()
  if (
    !sourceSessionId
    || !targetSessionId
    || (input.throughMessageId !== undefined && !explicitThroughMessageId)
  ) {
    throw new Error('Session branch requires source, target, and message identities.')
  }
  const checkpointRetention = explicitThroughMessageId === undefined
    ? 'through_boundary' as const
    : 'before_boundary' as const
  if (sourceSessionId === targetSessionId) {
    throw new Error('Session branch target must differ from its source.')
  }
  const timestamp = typeof input.timestamp === 'number' && Number.isFinite(input.timestamp)
    ? Math.max(0, Math.floor(input.timestamp))
    : Date.now()
  const database = getDb()

  // All deterministic validation happens before revocation. The transaction
  // repeats these checks so an observer cannot turn stale preflight evidence
  // into permission to overwrite or branch a different durable row.
  assertBranchSourceExists(database, sourceSessionId)
  assertBranchTargetDoesNotExist(database, targetSessionId)
  rebuildCompletedMessageProjectionFromCurrentRollout(database, sourceSessionId)
  const preflightBoundaryId = resolveBranchBoundaryMessageId(
    database,
    sourceSessionId,
    explicitThroughMessageId,
  )
  const preflightBoundary = requireBranchableMessageForHistoryMutation(
    database,
    sourceSessionId,
    preflightBoundaryId,
  )
  const preflightMessages = loadBranchSourcePrefix(database, sourceSessionId, preflightBoundary)
  loadPortableSessionBranchUserContent(database, preflightMessages.map((message) => ({
    id: message.id,
    sessionId: sourceSessionId,
    role: message.role,
    content: message.content,
    historySequence: Number(message.historySequence),
  })))
  revokeMainSessionRuntimeAuthority(targetSessionId, 'messages_cleared')

  return database.transaction(() => {
    assertBranchSourceExists(database, sourceSessionId)
    assertBranchTargetDoesNotExist(database, targetSessionId)
    const throughMessageId = resolveBranchBoundaryMessageId(
      database,
      sourceSessionId,
      explicitThroughMessageId,
    )
    const boundary = requireBranchableMessageForHistoryMutation(
      database,
      sourceSessionId,
      throughMessageId,
    )
    const sourceLineage = rebuildCompletedMessageProjectionFromCurrentRollout(
      database,
      sourceSessionId,
    )
    const sourcePrefix = resolveSessionHistoryPrefixBeforeSequence(database, {
      sessionId: sourceSessionId,
      historySequenceExclusive: boundary.historySequence + 1,
    })

    const createdAt = normalizeBranchSessionTimestamp(input.targetSession.createdAt, timestamp)
    const updatedAt = normalizeBranchSessionTimestamp(input.targetSession.updatedAt, createdAt)
    const rendererMetadata = preserveMainReservedSessionMetadataInDatabase(
      database,
      targetSessionId,
      input.targetSession.metadata,
    )
    const authoritativeBranchMetadata = {
      ...(rendererMetadata ?? {}),
      parentSessionId: sourceSessionId,
      branchedFromMessageId: throughMessageId,
    }
    const metadata = withInheritedEnvironmentAttachments(
      sourceSessionId,
      withInitialPermissionModeSeed(authoritativeBranchMetadata, input.permissionModeSeed),
    )
    const insertedSession = database.prepare(`
      INSERT INTO sessions (id, title, created_at, updated_at, message_count, metadata)
      VALUES (?, ?, ?, ?, 0, ?)
    `).run(
      targetSessionId,
      input.targetSession.title,
      createdAt,
      updatedAt,
      stringifyHarnessTranscriptOwnerSeededMetadata(metadata, 'legacy'),
    )
    if (insertedSession.changes !== 1) {
      throw new Error(`Cannot create branch target session "${targetSessionId}".`)
    }
    assertHarnessSessionTranscriptOwnerInDatabase(database, targetSessionId, 'legacy')
    const insertedSecurityInstance = database.prepare(`
      INSERT INTO session_security_instances (session_id, instance_id)
      VALUES (?, lower(hex(randomblob(16))))
    `).run(targetSessionId)
    if (insertedSecurityInstance.changes !== 1) {
      throw new Error(`Cannot create security instance for branch session "${targetSessionId}".`)
    }

    const sourceMessages = loadCanonicalBranchSourcePrefix(
      database,
      sourceSessionId,
      boundary,
    )
    const portableUserContent = loadPortableSessionBranchUserContent(
      database,
      sourceMessages.map((message) => ({
        id: message.id,
        sessionId: sourceSessionId,
        role: message.role,
        content: message.content,
        historySequence: Number(message.historySequence),
      })),
    )
    initializeContextCompactionSessionHistoryState(database, targetSessionId)
    initializeSessionHistoryLineageFromHistoryPosition(database, {
      sessionId: targetSessionId,
      historyBase: sourcePrefix.position,
      replayMessages: sourcePrefix.replayMessages,
      operation: 'branch_reference',
      originSessionId: sourceSessionId,
      originRolloutId: sourceLineage.rolloutId,
      boundaryMessageId: throughMessageId,
      now: timestamp,
    })
    rebuildCompletedMessageProjectionFromCurrentRollout(database, targetSessionId)
    const targetMessages = materializeSessionHistoryRollout(database, {
      sessionId: targetSessionId,
    })
    if (
      targetMessages.length !== sourceMessages.length
      || targetMessages.at(-1)?.id !== boundary.id
    ) {
      throw new Error(`Cannot materialize branch projection through "${boundary.id}".`)
    }
    targetMessages.forEach((target) => {
      const portableProjection = portableUserContent.get(target.id)
      if (portableProjection) {
        insertPortableSessionBranchUserContent({
          database,
          source: portableProjection,
          targetSessionId,
          targetMessageId: target.id,
          targetHistorySequence: target.historySequence,
          targetPersistedContent: target.content,
          timestamp,
        })
      }
    })
    const revisionUpdate = database.prepare(`
      UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
      SET revision = revision + 1, next_sequence = MAX(next_sequence, ?)
      WHERE session_id = ?
    `).run(boundary.historySequence + 1, targetSessionId)
    if (revisionUpdate.changes !== 1) {
      throw new Error(`Cannot advance branch history for session "${targetSessionId}".`)
    }
    const targetHistoryState = requireContextCompactionSessionHistoryState(
      database,
      targetSessionId,
    )
    rebindSessionBranchContextCompaction({
      database,
      sourceSessionId,
      targetSessionId,
      boundaryHistorySequence: boundary.historySequence,
      targetHistoryRevision: targetHistoryState.revision,
      timestamp,
      checkpointRetention,
    })
    const messageCount = updateSessionMessageCountAfterHistoryMutation(
      database,
      targetSessionId,
      timestamp,
    )
    const targetSession = database.prepare(`
      SELECT id, title, created_at as createdAt, updated_at as updatedAt,
             (SELECT MAX(timestamp) FROM messages WHERE messages.session_id = sessions.id) as lastMessageAt,
             message_count as messageCount, metadata
      FROM sessions
      WHERE id = ?
    `).get(targetSessionId) as RawSessionRow | undefined
    if (!targetSession) {
      throw new Error(`Cannot read created branch session "${targetSessionId}".`)
    }
    return {
      ...sessionHistoryMutationResult(database, targetSessionId, messageCount),
      sourceSessionId,
      throughMessageId,
      session: toDbSession(targetSession),
    }
  })()
}

/** Explicit clear is a privacy boundary: projection and retained lineage are purged. */
export function clearMessages(sessionId: string): void {
  const database = getDb()
  assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
  assertSelectionAiPersistedRunGenericHistoryRewriteAllowed(sessionId)
  assertSessionHistoryLineageDeletable(database, [sessionId])
  revokeMainSessionRuntimeAuthority(sessionId, 'messages_cleared')
  database.transaction(() => {
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
    clearDurableProviderHistoryAuthorityForMutation(database, sessionId)
    clearSessionMessagesAndContextCompactionCheckpoints(database, sessionId)
    resetSessionHistoryLineage(database, sessionId)
    database.prepare('DELETE FROM prediction_batches WHERE session_id=?').run(sessionId)
    updateSessionMessageCountAfterHistoryMutation(database, sessionId, Date.now())
  })()
}
