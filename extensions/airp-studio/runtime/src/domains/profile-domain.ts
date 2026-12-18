// SPDX-License-Identifier: MPL-2.0
import { all, choice, type Db, enqueue, fail, type Input, mediaName, one, requireDeveloper, str, string, write, number } from '../types.js'
import { position } from '../engine/locomotion.js'

const publicFields = 'id,nickname,handle,avatar,signature,bio,banner,profileTheme'
export function profile(db: Db, viewer: string, target: string, at: number) {
  const card = db.prepare('SELECT ' + publicFields + ' FROM actors WHERE id=?').get(target)
  if (!card) return one(db, 'SELECT id,nickname,handle,avatar FROM accounts WHERE id=?', target)
  const share = db.prepare(`SELECT mode,node FROM shares WHERE sender=? AND recipient=? AND (untilAt IS NULL OR untilAt>?)
    AND (mode!='covert_monitor' OR (SELECT covertEnabled FROM world)=1) ORDER BY CASE mode WHEN 'send_location' THEN 1 ELSE 0 END LIMIT 1`).get(target, viewer, at)
  let location
  if (viewer === target || share && share.mode !== 'send_location') location = position(db, target, at)
  else if (share) location = { node: share.node }
  return { ...card, ...(location ? { location } : {}), history: all(db, 'SELECT field,oldValue,newValue,mediaId,at FROM profile_history WHERE actor=? ORDER BY seq DESC', target) }
}
export function editProfile(db: Db, viewer: string, target: string, patch: Input, at: number) {
  if (viewer !== target) requireDeveloper(db)
  const card = one(db, 'SELECT * FROM actors WHERE id=?', target), changed: string[] = []
  for (const field of ['nickname', 'avatar', 'signature', 'bio', 'handle', 'banner', 'profileTheme', 'persona', 'memory'] as const) {
    if (patch[field] === undefined) continue
    const v = string(patch[field], field, !['nickname', 'handle'].includes(field))
    if ((field === 'avatar' || field === 'banner') && v) mediaName(v)
    if (field === 'handle' && !/^[\p{L}\p{N}_.-]+$/u.test(v)) fail('INVALID_INPUT', '无效的账号名。')
    if (card[field] === v) continue
    write(db, 'UPDATE actors SET ' + field + '=? WHERE id=?', v, target)
    if (field === 'persona' || field === 'memory') continue
    if (field === 'nickname' || field === 'handle' || field === 'avatar') write(db, 'UPDATE accounts SET ' + field + '=? WHERE id=?', v, target)
    const mediaId = (field === 'avatar' || field === 'banner') && v ? v : null
    write(db, 'INSERT INTO profile_history(actor,field,oldValue,newValue,mediaId,at) VALUES (?,?,?,?,?,?)', target, field, card[field], v, mediaId, at)
    changed.push(field)
  }
  if (changed.length) {
    const peers = all(db, `SELECT DISTINCT b.actor AS id FROM members a JOIN members b ON b.channel=a.channel WHERE a.actor=? AND b.actor<>?
      UNION SELECT f.viewer FROM follows f JOIN follows g ON g.viewer=f.target AND g.target=f.viewer WHERE f.target=? AND f.viewer IN(SELECT id FROM actors)`, target, target, target)
    for (const peer of peers) {
      const detail = String(card.nickname) + '更新了' + changed.map(k => ({ nickname: '昵称', avatar: '头像', signature: '签名', bio: '简介', banner: '横幅', handle: '账号名', profileTheme: '主题' })[k] ?? k).join('、')
      write(db, 'INSERT INTO notices(actor,kind,ref,detail,at) VALUES (?,?,?,?,?)', peer.id, 'profile', target, detail, at)
      enqueue(db, String(peer.id), detail, at, 'device')
    }
  }
  return profile(db, viewer, target, at)
}
export function shareLocation(db: Db, sender: string, input: Input, at: number) {
  const recipient = str(input, 'recipient'), mode = choice(input.mode, ['send_location', 'live_session', 'voluntary_persistent', 'covert_monitor'])
  if (mode === 'covert_monitor') {
    requireDeveloper(db)
    if (one(db, 'SELECT covertEnabled FROM world').covertEnabled !== 1) fail('FORBIDDEN', '此世界尚未启用该定位规则。')
  }
  const node = position(db, sender, at).node
  const expiry = mode === 'live_session' ? number(input.untilAt, 'untilAt', at + 1) : null
  write(db, 'INSERT OR REPLACE INTO shares VALUES (?,?,?,?,?)', sender, recipient, mode, node, expiry)
  return { mode, node, untilAt: expiry }
}
