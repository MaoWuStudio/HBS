// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'
import { checkArchivedChatFile } from './chat-stored-file'
import { requireContextCompactionSessionHistoryState } from './database/context-compaction-schema'
import { readCoreForeignKeyFaults } from './database/hbs-harness-storage-schema'
import { loadHbsHarnessCoreSnapshotInDatabase } from './database/hbs-harness-storage'
import {
  getSessionHistoryLineageHead, materializeSessionHistoryRollout, rebuildCompletedMessageProjectionFromCurrentRollout,
} from './database/session-history-lineage'
import { ensureVerifiedImageCache } from './database/session-image-storage'
import { ensureVerifiedTextCache } from './database/session-text-storage'
import { ensureWorkbenchSchema, inspectWorkbenchVersion } from './database/workbench-schema'

// This is an offline session archive. Do not copy the rest of .config (tokens,
// provider credentials), arbitrary workspace paths, or previous backups.
const assetRoots = [
  'chat-original-files', 'annotation-attachment-drafts', 'ui-bundles', 'ui-state', 'session-ui-drafts',
  '.cache/voice-call-recordings', '.cache/dictation-recordings',
]
const dbPath = '.config/workbench.db'
const manifestPath = 'workbench-backup.json'

function requireDirectory(directory: string) {
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('workbench_directory_required')
}

function requireFile(filename: string) {
  const stat = fs.lstatSync(filename, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('workbench_regular_file_required')
  return stat
}

function readOnlyDatabase(filename: string) {
  requireFile(filename)
  for (const suffix of ['-shm', '-wal', '-journal']) {
    if (fs.lstatSync(filename + suffix, { throwIfNoEntry: false })) requireFile(filename + suffix)
  }
  return new Database(filename, { readonly: true, fileMustExist: true })
}

function sourceDatabase(root: string) {
  requireDirectory(path.join(root, '.config'))
  return readOnlyDatabase(path.join(root, dbPath))
}

function coreSessions(database: Database.Database) {
  return database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hbs_harness_core_session_state'").get()
    ? database.prepare('SELECT 1 FROM hbs_harness_core_session_state WHERE session_id=?') : undefined
}

function checkRecording(root: string, serialized: unknown) {
  if (typeof serialized !== 'string') return false
  const file = readChatStoredFile(JSON.parse(serialized))
  if (!file || file.mediaDelivery !== 'video') return false
  const filename = path.join(root, 'chat-original-files', file.id)
  if (requireFile(filename).size !== BigInt(file.byteLength)) return false
  const digest = createHash('sha256')
  const buffer = Buffer.allocUnsafe(64 * 1024)
  const fd = fs.openSync(filename, 'r')
  try {
    for (;;) {
      const n = fs.readSync(fd, buffer)
      if (!n) break
      digest.update(buffer.subarray(0, n))
    }
  } finally { fs.closeSync(fd) }
  const hash = digest.digest('hex')
  return file.sha256 === 'sha256:' + hash && checkArchivedChatFile(filename, hash, false)
}

function health(database: Database.Database, root: string) {
  return database.transaction(() => {
    const version = inspectWorkbenchVersion(database)
    if (database.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('workbench_integrity_check_failed')
    const faults = readCoreForeignKeyFaults(database)
    const issues: { sessionId: string; issue: string }[] = []
    for (const [sessionId, table] of faults) issues.push({ sessionId, issue: 'foreign_key_check:' + table })
    if (version >= 2) {
      const mismatches = database.prepare(`SELECT s.id FROM sessions s
        LEFT JOIN session_activity a ON a.session_id = s.id
        WHERE a.activity_at IS NOT COALESCE((SELECT MAX(timestamp) FROM messages WHERE session_id = s.id), s.updated_at)
        ORDER BY s.id`).pluck().all() as string[]
      for (const sessionId of mismatches) issues.push({ sessionId, issue: 'session_activity_invalid' })
    }
    if (version >= 5) {
      for (const row of database.prepare('SELECT session_id, stored_file FROM session_recordings').iterate()) {
        if (!row || typeof row !== 'object' || !('session_id' in row) || typeof row.session_id !== 'string') continue
        try { if ('stored_file' in row && checkRecording(root, row.stored_file)) continue } catch { /* isolate damaged originals */ }
        issues.push({ sessionId: row.session_id, issue: 'session_recording_invalid' })
      }
    }
    const core = coreSessions(database)
    const sessions = database.prepare('SELECT id FROM sessions ORDER BY id').pluck().all() as string[]
    for (const sessionId of sessions) {
      if (faults.has(sessionId)) continue
      try {
        requireContextCompactionSessionHistoryState(database, sessionId)
        if (core?.get(sessionId)) loadHbsHarnessCoreSnapshotInDatabase(database, sessionId)
        else materializeSessionHistoryRollout(database, { sessionId })
      } catch (error) {
        if (error instanceof Database.SqliteError) throw error
        issues.push({ sessionId, issue: 'session_history_invalid' })
      }
    }
    const violations = database.prepare('SELECT count(*) FROM pragma_foreign_key_check').pluck().get() as number
    return { sessions: sessions.length, violations, issues }
  }).deferred()
}

export function checkWorkbench(root: string) {
  const database = sourceDatabase(root)
  try { return health(database, root) }
  finally { database.close() }
}

async function hashFile(filename: string) {
  const before = requireFile(filename)
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk)
  const after = requireFile(filename)
  if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs
    || before.size !== after.size) throw new Error('workbench_file_changed')
  return hash.digest('hex')
}

