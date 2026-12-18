// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { HbsDiscoverySettings, HbsDiscoverySnapshot } from '@hongbaoshu/frontend-api/plugin'
import {
  discoveryDefault, readDiscoveryBindings, readDiscoverySettings, type DiscoveryReference,
  discoveryCatalog, permittedSources, validDiscoveryReference,
} from './discovery-sources'
import { readDiscoveryCandidates } from './discovery-candidates'
import { record, required } from './secretary-validation'

const initialized = new WeakSet<Database.Database>()
export function setupDiscovery(db: Database.Database) {
  if (initialized.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS secretary_discovery_settings(
      owner TEXT PRIMARY KEY, settings TEXT NOT NULL, bindings TEXT NOT NULL, since INTEGER NOT NULL,
      historyFrom INTEGER, historyUntil INTEGER);
    CREATE TABLE IF NOT EXISTS secretary_discovery_refs(
      owner TEXT NOT NULL, version TEXT NOT NULL, session TEXT NOT NULL, instance TEXT NOT NULL,
      identity TEXT NOT NULL, workspace TEXT, turn TEXT NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL,
      role TEXT NOT NULL, history INTEGER NOT NULL, due INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(owner,version),
      FOREIGN KEY(instance) REFERENCES session_security_instances(instance_id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS secretary_discovery_queue ON secretary_discovery_refs(owner,state,due);
    CREATE INDEX IF NOT EXISTS secretary_discovery_instance ON secretary_discovery_refs(instance);
    CREATE TABLE IF NOT EXISTS secretary_discovery_candidates(
      owner TEXT NOT NULL, id TEXT PRIMARY KEY, topic TEXT NOT NULL, title TEXT NOT NULL, reason TEXT NOT NULL,
      revision INTEGER NOT NULL, status TEXT NOT NULL, updatedAt INTEGER NOT NULL, latest TEXT NOT NULL,
      matterId TEXT, expires INTEGER,
      FOREIGN KEY(owner,latest) REFERENCES secretary_discovery_refs(owner,version) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS secretary_discovery_topic ON secretary_discovery_candidates(owner,topic);
    CREATE TABLE IF NOT EXISTS secretary_discovery_evidence(
      candidate TEXT NOT NULL REFERENCES secretary_discovery_candidates(id) ON DELETE CASCADE,
      version TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(candidate,version));
    CREATE INDEX IF NOT EXISTS secretary_discovery_source ON secretary_discovery_evidence(version);
    CREATE TRIGGER IF NOT EXISTS secretary_discovery_evidence_removed AFTER DELETE ON secretary_discovery_refs
    BEGIN
      DELETE FROM secretary_discovery_candidates WHERE owner=OLD.owner AND id IN
        (SELECT candidate FROM secretary_discovery_evidence WHERE version=OLD.version);
    END;
    CREATE TABLE IF NOT EXISTS secretary_discovery_runs(
      runId TEXT PRIMARY KEY, owner TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL,
      calls INTEGER NOT NULL, suggestions INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS secretary_discovery_run ON secretary_discovery_runs(owner,at);
  `)
  initialized.add(db)
}

export interface DiscoveryGrant {
  settings: HbsDiscoverySettings
  bindings: ReturnType<typeof readDiscoveryBindings>
  since: number
  history?: { from: number; until: number }
}

export function discoveryGrant(db: Database.Database, owner: string): DiscoveryGrant {
  setupDiscovery(db)
  const row = db.prepare('SELECT * FROM secretary_discovery_settings WHERE owner=?').get(owner)
  if (!record(row)) return { settings: { ...discoveryDefault, workspacePaths: [], sessionIds: [] },
    bindings: { sessions: [], workspaces: [] }, since: 0 }
  const settings = readDiscoverySettings(JSON.parse(required(row.settings)))
  const bindings = readDiscoveryBindings(JSON.parse(required(row.bindings)))
  if (typeof row.since !== 'number') throw new Error('Invalid discovery grant')
  return { settings, bindings, since: row.since, ...(typeof row.historyFrom === 'number' && typeof row.historyUntil === 'number'
    && { history: { from: row.historyFrom, until: row.historyUntil } }) }
}

export function putDiscoveryGrant(db: Database.Database, owner: string, grant: DiscoveryGrant) {
  const old = db.prepare('SELECT settings FROM secretary_discovery_settings WHERE owner=?').pluck().get(owner)
  const retained: unknown = typeof old === 'string' ? JSON.parse(old) : {}
  const settings = JSON.stringify({ ...(record(retained) && retained), ...grant.settings })
  db.prepare(`INSERT INTO secretary_discovery_settings(owner,settings,bindings,since,historyFrom,historyUntil)
    VALUES(?,?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET settings=excluded.settings, bindings=excluded.bindings,
      since=excluded.since,historyFrom=excluded.historyFrom,historyUntil=excluded.historyUntil`)
    .run(owner, settings, JSON.stringify(grant.bindings), grant.since, grant.history?.from ?? null, grant.history?.until ?? null)
}

export type QueuedRef = DiscoveryReference & { history: number; state: string; due: number }
function isQueuedRef(value: unknown): value is QueuedRef {
  return record(value) && typeof value.session === 'string' && typeof value.message === 'string' &&
    typeof value.turn === 'string' && typeof value.at === 'number' && (value.role === 'user' || value.role === 'assistant') &&
    typeof value.version === 'string' && typeof value.identity === 'string' && typeof value.instance === 'string' &&
    (value.workspace === null || typeof value.workspace === 'string') && typeof value.history === 'number' &&
    typeof value.due === 'number' && typeof value.state === 'string'
}
export function queueDiscovery(db: Database.Database, owner: string, refs: DiscoveryReference[], history: boolean, due: number) {
  const insert = db.prepare(`INSERT INTO secretary_discovery_refs
    (owner,version,session,instance,identity,workspace,turn,message,at,role,history,due,state)
    VALUES(@owner,@version,@session,@instance,@identity,@workspace,@turn,@message,@at,@role,@history,@due,'pending')
    ON CONFLICT(owner,version) DO NOTHING`)
  for (const ref of refs) insert.run({ ...ref, owner, history: Number(history), due })
}

export function nextDiscoveryAt(db: Database.Database, owner: string) {
  const queue = db.prepare("SELECT * FROM secretary_discovery_refs WHERE owner=? AND state='pending' ORDER BY due")
  for (const row of queue.iterate(owner)) if (isQueuedRef(row)) return row.due
}
function pendingDiscovery(db: Database.Database, owner: string) {
  return db.prepare(`SELECT * FROM secretary_discovery_refs WHERE owner=? AND state<>'seen' ORDER BY due,at,rowid`)
    .all(owner).filter(isQueuedRef)
}
export function discoveryRows(db: Database.Database, owner: string, grant: DiscoveryGrant,
  catalog = discoveryCatalog(db, { referencedBy: owner })) {
  const sources = permittedSources(catalog, grant.settings, grant.bindings)
  const valid = (ref: QueuedRef) => validDiscoveryReference(db, sources, ref, grant.settings.userOnly)
  const discard = db.prepare('DELETE FROM secretary_discovery_refs WHERE owner=? AND version=?')
  const pending = pendingDiscovery(db, owner).filter(ref => {
    if (valid(ref) && (!ref.history || grant.history)) return true
    discard.run(owner, ref.version)
    return false
  })
  const evidence = db.prepare(`SELECT r.* FROM secretary_discovery_evidence e
    JOIN secretary_discovery_refs r ON r.version=e.version WHERE r.owner=? AND e.candidate=?`)
  const candidates = grant.settings.mode !== 'proactive' ? [] :
    readDiscoveryCandidates(db, owner, Date.now()).flatMap(({ candidate, latest }) => {
      // A merged title or summary may reflect every source. If one becomes unavailable,
      // hiding only the link would still reveal the revoked evidence.
      const refs = evidence.all(owner, candidate.id).filter(isQueuedRef)
      return refs.length === candidate.evidenceCount && refs.some(ref => ref.version === latest) && refs.every(valid)
        ? [candidate] : []
    })
  return { pending, candidates, sources }
}

export function lastDiscoveryRun(db: Database.Database, owner: string): HbsDiscoverySnapshot['lastRun'] {
  const row = db.prepare(`SELECT * FROM secretary_discovery_runs WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT 1`).get(owner)
  if (record(row) && typeof row.at === 'number' && typeof row.runId === 'string' && typeof row.status === 'string' &&
    typeof row.calls === 'number' && typeof row.suggestions === 'number')
    return { at: row.at, runId: row.runId, status: row.status, calls: row.calls, suggestions: row.suggestions }
}
