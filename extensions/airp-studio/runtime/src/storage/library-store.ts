// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { all, type Cartridge, type Db, fail, list, mediaName, object, one, parse, str, tx, write } from '../types.js'
import { installMedia, privateFile, referencedFiles } from './cartridge-media.js'
import { polylineMeters } from '../engine/locomotion.js'
import { now } from '../engine/world-clock.js'
import { linkMembers } from '../domains/im-domain.js'
import { seedPost } from '../domains/social-domain.js'
import { builtinCartridges } from './builtin-cartridges.js'
import { migrateWorld, worldTables } from './world-schema.js'
import { validateWorld } from './validate-world.js'
import { initializeTransfers } from './cartridge-transfer.js'

function seed(db: Db, c: Cartridge) {
  write(db, 'INSERT INTO world(player,title,template,timezone,worldAt,wallAt,processedAt) VALUES (?,?,?,?,?,?,?)', c.player, c.title, c.id, c.timezone, c.startAt, Date.now(), c.startAt)
  for (const n of c.nodes) write(db, 'INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?)', n.id, n.parent, n.level, n.name, n.x, n.y, Number(!!n.outdoors), JSON.stringify(n.objects ?? []))
  for (const e of c.edges) write(db, 'INSERT INTO world_edges VALUES (?,?,?,?)', e.from, e.to, JSON.stringify(e.points), polylineMeters(e.points))
  for (const a of c.actors) {
    write(db, 'INSERT INTO actors(id,nickname,handle,persona,height,node) VALUES (?,?,?,?,?,?)', a.id, a.name, a.id, a.persona, a.height, a.node)
    write(db, 'INSERT INTO accounts(id,owner,nickname,handle) VALUES (?,?,?,?)', a.id, a.id, a.name, a.id)
  }
  for (const d of c.devices) write(db, `INSERT INTO devices(id,ownerId,name,formFactor,osSkin,carriedByActorId,placedAtNodeId,installedApps,network)
    VALUES (?,?,?,?,?,?,?,?,?)`, d.id, d.owner, d.name, d.form, d.skin, d.placed ? null : d.owner, d.placed ?? null, JSON.stringify(['im', 'social', 'map', 'life']), d.form === 'phone' ? '5G' : 'Wi-Fi')
  for (const [a, b] of c.friends) write(db, 'INSERT INTO friends VALUES (min(?,?),max(?,?))', a, b, a, b)
  for (const ch of c.channels) {
    write(db, "INSERT INTO channels VALUES (?,'group',?,?)", ch.id, ch.name, ch.dormant ?? 0)
    for (const actor of ch.members) linkMembers(db, ch.id, actor)
  }
  for (const post of c.posts) seedPost(db, randomUUID(), post.author, post.text, c.startAt)
  for (const fact of c.facts) write(db, 'INSERT INTO facts VALUES (?,?,?)', fact.id, fact.truth, JSON.stringify(fact.views))
  for (const { id, text, ...triggers } of c.lore) write(db, 'INSERT INTO lore VALUES (?,?,?)', id, text, JSON.stringify(triggers))
  for (const s of c.schedules) write(db, 'INSERT INTO schedules VALUES (?,?,?)', s.id, s.minute, s.tag)
}
function directory(dir: string) {
  mkdirSync(dir, { recursive: true })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('STORAGE_INVALID', '私有存储目录无效。')
  return dir
}
function database(file: string) {
  if (existsSync(file) && (lstatSync(file).isSymbolicLink() || !lstatSync(file).isFile())) fail('STORAGE_INVALID', '数据库路径无效。')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL')
  return db
}
function snapshot(db: Db) {
  const rows = Object.fromEntries(worldTables.map(t => [t, all(db, 'SELECT * FROM ' + t + ' ORDER BY rowid')]))
  rows.world[0] = { ...rows.world[0], worldAt: now(db), wallAt: Date.now(), developerMode: 0 }
  return { schemaVersion: 1, tables: rows, pending: all(db, 'SELECT actor,reason,at,source,followupMedia,lease IS NOT NULL AS interrupted FROM wakes') }
}
type Snapshot = ReturnType<typeof snapshot>

