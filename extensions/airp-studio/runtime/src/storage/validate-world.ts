// SPDX-License-Identifier: MPL-2.0
import { all, choice, type Db, fail, integer, list, object, one, parse, str, strings } from '../types.js'
import { points, polylineMeters } from '../engine/locomotion.js'

// Validate the typed values inside portable SQLite rows before the library publishes an imported template.
export function validateWorld(db: Db) {
  const broken = all(db, 'PRAGMA foreign_key_check')
  if (broken.length) fail('INVALID_CARTRIDGE', '卡带存在失效的记录引用。')
  const meta = one(db, 'SELECT * FROM world')
  for (const key of ['worldAt', 'wallAt', 'processedAt']) {
    const at = integer(meta[key], key, Number.MIN_SAFE_INTEGER)
    if (!Number.isFinite(new Date(at).getTime())) fail('INVALID_CARTRIDGE', '无效的世界时钟。')
  }
  const nodes = new Map(all(db, 'SELECT * FROM nodes').map(n => [str(n, 'id'), n]))
  for (const n of nodes.values()) {
    if (n.level === 1 ? n.parent !== null : nodes.get(String(n.parent))?.level !== Number(n.level) - 1) fail('INVALID_CARTRIDGE', '场景节点层级不连续。')
    strings(parse(n.objects))
  }
  for (const e of all(db, 'SELECT * FROM world_edges')) {
    const line = points(parse(e.points)), first = line[0], last = line.at(-1), a = nodes.get(str(e, 'src'))!, b = nodes.get(str(e, 'dst'))!
    const distance = polylineMeters(line)
    if (!first || !last || first[0] !== a.x || first[1] !== a.y || last[0] !== b.x || last[1] !== b.y || Math.abs(distance - Number(e.meters)) > Math.max(0.001, distance * 1e-6)) fail('INVALID_CARTRIDGE', '路线与世界坐标不一致。')
  }
  for (const d of all(db, 'SELECT * FROM devices')) {
    choice(d.formFactor, ['phone', 'tablet', 'laptop', 'desktop']);
    choice(d.network, ['5G', 'Wi-Fi', 'offline'])
    strings(parse(d.installedApps));
    str(d, 'osSkin')
    for (const k of ['powerOn', 'charging']) if (d[k] !== 0 && d[k] !== 1) fail('INVALID_CARTRIDGE', '无效的设备状态。')
  }
  const actors = new Set(all(db, 'SELECT id FROM actors').map(a => str(a, 'id')))
  const accounts = new Set(all(db, 'SELECT id FROM accounts').map(a => str(a, 'id')))
  for (const actor of actors) one(db, 'SELECT id FROM accounts WHERE id=? AND owner=?', actor, actor)
  for (const f of all(db, 'SELECT views FROM facts')) for (const [actor, v] of Object.entries(object(parse(f.views)))) {
    if (!actors.has(actor) || typeof v !== 'string') fail('INVALID_CARTRIDGE', '无效的角色认知投影。')
  }
  for (const item of all(db, 'SELECT triggers FROM lore')) {
    const triggers = object(parse(item.triggers))
    for (const k of ['nodes', 'present', 'audience', 'keywords']) if (triggers[k] !== undefined) strings(triggers[k])
    if (triggers.pattern !== undefined && typeof triggers.pattern !== 'string') fail('INVALID_CARTRIDGE', '无效的世界书规则。')
  }
  for (const p of all(db, 'SELECT visibility,visibleTo,media FROM posts')) {
    choice(p.visibility, ['public', 'friends', 'selected', 'private'])
    if (strings(parse(p.visibleTo)).some(id => !accounts.has(id))) fail('INVALID_CARTRIDGE', '动态的可见角色不存在。')
    strings(parse(p.media))
  }
  for (const c of all(db, 'SELECT kind,dormant FROM channels')) {
    choice(c.kind, ['group', 'dm']);
    integer(c.dormant, 'dormant')
  }
  for (const s of all(db, 'SELECT mode FROM shares')) choice(s.mode, ['send_location', 'live_session', 'voluntary_persistent', 'covert_monitor'])
  for (const j of all(db, 'SELECT path FROM journeys')) {
    const segments = list(parse(j.path))
    if (!segments.length) fail('INVALID_CARTRIDGE', '步行记录缺少路线。')
    for (const v of segments) {
      const s = object(v);
      points([s.a, s.b])
      if (!nodes.has(str(s, 'node')) || typeof s.from !== 'number' || typeof s.until !== 'number' || s.until <= s.from || typeof s.outside !== 'boolean') fail('INVALID_CARTRIDGE', '步行记录中的路线段无效。')
    }
  }
}
