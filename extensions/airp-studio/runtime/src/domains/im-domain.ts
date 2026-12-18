// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { all, bool, type Db, enqueue, fail, type Input, integer, mediaName, one, page, parse, str, strings, uid, write } from '../types.js'
import { requireDevice } from '../engine/device-physics.js'
import { shareLocation } from './profile-domain.js'
import { position } from '../engine/locomotion.js'

const pair = (a: string, b: string) => [a, b].sort()
export function linkMembers(db: Db, channel: string, actor: string) {
  one(db, 'SELECT id FROM actors WHERE id=?', actor)
  for (const peer of all(db, 'SELECT actor FROM members WHERE channel=? AND actor<>?', channel, actor)) {
    write(db, 'INSERT OR IGNORE INTO actor_relationships VALUES (?,?,?)', ...pair(actor, str(peer, 'actor')), channel)
  }
  write(db, 'INSERT OR IGNORE INTO members(channel,actor) VALUES (?,?)', channel, actor)
}
function contact(db: Db, actor: string, idOrHandle: string) {
  const target = str(one(db, 'SELECT id FROM actors WHERE id=? OR handle=?', idOrHandle, idOrHandle.replace(/^@/u, '')), 'id')
  if (target === actor || !(db.prepare('SELECT 1 FROM friends WHERE a=? AND b=? UNION SELECT 1 FROM actor_relationships WHERE a=? AND b=?').get(...pair(actor, target), ...pair(actor, target)))) fail('UNKNOWN_CONTACT', '需要好友或共同群聊中的联系人。')
  return target
}
function channelMember(db: Db, id: string, actor: string) {
  return db.prepare('SELECT * FROM members WHERE channel=? AND actor=?').get(id, actor) ?? fail('FORBIDDEN', '无法访问此频道。')
}
export const mentions = (text: string) => [...new Set([...text.matchAll(/@([\p{L}\p{N}_.-]+)/gu)].map(m => m[1]))]
export function imAction(db: Db, actor: string, action: string, input: Input, at: number) {
  requireDevice(db, actor, input.deviceId)
  if (action === 'listThreads') return all(db, `SELECT c.id,c.kind,c.dormant,CASE WHEN c.kind='dm' THEN (SELECT a.nickname FROM members other JOIN actors a ON a.id=other.actor WHERE other.channel=c.id AND other.actor<>m.actor) ELSE c.name END AS name,
    m.muted,(SELECT count(*) FROM messages x WHERE x.channel=c.id AND x.seq>m.readSeq AND x.actor<>?) AS unread,
    (SELECT count(*) FROM members WHERE channel=c.id)+c.dormant AS memberCount FROM members m JOIN channels c ON c.id=m.channel WHERE m.actor=? ORDER BY c.rowid`, actor, actor)
  if (action === 'createGroup' || action === 'openDm') {
    const peers = action === 'openDm' ? [contact(db, actor, str(input, 'target'))] : [...new Set(strings(input.members).map(id => contact(db, actor, id)))]
    if (!peers.length) fail('INVALID_INPUT', '请选择群成员。')
    const kind = action === 'openDm' ? 'dm' : 'group'
    if (kind === 'dm') {
      const existing = db.prepare(`SELECT c.* FROM channels c JOIN members a ON a.channel=c.id JOIN members b ON b.channel=c.id
        WHERE c.kind='dm' AND a.actor=? AND b.actor=?`).get(actor, peers[0])
      if (existing) return existing
    }
    const id = uid(), name = kind === 'group' ? str(input, 'name') : String(one(db, 'SELECT nickname FROM actors WHERE id=?', peers[0]).nickname)
    write(db, 'INSERT INTO channels(id,kind,name) VALUES (?,?,?)', id, kind, name)
    for (const member of [actor, ...peers]) linkMembers(db, id, member)
    return { id, kind, name }
  }
  const id = str(input, 'channelId')
  channelMember(db, id, actor)
  if (action === 'invite') {
    if (one(db, 'SELECT kind FROM channels WHERE id=?', id).kind !== 'group') fail('INVALID_INPUT', '私聊不能添加成员。')
    for (const entry of strings(input.members)) linkMembers(db, id, contact(db, actor, entry))
    return { channelId: id }
  }
  if (action === 'members') {
    const { offset, limit } = page(input), active = all(db, 'SELECT a.id,a.nickname,a.handle,a.avatar FROM members m JOIN actors a ON m.actor=a.id WHERE m.channel=? ORDER BY a.id', id)
    const total = active.length + Number(one(db, 'SELECT dormant FROM channels WHERE id=?', id).dormant)
    const items = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, n) => {
      const index = n + offset
      if (index < active.length) return active[index]
      const suffix = createHash('sha256').update(id + ':' + index).digest('hex').slice(0, 8)
      return { id: 'seed:' + suffix, nickname: '同学 ' + (index - active.length + 1), handle: 'campus_' + suffix, dormant: true }
    })
    return { items, total }
  }
  if (action === 'mute') {
    const muted = bool(input.muted);
    write(db, 'UPDATE members SET muted=? WHERE actor=? AND channel=?', +muted, actor, id);
    return { muted }
  }
  if (action === 'read') {
    const { limit, offset } = page(input)
    const rows = all(db, 'SELECT * FROM messages WHERE channel=? AND seq<? ORDER BY seq DESC LIMIT ? OFFSET ?', id, integer(input.beforeSeq ?? Number.MAX_SAFE_INTEGER, 'beforeSeq'), limit, offset).reverse()
    if (rows.length) write(db, 'UPDATE members SET readSeq=max(readSeq,?) WHERE actor=? AND channel=? AND readSeq<?', rows.at(-1)!.seq, actor, id, rows.at(-1)!.seq)
    return rows.map(r => r.recalled ? { seq: r.seq, actor: r.actor, recalled: true } : { ...r, payload: parse(r.payload) })
  }
  if (action === 'recall') {
    const seq = integer(input.seq, 'seq', 1)
    if (!write(db, 'UPDATE messages SET recalled=1 WHERE seq=? AND channel=? AND actor=?', seq, id, actor).changes) fail('FORBIDDEN', '仅能撤回自己的消息。')
    return { seq, recalled: true }
  }
  const recipients = all(db, 'SELECT actor,muted FROM members WHERE channel=? AND actor<>?', id, actor)
  let kind: string, body = '', payload: Record<string, unknown> = {}
  switch (action) {
    case 'send': kind = 'text'; body = str(input, 'text'); break
    case 'sendMedia': kind = 'media'; payload = { mediaId: mediaName(input.mediaId) }; break
    case 'sendCard': {
      kind = 'contact';
      const target = contact(db, actor, str(input, 'target'));
      payload = one(db, 'SELECT id,nickname,handle,avatar FROM actors WHERE id=?', target);
      break
    }
    case 'sendLocation': {
      kind = 'location';
      const node = one(db, 'SELECT id,name FROM nodes WHERE id=?', position(db, actor, at).node)
      payload = { node: node.id, label: node.name }
      for (const r of recipients) shareLocation(db, actor, { recipient: r.actor, mode: 'send_location' }, at)
      break
    }
    default: return fail('UNKNOWN_ACTION', '未知 IM 操作。')
  }
  const seq = Number(write(db, 'INSERT INTO messages(channel,actor,kind,body,payload,at) VALUES (?,?,?,?,?,?)', id, actor, kind, body, JSON.stringify(payload), at).lastInsertRowid)
  const handles = mentions(body)
  for (const r of recipients) {
    const target = String(r.actor), mentioned = handles.includes(String(one(db, 'SELECT handle FROM actors WHERE id=?', target).handle))
    if (mentioned) write(db, 'INSERT INTO notices(actor,kind,ref,detail,at) VALUES (?,?,?,?,?)', target, 'mention', String(seq), id, at)
    if (!r.muted || mentioned) enqueue(db, target, '设备有新的通讯通知。', at, 'device')
  }
  return { seq, channelId: id, kind }
}
