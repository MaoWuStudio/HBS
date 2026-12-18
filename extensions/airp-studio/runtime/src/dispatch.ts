// SPDX-License-Identifier: MPL-2.0
import { all, bool, choice, type Db, enqueue, fail, type Input, integer, mediaName, number, object, one, parse, player, requireDeveloper, sanitizeToolOutputForModel, str, string, strings, tx, write } from './types.js'
import { LibraryStore } from './storage/library-store.js'
import { exportCartridge, transferAction } from './storage/cartridge-transfer.js'
import { boundActor, claimTurn, finishTurn, inspectMedia, observe, outstandingTurns, releaseInterruptedTurn } from './engine/actor-prompts.js'
import { getActorDeviceAccess, manageDevice, requireDevice } from './engine/device-physics.js'
import { beginWalk, polylineMeters, position, route, tickJourneys } from './engine/locomotion.js'
import { advanceClock, nextClockTick, now, runSchedules } from './engine/world-clock.js'
import { traces } from './engine/gm-arbiter.js'
import { deleteKnowledge, putKnowledge, readLoreEntry } from './engine/perception-and-lore.js'
import { imAction } from './domains/im-domain.js'
import { narrativeAction, stage } from './domains/narrative-domain.js'
import { socialAction } from './domains/social-domain.js'
import { editProfile, profile, shareLocation } from './domains/profile-domain.js'

