// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  HbsBackgroundRun,
  HbsBackgroundTask,
  HbsBackgroundTrigger,
  HbsPluginJson,
} from '@hongbaoshu/frontend-api/plugin'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { getExtensionManager } from './extension-manager-instance'

export interface Registration {
  installationId: string
  packageId: string
  pluginTitle: string
  binding: string
  authority: string
  predecessor?: string
  lineage: string
  executionDigest?: string
  contract: string
  transitioning: boolean
  configuredEnabled: boolean
  enabled: boolean
  definition: HbsBackgroundTask
}

export interface Plan {
  binding: string
  installationId: string
  taskId: string
  revision: number
  allowed: HbsBackgroundTrigger[]
  paused: boolean
  localOnly: boolean
  notify: boolean
  scheduleId?: string
  grantId?: string
  owner?: {
    lineage: string
    authority: string
    executionDigest?: string
    contract: string
    packageId: string
    pluginTitle: string
    title: string
    version: string
    appId: string
  }
  suspension?: 'disabled' | 'dependency' | 'changed' | 'removed' | 'uninstalled' | 'unverified'
}

export interface Source {
  publicGrant?: string
  objectId: string
  revision: number
  digest: string
  data: HbsPluginJson
  media: { name: string; mimeType: string; base64: string }[]
}

export interface Run extends HbsBackgroundRun {
  publicGrant?: string
  binding: string
  routeRevision?: string
  stepId?: string
  jobId?: string
  input?: HbsPluginJson
  computed?: HbsPluginJson
  model?: string
  provider?: string
  adapter?: string
  pollAt?: number
  next?: 'query' | 'resume' | 'compute'
  notified?: boolean
  files?: { id: string; mimeType: string }[]
}

export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function grantOwner(reg: Registration): NonNullable<Plan['owner']> {
  const { lineage, authority, executionDigest, contract, packageId, pluginTitle, definition } = reg
  return { lineage, authority, executionDigest, contract, packageId, pluginTitle,
    title: definition.title, version: definition.version, appId: definition.appId }
}

export function registrations(db?: BackgroundStore): Registration[] {
  const manager = getExtensionManager()
  const plans = db?.plans() ?? []
  const grants = new Map(plans.filter(p => p.owner && p.suspension !== 'unverified').map(p => [p.owner!.authority, p]))
  const orphaned = new Set(plans.filter(p => !p.owner || p.suspension === 'unverified').map(p => p.binding))
  return manager.readWorkbenchInstallations().flatMap((i) =>
    !i.installed
      ? []
      : (i.manifest.contributes.backgroundTasks ?? []).map((definition) => {
          const app = i.manifest.contributes.apps.find((a) => a.id === definition.appId)
          let enabled =
            i.enabled &&
            app?.capabilities?.backgroundTasksV1 === 'read-write' &&
            (!definition.mediaTypes || !!app.capabilities.fileLeasesV1)
          if (enabled && definition.service) {
            try {
              enabled = manager.ownedServiceKeys(i.id).includes(definition.service.server)
            } catch {
              enabled = false
            }
          }
          const key = (record: { generation?: number; contentDigest?: string }) =>
            digest([i.id, i.installedAt, record.generation, record.contentDigest, i.manifest.id, definition])
          const authority = key(i)
          const plan = grants.get(authority)
          // Keep orphaned receipts for review. A new grant must never expose their data.
          let fresh = authority
          while (orphaned.has(fresh)) fresh = digest([fresh, i.lineage])
          const { title: _title, description: _description, ...contract } = definition
          return {
            installationId: i.id,
            packageId: i.manifest.id,
            pluginTitle: i.manifest.name,
            definition,
            enabled,
            binding: plan?.owner?.lineage === i.lineage && plan?.installationId === i.id && plan.taskId === definition.id
              ? plan.binding : fresh,
            authority,
            lineage: i.lineage,
            executionDigest: i.executionDigest,
            contract: digest([contract, definition.publicCapability && i.manifest.contributes.consumesCapabilities
              ?.find(c => c.id === definition.publicCapability && c.appId === definition.appId)]),
            transitioning: i.transitioning && i.configuredEnabled,
            configuredEnabled: i.configuredEnabled,
            ...(i.compatiblePredecessor && { predecessor: key(i.compatiblePredecessor) }),
          }
        }),
  )
}

