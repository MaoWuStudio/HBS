// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { getDb } from '../../persistence/database/app-database'
import type { HbsPredictionScene, HbsAgentInstance, HbsAgentSubject, HbsAgentSubjectScope, HbsAgentTimeline } from '@hongbaoshu/frontend-api/plugin'
import { appSubject, memoryFingerprint, MemoryLibrary } from './memory-library'
import { appDreamRequest } from './app-dream'
import { checkedBudget, selectMemory } from './memory-selection'

const record = (v:unknown): v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function key(value:unknown) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.includes('\0')) throw new Error('Invalid instance identity.')
  return value
}
function cards(value:unknown): HbsAgentSubject[] {
  if (!Array.isArray(value) || !value.length) throw new Error('Missing subjects.')
  const seen = new Set<string>()
  return value.map((row:unknown) => {
    if (!record(row) || typeof row.roleInstructions !== 'string') throw new Error('Invalid subject.')
    const subjectId = key(row.subjectId)
    if (seen.has(subjectId)) throw new Error('Duplicate subject.')
    seen.add(subjectId)
    return { subjectId, cardVersion:key(row.cardVersion), roleInstructions:row.roleInstructions }
  })
}
const initialized = new WeakSet<Database.Database>()
function init(db: Database.Database) {
  if (initialized.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_memory_owners(installation TEXT NOT NULL, owner TEXT NOT NULL, subject TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS app_memory_instances(owner TEXT NOT NULL,instance TEXT NOT NULL,
      timeline TEXT NOT NULL,revision INTEGER NOT NULL,cards TEXT NOT NULL,PRIMARY KEY(owner,instance));
    CREATE TABLE IF NOT EXISTS app_memory_checkpoints(owner TEXT NOT NULL,instance TEXT NOT NULL,
      id TEXT PRIMARY KEY,timeline TEXT NOT NULL,revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS app_memory_versions(checkpoint TEXT NOT NULL REFERENCES app_memory_checkpoints(id) ON DELETE CASCADE,
      actor TEXT NOT NULL,entry TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(checkpoint,actor,entry));
  `)
  initialized.add(db)
}

export type AppOwner = { id:string; installedAt:string; appId:string }
const ownerId = (app:AppOwner) => appSubject(app,app.appId)
const subjectKey = (owner:string,scope:HbsAgentSubjectScope) =>
  memoryFingerprint([owner,scope.instanceId,scope.timelineId,scope.revision,scope.subjectId])

function current(db:Database.Database,owner:string,instanceId:string) {
  const row = db.prepare('SELECT * FROM app_memory_instances WHERE owner=? AND instance=?').get(owner,instanceId)
  if (!record(row) || typeof row.cards !== 'string' || typeof row.revision !== 'number') throw new Error('Unknown memory instance.')
  return {instanceId,timelineId:key(row.timeline),revision:row.revision,subjects:cards(JSON.parse(row.cards))}
}
function checkTimeline(live:HbsAgentTimeline, supplied:Record<string,unknown>) {
  if (supplied.timelineId !== live.timelineId || supplied.revision !== live.revision) throw new Error('Memory timeline changed.')
}

function register(db:Database.Database,app:AppOwner,subject:string) {
  db.prepare('INSERT OR IGNORE INTO app_memory_owners VALUES(?,?,?)').run(app.id,ownerId(app),subject)
}

// Snapshots point to immutable private revisions. They never contain app-wide grants,
// shared user data, chat transcripts, pending inference, or the business world's state.
export function appInstanceRequest(db:Database.Database,app:AppOwner,raw:unknown):HbsAgentInstance {
  if (!record(raw)) throw new Error('Invalid instance request.')
  const owner = ownerId(app), instanceId = key(raw.instanceId)
  init(db)
  const library = new MemoryLibrary(db)
  return db.transaction(() => {
    let checkpointId: string | undefined
    if (raw.action === 'create') {
      const subjects = cards(raw.subjects)
      register(db,app,owner)
      const inserted = db.prepare('INSERT OR IGNORE INTO app_memory_instances VALUES(?,?,?,1,?)')
        .run(owner,instanceId,randomUUID(),JSON.stringify(subjects))
      if (!inserted.changes) throw new Error('Memory instance already exists.')
    } else if (raw.action !== 'inspect') {
      const live = current(db,owner,instanceId)
      checkTimeline(live,raw)
      if (raw.action === 'checkpoint') {
        checkpointId = randomUUID()
        db.prepare('INSERT INTO app_memory_checkpoints VALUES(?,?,?,?,?)').run(owner,instanceId,checkpointId,live.timelineId,live.revision)
        const save = db.prepare('INSERT INTO app_memory_versions VALUES(?,?,?,?)')
        for (const {subjectId} of live.subjects) {
          const subject = subjectKey(owner,{...live,subjectId})
          for (const item of library.read(subject,'private')) save.run(checkpointId,subjectId,item.key,item.version)
        }
      } else if (raw.action === 'restore') {
        const checkpoint = key(raw.checkpointId)
        const prior = db.prepare('SELECT timeline,revision FROM app_memory_checkpoints WHERE owner=? AND instance=? AND id=?')
          .get(owner,instanceId,checkpoint)
        if (!record(prior) || typeof prior.revision !== 'number') throw new Error('Unknown memory checkpoint.')
        const timelineId = randomUUID(), revision = live.revision+1
        const refs = db.prepare('SELECT entry,version FROM app_memory_versions WHERE checkpoint=? AND actor=? ORDER BY rowid DESC')
        for (const {subjectId} of live.subjects) {
          const from = subjectKey(owner,{instanceId,subjectId,timelineId:key(prior.timeline),revision:prior.revision})
          const to = subjectKey(owner,{instanceId,subjectId,timelineId,revision})
          register(db,app,to)
          for (const ref of refs.all(checkpoint,subjectId)) {
            if (!record(ref)) throw new Error('Invalid checkpoint entry.')
            library.restorePrivateVersion(from,to,key(ref.entry),checkedBudget(ref.version))
          }
        }
        db.prepare('UPDATE app_memory_instances SET timeline=?,revision=? WHERE owner=? AND instance=?').run(timelineId,revision,owner,instanceId)
      } else throw new Error('Unknown instance action.')
    }
    const checkpoints = db.prepare('SELECT id FROM app_memory_checkpoints WHERE owner=? AND instance=? ORDER BY rowid')
      .pluck().all(owner,instanceId).map(key)
    return { ...current(db,owner,instanceId), checkpoints, ...(checkpointId && {checkpointId}) }
  })()
}

// Only registered instances have a Host timeline. Self-managed apps supply their own
// prediction identifiers and invalidate their own revision on restore.
export function checkPredictionTimeline(app:AppOwner,scene:HbsPredictionScene) {
  const db = getDb()
  if (!scene.instanceId || !hasAppMemory(db,app.id)) return
  const row = db.prepare('SELECT timeline,cards FROM app_memory_instances WHERE owner=? AND instance=?').get(ownerId(app),scene.instanceId)
  if (!record(row)) return
  if (!scene.rolePlay || row.timeline !== scene.timelineId || typeof row.cards !== 'string' ||
      !cards(JSON.parse(row.cards)).some(item => item.subjectId === scene.participantId)) throw new Error('Prediction timeline changed.')
}

export function appActor(db:Database.Database,app:AppOwner,raw:unknown) {
  if (!record(raw)) throw new Error('Missing subject scope.')
  init(db)
  const owner = ownerId(app)
  const live = current(db,owner,key(raw.instanceId))
  checkTimeline(live,raw)
  const card = live.subjects.find(item => item.subjectId === raw.subjectId)
  if (!card) throw new Error('Unknown subject.')
  const scope = {instanceId:live.instanceId,timelineId:live.timelineId,revision:live.revision,subjectId:card.subjectId}
  const subject = subjectKey(owner,scope)
  const currentScope = db.prepare('SELECT 1 FROM app_memory_instances WHERE owner=? AND instance=? AND timeline=? AND revision=?')
  const library = new MemoryLibrary(db)
  const epoch = library.epoch(subject)
  const onTimeline = () => db.open && !!currentScope.get(owner,scope.instanceId,scope.timelineId,scope.revision)
  const memoryCurrent = () => library.epoch(subject) === epoch
  return {scope,subject,card,epoch,onTimeline,memoryCurrent,
    select:(budget:unknown) => selectMemory(library.read(subject,'private'),checkedBudget(budget === undefined ? 3000 : budget)),
    assertCurrent() {
      if (!onTimeline()) throw new Error('Memory timeline changed.')
      if (!memoryCurrent()) throw new Error('Subject memory access changed.')
    },
  }
}
export function appMemoryRequest(db:Database.Database,app:AppOwner,raw:unknown) {
  if (!record(raw)) throw new Error('Invalid memory request.')
  init(db)
  const actor = raw.scope === undefined ? undefined : appActor(db,app,raw.scope)
  const subject = actor?.subject ?? ownerId(app)
  const library = new MemoryLibrary(db)
  register(db,app,subject)
  return raw.action === 'dream_prepare' || raw.action === 'dream_commit'
    ? appDreamRequest(library,subject,raw,!!actor)
    : library.appRequest(subject,raw)
}

export function hasAppMemory(db: Database.Database,installation:string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_memory_owners'").get()
    && !!db.prepare('SELECT 1 FROM app_memory_owners WHERE installation=?').get(installation)
}

/** Explicit plugin data removal only. Personal collections are owned by the user. */
export function clearAppMemory(db:Database.Database,installation:string) {
  if (!hasAppMemory(db,installation)) return
  db.transaction(() => {
    const subjects = 'SELECT subject FROM app_memory_owners WHERE installation=?'
    const collections = 'SELECT id FROM memory_collections WHERE owner IN ('+subjects+')'
    const entries = 'SELECT key FROM memory_entries WHERE collection IN ('+collections+')'
    db.prepare('DELETE FROM app_memory_checkpoints WHERE owner IN ('+subjects+')').run(installation)
    db.prepare('DELETE FROM app_memory_instances WHERE owner IN ('+subjects+')').run(installation)
    db.prepare('DELETE FROM memory_grants WHERE recipient IN ('+subjects+')').run(installation)
    db.prepare('DELETE FROM memory_lineage WHERE child IN ('+entries+')').run(installation)
    db.prepare('DELETE FROM memory_blocks WHERE collection IN ('+collections+')').run(installation)
    db.prepare('DELETE FROM memory_entries WHERE collection IN ('+collections+')').run(installation)
    db.prepare('DELETE FROM memory_collections WHERE owner IN ('+subjects+')').run(installation)
    db.prepare("DELETE FROM memory_suppressed WHERE session IN (SELECT 'app-evidence:'||subject FROM app_memory_owners WHERE installation=?)").run(installation)
    for (const table of ['memory_subjects','memory_usage','dream_policies','dream_feedback','dream_progress','dream_evidence','dream_runs']) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
        db.prepare('DELETE FROM '+table+' WHERE subject IN ('+subjects+')').run(installation)
      }
    }
    db.prepare('DELETE FROM app_memory_owners WHERE installation=?').run(installation)
  })()
}
