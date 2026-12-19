// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import {
  composerDraftAssetIds, composerDraftKey, emptyComposerDraftBody, readComposerDraftDocument,
  type ComposerDraftAsset, type ComposerDraftDocument, type ComposerDraftKey, type ComposerDraftRecord,
  type ComposerDraftRequest, type ComposerDraftResult,
} from '@shared/chat/chatComposerDraft'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'
import { verifyChatStoredFile } from '../chat-stored-file'

export function ensureChatComposerDraftSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_composer_drafts (
      draft_key TEXT PRIMARY KEY, session_id TEXT, scope TEXT NOT NULL,
      revision INTEGER NOT NULL, mutation_id TEXT NOT NULL, document_json TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_composer_drafts_session ON chat_composer_drafts(session_id);
    CREATE TABLE IF NOT EXISTS chat_composer_draft_assets (id TEXT PRIMARY KEY, kind TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chat_composer_draft_asset_refs (
      draft_key TEXT NOT NULL REFERENCES chat_composer_drafts(draft_key) ON DELETE CASCADE,
      asset_id TEXT NOT NULL REFERENCES chat_composer_draft_assets(id), PRIMARY KEY(draft_key, asset_id)
    );
    CREATE TABLE IF NOT EXISTS chat_composer_draft_unrecovered_revisions (
      draft_key TEXT NOT NULL REFERENCES chat_composer_drafts(draft_key) ON DELETE CASCADE,
      source_draft_key TEXT NOT NULL,
      revision INTEGER NOT NULL, mutation_id TEXT NOT NULL, document_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(source_draft_key, revision)
    );
    CREATE INDEX IF NOT EXISTS chat_composer_draft_unrecovered_revisions_owner ON chat_composer_draft_unrecovered_revisions(draft_key);
    CREATE TABLE IF NOT EXISTS chat_composer_draft_unrecovered_asset_refs (
      draft_key TEXT NOT NULL REFERENCES chat_composer_drafts(draft_key) ON DELETE CASCADE,
      asset_id TEXT NOT NULL REFERENCES chat_composer_draft_assets(id), PRIMARY KEY(draft_key, asset_id)
    );
    CREATE INDEX IF NOT EXISTS chat_composer_draft_refs_asset ON chat_composer_draft_asset_refs(asset_id);
    CREATE INDEX IF NOT EXISTS chat_composer_draft_recovery_refs_asset ON chat_composer_draft_unrecovered_asset_refs(asset_id);
  `)
}

function removeUnusedAssets(database: Database.Database, ids: readonly string[]): void {
  const remove = database.prepare(`DELETE FROM chat_composer_draft_assets WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM chat_composer_draft_asset_refs WHERE asset_id = ?)
    AND NOT EXISTS (SELECT 1 FROM chat_composer_draft_unrecovered_asset_refs WHERE asset_id = ?)`)
  for (const id of ids) remove.run(id, id, id)
}

/** Soft deletion/archive leaves drafts intact; only the permanent-delete owner calls this. */
export function deleteSessionComposerDrafts(database: Database.Database, sessionId: string): void {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_composer_drafts'").get()) return
  database.transaction(() => {
    const ids = database.prepare(`SELECT asset_id AS id FROM chat_composer_draft_asset_refs WHERE draft_key IN (SELECT draft_key FROM chat_composer_drafts WHERE session_id = ?)
      UNION SELECT asset_id AS id FROM chat_composer_draft_unrecovered_asset_refs WHERE draft_key IN (SELECT draft_key FROM chat_composer_drafts WHERE session_id = ?)`).all(sessionId, sessionId) as { id: string }[]
    database.prepare('DELETE FROM chat_composer_draft_asset_refs WHERE draft_key IN (SELECT draft_key FROM chat_composer_drafts WHERE session_id = ?)').run(sessionId)
    database.prepare('DELETE FROM chat_composer_draft_unrecovered_asset_refs WHERE draft_key IN (SELECT draft_key FROM chat_composer_drafts WHERE session_id = ?)').run(sessionId)
    database.prepare('DELETE FROM chat_composer_draft_unrecovered_revisions WHERE draft_key IN (SELECT draft_key FROM chat_composer_drafts WHERE session_id = ?)').run(sessionId)
    database.prepare('DELETE FROM chat_composer_drafts WHERE session_id = ?').run(sessionId)
    removeUnusedAssets(database, ids.map(row => row.id))
  })()
}

type Row = { revision: number; mutation_id: string; document_json: string; updated_at: number }
export interface ComposerDraftEditResolution {
  readonly existsInMessages: boolean
  readonly committedReplacementText?: string | null
}
function hasDraftBody(body: ComposerDraftDocument['body']): boolean {
  return Boolean(body.text || body.quotes.length || body.attachments.length)
}

function readSubmittedQueueEditId(submission: NonNullable<ComposerDraftDocument['submission']>, assets: readonly ComposerDraftAsset[]): string | undefined {
  const asset = assets.find(candidate => candidate.id === submission.requestAssetId && candidate.kind === 'submission')
  if (!asset) return undefined
  try {
    const stored = JSON.parse(asset.json) as { request?: { type?: unknown; editId?: unknown; send?: { requestId?: unknown } } } | null
    const request = stored?.request
    if ((request?.type === 'enqueue' || request?.type === 'goal_create')
      && request.send?.requestId === submission.requestId && typeof request.editId === 'string') {
      return request.editId
    }
  } catch {
    return undefined
  }
  return undefined
}
export class ChatComposerDraftStore {
  constructor(
    private readonly database: () => Database.Database,
    private readonly accepted: (sessionId: string, requestId: string, messageId: string) => boolean = () => false,
    private readonly inspectEditTarget: (sessionId: string, messageId: string) => ComposerDraftEditResolution | undefined = () => undefined,
  ) {}

  private readRecord(key: ComposerDraftKey): ComposerDraftRecord {
    const row = this.database().prepare('SELECT revision, mutation_id, document_json, updated_at FROM chat_composer_drafts WHERE draft_key = ?').get(composerDraftKey(key)) as Row | undefined
    if (!row) return { ...key, revision: 0, mutationId: '', updatedAt: 0, document: { version: 1, textRevision: 0, body: emptyComposerDraftBody() } }
    // Future/corrupt data is never replaced by a fabricated empty draft.
    const document = readComposerDraftDocument(JSON.parse(row.document_json) as unknown)
    if (!document || !Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error('composer_draft_storage_unsupported')
    return { ...key, revision: row.revision, mutationId: row.mutation_id, updatedAt: row.updated_at, document }
  }

  private assets(document: ComposerDraftDocument, allowMissing = false): ComposerDraftAsset[] {
    const statement = this.database().prepare('SELECT id, kind, json FROM chat_composer_draft_assets WHERE id = ?')
    return composerDraftAssetIds(document).flatMap(id => {
      const asset = statement.get(id) as ComposerDraftAsset | undefined
      if (!asset && allowMissing) return []
      if (!asset) throw new Error('composer_draft_asset_missing')
      if (allowMissing && asset.kind === 'attachment') {
        try {
          const value: unknown = JSON.parse(asset.json)
          if (value && typeof value === 'object' && 'storedFile' in value) {
            const original = readChatStoredFile(value.storedFile)
            if (!original) return []
            verifyChatStoredFile(original)
          }
        } catch { return [] }
      }
      return [asset]
    })
  }

  private retainUnrecoveredRevision(current: ComposerDraftRecord): void {
    const database = this.database()
    const draftKey = composerDraftKey(current)
    const retained = database.prepare(`INSERT INTO chat_composer_draft_unrecovered_revisions (draft_key, source_draft_key, revision, mutation_id, document_json, updated_at)
      SELECT draft_key, draft_key, revision, mutation_id, document_json, updated_at FROM chat_composer_drafts WHERE draft_key = ? AND revision = ?`).run(draftKey, current.revision)
    if (retained.changes !== 1) throw new Error('composer_draft_recovery_source_missing')
    const retain = database.prepare(`INSERT OR IGNORE INTO chat_composer_draft_unrecovered_asset_refs (draft_key, asset_id)
      SELECT ?, id FROM chat_composer_draft_assets WHERE id = ?`)
    // The raw document retains even dangling references. Existing asset rows stay pinned.
    for (const id of composerDraftAssetIds(current.document)) retain.run(draftKey, id)
  }

  private commit(key: ComposerDraftKey, document: ComposerDraftDocument, revision: number, mutationId: string, assets: readonly ComposerDraftAsset[]): ComposerDraftRecord {
    const database = this.database(), draftKey = composerDraftKey(key)
    if (key.sessionId && !database.prepare('SELECT 1 FROM sessions WHERE id = ?').get(key.sessionId)) throw new Error('composer_draft_session_missing')
    const previous = database.prepare('SELECT asset_id AS id FROM chat_composer_draft_asset_refs WHERE draft_key = ?').all(draftKey) as { id: string }[]
    if (assets.length) {
      const compare = database.prepare('SELECT kind = ? AND json = ? FROM chat_composer_draft_assets WHERE id = ?').pluck()
      const insert = database.prepare('INSERT INTO chat_composer_draft_assets (id, kind, json) VALUES (?, ?, ?)')
      for (const asset of assets) {
        const same = compare.get(asset.kind, asset.json, asset.id)
        if (same === undefined) insert.run(asset.id, asset.kind, asset.json)
        else if (same !== 1) throw new Error('composer_draft_asset_identity_conflict')
      }
    }
    const nextIds = new Set(composerDraftAssetIds(document))
    const previousIds = new Set(previous.map(row => row.id))
    // Keep checking dangling legacy references without bringing attachment payloads into Main.
    if (database.prepare(`SELECT 1 FROM json_each(?) ref
      WHERE NOT EXISTS (SELECT 1 FROM chat_composer_draft_assets asset WHERE asset.id=ref.value)
      LIMIT 1`).get(JSON.stringify([...nextIds]))) throw new Error('composer_draft_asset_missing')
    const updatedAt = Date.now()
    database.prepare(`INSERT INTO chat_composer_drafts (draft_key, session_id, scope, revision, mutation_id, document_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(draft_key) DO UPDATE SET revision = excluded.revision, mutation_id = excluded.mutation_id, document_json = excluded.document_json, updated_at = excluded.updated_at`)
      .run(draftKey, key.sessionId, key.scope, revision, mutationId, JSON.stringify(document), updatedAt)
    const removed = [...previousIds].filter(id => !nextIds.has(id))
    const remove = database.prepare('DELETE FROM chat_composer_draft_asset_refs WHERE draft_key = ? AND asset_id = ?')
    for (const id of removed) remove.run(draftKey, id)
    const add = database.prepare('INSERT INTO chat_composer_draft_asset_refs (draft_key, asset_id) VALUES (?, ?)')
    for (const id of nextIds) if (!previousIds.has(id)) add.run(draftKey, id)
    if (removed.length) removeUnusedAssets(database, removed)
    return { ...key, revision, mutationId, document, updatedAt }
  }

  listActiveSessionIds(): string[] {
    const database = this.database()
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_composer_drafts'").get()) {
      return []
    }
    const rows = database.prepare(`
      SELECT session_id AS sessionId, document_json AS json
      FROM chat_composer_drafts
      WHERE session_id IS NOT NULL AND scope = 'main'
    `).all() as Array<{ sessionId?: unknown; json?: unknown }>
    const active = new Set<string>()
    for (const row of rows) {
      if (typeof row.sessionId !== 'string' || !row.sessionId.trim() || typeof row.json !== 'string') continue
      try {
        const document = readComposerDraftDocument(JSON.parse(row.json) as unknown)
        if (!document) continue
        if (document.edit) {
          active.add(row.sessionId)
          continue
        }
        if (document.saved && (document.saved.text.trim() || document.saved.quotes.length || document.saved.attachments.length)) {
          active.add(row.sessionId)
          continue
        }
        if (document.submission) {
          const sentQuotes = new Set(document.submission.body.quotes)
          const sentAttachments = new Set(document.submission.body.attachments)
          const remainingText = document.textRevision === document.submission.textRevision ? '' : document.body.text.trim()
          const remainingQuotes = document.body.quotes.some(id => !sentQuotes.has(id))
          const remainingAttachments = document.body.attachments.some(id => !sentAttachments.has(id))
          if (remainingText || remainingQuotes || remainingAttachments) active.add(row.sessionId)
          continue
        }
        if (document.body.text.trim() || document.body.quotes.length || document.body.attachments.length) {
          active.add(row.sessionId)
        }
      } catch {
        continue
      }
    }
    return [...active]
  }

  request(request: ComposerDraftRequest): ComposerDraftResult {
    return this.database().transaction((): ComposerDraftResult => {
      let current = this.readRecord(request.key)
      if (request.type === 'read') {
        const assets = this.assets(current.document, true)
        const submission = current.document.submission
        // A missing recovery asset must not hide the other assets or draft text.
        // Leave the raw document and references intact until recovery is possible.
        if (submission && assets.length === composerDraftAssetIds(current.document).length
          && request.key.sessionId && this.accepted(request.key.sessionId, submission.requestId, submission.messageId)) {
          const { submission: _submission, ...document } = current.document
          if (document.queueEditId && document.queueEditId === readSubmittedQueueEditId(submission, assets)) delete document.queueEditId
          const unchanged = document.textRevision === submission.textRevision
            && document.body.quotes.length === submission.body.quotes.length && document.body.quotes.every((id, index) => id === submission.body.quotes[index])
            && document.body.attachments.length === submission.body.attachments.length && document.body.attachments.every((id, index) => id === submission.body.attachments[index])
          if (submission.editStash !== undefined) {
            if (!submission.editMessageId || document.edit?.messageId === submission.editMessageId) delete document.edit
            if (unchanged) document.body = submission.editStash ?? emptyComposerDraftBody()
            else if (submission.editStash) document.saved = document.saved ? {
              text: [document.saved.text, submission.editStash.text].filter(Boolean).join('\n\n'),
              quotes: [...document.saved.quotes, ...submission.editStash.quotes], attachments: [...document.saved.attachments, ...submission.editStash.attachments],
              expandedQuotes: { ...document.saved.expandedQuotes, ...submission.editStash.expandedQuotes },
            } : submission.editStash
          } else {
            const quotes = document.body.quotes.filter(id => !submission.body.quotes.includes(id))
            document.body = { text: document.textRevision === submission.textRevision ? '' : document.body.text,
              quotes, attachments: document.body.attachments.filter(id => !submission.body.attachments.includes(id)),
              expandedQuotes: quotes.length ? document.body.expandedQuotes : {},
            }
          }
          current = this.commit(request.key, document, current.revision + 1, `settled:${submission.requestId}`, [])
          return { ok: true, record: current, assets: this.assets(current.document) }
        }
        const orphanEdit = !submission ? current.document.edit : undefined
        if (orphanEdit && assets.length === composerDraftAssetIds(current.document).length && request.key.sessionId) {
          const resolution = this.inspectEditTarget(request.key.sessionId, orphanEdit.messageId)
          if (resolution && !resolution.existsInMessages) {
            const { edit: _edit, ...document } = current.document
            const matchesCommittedReplacement =
              typeof resolution.committedReplacementText === 'string'
              && document.body.text.trim() === resolution.committedReplacementText.trim()
              && document.body.quotes.length === 0
              && document.body.attachments.length === 0
            if (matchesCommittedReplacement) {
              document.body = orphanEdit.stash ?? emptyComposerDraftBody()
            } else if (orphanEdit.stash && hasDraftBody(orphanEdit.stash)) {
              document.saved = document.saved ? {
                text: [document.saved.text, orphanEdit.stash.text].filter(Boolean).join('\n\n'),
                quotes: [...document.saved.quotes, ...orphanEdit.stash.quotes],
                attachments: [...document.saved.attachments, ...orphanEdit.stash.attachments],
                expandedQuotes: { ...document.saved.expandedQuotes, ...orphanEdit.stash.expandedQuotes },
              } : orphanEdit.stash
            }
            current = this.commit(request.key, document, current.revision + 1, `settled-edit:${orphanEdit.messageId}:${current.revision}`, [])
            return { ok: true, record: current, assets: this.assets(current.document) }
          }
        }
        return { ok: true, record: current, assets }
      }
      if (current.mutationId === request.mutationId) {
        if (request.type === 'bind') return { ok: true, record: this.readRecord({ scope: request.key.scope, sessionId: request.sessionId }) }
        const retained = Boolean(this.database().prepare('SELECT 1 FROM chat_composer_draft_unrecovered_revisions WHERE source_draft_key = ? AND revision = ?').get(composerDraftKey(current), current.revision - 1))
        if (retained !== Boolean(request.retainUnrecoveredRevision) || JSON.stringify(current.document) !== JSON.stringify(request.document)) throw new Error('composer_draft_mutation_diverged')
        return { ok: true, record: current }
      }
      if (current.revision !== request.expectedRevision) return { ok: false, error: 'composer_draft_conflict', record: current }
      if (request.type === 'write') {
        if (request.retainUnrecoveredRevision) this.retainUnrecoveredRevision(current)
        return { ok: true, record: this.commit(request.key, request.document, current.revision + 1, request.mutationId, request.assets) }
      }
      const targetKey = { scope: request.key.scope, sessionId: request.sessionId }
      const target = this.readRecord(targetKey)
      if (target.revision !== request.targetRevision || target.document.body.text || composerDraftAssetIds(target.document).length || target.document.edit) return { ok: false, error: 'composer_draft_bind_conflict', record: target }
      // Copy references before clearing the provisional owner, in the same transaction.
      const bound = this.commit(targetKey, current.document, target.revision + 1, request.mutationId, [])
      const database = this.database()
      const sourceDraftKey = composerDraftKey(request.key)
      const targetDraftKey = composerDraftKey(targetKey)
      database.prepare('UPDATE chat_composer_draft_unrecovered_revisions SET draft_key = ? WHERE draft_key = ?').run(targetDraftKey, sourceDraftKey)
      database.prepare(`INSERT OR IGNORE INTO chat_composer_draft_unrecovered_asset_refs (draft_key, asset_id)
        SELECT ?, asset_id FROM chat_composer_draft_unrecovered_asset_refs WHERE draft_key = ?`).run(targetDraftKey, sourceDraftKey)
      database.prepare('DELETE FROM chat_composer_draft_unrecovered_asset_refs WHERE draft_key = ?').run(sourceDraftKey)
      this.commit(request.key, { version: 1, textRevision: current.document.textRevision + 1, body: emptyComposerDraftBody() }, current.revision + 1, request.mutationId, [])
      return { ok: true, record: bound }
    }).immediate()
  }
}