function parsePlan(raw: unknown, binding: string, installation: unknown) {
  const p = parse<Plan>(raw, binding)
  if (!p || p.installationId !== installation || typeof installation !== 'string' || typeof p.taskId !== 'string'
    || !Array.isArray(p.allowed) || !p.allowed.every(t => ['event', 'manual', 'schedule'].includes(t))
    || typeof p.paused !== 'boolean' || typeof p.notify !== 'boolean' || typeof p.localOnly !== 'boolean'
    || (p.scheduleId !== undefined && typeof p.scheduleId !== 'string')
    || (p.grantId !== undefined && (typeof p.grantId !== 'string' || !p.grantId))
    || (p.owner !== undefined && (!isJsonObject(p.owner)
      || ![p.owner.lineage, p.owner.authority, p.owner.contract, p.owner.title, p.owner.pluginTitle,
        p.owner.version, p.owner.appId, p.owner.packageId].every(field => typeof field === 'string' && !!field)))
    || (p.suspension !== undefined && !['disabled','dependency','changed','removed','uninstalled','unverified'].includes(p.suspension))) return
  return p
}

function parse<T>(raw: unknown, binding: string): T | undefined {
  if (typeof raw !== 'string') return
  try {
    const value: unknown = JSON.parse(raw)
    if (isJsonObject(value) && value.binding === binding && Number.isSafeInteger(value.revision)) return value as T
  } catch {
    /* Preserve the original row and allow independent records to progress. */
  }
}

function storedRun(row: unknown, binding: string) {
  if (!isJsonObject(row)) return
  const r = parse<Run>(row.state, binding)
  if (!r || r.id !== row.id || r.objectId !== row.object || r.sourceRevision !== row.source_revision ||
    !['manual', 'event', 'schedule'].includes(r.trigger) ||
    !['queued', 'submitting', 'waiting', 'computing', 'delivering', 'ready', 'completed', 'failed', 'blocked',
      'cancelled', 'stopping', 'unknown', 'unchanged', 'superseded'].includes(r.status) ||
    (r.next !== undefined && !['query','resume','compute'].includes(r.next)) ||
    (r.files !== undefined && (!Array.isArray(r.files) ||
      !r.files.every(f => f && typeof f.id === 'string' && typeof f.mimeType === 'string')))) return
  return r
}

