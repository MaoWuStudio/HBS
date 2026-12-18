// SPDX-License-Identifier: MPL-2.0
import { all, bool, choice, type Db, fail, type Input, number, one, parse, str, strings, write } from '../types.js'

export function getActorDeviceAccess(db: Db, actorId: string) {
  const actor = one(db, 'SELECT node,EXISTS(SELECT 1 FROM journeys WHERE actor=actors.id) AS moving FROM actors WHERE id=?', actorId)
  return all(db, 'SELECT d.*,n.name AS placedAtName FROM devices d LEFT JOIN nodes n ON n.id=d.placedAtNodeId WHERE d.ownerId=? OR d.carriedByActorId=? ORDER BY d.id', actorId, actorId).map(row => {
    let access: 'carried' | 'nearby' | 'unreachable' = 'unreachable'
    if (row.powerOn === 1 && Number(row.battery) > 0) {
      if (row.carriedByActorId === actorId) access = 'carried'
      else if (row.carriedByActorId === null && !actor.moving && row.placedAtNodeId === actor.node) access = 'nearby'
    }
    return {
      id: str(row, 'id'), ownerId: str(row, 'ownerId'), name: str(row, 'name'), formFactor: str(row, 'formFactor'), osSkin: str(row, 'osSkin'),
      battery: Number(row.battery), powerOn: row.powerOn === 1, charging: row.charging === 1, access, network: str(row, 'network'),
      carriedByActorId: row.carriedByActorId, placedAtNodeId: row.placedAtNodeId, placedAtName: row.placedAtName,
      wallpaper: row.wallpaper, installedApps: strings(parse(row.installedApps))
    }
  })
}
export function requireDevice(db: Db, actor: string, id?: unknown) {
  const devices = getActorDeviceAccess(db, actor)
  const options = id === undefined ? devices : devices.filter(d => d.id === id)
  const online = options.find(d => d.access === 'carried' && d.network !== 'offline') ?? options.find(d => d.access === 'nearby' && d.network !== 'offline')
  if (online) return online
  if (options.some(d => d.access !== 'unreachable')) fail('DEVICE_UNREACHABLE', '手边的设备当前离线。')
  if (options.length && options.every(d => !d.powerOn || d.battery === 0)) fail('DEVICE_UNREACHABLE', '设备已关机或电量耗尽。')
  const places = [...new Set(options.map(d => d.placedAtName).filter(Boolean))]
  return fail('DEVICE_UNREACHABLE', places.length ? '你的电子设备留在「' + places.join('、') + '」，当前不在手边。' : '当前没有可联网使用的设备。')
}
export function manageDevice(db: Db, actor: string, action: string, input: Input) {
  const id = str(input, 'deviceId'), dev = one(db, 'SELECT * FROM devices WHERE id=? AND ownerId=?', id, actor)
  const here = one(db, 'SELECT node,EXISTS(SELECT 1 FROM journeys WHERE actor=actors.id) AS moving FROM actors WHERE id=?', actor)
  const carried = dev.carriedByActorId === actor, nearby = !here.moving && dev.carriedByActorId === null && dev.placedAtNodeId === here.node
  if (!carried && !nearby) fail('DEVICE_UNREACHABLE', '设备不在手边。')
  if (action === 'pickUpDevice') write(db, 'UPDATE devices SET carriedByActorId=?,placedAtNodeId=NULL,charging=0 WHERE id=?', actor, id)
  else if (action === 'placeDeviceAtCurrentNode') {
    if (here.moving) fail('IN_TRANSIT', '抵达后可以放置设备。')
    write(db, 'UPDATE devices SET carriedByActorId=NULL,placedAtNodeId=? WHERE id=?', here.node, id)
  } else if (action === 'configureDevice') {
    for (const field of ['wallpaper', 'osSkin', 'network', 'charging', 'powerOn', 'battery'] as const) {
      if (input[field] === undefined) continue
      const v = field === 'battery' ? number(input[field], field, 0, 100) : field === 'charging' || field === 'powerOn' ? Number(bool(input[field])) : field === 'network' ? choice(input[field], ['5G', 'Wi-Fi', 'offline']) : str(input, field)
      write(db, 'UPDATE devices SET ' + field + '=? WHERE id=?', v, id)
    }
  } else fail('UNKNOWN_ACTION', '未知设备操作。')
  return getActorDeviceAccess(db, actor)
}
