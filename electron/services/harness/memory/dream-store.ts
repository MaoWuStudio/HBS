// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { memoryFingerprint, type MemoryLibrary } from './memory-library'
import { dreamPolicy, meaningfulInput } from './dream-policy'

export interface Evidence {
  seq: number; id: string; sessionId: string; turnId: string; at: number; input: string; signal: string
}
interface Change { key: string; before: number; after: number; action: string }
export interface DreamReceipt {
  runId: string; trigger: string; model: string; error?: string; changes: Change[]; skipped: string[]
}
const defaults = { model:'', localOnly:false }
const initialized = new WeakSet<MemoryLibrary['db']>()
export class DreamStore {
  constructor(readonly library: MemoryLibrary, readonly topics?: readonly string[],
    private readonly visible?: (evidence: Evidence) => boolean) {
    if (initialized.has(library.db)) return
    library.db.exec(`
      CREATE TABLE IF NOT EXISTS dream_policies(subject TEXT PRIMARY KEY, revision INTEGER NOT NULL, policy TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dream_evidence(seq INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, sessionId TEXT NOT NULL,
        turnId TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, input TEXT NOT NULL, output TEXT NOT NULL,
        meaningful INTEGER NOT NULL, requestId TEXT, signal TEXT NOT NULL DEFAULT '', UNIQUE(subject,sessionId,turnId));
      CREATE INDEX IF NOT EXISTS dream_pending ON dream_evidence(subject,seq);
      CREATE TABLE IF NOT EXISTS dream_feedback(subject TEXT,sessionId TEXT,requestId TEXT,hash TEXT,signal TEXT,PRIMARY KEY(subject,sessionId,requestId));
      CREATE TABLE IF NOT EXISTS dream_progress(subject TEXT PRIMARY KEY,lastAt INTEGER NOT NULL,cursor INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dream_runs(runId TEXT PRIMARY KEY,subject TEXT NOT NULL,at INTEGER NOT NULL,trigger TEXT NOT NULL,
        model TEXT NOT NULL,refs TEXT NOT NULL,changes TEXT NOT NULL,skipped TEXT NOT NULL,error TEXT);
      CREATE INDEX IF NOT EXISTS dream_by_role ON dream_runs(subject,at);
    `)
    initialized.add(library.db)
  }
  private get db() { return this.library.db }
  private settings(subject: string) {
    const row = this.db.prepare('SELECT revision,policy FROM dream_policies WHERE subject=?').get(subject) as {revision:number;policy:string} | undefined
    const policy: unknown = row && JSON.parse(row.policy)
    return { revision:row?.revision ?? 0, policy }
  }
  policy(subject: string) {
    const { revision,policy } = this.settings(subject)
    return { revision, policy:dreamPolicy(policy) }
  }
  defaults(app: string) {
    const { revision, policy } = this.settings(app)
    if (policy === undefined) return { revision,...defaults }
    if (!policy || typeof policy !== 'object' || !('model' in policy) || typeof policy.model !== 'string'
      || !('localOnly' in policy) || typeof policy.localOnly !== 'boolean') throw new Error('默认整理模型无效。')
    return { revision,model:policy.model,localOnly:policy.localOnly }
  }
  configure(subject: string, revision: unknown, value: unknown, application = false) {
    let setting
    if (application) {
      if (!value || typeof value !== 'object' || !('model' in value) || typeof value.model !== 'string'
        || !('localOnly' in value) || typeof value.localOnly !== 'boolean') throw new Error('默认整理模型无效。')
      setting = { model:value.model.trim(),localOnly:value.localOnly }
    } else setting = dreamPolicy(value)
    if (revision !== this.settings(subject).revision) throw new Error('整理设置已变化，请刷新。')
    this.db.prepare(`INSERT INTO dream_policies VALUES(?,1,?) ON CONFLICT(subject)
      DO UPDATE SET policy=excluded.policy,revision=revision+1`).run(subject,JSON.stringify(setting))
  }
  record(subject: string, sessionId: string, turnId: string, id: string, input: string, output: string, at = Date.now(), requestId?: string) {
    const signal = this.db.prepare('DELETE FROM dream_feedback WHERE subject=? AND sessionId=? AND requestId=? RETURNING signal').pluck()
      .get(subject,sessionId,requestId ?? null)
    this.db.prepare(`INSERT OR IGNORE INTO dream_evidence(subject,sessionId,turnId,id,at,input,output,meaningful,requestId,signal)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(subject,sessionId,turnId,id,at,input,output,Number(meaningfulInput(input)),requestId ?? null,signal ?? '')
  }
  // Only mark the actual sent text in its original session. Never copy suggestions,
  // another profile's prose, or a model-generated inference into the evidence.
  markPrediction(subject: string, sessionId: string, requestId: string, text: string) {
    this.db.prepare("INSERT OR REPLACE INTO dream_feedback VALUES(?,?,?,?,'accepted')").run(subject,sessionId,requestId,memoryFingerprint(text.trim()))
  }
  confirmEdit(subject: string, sessionId: string, requestId: string, text: string) {
    if (!this.policy(subject).policy.prediction) return
    this.db.prepare("UPDATE dream_feedback SET signal='edited' WHERE subject=? AND sessionId=? AND requestId=? AND hash=?")
      .run(subject,sessionId,requestId,memoryFingerprint(text.trim()))
    this.db.prepare("UPDATE dream_evidence SET signal='edited' WHERE subject=? AND sessionId=? AND requestId=? AND input=? AND signal='accepted'")
      .run(subject,sessionId,requestId,text)
  }
  clearFeedback(subject: string, sessionId: string) {
    this.db.prepare("UPDATE dream_feedback SET signal='accepted' WHERE subject=? AND sessionId=?").run(subject,sessionId)
    const refs = this.db.prepare("SELECT turnId FROM dream_evidence WHERE subject=? AND sessionId=? AND signal='edited'").pluck().all(subject,sessionId)
    const keys = this.entries(subject).filter(item => item.sourceRefs.some(ref => ref.sessionId === sessionId && refs.includes(ref.turnId))).map(item => item.key)
    for (const turnId of refs) this.library.suppressSource({ sessionId,turnId:String(turnId) })
    if (keys.length) {
      this.db.prepare("UPDATE memory_entries SET status='review' WHERE key IN (SELECT value FROM json_each(?))").run(JSON.stringify(keys))
      this.library.invalidate(subject,keys)
    }
    this.db.prepare("UPDATE dream_evidence SET signal='accepted' WHERE subject=? AND sessionId=? AND signal<>''").run(subject,sessionId)
  }
  phrasing(subject: string, sessionId: string) {
    const access = this.library.policy(subject)
    if (access && typeof access === 'object' && 'mode' in access && (access.mode === 'off' || access.mode === 'shared')) return []
    if (!this.policy(subject).policy.prediction) return []
    return this.library.inventory(subject,this.library.learningCollection(subject)).filter(item => item.status === 'active'
      && item.learning?.kind === 'phrasing' && item.learning.enabled && item.sourceRefs.length
      && item.sourceRefs.every(ref => ref.sessionId === sessionId && !this.library.suppressed(ref.sessionId,ref.turnId)))
      .map(item => item.text)
  }
  progress(subject: string) {
    return this.db.prepare('SELECT lastAt,cursor FROM dream_progress WHERE subject=?').get(subject) as
      {lastAt:number;cursor:number} | undefined ?? { lastAt:0,cursor:0 }
  }
  history(subject: string, limit = -1) {
    const rows = this.db.prepare('SELECT * FROM dream_runs WHERE subject=? ORDER BY rowid DESC LIMIT ?').all(subject,limit) as
      (Omit<DreamReceipt,'changes'|'skipped'> & { at:number; changes:string; refs:string; skipped:string })[]
    return rows.map(row => {
      const changes = JSON.parse(row.changes) as Change[]
      return { ...row, changes, refs:JSON.parse(row.refs) as number[], skipped:JSON.parse(row.skipped) as string[],
        added:changes.filter(c => !c.before).length, updated:changes.filter(c => c.before && c.after).length,
        removed:changes.filter(c => !c.after).length }
    })
  }
  pending(subject: string, prediction: boolean) {
    const { cursor, lastAt } = this.progress(subject)
    const { policy, revision } = this.policy(subject)
    const turns = this.db.prepare(`SELECT seq,id,sessionId,turnId,at,input,signal FROM dream_evidence t
      WHERE t.subject=? AND seq>? AND meaningful AND ((signal='' AND ?) OR (signal='edited' AND ?))
      AND NOT EXISTS (SELECT 1 FROM memory_suppressed b WHERE b.session=t.sessionId AND b.turn=t.turnId)
      AND NOT EXISTS (SELECT 1 FROM memory_usage u JOIN memory_entries e ON u.entry=e.key
        JOIN memory_collections c ON c.id=e.collection WHERE u.session=t.sessionId AND u.subject<>c.owner
          AND u.activity IN (SELECT activity FROM memory_usage WHERE session=t.sessionId AND turn=t.turnId))
      ORDER BY seq`).all(subject,cursor,Number(policy.chat),Number(policy.prediction && prediction)) as Evidence[]
    return { subject, cursor, lastAt, turns:this.visible ? turns.filter(this.visible) : turns, revision, policy }
  }
  freeze(batch: ReturnType<DreamStore['pending']>, trigger: string) {
    const { subject } = batch
    const entries = this.entries(subject)
    const receipt: DreamReceipt = { runId:randomUUID(),trigger,model:'',changes:[],skipped:[] }
    return { ...batch, entries, receipt, topics:this.topics, epoch:this.library.privacy(subject) }
  }
  entries(subject: string) {
    const { library } = this
    return [library.privateCollection(subject),library.learningCollection(subject)]
      .flatMap(id => library.inventory(subject,id))
  }
  current(job: DreamJob, prediction: boolean) {
    if (job.epoch !== this.library.privacy(job.subject) || job.revision !== this.policy(job.subject).revision
      || job.cursor !== this.progress(job.subject).cursor) return false
    const fresh = this.pending(job.subject,prediction).turns.filter(t => t.seq <= job.turns.at(-1)!.seq)
    return memoryFingerprint(fresh) === memoryFingerprint(job.turns)
  }
  finish(job: DreamJob, error?: string) {
    const { subject, turns, receipt } = job
    const at = Date.now()
    this.db.prepare('INSERT INTO dream_runs VALUES(?,?,?,?,?,?,?,?,?)').run(receipt.runId,subject,at,receipt.trigger,receipt.model,
      JSON.stringify(turns.map(t => t.seq)),JSON.stringify(error ? [] : receipt.changes),JSON.stringify(receipt.skipped),error ?? null)
    if (!error) this.db.prepare(`INSERT INTO dream_progress VALUES(?,?,?)
      ON CONFLICT(subject) DO UPDATE SET lastAt=excluded.lastAt,cursor=excluded.cursor`).run(subject,at,turns.at(-1)!.seq)
  }
}
export type DreamJob = ReturnType<DreamStore['freeze']>