export class BackgroundStore {
  constructor(readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS background_plans(binding TEXT PRIMARY KEY, installation TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS background_sources(binding TEXT NOT NULL, object TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(binding,object));
      CREATE TABLE IF NOT EXISTS background_runs(id TEXT PRIMARY KEY, binding TEXT NOT NULL, object TEXT NOT NULL,
        source_revision INTEGER NOT NULL, state TEXT NOT NULL, UNIQUE(binding,object,source_revision));
      CREATE TABLE IF NOT EXISTS background_media(id TEXT PRIMARY KEY, run TEXT NOT NULL, body BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS background_media_run ON background_media(run);
    `)
  }

  private pending = false
  changed() {
    if (this.pending) return
    this.pending = true
    queueMicrotask(() => {
      this.pending = false
      if (this.db.open) getExtensionManager().notifyBackgroundChanged?.()
    })
  }

  plans() {
    return this.db
      .prepare('SELECT binding,installation,state FROM background_plans')
      .all()
      .flatMap((row) => {
        if (!isJsonObject(row) || typeof row.binding !== 'string') return []
        return parsePlan(row.state, row.binding, row.installation) ?? []
      })
  }

  plan(binding: string) {
    const raw = this.db.prepare('SELECT state,installation FROM background_plans WHERE binding=?').get(binding)
    const plan = isJsonObject(raw) ? parsePlan(raw.state, binding, raw.installation) : undefined
    if (raw !== undefined && !plan) throw new Error('background_invalid_plan')
    return plan
  }

  savePlan(plan: Plan) {
    this.changed()
    this.db
      .prepare('INSERT OR REPLACE INTO background_plans VALUES (?,?,?)')
      .run(plan.binding, plan.installationId, JSON.stringify(plan))
  }

  // A scheduled check only needs identities. Do not deserialize media into JS on every tick.
  pendingSources(binding: string, objectId?: string) {
    const rows = this.db.prepare(`
      SELECT s.object AS objectId, CASE WHEN json_valid(s.state) THEN json_extract(s.state,'$.revision') END AS revision,
        CASE WHEN json_valid(s.state) THEN json_extract(s.state,'$.publicGrant') END AS publicGrant
      FROM background_sources s WHERE s.binding=? AND (? IS NULL OR s.object=?)
      AND NOT EXISTS (SELECT 1 FROM background_runs r WHERE r.binding=s.binding AND r.object=s.object
        AND r.source_revision=CASE WHEN json_valid(s.state) THEN json_extract(s.state,'$.revision') END)
    `).all(binding, objectId ?? null, objectId ?? null)
    return rows.flatMap((row) => isJsonObject(row) && typeof row.objectId === 'string' && typeof row.revision === 'number'
      && Number.isSafeInteger(row.revision) ? [{ objectId: row.objectId, revision: row.revision,
        ...(typeof row.publicGrant === 'string' && { publicGrant: row.publicGrant }) }] : [])
  }

  sources(binding: string, objectId?: string) {
    return this.db
      .prepare('SELECT object,state FROM background_sources WHERE binding=? AND (? IS NULL OR object=?)')
      .all(binding, objectId ?? null, objectId ?? null)
      .flatMap((row) => {
        if (!isJsonObject(row)) return []
        const source = parse<Source>(row.state, binding)
        return source && source.objectId === row.object && typeof source.digest === 'string'
          && Array.isArray(source.media) && source.media.every(m => m && typeof m.name === 'string'
            && typeof m.mimeType === 'string' && typeof m.base64 === 'string') ? [source] : []
      })
  }

  put(binding: string, source: Source) {
    this.changed()
    const old = this.sources(binding, source.objectId)[0]
    if (!old && this.db.prepare('SELECT 1 FROM background_sources WHERE binding=? AND object=?').get(binding, source.objectId))
      throw new Error('background_invalid_source')
    if (old && (old.revision > source.revision || (old.revision === source.revision && old.digest !== source.digest))) {
      throw new Error('background_revision_changed')
    }
    if (old?.revision === source.revision) return
    this.db
      .prepare('INSERT OR REPLACE INTO background_sources VALUES (?,?,?)')
      .run(binding, source.objectId, JSON.stringify({ ...source, binding }))
  }

  runs(binding: string) {
    return this.db
      .prepare('SELECT id,object,source_revision,state FROM background_runs WHERE binding=? ORDER BY rowid DESC')
      .all(binding)
      .flatMap((row) => storedRun(row, binding) ?? [])
  }

  run(binding: string, id: string) {
    return storedRun(
      this.db.prepare('SELECT id,object,source_revision,state FROM background_runs WHERE binding=? AND id=?').get(binding, id),
      binding,
    )
  }

  enqueue(binding: string, source: Pick<Source, 'objectId' | 'revision' | 'publicGrant'>, trigger: HbsBackgroundTrigger) {
    const now = Date.now()
    const run: Run = {
      id: randomUUID(),
      binding,
      objectId: source.objectId,
      sourceRevision: source.revision,
      ...(source.publicGrant && { publicGrant: source.publicGrant }),
      revision: 1,
      trigger,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
    }
    const inserted = this.db
      .prepare('INSERT OR IGNORE INTO background_runs VALUES (?,?,?,?,?)')
      .run(run.id, binding, source.objectId, source.revision, JSON.stringify(run))
    if (inserted.changes) this.changed()
    return inserted.changes ? run : undefined
  }

  update(run: Run, changes: Partial<Run>) {
    const next: Run = { ...run, ...changes, revision: run.revision + 1, updatedAt: Date.now() }
    const saved = this.db
      .prepare("UPDATE background_runs SET state=? WHERE id=? AND binding=? AND json_extract(state,'$.revision')=?")
      .run(JSON.stringify(next), run.id, run.binding, run.revision)
    if (!saved.changes) throw new Error('background_revision_changed')
    this.changed()
    Object.assign(run, next)
  }

  // Leave the revision and digest for de-duplication, not the private source or file bytes.
  releaseSource(run: Run) {
    const value = this.sources(run.binding, run.objectId)[0]
    if (!value || value.revision !== run.sourceRevision) return
    this.db
      .prepare('UPDATE background_sources SET state=? WHERE binding=? AND object=?')
      .run(JSON.stringify({ ...value, binding: run.binding, data: null, media: [] }), run.binding, run.objectId)
  }

  clearMedia(id: string) {
    this.db.prepare('DELETE FROM background_media WHERE run=?').run(id)
  }

  clearSources(binding: string, object?: string) {
    this.changed()
    this.db
      .prepare('DELETE FROM background_sources WHERE binding=? AND (? IS NULL OR object=?)')
      .run(binding, object ?? null, object ?? null)
  }

  forget(binding: string) {
    this.changed()
    this.clearSources(binding)
    this.db
      .prepare('DELETE FROM background_media WHERE run IN (SELECT id FROM background_runs WHERE binding=?)')
      .run(binding)
    this.db.prepare('DELETE FROM background_runs WHERE binding=?').run(binding)
    this.db.prepare('DELETE FROM background_plans WHERE binding=?').run(binding)
  }
}
