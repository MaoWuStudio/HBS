// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { HbsAgentMemoryResult, HbsLearningKind, HbsMemoryDraft, HbsMemoryItem } from '@hongbaoshu/frontend-api/plugin'
import { checkedBudget, selectMemory } from './memory-selection'

export const PERSONAL = 'user'
export const CHAT = 'host:chat'
export const memoryFingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const appSubject = (installation: { id: string; installedAt: string }, appId: string, role?: string) =>
  memoryFingerprint([installation.id, installation.installedAt, appId, role])
const normalized = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
const fingerprint = (text: string) => memoryFingerprint(normalized(text))
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function string(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('记忆字段不能为空。')
  return value.trim()
}
function memoryDraft(raw: unknown): HbsMemoryDraft {
  if (!object(raw) || raw.pinned !== undefined && typeof raw.pinned !== 'boolean'
    || raw.layer !== undefined && raw.layer !== 'long' && raw.layer !== 'recent'
    || raw.expiresAt != null && (typeof raw.expiresAt !== 'number' || !Number.isSafeInteger(raw.expiresAt))
    || raw.expectedVersion !== undefined && (typeof raw.expectedVersion !== 'number' || !Number.isSafeInteger(raw.expectedVersion))) {
    throw new Error('记忆条目无效。')
  }
  return { id: string(raw.id), text: string(raw.text), topic: string(raw.topic), layer: raw.layer, pinned: raw.pinned,
    expiresAt: raw.expiresAt, expectedVersion: raw.expectedVersion }
}
export interface MemorySource { sessionId: string; turnId: string; messageId?: string }
export interface MemoryRef { key: string; version: number }
interface Origin {
  sourceRefs: MemorySource[]
  derivedFrom: MemoryRef[]
  copyOf?: MemoryRef
  automatic: boolean
  learning?: { kind: HbsLearningKind; title: string; enabled: boolean }
}
interface Document extends Origin {
  text: string; topic: string; layer: 'recent' | 'long'; pinned: boolean; expiresAt: number | null
}
interface Head {
  key: string; collection: string; owner: string; id: string; version: number
  status: 'active' | 'removed' | 'review'; updatedAt: number
}
interface Grant { recipient: string; collection: string; entry: string; fixed: number | null }
interface Collection { id: string; owner: string; title: string }
export type ReadMode = 'mixed' | 'private' | 'shared' | 'off'
function item(head: Head, body: Document, version: number, shared: boolean): HbsMemoryItem {
  return { key: head.key, id: head.id, version, shared, collection: head.collection, updatedAt: head.updatedAt,
    text: body.text, topic: body.topic, layer: body.layer, pinned: body.pinned, expiresAt: body.expiresAt }
}