// Walk actual directories. Never interpret manifest entries as filesystem paths.
function* assetFiles(root: string): Generator<string> {
  function* walk(relative: string): Generator<string> {
    const directory = path.join(root, relative)
    requireDirectory(directory)
    for (const name of fs.readdirSync(directory).sort()) {
      const child = relative + '/' + name
      const filename = path.join(root, child)
      if (fs.lstatSync(filename).isDirectory()) yield* walk(child)
      else {
        requireFile(filename)
        yield child
      }
    }
  }
  for (const relative of assetRoots) {
    const parent = path.dirname(path.join(root, relative))
    if (!fs.lstatSync(parent, { throwIfNoEntry: false })) continue
    requireDirectory(parent)
    if (fs.lstatSync(path.join(root, relative), { throwIfNoEntry: false })) yield* walk(relative)
  }
}

async function copyArchiveAssets(source: string, target: string) {
  const hash = createHash('sha256')
  const originals = new Map<string, string>()
  hash.update(JSON.stringify([dbPath, await hashFile(path.join(target, dbPath))]))
  let count = 1
  for (const relative of assetFiles(source)) {
    const from = path.join(source, relative)
    const to = path.join(target, relative)
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
    const digest = await hashFile(to)
    if (await hashFile(from) !== digest) throw new Error('workbench_asset_copy_mismatch')
    if (/^chat-original-files\/[0-9a-f]{32}$/u.test(relative)) originals.set(path.basename(relative), digest)
    hash.update(JSON.stringify([relative, digest]))
    count++
  }
  return { manifest: { format: 'hbs-session-backup/1', files: count, sha256: hash.digest('hex') }, originals }
}

// A damaged receipt already present in a source profile must not make every
// other session unrestorable. Retain it verbatim and never grant it a new identity.
function attachmentReport(staging: string, originals: ReadonlyMap<string, string>, rebind: boolean) {
  const directory = path.join(staging, 'chat-original-files')
  let unavailableAttachments = 0
  if (fs.existsSync(directory)) {
    const names = new Set(fs.readdirSync(directory))
    for (const [name, digest] of originals) {
      if (!names.has(name + '.json') || !checkArchivedChatFile(path.join(directory, name), digest, rebind)) {
        unavailableAttachments++
      }
    }
    for (const name of names) {
      if (/^[0-9a-f]{32}\.json$/u.test(name) && !originals.has(name.slice(0, -5))) unavailableAttachments++
    }
  }
  return unavailableAttachments ? { unavailableAttachments } : {}
}

async function copyDatabase(database: Database.Database, staging: string) {
  const filename = path.join(staging, dbPath)
  await database.backup(filename)
  const copy = new Database(filename, { fileMustExist: true })
  try {
    // A portable archive has exactly one SQLite file, with no live WAL.
    if (copy.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
      throw new Error('workbench_snapshot_not_standalone')
    }
  } finally { copy.close() }
}