function referencedMedia(value: unknown): string[] {
  if (!value || typeof value !== 'object') return []
  const names: string[] = []
  for (const [k, v] of Object.entries(value)) {
    if (['mediaId', 'avatar', 'banner', 'wallpaper'].includes(k) && typeof v === 'string' && /^[a-f0-9]{64}\./u.test(v)) names.push(mediaName(v))
    else if (k === 'media' && Array.isArray(v)) names.push(...v.map(mediaName))
    else if (typeof v === 'object') names.push(...referencedMedia(v))
  }
  return names
}
function mapData(db: Db) { return { nodes: all(db, 'SELECT id,parent,level,name,x,y,outdoors FROM nodes'), edges: all(db, 'SELECT * FROM world_edges').map(r => ({ ...r, points: parse(r.points) })) } }
function deviceAction(db: Db, actor: string, action: string, input: Input, at: number) {
  if (action === 'listDevices') return getActorDeviceAccess(db, actor)
  if (['pickUpDevice', 'placeDeviceAtCurrentNode', 'configureDevice'].includes(action)) return manageDevice(db, actor, action, input)
  const [domain, operation] = action.split('.')
  const device = requireDevice(db, actor, input.deviceId)
  if (domain === 'screen') return { kind: 'device', device: { name: device.name, skin: device.osSkin, apps: device.installedApps, battery: device.battery, network: device.network }, actor: one(db, 'SELECT nickname FROM actors WHERE id=?', actor) }
  if (domain === 'im') return imAction(db, actor, operation, input, at)
  if (domain === 'social') return socialAction(db, actor, operation, input, at)
  if (domain === 'map') {
    if (operation === 'route') return route(db, position(db, actor, at).node, str(input, 'destination'))
    if (operation === 'open') return { position: position(db, actor, at), ...mapData(db) }
  }
  if (domain === 'profile' || domain === 'life') {
    if (operation === 'get') return profile(db, actor, input.target === undefined ? actor : str(input, 'target'), at)
    if (operation === 'update') return editProfile(db, actor, actor, object(input.patch), at)
    if (operation === 'shareLocation') return shareLocation(db, actor, input, at)
    if (operation === 'endShare') {
      write(db, 'DELETE FROM shares WHERE sender=? AND recipient=? AND mode=?', actor, str(input, 'recipient'), str(input, 'mode'));
      return { ended: true }
    }
    if (operation === 'notifications') return all(db, 'SELECT * FROM notices WHERE actor=? ORDER BY seq DESC', actor)
  }
  return fail('UNKNOWN_ACTION', '未知设备操作 ' + action)
}
function stageAction(db: Db, actor: string, action: string, input: Input, at: number) {
  switch (action) {
    case 'snapshot': return { ...stage(db, actor, at), devices: getActorDeviceAccess(db, actor), developerMode: !!one(db, 'SELECT developerMode FROM world').developerMode }
    case 'map': return mapData(db)
    case 'nextTick': return nextClockTick(db, at)
    case 'move': return beginWalk(db, actor, str(input, 'destination'), at)
    case 'advanceClock': {
      const time = advanceClock(db, input.milliseconds);
      tickJourneys(db, time);
      return { ...stage(db, actor, time), devices: getActorDeviceAccess(db, actor) }
    }
    case 'pickUpDevice': case 'placeDeviceAtCurrentNode': return manageDevice(db, actor, action, input)
    case 'act': case 'declareIntent': case 'settle': case 'swipe': case 'edit': case 'rewind': return narrativeAction(db, actor, action, input, at)
    case 'profile': return profile(db, actor, input.target === undefined ? actor : str(input, 'target'), at)
    case 'editProfile': return editProfile(db, actor, input.target === undefined ? actor : str(input, 'target'), object(input.patch), at)
    case 'setDeveloperMode': {
      const enabled = bool(input.enabled);
      write(db, 'UPDATE world SET developerMode=? WHERE developerMode<>?', +enabled, +enabled);
      return { enabled }
    }
    case 'setLocationPolicy': {
      requireDeveloper(db);
      const enabled = bool(input.enabled);
      write(db, 'UPDATE world SET covertEnabled=? WHERE covertEnabled<>?', +enabled, +enabled);
      return { enabled }
    }
    case 'grantLocationShare': requireDeveloper(db); return shareLocation(db, str(input, 'target'), input, at)
    case 'requestTurn': {
      const target = str(input, 'target')
      one(db, 'SELECT id FROM actors WHERE id=? AND id<>?', target, actor)
      enqueue(db, target, '留意当前现场。', at);
      write(db, 'UPDATE wakes SET failed=NULL WHERE actor=?', target)
      return { queued: true }
    }
    case 'inspectActor': requireDeveloper(db); return observe(db, str(input, 'target'), at)
    case 'inspectScreen': requireDeveloper(db); return deviceAction(db, str(input, 'target'), 'screen', input, at)
    case 'forceMove': {
      requireDeveloper(db);
      const target = str(input, 'target'), node = str(input, 'destination')
      one(db, 'SELECT id FROM actors WHERE id=?', target);
      one(db, 'SELECT id FROM nodes WHERE id=?', node)
      write(db, 'DELETE FROM journeys WHERE actor=?', target);
      write(db, 'DELETE FROM pending_intents WHERE actor=?', target)
      write(db, 'UPDATE actors SET node=? WHERE id=?', node, target);
      return { target, node }
    }
    case 'traces': requireDeveloper(db); return traces(db)
    case 'putKnowledge': requireDeveloper(db); return putKnowledge(db, input)
    case 'deleteKnowledge': requireDeveloper(db); return deleteKnowledge(db, input)
    case 'knowledge': requireDeveloper(db); return { facts: all(db, 'SELECT * FROM facts'), lore: all(db, 'SELECT * FROM lore') }
    case 'studioSummary': {
      requireDeveloper(db)
      return {
        world: one(db, 'SELECT * FROM world'),
        actors: all(db, 'SELECT * FROM actors ORDER BY rowid'),
        devices: all(db, 'SELECT * FROM devices ORDER BY rowid').map(r => ({ ...r, installedApps: parse(r.installedApps) })),
        nodes: all(db, 'SELECT * FROM nodes ORDER BY level, rowid').map(r => ({ ...r, outdoors: !!r.outdoors, objects: parse(r.objects) })),
        edges: all(db, 'SELECT * FROM world_edges').map(r => ({ ...r, points: parse(r.points) })),
        facts: all(db, 'SELECT * FROM facts ORDER BY rowid').map(r => ({ ...r, views: parse(r.views) })),
        lore: all(db, 'SELECT * FROM lore ORDER BY rowid').map(r => ({ ...r, triggers: parse(r.triggers) })),
      }
    }
    case 'upsertActor': {
      requireDeveloper(db)
      const id = str(input, 'id')
      const nickname = str(input, 'nickname')
      const handle = input.handle === undefined ? id : str(input, 'handle')
      const persona = string(input.persona ?? '', 'persona', true)
      const height = input.height === undefined ? 170 : number(input.height, 'height', 40, 260)
      const nodeId = str(input, 'node')
      one(db, 'SELECT id FROM nodes WHERE id=?', nodeId)
      write(db, `INSERT INTO actors(id,nickname,handle,persona,height,node) VALUES (?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET nickname=excluded.nickname,handle=excluded.handle,persona=excluded.persona,height=excluded.height,node=excluded.node`,
      id, nickname, handle, persona, height, nodeId)
      write(db, `INSERT INTO accounts(id,owner,nickname,handle) VALUES (?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET nickname=excluded.nickname,handle=excluded.handle`,
      id, id, nickname, handle)
      return { id, nickname, handle, persona, height, node: nodeId }
    }
    case 'upsertNode': {
      requireDeveloper(db)
      const id = str(input, 'id')
      const name = str(input, 'name')
      const parent = input.parent === undefined || input.parent === null || input.parent === '' ? null : str(input, 'parent')
      if (parent && parent !== id) one(db, 'SELECT id FROM nodes WHERE id=?', parent)
      const level = integer(input.level ?? 2, 'level', 1)
      if (level > 5) fail('INVALID_INPUT', '节点层级需在 1 到 5 之间。')
      const x = number(input.x ?? 0, 'x')
      const y = number(input.y ?? 0, 'y')
      const outdoors = input.outdoors === undefined ? false : bool(input.outdoors)
      const objects = input.objects === undefined ? [] : strings(input.objects)
      write(db, `INSERT INTO nodes(id,parent,level,name,x,y,outdoors,objects) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET parent=excluded.parent,level=excluded.level,name=excluded.name,x=excluded.x,y=excluded.y,outdoors=excluded.outdoors,objects=excluded.objects`,
      id, parent, level, name, x, y, Number(outdoors), JSON.stringify(objects))
      if (parent && parent !== id) {
        const p = one(db, 'SELECT x,y FROM nodes WHERE id=?', parent)
        const px = Number(p.x), py = Number(p.y)
        const points: [number, number][] = px === x && py === y ? [[px, py], [px + 1, py]] : [[px, py], [x, y]]
        const meters = Math.max(1, polylineMeters(points))
        write(db, 'INSERT OR REPLACE INTO world_edges(src,dst,points,meters) VALUES (?,?,?,?)', parent, id, JSON.stringify(points), meters)
      }
      return { id, parent, level, name, x, y, outdoors, objects }
    }
    default: return fail('UNKNOWN_ACTION', '未知舞台操作 ' + action)
  }
}
function actorAction(db: Db, actor: string, tool: string, input: Input, at: number) {
  if (tool === 'npc_observe_context') {
    if (input.entryId !== undefined) {
      const scene = stage(db, actor, at, 4)
      return readLoreEntry(db, actor, input, at, [scene.node.name, ...scene.lines.map(r => r.text)].join('\n'))
    }
    return observe(db, actor, at)
  }
  if (tool === 'npc_move_to') return beginWalk(db, actor, str(input, 'destination'), at)
  if (tool === 'npc_face_to_face_act') return narrativeAction(db, actor, choice(input.action ?? 'act', ['act', 'declareIntent', 'settle']), input, at)
  if (tool === 'npc_manage_device') {
    const action = str(input, 'action')
    if (action === 'profile.shareLocation' && input.mode === 'covert_monitor') fail('FORBIDDEN', '角色只能主动共享自己的位置。')
    return deviceAction(db, actor, action, input, at)
  }
  if (tool === 'npc_im_action') return imAction(db, actor, str(input, 'action'), input, at)
  if (tool === 'npc_social_action') return socialAction(db, actor, str(input, 'action'), input, at)
  if (tool === 'npc_inspect_media') return inspectMedia(db, actor, input.mediaId)
  return fail('UNKNOWN_TOOL', '未知角色工具。')
}
function libraryAction(store: LibraryStore, action: string, i: Input) {
  switch (action) {
    case 'list': return store.info()
    case 'create': return store.create(str(i, 'templateId'), i.title === undefined ? undefined : str(i, 'title'))
    case 'clone': return store.clone(str(i, 'worldId'), str(i, 'title'))
    case 'rename': return store.rename(str(i, 'worldId'), str(i, 'title'))
    case 'delete': return store.delete(str(i, 'worldId'))
    case 'select': return store.select(str(i, 'worldId'))
    case 'createSaveCheckpoint': return store.createSaveCheckpoint(str(i, 'worldId'), str(i, 'slot'))
    case 'restoreSaveCheckpoint': return store.restoreSaveCheckpoint(str(i, 'worldId'), str(i, 'slot'))
    case 'listCheckpoints': return all(store.catalog, 'SELECT slot,at FROM checkpoints WHERE world=? ORDER BY at DESC', str(i, 'worldId'))
    case 'export': case 'beginExport': return exportCartridge(store, str(i, 'worldId'), action === 'beginExport')
    case 'beginImport': case 'readExport': case 'appendImport': case 'finishImport': case 'closeTransfer': return transferAction(store, action, i)
    case 'import': return store.import(i.cartridge)
    default: return fail('UNKNOWN_ACTION', '未知仓库操作 ' + action)
  }
}
function event(worldId: string | null, revision: number, domains: string[]) {
  return { topic: 'world.changed', revision, payload: { worldId, domains } }
}
function nextRevision(catalog: Db, minimum = 0) {
  const current = Number(catalog.prepare("SELECT value FROM library WHERE key='revision'").get()?.value ?? 0)
  const revision = Math.max(minimum, current) + 1
  write(catalog, "INSERT OR REPLACE INTO library VALUES ('revision',?)", String(revision))
  return revision
}
export function dispatch(store: LibraryStore, tool: string, raw: unknown, meta: unknown) {
  const i = object(raw), source = object(object(meta)['com.hongbaoshu/session']), session = str(source, 'sessionId')
  const app = session.startsWith('extension-service:')
  if (app !== ['airp_stage', 'airp_device', 'airp_library'].includes(tool)) fail('FORBIDDEN', '不允许从当前入口调用此工具。')
  const action = app ? str(i, 'action') : typeof i.action === 'string' ? i.action : ''
  return tx(store.catalog, () => {
    if (tool === 'airp_library') {
      const value = libraryAction(store, action, i), changed = ['create', 'clone', 'rename', 'delete', 'select', 'import', 'finishImport', 'createSaveCheckpoint', 'restoreSaveCheckpoint'].includes(action)
      const info = store.info()
      const worldId = action === 'create' || action === 'clone' ? String(info.activeWorldId) : typeof i.worldId === 'string' ? i.worldId : null
      return { ok: true, value, ...(changed ? { quickActions: info.quickActions, _hbsEvents: [event(worldId, nextRevision(store.catalog), ['library'])] } : {}) }
    }
    const worldId = str(i, 'worldId')
    return store.withWorld(worldId, db => {
      const actor = app ? player(db) : boundActor(db, i, session, typeof source.turnId === 'string' ? source.turnId : undefined)
      const at = now(db)
      const scheduled = runSchedules(db, at), arrivedOrMet = tickJourneys(db, at)
      const changes = () => Number(one(db, 'SELECT total_changes() AS n').n)
      const before = changes()
      for (const file of referencedMedia(i)) {
        store.mediaFile(file)
        if (!app && !db.prepare('SELECT 1 FROM media_access WHERE actor=? AND mediaId=?').get(actor, file)) fail('FORBIDDEN', '角色无法使用该媒体。')
      }
      let value: unknown
      if (tool === 'airp_stage' && action === 'claimTurn') value = claimTurn(db, worldId, String(one(store.catalog, 'SELECT epoch FROM instances WHERE id=?', worldId).epoch))
      else if (tool === 'airp_stage' && action === 'outstandingTurns') value = outstandingTurns(db, String(one(store.catalog, 'SELECT epoch FROM instances WHERE id=?', worldId).epoch))
      else if (tool === 'airp_stage' && action === 'releaseInterruptedTurn') value = releaseInterruptedTurn(db, i)
      else if (tool === 'airp_stage' && action === 'finishTurn') value = finishTurn(db, i)
      else if (tool === 'airp_stage' && action === 'flushChanges') value = { revision: one(db, 'SELECT revision FROM world').revision }
      else if (tool === 'airp_stage') value = stageAction(db, actor, action, i, at)
      else if (tool === 'airp_device') {
        let target = actor
        if (['screen', 'listDevices'].includes(action) && i.target !== undefined && i.target !== actor) {
          requireDeveloper(db)
          target = str(i, 'target')
        }
        value = deviceAction(db, target, action, i, at)
      }
      else value = actorAction(db, actor, tool, i, at)
      if (!app && tool !== 'npc_inspect_media') for (const file of referencedMedia(value)) write(db, 'INSERT OR IGNORE INTO media_access VALUES (?,?)', actor, file)
      const changed = changes() > before || scheduled || arrivedOrMet
      let revision = Number(one(db, 'SELECT revision FROM world').revision)
      if (changed) {
        revision = nextRevision(store.catalog, revision);
        write(db, 'UPDATE world SET revision=?', revision)
      }
      const domain = tool === 'npc_im_action' ? 'im' : tool === 'npc_social_action' ? 'social' :
        tool === 'airp_device' || tool === 'npc_manage_device' ? (action.includes('.') ? action.split('.')[0] : 'devices') : 'stage'
      // Model and page calls use separate managed stdio connections. The next page RPC publishes committed model changes to every live document.
      const events = app ? all(db, 'SELECT revision,domain FROM agent_events ORDER BY revision')
        .map(r => event(worldId, Number(r.revision), [str(r, 'domain')])) : []
      if (events.length) db.exec('DELETE FROM agent_events')
      if (changed) {
        events.push(event(worldId, revision, [domain]))
        if (!app) write(db, 'INSERT INTO agent_events VALUES (?,?)', revision, domain)
      }
      return {
        ok: true, value: app ? value : sanitizeToolOutputForModel(value), revision,
        ...(events.length ? { _hbsEvents: events } : {})
      }
    })
  })
}