export function buildCartridgePackage(c: Cartridge) {
  const temp = new DatabaseSync(':memory:')
  try {
    const world = tx(temp, () => {
      migrateWorld(temp)
      seed(temp, c)
      return snapshot(temp)
    })
    return { schemaVersion: 1 as const, title: c.title, world, media: {} as Record<string, string> }
  } finally {
    temp.close()
  }
}
function hydrate(db: Db, raw: unknown) {
  const data = object(raw)
  if (data.schemaVersion !== 1) fail('UNSUPPORTED_VERSION', '暂不支持此卡带版本。')
  const tables = object(data.tables)
  if (Object.keys(tables).some(t => !worldTables.some(name => name === t))) fail('UNSUPPORTED_VERSION', '卡带包含未识别的数据表。')
  db.exec('PRAGMA defer_foreign_keys=ON')
  for (const name of worldTables) {
    const columns = all(db, 'PRAGMA table_info(' + name + ')')
    const names = columns.map(c => str(c, 'name'))
    const insert = db.prepare('INSERT INTO ' + name + '(' + names.join(',') + ') VALUES (' + names.map(() => '?').join(',') + ')')
    for (const item of list(tables[name])) {
      const row = object(item)
      if (Object.keys(row).some(k => !names.includes(k))) fail('UNSUPPORTED_VERSION', '卡带包含未识别的字段 ' + name)
      const values = columns.map((c): SQLInputValue => {
        const v = row[str(c, 'name')]
        if (v === null && !c.notnull && !c.pk) return null
        if (c.type === 'TEXT' && typeof v === 'string') return v
        if (c.type === 'INTEGER' && typeof v === 'number' && Number.isSafeInteger(v)) return v
        if (c.type === 'REAL' && typeof v === 'number' && Number.isFinite(v)) return v
        return fail('INVALID_CARTRIDGE', '卡带字段无效 ' + name + '.' + c.name)
      })
      insert.run(...values)
    }
  }
  if (one(db, 'SELECT count(*) AS n FROM world').n !== 1) fail('INVALID_CARTRIDGE', '卡带需要唯一的世界配置。')
  one(db, 'SELECT a.id FROM actors a JOIN world w ON a.id=w.player')
  const zone = str(one(db, 'SELECT timezone FROM world'), 'timezone')
  new Intl.DateTimeFormat('zh-CN', { timeZone: zone }).format(0)
  for (const pending of list(data.pending ?? [])) {
    const r = object(pending)
    if (typeof r.at !== 'number' || !Number.isSafeInteger(r.at)) fail('INVALID_CARTRIDGE', '无效的待处理事件。')
    const actor = str(r, 'actor'), source = r.source === 'device' ? 'device' : 'stage', reason = str(r, 'reason')
    const media = r.followupMedia == null ? null : mediaName(r.followupMedia)
    if (media) one(db, 'SELECT actor FROM media_access WHERE actor=? AND mediaId=?', actor, media)
    write(db, 'INSERT INTO wakes(actor,reason,at,source,followupMedia) VALUES (?,?,?,?,?)', actor, reason, r.at, source, media)
    if (r.interrupted === 1) write(db, 'INSERT OR IGNORE INTO wake_signals VALUES (?,?,?,?)', actor, source, reason, r.at)
  }
  validateWorld(db)
  write(db, 'UPDATE world SET wallAt=?,developerMode=0', Date.now())
}
export class LibraryStore {
  readonly catalog: Db
  readonly media: string
  private worlds: string
  private readonly openWorlds = new Map<string, Db>()
  constructor(root: string) {
    if (!root || !path.isAbsolute(root)) fail('STORAGE_INVALID', '需要宿主提供的绝对 PLUGIN_DATA 目录。')
    directory(root);
    this.worlds = directory(path.join(root, 'worlds'));
    this.media = directory(path.join(root, 'media'))
    this.catalog = database(path.join(root, 'library.db'))
    tx(this.catalog, () => {
      this.catalog.exec(`CREATE TABLE IF NOT EXISTS templates(id TEXT PRIMARY KEY,title TEXT NOT NULL,description TEXT NOT NULL,content TEXT);
        CREATE TABLE IF NOT EXISTS instances(id TEXT PRIMARY KEY,title TEXT NOT NULL,template TEXT NOT NULL,epoch TEXT NOT NULL,createdAt INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS library(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS checkpoints(world TEXT REFERENCES instances,slot TEXT NOT NULL,backup TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(world,slot));`)
      const builtinIds = new Set(builtinCartridges.map(c => c.id))
      for (const row of all(this.catalog, 'SELECT id FROM templates WHERE content IS NULL')) {
        if (!builtinIds.has(String(row.id))) {
          write(this.catalog, 'DELETE FROM templates WHERE id=? AND content IS NULL', String(row.id))
        }
      }
      for (const c of builtinCartridges) {
        write(
          this.catalog,
          `INSERT INTO templates(id,title,description,content) VALUES (?,?,?,NULL)
           ON CONFLICT(id) DO UPDATE SET title=excluded.title,description=excluded.description WHERE templates.content IS NULL`,
          c.id,
          c.title,
          c.description,
        )
      }
      initializeTransfers(this.catalog)
    })
  }
  private closeWorldDb(id: string) {
    const cached = this.openWorlds.get(id)
    if (!cached) return
    this.openWorlds.delete(id)
    try { cached.close() } catch { /* ignore */ }
  }
  private openWorldDb(id: string): Db {
    const exists = this.catalog.prepare('SELECT id FROM instances WHERE id=?').get(id)
    if (!exists) {
      this.closeWorldDb(id)
      fail('NOT_FOUND', '找不到目标世界。')
    }
    if (!/^[0-9a-f-]{36}$/u.test(id)) fail('STORAGE_INVALID', '无效的世界标识。')
    const cached = this.openWorlds.get(id)
    if (cached) return cached
    const dir = path.join(this.worlds, id), file = path.join(dir, 'world.db')
    if (!existsSync(file) || lstatSync(dir).isSymbolicLink()) fail('STORAGE_INVALID', '世界存档缺失。')
    const db = database(file)
    try {
      tx(db, () => { migrateWorld(db) })
      this.openWorlds.set(id, db)
      return db
    } catch (error) {
      try { db.close() } catch { /* ignore */ }
      throw error
    }
  }
  close() {
    for (const db of this.openWorlds.values()) {
      try { db.close() } catch { /* ignore */ }
    }
    this.openWorlds.clear()
    this.catalog.close()
  }
  info() {
    const worlds = all(this.catalog, 'SELECT id,title,template,createdAt FROM instances ORDER BY createdAt DESC,rowid DESC')
    return {
      templates: all(this.catalog, 'SELECT id,title,description FROM templates ORDER BY rowid'), worlds,
      activeWorldId: this.catalog.prepare("SELECT value FROM library WHERE key='active'").get()?.value ?? null,
      quickActions: worlds.map(w => ({ id: 'world-' + w.id, label: w.title, command: { type: 'open-app', appId: 'hub', params: { tab: 'stage', worldId: w.id } } }))
    }
  }
  select(id: string) {
    one(this.catalog, 'SELECT id FROM instances WHERE id=?', id)
    write(this.catalog, "INSERT OR REPLACE INTO library VALUES ('active',?)", id)
    return this.info()
  }
  withWorld<T>(id: string, run: (db: Db) => T) {
    const db = this.openWorldDb(id)
    return tx(db, () => run(db))
  }
  private newWorld(template: string, title: string, init: (db: Db) => void) {
    const id = randomUUID(), dir = path.join(this.worlds, id)
    mkdirSync(dir)
    let db: Db | undefined
    try {
      const world = db = database(path.join(dir, 'world.db'))
      tx(world, () => {
        migrateWorld(world);
        init(world);
        write(world, 'UPDATE world SET title=?', title)
      })
      world.exec('PRAGMA wal_checkpoint(PASSIVE)')
      write(this.catalog, 'INSERT INTO instances VALUES (?,?,?,?,?)', id, title, template, randomUUID(), Date.now())
      this.select(id)
      this.openWorlds.set(id, world)
      db = undefined
      return { worldId: id, ...this.info() }
    } catch (error) {
      db?.close();
      db = undefined
      this.closeWorldDb(id)
      if (path.dirname(dir) === this.worlds && !lstatSync(dir).isSymbolicLink()) rmSync(dir, { recursive: true })
      throw error
    }
  }
  create(template: string, title?: string) {
    const record = one(this.catalog, 'SELECT * FROM templates WHERE id=?', template)
    return this.newWorld(template, title ?? str(record, 'title'), db => {
      if (record.content) hydrate(db, parse(record.content))
      else seed(db, builtinCartridges.find(c => c.id === template) ?? fail('NOT_FOUND', '找不到内置卡带。'))
    })
  }
  clone(id: string, title: string) {
    const copy = this.withWorld(id, snapshot)
    return this.newWorld(String(copy.tables.world[0].template), title, db => hydrate(db, copy))
  }
  rename(id: string, title: string) {
    this.withWorld(id, db => {
      write(db, 'UPDATE world SET title=?', title)
    })
    write(this.catalog, 'UPDATE instances SET title=? WHERE id=?', title, id)
    return this.info()
  }
  delete(id: string) {
    one(this.catalog, 'SELECT id FROM instances WHERE id=?', id)
    if (!/^[0-9a-f-]{36}$/u.test(id)) fail('STORAGE_INVALID', '无效的世界标识。')
    write(this.catalog, 'DELETE FROM checkpoints WHERE world=?', id)
    write(this.catalog, 'DELETE FROM instances WHERE id=?', id)
    const active = this.catalog.prepare("SELECT value FROM library WHERE key='active'").get()?.value
    if (active === id) {
      const next = this.catalog.prepare('SELECT id FROM instances ORDER BY createdAt DESC,rowid DESC LIMIT 1').get()?.id
      if (typeof next === 'string') write(this.catalog, "INSERT OR REPLACE INTO library VALUES ('active',?)", next)
      else write(this.catalog, "DELETE FROM library WHERE key='active'")
    }
    this.closeWorldDb(id)
    const dir = path.join(this.worlds, id)
    if (existsSync(dir) && path.dirname(dir) === this.worlds && !lstatSync(dir).isSymbolicLink()) {
      rmSync(dir, { recursive: true, force: true })
    }
    return this.info()
  }
  createSaveCheckpoint(id: string, slot: string) {
    const data = this.withWorld(id, snapshot)
    write(this.catalog, 'INSERT OR REPLACE INTO checkpoints VALUES (?,?,?,?)', id, slot, JSON.stringify(data), Date.now())
    return { worldId: id, slot }
  }
  restoreSaveCheckpoint(id: string, slot: string) {
    const raw = parse(one(this.catalog, 'SELECT backup FROM checkpoints WHERE world=? AND slot=?', id, slot).backup)
    const restored = this.withWorld(id, db => {
      const prev = one(db, 'SELECT revision,developerMode FROM world')
      db.exec('PRAGMA defer_foreign_keys=ON; DELETE FROM wakes; DELETE FROM actor_bindings; DELETE FROM agent_events; DELETE FROM pending_intents')
      for (const t of [...worldTables].reverse()) db.exec('DELETE FROM ' + t)
      hydrate(db, raw)
      write(db, 'UPDATE world SET revision=max(revision,?)+1,developerMode=?', prev.revision, prev.developerMode)
      return one(db, 'SELECT revision,title FROM world')
    })
    write(this.catalog, 'UPDATE instances SET epoch=?,title=? WHERE id=?', randomUUID(), restored.title, id)
    return { worldId: id, slot, revision: restored.revision }
  }
  mediaFile(name: string) { return privateFile(this.media, name) }
  export(id: string) {
    const world = this.withWorld(id, db => {
      if (!one(db, 'SELECT developerMode FROM world').developerMode) fail('DEVELOPER_REQUIRED', '完整卡带包含角色私有设定，需要开发者模式。')
      return snapshot(db)
    })
    const media = Object.fromEntries([...referencedFiles(world.tables)].map(name => [name, readFileSync(this.mediaFile(name)).toString('base64')]))
    return { schemaVersion: 1, title: world.tables.world[0].title, world, media }
  }
  import(raw: unknown) {
    const pack = object(raw), title = str(pack, 'title')
    if (pack.schemaVersion !== 1) fail('UNSUPPORTED_VERSION', '不支持的卡带版本。')
    const temp = new DatabaseSync(':memory:')
    let data: Snapshot
    try {
      data = tx(temp, () => {
        migrateWorld(temp);
        hydrate(temp, pack.world);
        return snapshot(temp)
      })
    } finally { temp.close() }
    installMedia(this.media, referencedFiles(data.tables), object(pack.media ?? {}))
    const id = randomUUID()
    write(this.catalog, 'INSERT INTO templates VALUES (?,?,?,?)', id, title, '导入的卡带', JSON.stringify(data))
    return { templateId: id, title }
  }
}