async function publish<T>(source: string, destination: string, build: (directory: string) => Promise<T>) {
  const parent = fs.realpathSync(path.dirname(path.resolve(destination)))
  const output = path.join(parent, path.basename(path.resolve(destination)))
  const relative = path.relative(source, output)
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
    throw new Error('workbench_destination_inside_source')
  }
  if (fs.lstatSync(output, { throwIfNoEntry: false })) throw new Error('workbench_destination_exists')
  const staging = fs.mkdtempSync(path.join(parent, '.workbench-staging-'))
  try {
    fs.mkdirSync(path.join(staging, '.config'), { mode: 0o700 })
    const result = await build(staging)
    if (fs.lstatSync(output, { throwIfNoEntry: false })) throw new Error('workbench_destination_exists')
    fs.renameSync(staging, output)
    return result
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

export async function backupWorkbench(root: string, destination: string) {
  const source = fs.realpathSync(root)
  const database = sourceDatabase(source)
  try {
    const stamp = database.pragma('data_version', { simple: true })
    inspectWorkbenchVersion(database)
    return await publish(source, destination, async staging => {
      await copyDatabase(database, staging)
      const { manifest, originals } = await copyArchiveAssets(source, staging)
      const report = checkWorkbench(staging)
      const attachments = attachmentReport(staging, originals, false)
      if (database.pragma('data_version', { simple: true }) !== stamp) throw new Error('workbench_database_changed')
      fs.writeFileSync(path.join(staging, manifestPath), JSON.stringify(manifest), { flag: 'wx', mode: 0o600, flush: true })
      return { ...report, ...attachments }
    })
  } finally { database.close() }
}

function repairProjection(database: Database.Database, sessionId: string) {
  ensureVerifiedImageCache(database)
  ensureVerifiedTextCache(database)
  database.transaction(() => {
    const head = getSessionHistoryLineageHead(database, sessionId)
    rebuildCompletedMessageProjectionFromCurrentRollout(database, sessionId)
    database.prepare(`INSERT INTO session_activity(session_id, activity_at)
      SELECT id, COALESCE((SELECT MAX(timestamp) FROM messages WHERE session_id = sessions.id), updated_at)
      FROM sessions WHERE id = ?
      ON CONFLICT(session_id) DO UPDATE SET activity_at = excluded.activity_at`).run(sessionId)
    if (readCoreForeignKeyFaults(database).has(sessionId)) throw new Error('workbench_repair_incomplete')
    if (coreSessions(database)?.get(sessionId)) {
      loadHbsHarnessCoreSnapshotInDatabase(database, sessionId)
    }
    const after = getSessionHistoryLineageHead(database, sessionId)
    if (head.rolloutId !== after.rolloutId || head.endOrdinalExclusive !== after.endOrdinalExclusive) {
      throw new Error('workbench_history_changed')
    }
  }).immediate()
}

function finishRestore(staging: string, repairSessionId?: string) {
  const database = new Database(path.join(staging, dbPath), { fileMustExist: true })
  try {
    inspectWorkbenchVersion(database)
    database.pragma('foreign_keys = ON')
    ensureWorkbenchSchema(database)
    if (repairSessionId !== undefined) repairProjection(database, repairSessionId)
  } finally { database.close() }
  const report = checkWorkbench(staging)
  if (repairSessionId !== undefined && report.issues.some(entry => entry.sessionId === repairSessionId)) {
    throw new Error('workbench_repair_incomplete')
  }
  return report
}

/** A startup snapshot contains only the database. Never overwrite the live profile. */
export async function restoreWorkbenchSnapshot(filename: string, destination: string) {
  const source = readOnlyDatabase(filename)
  try {
    inspectWorkbenchVersion(source)
    return await publish(fs.realpathSync(path.dirname(filename)), destination, async staging => {
      await copyDatabase(source, staging)
      return finishRestore(staging)
    })
  } finally { source.close() }
}

export async function restoreWorkbench(backup: string, destination: string, repairSessionId?: string) {
  const source = fs.realpathSync(backup)
  const manifest = path.join(source, manifestPath)
  requireFile(manifest)
  const expected: unknown = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  if (!expected || typeof expected !== 'object' || !('format' in expected) || !('files' in expected)
    || !('sha256' in expected)) throw new Error('workbench_manifest_invalid')
  requireDirectory(path.join(source, '.config'))
  const filename = path.join(source, dbPath)
  requireFile(filename)
  return publish(source, destination, async staging => {
    const restored = path.join(staging, dbPath)
    fs.copyFileSync(filename, restored, fs.constants.COPYFILE_EXCL)
    const { manifest: actual, originals } = await copyArchiveAssets(source, staging)
    if (expected.format !== actual.format || expected.sha256 !== actual.sha256 || expected.files !== actual.files) {
      throw new Error('workbench_backup_checksum_mismatch')
    }
    const attachments = attachmentReport(staging, originals, true)
    return { ...finishRestore(staging, repairSessionId), ...attachments }
  })
}
