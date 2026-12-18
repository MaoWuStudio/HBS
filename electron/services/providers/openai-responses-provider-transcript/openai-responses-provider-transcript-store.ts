// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import { getDb } from '../../persistence/database/app-database'
import { createProviderToolInterruptedResultContent } from '../protocol/provider-tool-interruption-result'
import {
  OpenAIResponsesProviderTranscriptError,
  createOpenAIResponsesProviderTranscript,
  deserializeOpenAIResponsesProviderTranscript,
  isOpenAIResponsesProviderTranscriptTurnSettled,
  serializeOpenAIResponsesProviderTranscript,
  settleOpenAIResponsesProviderToolResult,
  type OpenAIResponsesProviderTranscript,
  type OpenAIResponsesProviderTranscriptHostBinding,
  type OpenAIResponsesProviderTranscriptIdentity,
} from '../openai-responses-provider-transcript'

export const OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_TABLE =
  'openai_responses_provider_transcripts' as const

export interface OpenAIResponsesProviderTranscriptStoredRow {
  readonly serialized: string
  readonly updatedAt: number
}

export interface OpenAIResponsesProviderTranscriptStorageAdapter {
  load(identity: OpenAIResponsesProviderTranscriptIdentity): OpenAIResponsesProviderTranscriptStoredRow | null
  upsert(
    identity: OpenAIResponsesProviderTranscriptIdentity,
    serialized: string,
    updatedAt: number,
  ): void
  deleteIdentity(identity: OpenAIResponsesProviderTranscriptIdentity): void
  deleteSession(sessionId: string): void
}

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_TABLE} (
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    endpoint_fingerprint TEXT NOT NULL,
    credential_key_id TEXT NOT NULL,
    model TEXT NOT NULL,
    profile TEXT NOT NULL,
    transcript_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (
      session_id, provider, endpoint_fingerprint, credential_key_id, model, profile
    ),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_openai_responses_provider_transcripts_session
    ON ${OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_TABLE}(session_id, updated_at);
`

type TranscriptRow = { transcript_json: string; updated_at: number }

function identityArgs(identity: OpenAIResponsesProviderTranscriptIdentity) {
  return [
    identity.sessionId,
    identity.provider,
    identity.endpointFingerprint,
    identity.credentialKeyId,
    identity.model,
    identity.profile,
  ] as const
}

function sameIdentity(
  left: OpenAIResponsesProviderTranscriptIdentity,
  right: OpenAIResponsesProviderTranscriptIdentity,
) {
  return identityArgs(left).every((value, index) => value === identityArgs(right)[index])
}

export class SqliteOpenAIResponsesProviderTranscriptStorageAdapter
implements OpenAIResponsesProviderTranscriptStorageAdapter {
  private initialized = new WeakSet<object>()

  constructor(private readonly resolveDatabase: () => Database.Database = getDb) {}

  load(identity: OpenAIResponsesProviderTranscriptIdentity) {
    const row = this.database().prepare(`
      SELECT transcript_json, updated_at
      FROM ${OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_TABLE}
      WHERE session_id = ?
        AND provider = ?
        AND endpoint_fingerprint = ?
        AND credential_key_id = ?
        AND model = ?
        AND profile = ?
    `).get(...identityArgs(identity)) as TranscriptRow | undefined
    return row ? { serialized: row.transcript_json, updatedAt: row.updated_at } : null
  }

  upsert(
    identity: OpenAIResponsesProviderTranscriptIdentity,
    serialized: string,
    updatedAt: number,
  ) {
    this.database().prepare(`
      INSERT INTO ${OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_TABLE} (
        session_id, provider, endpoint_fingerprint, credential_key_id, model, profile,
        transcript_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(
        session_id, provider, endpoint_fingerprint, credential_key_id, model, profile
      ) DO UPDATE SET
        transcript_json = excluded.transcript_json,
        updated_at = excluded.updated_at
    `).run(...identityArgs(identity), serialized, updatedAt)
  }

  deleteIdentity(identity: OpenAIResponsesProviderTranscriptIdentity) {
    this.database().prepare(`
      DELETE FROM ${OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_TABLE}
      WHERE session_id = ?
        AND provider = ?
        AND endpoint_fingerprint = ?
        AND credential_key_id = ?
        AND model = ?
        AND profile = ?
    `).run(...identityArgs(identity))
  }

  deleteSession(sessionId: string) {
    this.database().prepare(`
      DELETE FROM ${OPENAI_RESPONSES_PROVIDER_TRANSCRIPT_TABLE}
      WHERE session_id = ?
    `).run(sessionId)
  }

  private database() {
    const database = this.resolveDatabase()
    if (!this.initialized.has(database as object)) {
      database.exec(TABLE_SQL)
      this.initialized.add(database as object)
    }
    return database
  }
}

/** A loaded unsettled tail belonged to a dead request after process restart. */
export function repairInterruptedOpenAIResponsesProviderTranscript(
  transcript: OpenAIResponsesProviderTranscript,
): OpenAIResponsesProviderTranscript {
  const trailingTurn = transcript.turns.at(-1)
  if (!trailingTurn || isOpenAIResponsesProviderTranscriptTurnSettled(trailingTurn)) {
    return transcript
  }
  const settledIds = new Set(trailingTurn.toolResults.map((result) => result.callId))
  let repaired = transcript
  for (const call of trailingTurn.toolCalls) {
    if (settledIds.has(call.callId)) continue
    repaired = settleOpenAIResponsesProviderToolResult(repaired, {
      turnSequence: trailingTurn.sequence,
      callId: call.callId,
      output: createProviderToolInterruptedResultContent(call.name),
      isError: true,
      provenance: 'host_protocol',
    })
  }
  return repaired
}

export class OpenAIResponsesProviderTranscriptStore {
  constructor(
    private readonly adapter: OpenAIResponsesProviderTranscriptStorageAdapter =
      new SqliteOpenAIResponsesProviderTranscriptStorageAdapter(),
    private readonly maxSerializedChars: number | null = null,
  ) {}

  load(identity: OpenAIResponsesProviderTranscriptIdentity) {
    const normalizedIdentity = createOpenAIResponsesProviderTranscript(identity).identity
    const row = this.adapter.load(normalizedIdentity)
    if (!row) return null
    if (this.maxSerializedChars !== null && row.serialized.length > this.maxSerializedChars) {
      // Preserve oversized durable bytes: an older Host limit cannot prove the
      // transcript is corrupt, and treating it as absent would permit overwrite.
      throw new OpenAIResponsesProviderTranscriptError(
        'limit_exceeded',
        'Stored OpenAI Responses Provider transcript exceeds this Host retention limit.',
      )
    }
    let transcript: OpenAIResponsesProviderTranscript
    try {
      transcript = deserializeOpenAIResponsesProviderTranscript(row.serialized, {
        expectedIdentity: normalizedIdentity,
        limits: { maxSerializedChars: this.maxSerializedChars },
      })
    } catch (error) {
      if (!(error instanceof OpenAIResponsesProviderTranscriptError)) throw error
      if (error.code === 'unsupported_version' || error.code === 'limit_exceeded') throw error
      console.warn('[OpenAIResponsesProviderTranscriptStore] Isolating unreadable transcript row without deleting stored data:', error.code)
      return null
    }
    // A deterministic repair failure cannot retroactively make successfully
    // decoded durable bytes corrupt. Propagate it and leave the row untouched.
    const repaired = repairInterruptedOpenAIResponsesProviderTranscript(transcript)
    if (repaired !== transcript) {
      this.adapter.upsert(
        normalizedIdentity,
        serializeOpenAIResponsesProviderTranscript(repaired, {
          maxSerializedChars: this.maxSerializedChars,
        }),
        Math.max(row.updatedAt, Date.now()),
      )
    }
    return repaired
  }

  commit(transcript: OpenAIResponsesProviderTranscript, updatedAt = Date.now()) {
    const serialized = serializeOpenAIResponsesProviderTranscript(transcript, {
      maxSerializedChars: this.maxSerializedChars,
    })
    this.adapter.upsert(transcript.identity, serialized, Math.max(0, Math.floor(updatedAt)))
  }

  deleteSession(sessionId: string) {
    this.adapter.deleteSession(sessionId)
  }

  binding(
    identity: OpenAIResponsesProviderTranscriptIdentity,
  ): OpenAIResponsesProviderTranscriptHostBinding {
    const boundIdentity = createOpenAIResponsesProviderTranscript(identity).identity
    return Object.freeze({
      identity: boundIdentity,
      load: () => this.load(boundIdentity),
      commit: (transcript: OpenAIResponsesProviderTranscript) => {
        if (!sameIdentity(boundIdentity, transcript.identity)) {
          throw new Error('Responses transcript identity does not match its Host binding.')
        }
        return this.commit(transcript)
      },
    })
  }
}

export class InMemoryOpenAIResponsesProviderTranscriptStorageAdapter
implements OpenAIResponsesProviderTranscriptStorageAdapter {
  private readonly rows = new Map<string, OpenAIResponsesProviderTranscriptStoredRow>()

  load(identity: OpenAIResponsesProviderTranscriptIdentity) {
    return this.rows.get(JSON.stringify(identity)) ?? null
  }

  upsert(identity: OpenAIResponsesProviderTranscriptIdentity, serialized: string, updatedAt: number) {
    this.rows.set(JSON.stringify(identity), { serialized, updatedAt })
  }

  deleteIdentity(identity: OpenAIResponsesProviderTranscriptIdentity) {
    this.rows.delete(JSON.stringify(identity))
  }

  deleteSession(sessionId: string) {
    for (const key of this.rows.keys()) {
      const identity = JSON.parse(key) as OpenAIResponsesProviderTranscriptIdentity
      if (identity.sessionId === sessionId) this.rows.delete(key)
    }
  }
}

/**
 * Request-local transcript authority for isolated Main-owned workflows whose
 * synthetic session identity is intentionally absent from the durable session
 * registry.
 */
export function createEphemeralOpenAIResponsesProviderTranscriptStore() {
  return new OpenAIResponsesProviderTranscriptStore(
    new InMemoryOpenAIResponsesProviderTranscriptStorageAdapter(),
  )
}

/** Explicit test alias; ordinary production conversations remain SQLite-backed. */
export function createInMemoryOpenAIResponsesProviderTranscriptStoreForTest() {
  return createEphemeralOpenAIResponsesProviderTranscriptStore()
}

let defaultStore: OpenAIResponsesProviderTranscriptStore | undefined

export function getOpenAIResponsesProviderTranscriptStore() {
  defaultStore ??= new OpenAIResponsesProviderTranscriptStore()
  return defaultStore
}

export function setOpenAIResponsesProviderTranscriptStoreForTest(
  store: OpenAIResponsesProviderTranscriptStore | undefined,
) {
  defaultStore = store
}

export function resetOpenAIResponsesProviderTranscriptStoreForTest() {
  defaultStore = undefined
}
