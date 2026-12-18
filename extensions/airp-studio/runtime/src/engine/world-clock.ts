// SPDX-License-Identifier: MPL-2.0
import { all, type Db, number, one, str, write } from '../types.js'

export function now(db: Db, wall = Date.now()) {
  const clock = one(db, 'SELECT worldAt,wallAt FROM world')
  return Number(clock.worldAt) + Math.max(0, wall - Number(clock.wallAt))
}
function local(at: number, timezone: string) {
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(at)
  const fields = Object.fromEntries(parts.map(v => [v.type, v.value]))
  return { day: fields.year + '-' + fields.month + '-' + fields.day, minute: Number(fields.hour) * 60 + Number(fields.minute) }
}
export function clockScene(db: Db, at = now(db)) {
  const timezone = str(one(db, 'SELECT timezone FROM world'), 'timezone'), { day, minute } = local(at, timezone)
  const hour = Math.floor(minute / 60)
  return {
    at, timezone, day, minute, watch: '子丑寅卯辰巳午未申酉戌亥'[Math.floor((hour + 1) % 24 / 2)] + '时',
    light: hour < 5 ? '夜色' : hour < 8 ? '晨光' : hour < 17 ? '日光' : hour < 19 ? '暮色' : '灯火'
  }
}
// Resolve a wall-clock schedule in its own timezone, including offset changes across dates.
function scheduledAt(day: string, minute: number, timezone: string) {
  const target = Date.parse(day + 'T00:00:00Z') + minute * 60000
  let at = target
  for (let n = 0; n < 3; n++) {
    const here = local(at, timezone), delta = target - Date.parse(here.day + 'T00:00:00Z') - here.minute * 60000
    if (!delta) break
    at += delta
  }
  return at
}
export function runSchedules(db: Db, at: number) {
  const state = one(db, 'SELECT timezone,processedAt FROM world'), last = Number(state.processedAt), zone = str(state, 'timezone')
  if (at <= last) return false
  let changed = false
  const end = local(at, zone).day, schedules = all(db, 'SELECT * FROM schedules')
  for (let day = local(last, zone).day; schedules.length && day <= end; day = new Date(Date.parse(day + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10)) {
    for (const row of schedules) {
      const when = scheduledAt(day, Number(row.minute), zone)
      if (when <= last || when > at) continue
      if (!write(db, 'INSERT OR IGNORE INTO schedule_events(day,schedule,at) VALUES (?,?,?)', day, row.id, when).changes) continue
      changed = true
      write(db, `INSERT INTO social_hashtags(tag,eventSource,heatScore,badge,updatedAt) VALUES (?,?,4,'new',?) ON CONFLICT(tag) DO UPDATE SET eventSource=excluded.eventSource,updatedAt=excluded.updatedAt`, row.tag, row.id, when)
    }
  }
  if (Math.floor(at / 60000) > Math.floor(last / 60000)) write(db, 'UPDATE world SET processedAt=?', at)
  return changed
}
export function advanceClock(db: Db, milliseconds: unknown) {
  const at = now(db) + Math.round(number(milliseconds, 'milliseconds', 0))
  number(at, 'world time', 0, 8.64e15)
  write(db, 'UPDATE world SET worldAt=?,wallAt=?', at, Date.now())
  runSchedules(db, at)
  return at
}
export function nextClockTick(db: Db, at: number) {
  // Only the live workbench owns the timer. Multiple short-lived stdio connections share the same durable deadlines.
  const arrival = one(db, 'SELECT min(endAt) AS at FROM journeys').at
  const deadlines: number[] = arrival === null ? [] : [Math.min(Number(arrival), at + 1000)]
  const zone = str(one(db, 'SELECT timezone FROM world'), 'timezone')
  const day = local(at, zone).day
  const tomorrow = new Date(Date.parse(day + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10)
  for (const row of all(db, 'SELECT minute FROM schedules')) {
    const next = scheduledAt(day, Number(row.minute), zone)
    deadlines.push(next > at ? next : scheduledAt(tomorrow, Number(row.minute), zone))
  }
  return { afterMs: deadlines.length ? Math.max(1, Math.min(...deadlines) - at) : null }
}