const initialized = new WeakSet<Database.Database>()
/** Administrative operations stay in Main. Consumer paths always take a host-resolved subject. */
export class MemoryLibrary {
  private epochStatement?: Database.Statement
  constructor(readonly db: Database.Database) {
    if (initialized.has(db)) return
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_collections(id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_entries(key TEXT PRIMARY KEY, collection TEXT NOT NULL REFERENCES memory_collections(id),
        id TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, updatedAt INTEGER NOT NULL, UNIQUE(collection,id));
      CREATE TABLE IF NOT EXISTS memory_versions(key TEXT NOT NULL REFERENCES memory_entries(key) ON DELETE CASCADE,
        version INTEGER NOT NULL, body TEXT NOT NULL, createdAt INTEGER NOT NULL, PRIMARY KEY(key,version));
      CREATE TABLE IF NOT EXISTS memory_grants(recipient TEXT NOT NULL, collection TEXT NOT NULL, entry TEXT NOT NULL,
        fixed INTEGER, PRIMARY KEY(recipient,collection,entry));
      CREATE TABLE IF NOT EXISTS memory_grant_exclusions(recipient TEXT NOT NULL, collection TEXT NOT NULL, entry TEXT NOT NULL,
        PRIMARY KEY(recipient,collection,entry));
      CREATE TRIGGER IF NOT EXISTS clear_memory_grant_exclusions AFTER DELETE ON memory_grants WHEN old.entry='' BEGIN
        DELETE FROM memory_grant_exclusions WHERE recipient=old.recipient AND collection=old.collection;
      END;
      CREATE TABLE IF NOT EXISTS memory_subjects(subject TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0, privacy INTEGER NOT NULL DEFAULT 0, policy TEXT);
      CREATE TABLE IF NOT EXISTS memory_blocks(collection TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(collection,hash));
      CREATE TABLE IF NOT EXISTS memory_lineage(child TEXT NOT NULL, parent TEXT NOT NULL, kind TEXT NOT NULL,
        version INTEGER NOT NULL, PRIMARY KEY(child,parent,kind,version));
      CREATE INDEX IF NOT EXISTS memory_lineage_parent ON memory_lineage(parent);
      CREATE TABLE IF NOT EXISTS memory_usage(session TEXT NOT NULL, turn TEXT NOT NULL, activity TEXT NOT NULL,
        subject TEXT NOT NULL, entry TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(session,turn,entry,version));
      CREATE INDEX IF NOT EXISTS memory_usage_entry ON memory_usage(entry,subject);
      CREATE INDEX IF NOT EXISTS memory_usage_activity ON memory_usage(session,activity);
      CREATE TABLE IF NOT EXISTS memory_replays(sourceSession TEXT NOT NULL, sourceTurn TEXT NOT NULL,
        session TEXT NOT NULL, turn TEXT NOT NULL, PRIMARY KEY(sourceSession,sourceTurn,session,turn));
      CREATE TABLE IF NOT EXISTS memory_suppressed(session TEXT NOT NULL, turn TEXT NOT NULL, PRIMARY KEY(session,turn));
      INSERT OR IGNORE INTO memory_collections VALUES('personal','user','个人记忆');
    `)
    initialized.add(db)
  }
  privateCollection(subject: string) {
    const id = 'private:' + subject
    this.db.prepare("INSERT OR IGNORE INTO memory_collections VALUES(?,?,'私有记忆')").run(id, subject)
    return id
  }
  learningCollection(subject: string) {
    const id = 'learning:' + subject
    this.db.prepare("INSERT OR IGNORE INTO memory_collections VALUES(?,?,'角色学习')").run(id,subject)
    return id
  }
  createCollection(title: string) {
    const id = randomUUID()
    this.db.prepare('INSERT INTO memory_collections VALUES(?,?,?)').run(id, PERSONAL, string(title))
    return id
  }
  collections(owner: string) {
    return this.db.prepare('SELECT * FROM memory_collections WHERE owner=? ORDER BY rowid').all(owner) as Collection[]
  }
  private own(subject: string, collection: string) {
    if (!this.db.prepare('SELECT 1 FROM memory_collections WHERE id=? AND owner=?').get(collection, subject)) throw new Error('当前主体无权管理这个记忆集合。')
  }
  epoch(subject: string) {
    this.epochStatement ??= this.db.prepare('SELECT epoch FROM memory_subjects WHERE subject=?').pluck()
    return Number(this.epochStatement.get(subject) ?? 0)
  }
  privacy(subject: string) {
    return Number(this.db.prepare('SELECT privacy FROM memory_subjects WHERE subject=?').pluck().get(subject) ?? 0)
  }
  policy(subject: string): unknown {
    const value = this.db.prepare('SELECT policy FROM memory_subjects WHERE subject=?').pluck().get(subject)
    return typeof value === 'string' ? JSON.parse(value) : undefined
  }
  configure(subject: string, policy: object, restrict = true) {
    if (JSON.stringify(this.policy(subject)) === JSON.stringify(policy)) return
    this.db.transaction(() => {
      if (restrict) this.invalidate(subject)
      else this.bump(subject)
      this.db.prepare('UPDATE memory_subjects SET policy=? WHERE subject=?').run(JSON.stringify(policy), subject)
    })()
  }
  private bump(subject: string) {
    this.db.prepare('INSERT INTO memory_subjects(subject,epoch) VALUES(?,1) ON CONFLICT(subject) DO UPDATE SET epoch=epoch+1').run(subject)
  }
  // A reply, its summary and later turns in that activity may have copied a fact.
  // Keep the IM intact, but retire their use as model input and learning evidence.
  invalidate(subject: string, keys?: string[], privacy = true) {
    this.bump(subject)
    if (privacy) this.db.prepare('UPDATE memory_subjects SET privacy=privacy+1 WHERE subject=?').run(subject)
    this.withhold(`SELECT session,turn FROM memory_usage WHERE subject=? AND entry<>''
      AND (? IS NULL OR entry IN (SELECT value FROM json_each(?)))`,[subject,keys ? 1 : null,JSON.stringify(keys ?? [])])
  }
  // A source may be a chat turn with no memory entry yet. Follow activity and
  // replay edges even then. UNION visits each turn/activity once, including cycles.
  private affectedTurns(seed: string) {
    return `WITH RECURSIVE affected(session,id,isActivity) AS (
      SELECT session,turn,0 FROM (${seed})
      UNION SELECT u.session,u.activity,1 FROM affected a JOIN memory_usage u
        ON u.session=a.session AND u.turn=a.id AND u.entry='' WHERE a.isActivity=0
      UNION SELECT u.session,u.turn,0 FROM affected a JOIN memory_usage u
        ON u.session=a.session AND u.activity=a.id AND u.entry='' WHERE a.isActivity=1
      UNION SELECT r.session,r.turn,0 FROM affected a JOIN memory_replays r
        ON r.sourceSession=a.session AND r.sourceTurn=a.id WHERE a.isActivity=0
    ) SELECT session,id AS turn FROM affected WHERE isActivity=0`
  }
  private withhold(seed: string, args: (string | number | null)[]) {
    this.db.prepare('INSERT OR IGNORE INTO memory_suppressed ' + this.affectedTurns(seed)).run(...args)
  }
  recordUse(subject: string, session: string, turn: string, activity: string, refs: readonly MemoryRef[]) {
    const insert = this.db.prepare('INSERT OR IGNORE INTO memory_usage VALUES(?,?,?,?,?,?)')
    this.db.transaction(() => {
      insert.run(session, turn, activity, subject, '', 0)
      for (const ref of refs) insert.run(session, turn, activity, subject, ref.key, ref.version)
    })()
  }
  used(session: string, turn: string) {
    return this.db.prepare(`SELECT DISTINCT entry AS key,version FROM memory_usage
      WHERE session=? AND entry<>'' AND activity=(SELECT activity FROM memory_usage WHERE session=? AND turn=? LIMIT 1)`)
      .all(session,session,turn) as MemoryRef[]
  }
  // Carry both the immediate source (for later forgetting) and its effective
  // entry versions (for derived facts, sharing, Dream and usage receipts).
  recordReplay(session: string, turn: string, sourceSession: string, sourceTurns: readonly string[]) {
    if (!sourceTurns.length) return
    const ids = JSON.stringify(sourceTurns)
    this.db.transaction(() => {
      if (this.suppressed(session,turn) || this.db.prepare(`SELECT 1 FROM memory_suppressed
        WHERE session=? AND turn IN (SELECT value FROM json_each(?))`).get(sourceSession,ids)) {
        throw new Error('历史来源已不可用。')
      }
      this.db.prepare(`INSERT OR IGNORE INTO memory_replays
        SELECT ?,value,?,? FROM json_each(?)`).run(sourceSession,session,turn,ids)
      this.db.prepare(`INSERT OR IGNORE INTO memory_usage
        SELECT d.session,d.turn,d.activity,d.subject,u.entry,u.version FROM memory_usage d
        JOIN memory_usage u ON u.subject=d.subject AND u.session=@source AND u.entry<>''
        WHERE d.session=@session AND d.turn=@turn AND d.entry='' AND u.activity IN (
          SELECT activity FROM memory_usage WHERE session=@source AND turn IN (SELECT value FROM json_each(@ids))
        )`).run({session,turn,source:sourceSession,ids})
    })()
  }
  suppressSource(source: MemorySource) {
    const ids = [source.turnId]
    if (source.messageId) ids.push('message:'+source.messageId)
    this.withhold('SELECT ? AS session,value AS turn FROM json_each(?)',[source.sessionId,JSON.stringify(ids)])
  }
  suppressed(session: string, turn: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM memory_suppressed WHERE session=? AND turn=?').get(session,turn))
  }
  grants(recipient: string) {
    const grants = this.db.prepare('SELECT * FROM memory_grants WHERE recipient=?').all(recipient) as Grant[]
    const exclusions = this.db.prepare('SELECT collection,entry FROM memory_grant_exclusions WHERE recipient=?').all(recipient) as
      { collection:string; entry:string }[]
    return grants.map(g => ({ ...g, except:g.entry ? [] : exclusions.filter(e => e.collection === g.collection).map(e => e.entry) }))
  }
  share(owner: string, grant: Grant, enabled: boolean) {
    const { recipient, collection, entry, fixed } = grant
    this.own(owner, collection)
    if (owner === recipient || !recipient || fixed !== null && !entry) throw new Error('共享范围无效。')
    const head = entry && this.head(collection,entry)
    if (enabled && entry && (!head || head.status !== 'active' || fixed !== null && !this.version(head.key,fixed))) throw new Error('要共享的记忆版本不可用。')
    this.db.transaction(() => {
      const grants = this.grants(recipient).filter(row => row.collection === collection)
      const all = grants.find(row => !row.entry)
      const prior = grants.find(row => row.entry === entry)
      const inherited = entry && all && !all.except.includes(entry)
      if (enabled ? prior && prior.fixed === fixed || inherited && !prior && fixed === null : !prior && !inherited) return
      if (entry && all) {
        if (!head) throw new Error('记忆条目已不可用。')
        if (enabled) this.db.prepare('DELETE FROM memory_grant_exclusions WHERE recipient=? AND collection=? AND entry=?').run(recipient,collection,entry)
        else this.db.prepare('INSERT OR IGNORE INTO memory_grant_exclusions VALUES(?,?,?)').run(recipient,collection,entry)
      }
      if (!entry) this.db.prepare('DELETE FROM memory_grants WHERE recipient=? AND collection=?').run(recipient,collection)
      if (enabled) this.db.prepare('INSERT OR REPLACE INTO memory_grants VALUES(?,?,?,?)').run(recipient,collection,entry,fixed)
      else this.db.prepare('DELETE FROM memory_grants WHERE recipient=? AND collection=? AND entry=?').run(recipient,collection,entry)
      const keys = this.heads(collection).filter(row => !entry || row.id === entry).map(row => row.key)
      if (prior || inherited) {
        this.invalidate(recipient, keys)
        this.review(keys, recipient)
      } else this.bump(recipient)
    })()
  }
  private heads(collection?: string) {
    return this.db.prepare(`SELECT e.*,c.owner FROM memory_entries e JOIN memory_collections c ON e.collection=c.id
      WHERE (? IS NULL OR e.collection=?) ORDER BY e.rowid DESC`).all(collection ?? null,collection ?? null) as Head[]
  }
  private head(collection: string, id: string) {
    return this.db.prepare('SELECT e.*,c.owner FROM memory_entries e JOIN memory_collections c ON e.collection=c.id WHERE collection=? AND e.id=?')
      .get(collection,id) as Head | undefined
  }
  private version(key: string, version: number) {
    const value = this.db.prepare('SELECT body FROM memory_versions WHERE key=? AND version=?').pluck().get(key, version)
    if (typeof value !== 'string') return
    try {
      const raw: unknown = JSON.parse(value)
      if (object(raw) && typeof raw.text === 'string' && typeof raw.topic === 'string' && Array.isArray(raw.sourceRefs) && Array.isArray(raw.derivedFrom)
        && raw.derivedFrom.every(ref => object(ref) && typeof ref.key === 'string' && Number.isSafeInteger(ref.version))
        && raw.sourceRefs.every(ref => object(ref) && typeof ref.sessionId === 'string' && typeof ref.turnId === 'string')
        && (raw.expiresAt === null || typeof raw.expiresAt === 'number') && typeof raw.pinned === 'boolean'
        && (raw.layer === 'long' || raw.layer === 'recent')) return raw as unknown as Document
    } catch { /* Keep other entries readable. */ }
    console.warn('[Memory] Invalid stored revision', key, version)
  }
  read(subject: string, mode: ReadMode = 'mixed', query = '', now = Date.now()) {
    if (mode === 'off') return []
    const grants = this.grants(subject)
    const candidates = new Map<string, { head: Head; body: Document; version: number }>()
    const heads = this.db.prepare(`SELECT e.*,c.owner FROM memory_entries e JOIN memory_collections c ON e.collection=c.id
      WHERE e.status='active' AND c.id NOT LIKE 'learning:%' AND (c.owner=? OR c.id IN (SELECT collection FROM memory_grants WHERE recipient=?))
      ORDER BY e.updatedAt DESC,e.rowid DESC`).all(subject,subject) as Head[]
    for (const head of heads) {
      if (head.status !== 'active') continue
      const shared = head.owner !== subject
      const grant = shared && (grants.find(g => g.collection === head.collection && g.entry === head.id)
        ?? grants.find(g => g.collection === head.collection && !g.entry && !g.except.includes(head.id)))
      if (shared && (!grant || mode === 'private') || !shared && mode === 'shared') continue
      const version = grant && grant.fixed !== null ? grant.fixed : head.version
      const body = this.version(head.key, version)
      if (!body || body.expiresAt !== null && body.expiresAt <= now) continue
      candidates.set(head.key, { head, body, version })
    }
    const valid = (key: string, visit = new Set<string>()): boolean => {
      const candidate = candidates.get(key)
      if (!candidate || visit.has(key)) return false
      visit.add(key)
      const ok = candidate.body.derivedFrom.every(ref => candidates.get(ref.key)?.version === ref.version && valid(ref.key, visit))
      visit.delete(key)
      return ok
    }
    const term = normalized(query)
    return [...candidates.values()].flatMap(({ head, body, version }) => valid(head.key)
      && (!term || normalized([body.text,body.topic,head.id].join(' ')).includes(term))
      ? [item(head,body,version,head.owner !== subject)] : [])
  }
  // Only the trusted editor inspects inactive entries. They never enter search or prompt assembly.
  inventory(owner: string, collection: string) {
    this.own(owner,collection)
    return this.heads(collection).flatMap(head => {
      const doc = this.version(head.key,head.version)
      if (!doc) return []
      const status = head.status === 'active' && doc.expiresAt !== null && doc.expiresAt <= Date.now() ? 'expired' : head.status
      return [{ ...item(head,doc,head.version,false), status, sourceRefs:doc.sourceRefs, derivedFrom:doc.derivedFrom,
        copyOf:doc.copyOf, automatic:doc.automatic, learning:doc.learning }]
    })
  }
  revisions(subject: string, key: string) {
    const head = this.db.prepare(`SELECT e.* FROM memory_entries e JOIN memory_collections c ON e.collection=c.id
      WHERE e.key=? AND c.owner=?`).get(key,subject) as Head | undefined
    if (!head) throw new Error('条目不可用。')
    const versions = []
    for (let index = head.version; index > 0; index--) {
      const body = this.version(key,index)
      if (body) versions.push({ ...body, version:index })
    }
    return { head, versions }
  }
  private descendants(keys: string[], copies: boolean) {
    if (!keys.length) return []
    return this.db.prepare(`WITH RECURSIVE affected(key) AS (
      SELECT value FROM json_each(?) UNION SELECT child FROM memory_lineage JOIN affected ON parent=key
      WHERE (? OR kind='derived')) SELECT key FROM affected`).pluck().all(JSON.stringify(keys),Number(copies)) as string[]
  }
  private consumers(head: Head) {
    const recipients = this.db.prepare(`SELECT g.recipient FROM memory_grants g WHERE collection=? AND
      (entry=? OR entry='' AND NOT EXISTS(SELECT 1 FROM memory_grant_exclusions x
        WHERE x.recipient=g.recipient AND x.collection=g.collection AND x.entry=?))`).pluck()
      .all(head.collection,head.id,head.id) as string[]
    return new Set([head.owner,...recipients])
  }
  private review(keys: string[], recipient?: string) {
    const affected = new Set(this.descendants(keys,false))
    for (const head of this.heads()) {
      if (head.status !== 'active' || !affected.has(head.key) || keys.includes(head.key) || recipient && head.owner !== recipient) continue
      const doc = this.version(head.key,head.version)
      if (!doc?.derivedFrom.some(ref => affected.has(ref.key))) continue
      if (this.read(head.owner).some(row => row.key === head.key)) continue
      this.db.prepare("UPDATE memory_entries SET status='review' WHERE key=?").run(head.key)
      for (const subject of this.consumers(head)) this.invalidate(subject,[head.key])
    }
  }
  save(subject: string, collection: string, raw: unknown, origin: Partial<Origin> = {}) {
    this.own(subject,collection)
    const draft = memoryDraft(raw)
    return this.db.transaction(() => {
      const old = this.head(collection,draft.id)
      const previous = old && this.version(old.key,old.version)
      const automatic = !!origin.automatic
      // Unversioned model writes cannot replace a human correction. An editor
      // resolving a conflict supplies the version it actually inspected.
      if (automatic && previous && !previous.automatic && draft.expectedVersion === undefined) return
      if (draft.expectedVersion !== undefined && (old?.version ?? 0) !== draft.expectedVersion) throw new Error('记忆已变化，请刷新后再试。')
      if (automatic && (previous?.pinned && draft.expectedVersion !== old?.version || this.db.prepare('SELECT 1 FROM memory_blocks WHERE collection=? AND hash IN (?,?)')
        .get(collection, memoryFingerprint(draft.id), fingerprint(draft.text)))) return
      const key = old?.key ?? randomUUID(), version = (old?.version ?? 0) + 1
      const doc: Document = { topic: draft.topic, text: draft.text, layer: draft.layer ?? previous?.layer ?? 'long',
        pinned: draft.pinned ?? previous?.pinned ?? false, expiresAt: draft.expiresAt === undefined ? previous?.expiresAt ?? null : draft.expiresAt,
        ...(origin.learning && { learning: origin.learning }), sourceRefs: origin.sourceRefs ?? [], derivedFrom: origin.derivedFrom ?? [], automatic, ...(origin.copyOf && { copyOf: origin.copyOf }) }
      if (doc.sourceRefs.some(source => this.suppressed(source.sessionId,source.turnId))) return
      if (doc.derivedFrom.length) {
        const accessible = this.read(subject)
        if (doc.derivedFrom.some(ref => ref.key === key || !accessible.some(row => row.key === ref.key && row.version === ref.version)
          || this.descendants([key],false).includes(ref.key))) throw new Error('记忆依据已失效或形成循环。')
      }
      if (old?.status === 'active' && JSON.stringify(doc) === JSON.stringify(previous)) return item(old,doc,old.version,false)
      const updatedAt = Date.now()
      this.db.prepare(`INSERT INTO memory_entries VALUES(?,?,?,?,'active',?)
        ON CONFLICT(key) DO UPDATE SET version=excluded.version,status='active',updatedAt=excluded.updatedAt`).run(key,collection,draft.id,version,updatedAt)
      this.db.prepare('INSERT INTO memory_versions VALUES(?,?,?,?)').run(key,version,JSON.stringify(doc),updatedAt)
      for (const ref of doc.derivedFrom) this.db.prepare('INSERT INTO memory_lineage VALUES(?,?,?,?)').run(key,ref.key,'derived',version)
      if (doc.copyOf) this.db.prepare('INSERT INTO memory_lineage VALUES(?,?,?,?)').run(key,doc.copyOf.key,'copy',version)
      const head = this.head(collection,draft.id)!
      if (old) this.review([key])
      if (!automatic) for (const recipient of this.consumers(head)) {
        if (recipient !== subject && this.grants(recipient).some(g => g.collection === collection && g.entry === head.id && g.fixed !== null)) continue
        if (old) this.invalidate(recipient,[key],false)
        else this.bump(recipient)
      }
      return item(head,doc,version,false)
    })()
  }
  restorePrivateVersion(from:string,to:string,key:string,version:number) {
    const head = this.db.prepare('SELECT id FROM memory_entries WHERE key=? AND collection=?').pluck().get(key,this.privateCollection(from))
    const body = this.version(key,version)
    if (typeof head !== 'string' || !body || body.learning || body.copyOf || body.derivedFrom.length) throw new Error('Private revision unavailable.')
    const saved = this.save(to,this.privateCollection(to),{ ...body,id:head,expectedVersion:0 },
      { automatic:body.automatic,sourceRefs:body.sourceRefs })
    if (!saved) throw new Error('Private revision unavailable.')
  }
  copy(owner: string, collection: string, id: string, version: number, recipient: string, destination: string) {
    const source = this.read(owner,'private').find(entry => entry.collection === collection && entry.id === id && entry.version === version)
    if (!source) throw new Error('复制来源已变化。')
    return this.save(recipient,destination,{ ...source, id: randomUUID(), expectedVersion: 0 },{ copyOf: { key: source.key, version } })
  }
  remove(owner: string, collection: string, id: string, version: number, automatic = false) {
    this.own(owner,collection)
    this.db.transaction(() => {
      const head = this.head(collection,id)
      if (!head || head.version !== version || head.status === 'removed') throw new Error('记忆已变化或不可用。')
      const body = this.version(head.key,head.version)
      if (!body || automatic && body.pinned) return
      if (!automatic) this.block(head,body)
      this.db.prepare("UPDATE memory_entries SET status='removed' WHERE key=?").run(head.key)
      if (!automatic) for (const recipient of this.consumers(head)) this.invalidate(recipient,[head.key])
      this.review([head.key])
    })()
  }
  private block(head: Head, doc: Document) {
    const insert = this.db.prepare('INSERT OR IGNORE INTO memory_blocks VALUES(?,?)')
    for (const hash of [memoryFingerprint(head.id), fingerprint(doc.text)]) insert.run(head.collection,hash)
  }
  preview(owner: string, collection: string, id: string, version: number, matches: MemorySource[] = []) {
    this.own(owner,collection)
    const root = this.head(collection,id)
    if (!root || root.version !== version) throw new Error('遗忘目标已变化。')
    const keys = new Set(this.descendants([root.key],true))
    const entries = this.heads().filter(row => keys.has(row.key))
    const subjects = new Set<string>(), sources: MemorySource[] = [], texts = new Set<string>()
    for (const head of entries) {
      for (const subject of this.consumers(head)) subjects.add(subject)
      for (let i=1; i<=head.version; i++) {
        const doc = this.version(head.key,i)
        if (doc) { sources.push(...doc.sourceRefs); texts.add(doc.text) }
      }
    }
    const roots = [...sources,...matches].flatMap(source => source.messageId
      ? [[source.sessionId,source.turnId],[source.sessionId,'message:'+source.messageId]]
      : [[source.sessionId,source.turnId]])
    const affected = this.affectedTurns(`SELECT session,turn FROM memory_usage WHERE entry IN (SELECT value FROM json_each(?))
      UNION SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)`)
    const usage = this.db.prepare(`SELECT DISTINCT session,turn,subject FROM memory_usage
      JOIN (${affected}) USING(session,turn) ORDER BY session,turn,subject`)
      .all(JSON.stringify([...keys]),JSON.stringify(roots)) as {session: string; turn: string; subject: string}[]
    for (const use of usage) subjects.add(use.subject)
    // Two results from a single correction can express the same preference in
    // different words. Suspend siblings for review without erasing independent facts.
    const refs = new Set([...sources,...matches,...usage.map(r => ({ sessionId:r.session,turnId:r.turn }))]
      .map(r => JSON.stringify([r.sessionId,r.turnId])))
    const review = !refs.size ? [] : this.heads().filter(row => {
      if (keys.has(row.key) || row.status !== 'active') return false
      const doc = this.version(row.key,row.version)
      return doc && (doc.automatic || doc.learning) && doc.sourceRefs.some(r => refs.has(JSON.stringify([r.sessionId,r.turnId])))
    })
    for (const head of review) for (const subject of this.consumers(head)) subjects.add(subject)
    return { entries, review, subjects:[...subjects],sources,usage,texts:[...texts],
      preview:memoryFingerprint([entries,review,[...subjects],sources,usage,matches]) }
  }
  forget(owner: string, collection: string, id: string, version: number, preview: string, matches: MemorySource[] = []) {
    this.db.transaction(() => {
      const plan = this.preview(owner,collection,id,version,matches)
      if (preview !== plan.preview) throw new Error('遗忘范围已变化，请重新预览。')
      const keys = plan.entries.map(e => e.key)
      const affected = [...keys,...plan.review.map(head => head.key)]
      for (const subject of plan.subjects) this.invalidate(subject,affected)
      for (const ref of [...plan.sources,...matches]) this.suppressSource(ref)
      for (const head of plan.review) this.db.prepare("UPDATE memory_entries SET status='review' WHERE key=?").run(head.key)
      this.review(affected)
      for (const head of plan.entries) {
        for (let i=1; i<=head.version; i++) {
          const doc = this.version(head.key,i)
          if (doc) this.block(head,doc)
        }
        this.db.prepare('DELETE FROM memory_grants WHERE collection=? AND entry=?').run(head.collection,head.id)
        this.db.prepare('DELETE FROM memory_grant_exclusions WHERE collection=? AND entry=?').run(head.collection,head.id)
        this.db.prepare('DELETE FROM memory_versions WHERE key=?').run(head.key)
        this.db.prepare('DELETE FROM memory_entries WHERE key=?').run(head.key)
      }
      this.db.prepare('DELETE FROM memory_lineage WHERE child IN (SELECT value FROM json_each(?))').run(JSON.stringify(keys))
    })()
  }
  appRequest(subject: string, raw: unknown): HbsAgentMemoryResult {
    if (!object(raw)) throw new Error('记忆操作无效。')
    const collection = this.privateCollection(subject)
    switch (raw.action) {
      case 'search': return { items: this.read(subject,'mixed',raw.query === undefined ? '' : string(raw.query)) }
      case 'assemble': return selectMemory(this.read(subject), checkedBudget(raw.budget ?? 3000))
      case 'save': {
        const saved = this.save(subject,collection,raw.entry,{ automatic: true })
        if (!saved) throw new Error('该记忆已固定或被移除。')
        return { saved }
      }
      case 'remove':
        this.remove(subject,collection,string(raw.id),checkedBudget(raw.expectedVersion))
        return { removed: true }
      default: throw new Error('记忆操作无效。')
    }
  }
}
