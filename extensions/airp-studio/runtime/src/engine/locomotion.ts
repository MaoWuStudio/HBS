// SPDX-License-Identifier: MPL-2.0
import { all, type Db, enqueue, fail, list, number, object, one, parse, type Point, str, write } from '../types.js'
import { recordEncounter } from './gm-arbiter.js'

export function points(value: unknown): Point[] {
  return list(value).map(item => {
    if (!Array.isArray(item) || item.length !== 2) fail('INVALID_ROUTE', '无效的路线点。')
    return [number(item[0], 'x'), number(item[1], 'y')]
  })
}
export const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1])
export function polylineMeters(line: Point[]) { return line.reduce((sum, p, i) => sum + (i ? distance(line[i - 1], p) : 0), 0) }
interface Stretch { a: Point; b: Point; from: number; until: number; outside: boolean; node: string }
export function route(db: Db, origin: string, destination: string) {
  const visited = new Set<string>(), costs = new Map([[origin, 0]]), paths = new Map<string, { parent: string; line: Point[] }>()
  const edges = all(db, 'SELECT * FROM world_edges')
  while (true) {
    let current: string | undefined, best = Infinity
    for (const [id, cost] of costs) if (!visited.has(id) && cost < best) {
      best = cost;
      current = id
    }
    if (!current) fail('NO_ROUTE', '两地之间没有步行路线。')
    if (current === destination) break
    visited.add(current)
    for (const e of edges) {
      const forward = e.src === current
      if (!forward && e.dst !== current) continue
      const next = String(forward ? e.dst : e.src), cost = best + Number(e.meters)
      if (cost >= (costs.get(next) ?? Infinity)) continue
      const line = points(parse(e.points))
      paths.set(next, { parent: current, line: forward ? line : line.reverse() })
      costs.set(next, cost)
    }
  }
  const legs: { from: string; to: string; line: Point[] }[] = []
  for (let id = destination; id !== origin;) {
    const step = paths.get(id)!
    legs.unshift({ from: step.parent, to: id, line: step.line });
    id = step.parent
  }
  return { meters: costs.get(destination)!, legs }
}
function decodePath(raw: unknown): Stretch[] {
  return list(parse(raw)).map(item => {
    const p = object(item), [a, b] = points([p.a, p.b])
    return { a, b, from: number(p.from, 'from'), until: number(p.until, 'until'), outside: p.outside === true, node: str(p, 'node') }
  })
}
export function beginWalk(db: Db, actor: string, destination: string, at: number) {
  const who = one(db, 'SELECT node,height,legRatio FROM actors WHERE id=?', actor)
  one(db, 'SELECT id FROM nodes WHERE id=?', destination)
  if (db.prepare('SELECT 1 FROM journeys WHERE actor=?').get(actor)) fail('IN_TRANSIT', '角色正在步行。')
  const trip = route(db, str(who, 'node'), destination)
  // Preferred walking speed at a Froude number of 0.25, with leg length in metres.
  const metersPerSecond = Math.sqrt(9.81 * Number(who.height) / 100 * Number(who.legRatio) * 0.25)
  let endAt = at
  const path: Stretch[] = []
  for (const leg of trip.legs) {
    const fromOutside = one(db, 'SELECT outdoors FROM nodes WHERE id=?', leg.from).outdoors === 1
    const toOutside = one(db, 'SELECT outdoors FROM nodes WHERE id=?', leg.to).outdoors === 1
    for (let i = 1; i < leg.line.length; i++) {
      const a = leg.line[i - 1], b = leg.line[i], from = endAt
      endAt += distance(a, b) / metersPerSecond * 1000
      if (endAt > from) path.push({ a, b, from, until: endAt, outside: fromOutside || toOutside, node: toOutside ? leg.to : leg.from })
    }
  }
  if (path.length) write(db, 'INSERT INTO journeys(actor,destination,path,startAt,endAt,sampledAt) VALUES (?,?,?,?,?,?)', actor, destination, JSON.stringify(path), at, Math.ceil(endAt), at)
  return { destination, startAt: at, endAt: Math.ceil(endAt), meters: trip.meters, metersPerSecond }
}
function interpolate(leg: Stretch, at: number): Point {
  const f = Math.max(0, Math.min(1, (at - leg.from) / (leg.until - leg.from)))
  return [leg.a[0] + (leg.b[0] - leg.a[0]) * f, leg.a[1] + (leg.b[1] - leg.a[1]) * f]
}
function track(db: Db, actor: string) {
  const row = one(db, 'SELECT n.id,n.x,n.y,n.outdoors,j.* FROM actors a JOIN nodes n ON n.id=a.node LEFT JOIN journeys j ON j.actor=a.id WHERE a.id=?', actor)
  const path = row.path ? decodePath(row.path) : []
  const base: Point = [Number(row.x), Number(row.y)]
  const dest = row.destination ? one(db, 'SELECT * FROM nodes WHERE id=?', row.destination) : row
  function position(at: number) {
    const leg = path.find(l => l.until >= at)
    if (leg && at >= Number(row.startAt)) return { xy: interpolate(leg, at), outdoors: leg.outside, node: leg.node }
    if (path.length && at >= Number(row.endAt)) return { xy: [Number(dest.x), Number(dest.y)] as Point, outdoors: dest.outdoors === 1, node: String(dest.id) }
    return { xy: base, outdoors: row.outdoors === 1, node: String(row.id) }
  }
  return { actor, row, path, position }
}
export function position(db: Db, actor: string, at: number) {
  const t = track(db, actor)
  const inTransit = t.path.length > 0 && at < Number(t.row.endAt)
  return {
    ...t.position(at), inTransit, progress: inTransit ? Math.max(0, Math.min(1, (at - Number(t.row.startAt)) / (Number(t.row.endAt) - Number(t.row.startAt)))) : 1,
    destination: inTransit ? t.row.destination : null
  }
}
export function tickJourneys(db: Db, at: number) {
  if (!db.prepare('SELECT 1 FROM journeys LIMIT 1').get()) return false
  let changed = false
  const tracks = all(db, 'SELECT id FROM actors ORDER BY id').map(r => track(db, String(r.id)))
  for (const [index, a] of tracks.entries()) for (const b of tracks.slice(index + 1)) {
    if (!a.path.length && !b.path.length) continue
    const last = db.prepare('SELECT at FROM encounters WHERE actorA=? AND actorB=?').get(a.actor, b.actor)
    const start = Math.max(Number(last?.at ?? -Infinity) + 1800000, Math.min(...[a, b].filter(t => t.path.length).map(t => Number(t.row.sampledAt))))
    if (start >= at) continue
    const ends = [...new Set([start, ...[...a.path, ...b.path].flatMap(s => [s.from, s.until]).filter(n => n > start && n < at), at])].sort((x, y) => x - y)
    for (let i = 1; i < ends.length; i++) {
      const t0 = ends[i - 1], t1 = ends[i], mid = (t0 + t1) / 2
      if (!a.position(mid).outdoors || !b.position(mid).outdoors) continue
      const delta = (t: number) => {
        const x = a.position(t).xy, y = b.position(t).xy;
        return [x[0] - y[0], x[1] - y[1]] as Point
      }
      const u = delta(t0), v = delta(t1), dx = v[0] - u[0], dy = v[1] - u[1]
      const f = Math.max(0, Math.min(1, -(u[0] * dx + u[1] * dy) / (dx * dx + dy * dy || 1)))
      if (Math.hypot(u[0] + f * dx, u[1] + f * dy) > 26) continue
      const when = Math.round(t0 + f * (t1 - t0))
      write(db, 'INSERT INTO encounters VALUES (?,?,?) ON CONFLICT(actorA,actorB) DO UPDATE SET at=excluded.at', a.actor, b.actor, when)
      recordEncounter(db, a.actor, b.actor, a.position(mid).node, when)
      changed = true
      for (const t of [a, b]) enqueue(db, t.actor, '在路上遇见了熟悉的面孔。', when)
      break
    }
  }
  for (const t of tracks.filter(t => t.path.length)) {
    if (at >= Number(t.row.endAt)) {
      changed = true
      write(db, 'UPDATE actors SET node=? WHERE id=?', t.row.destination, t.actor)
      write(db, 'DELETE FROM journeys WHERE actor=?', t.actor)
    } else write(db, 'UPDATE journeys SET sampledAt=? WHERE actor=?', at, t.actor)
  }
  return changed
}
