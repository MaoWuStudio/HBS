// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { ModelObservation } from '@shared/providers/providerModelGovernance'
import { getDb } from '../../persistence/database/app-database'
import { agentUsageGeneration } from '../../persistence/agent-usage-ledger'
import {
  beginProviderStructuredToolsAttempt, markProviderStructuredToolsSupported, recordProviderStructuredToolsEvidence,
  removeProviderToolsObservation, type ProviderStructuredToolsIdentity,
} from './provider-structured-tools-capability'
import { modelDigest } from './model-evidence-identity'

const initialized = new WeakSet<Database.Database>()
export function capabilityDatabase() {
  const db = getDb()
  if (!initialized.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS model_observation_preferences (
        scope TEXT PRIMARY KEY, enabled INTEGER DEFAULT 1, generation INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS model_observations (
        scope TEXT, item TEXT, source TEXT, observedAt INTEGER, status TEXT, reason TEXT,
        PRIMARY KEY(scope,item,source)
      );
      CREATE TABLE IF NOT EXISTS model_test_policies (
        scope TEXT PRIMARY KEY, provider TEXT, model TEXT, keyId TEXT, policy TEXT, spent INTEGER,
        revision TEXT, present INTEGER, issue TEXT
      );
    `)
    initialized.add(db)
  }
  return db
}

function preference(db: Database.Database, scope: string) {
  return db.prepare('SELECT enabled, generation FROM model_observation_preferences WHERE scope=?').get(scope) as
    { enabled: number; generation: number } | undefined
}

export function readModelObservations(scope: string) {
  const db = capabilityDatabase()
  const rows = db.prepare('SELECT item, source, observedAt, status, reason FROM model_observations WHERE scope=? ORDER BY observedAt DESC').all(scope) as ModelObservation[]
  return {
    observing: preference(db, scope)?.enabled !== 0,
    evidence: rows.map(row => ({ ...row, expired: row.observedAt + 7 * 86_400_000 <= Date.now() })),
  }
}

export function changeModelObservations(identity: ProviderStructuredToolsIdentity, enabled?: boolean) {
  const db = capabilityDatabase(), scope = modelDigest(identity.key)
  db.transaction(() => {
    const state = preference(db, scope)
    db.prepare('INSERT OR REPLACE INTO model_observation_preferences VALUES (?,?,?)')
      .run(scope, enabled === undefined ? state?.enabled ?? 1 : Number(enabled), (state?.generation ?? 0) + 1)
    if (enabled === undefined) {
      db.prepare('DELETE FROM model_observations WHERE scope=?').run(scope)
      removeProviderToolsObservation(identity)
    }
  })()
}

/** Capture the original profile, reset generations and evidence order before crossing the network. */
export function beginModelObservation(identity: ProviderStructuredToolsIdentity, source: ModelObservation['source']) {
  try {
    const db = capabilityDatabase(), scope = modelDigest(identity.key)
    const state = preference(db, scope)
    if (source === 'observed' && state?.enabled === 0) return
    const generation = agentUsageGeneration(db)
    const attempt = beginProviderStructuredToolsAttempt(identity)
    const started = Date.now()
    return (item: string, status: ModelObservation['status'], reason?: string) => {
      // Unknown media subtypes may be untrusted. Retain only the broad category.
      if (item.endsWith(':input') && !/^(?:image\/(?:jpeg|png|gif|webp)|audio\/(?:wav|mp3|mpeg|ogg|opus|aac|mp4|flac|webm)|video\/(?:mp4|webm|quicktime)):input$/u.test(item)) {
        item = item.startsWith('audio/') ? 'audio:input' : item.startsWith('video/') ? 'video:input' : 'image:input'
      }
      try {
        if (!db.open || agentUsageGeneration(db) !== generation || preference(db, scope)?.generation !== state?.generation) return
        if (item === 'tools') {
          if (status === 'verified' || status === 'accepted') {
            const projection = markProviderStructuredToolsSupported(attempt, Date.now(), status === 'verified' ? 'structured_tool_calls_success' : 'provider_structured_tool_call')
            if (projection.structuredToolsAvailability !== 'available') return
          }
          if (status === 'rejected') recordProviderStructuredToolsEvidence(identity, 'tools_rejected')
        }
        db.prepare(`INSERT INTO model_observations VALUES (?,?,?,?,?,?)
          ON CONFLICT(scope,item,source) DO UPDATE SET observedAt=excluded.observedAt,status=excluded.status,reason=excluded.reason
          WHERE model_observations.observedAt<=? OR (excluded.status='rejected' AND model_observations.status<>'rejected')`)
          .run(scope, item, source, Date.now(), status, reason ?? null, started)
      } catch { /* Optional observation cannot affect execution or delivery. */ }
    }
  } catch { return }
}
