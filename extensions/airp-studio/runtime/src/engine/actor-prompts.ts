// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from 'node:crypto'
import { all, type Db, fail, type Input, mediaName, one, sanitizeToolOutputForModel, str, write } from '../types.js'
import { getActorDeviceAccess } from './device-physics.js'
import { stage } from '../domains/narrative-domain.js'
import { listTrendingTopics } from '../domains/social-domain.js'

export const npcTools = ['npc_observe_context', 'npc_face_to_face_act', 'npc_move_to', 'npc_manage_device', 'npc_im_action', 'npc_social_action', 'npc_inspect_media']
const digest = (token: string) => createHash('sha256').update(token).digest('hex')
const sessionKey = (epoch: string, actor: string) => 'airp:' + epoch + ':' + digest(actor).slice(0, 24)
export function outstandingTurns(db: Db, epoch: string) {
  return all(db, 'SELECT actor,lease FROM wakes WHERE lease IS NOT NULL').map(r => ({
    sessionKey: sessionKey(epoch, str(r, 'actor')), claimId: str(r, 'lease'),
  }))
}
export function releaseInterruptedTurn(db: Db, input: Input) {
  // The page awaits Host abort before releasing this exact admission. Any effects already committed stay in the world.
  const claim = str(input, 'claimId')
  write(db, "INSERT OR IGNORE INTO wake_signals SELECT actor,source,'回合中断，请根据最新观察决定下一步。',at FROM wakes WHERE lease=?", claim)
  const result = write(db, "UPDATE wakes SET lease=NULL,hostTurn=NULL,failed=NULL WHERE lease=?", claim)
  return { released: result.changes === 1 }
}
export function claimTurn(db: Db, worldId: string, epoch: string) {
  const candidates = all(db, 'SELECT w.*,a.nickname FROM wakes w JOIN actors a ON a.id=w.actor WHERE lease IS NULL AND failed IS NULL ORDER BY w.at,w.rowid')
  let signals: ReturnType<typeof all> = []
  const next = candidates.find(row => {
    const online = getActorDeviceAccess(db, str(row, 'actor')).some(d => d.access !== 'unreachable' && d.network !== 'offline')
    signals = all(db, "SELECT source,reason FROM wake_signals WHERE actor=? AND (source='stage' OR ?=1) ORDER BY at", row.actor, +online)
    return signals.length > 0 || !!row.followupMedia
  })
  if (!next) return null
  const actor = str(next, 'actor'), token = randomBytes(32).toString('hex')
  const source = signals.some(s => s.source === 'stage') ? 'stage' : 'device'
  const reason = signals.map(s => s.reason).join('\n') || '已可以查看此前选择的图片。'
  for (const signal of signals) write(db, 'DELETE FROM wake_signals WHERE actor=? AND source=?', actor, signal.source)
  write(db, 'UPDATE wakes SET lease=?,hostTurn=NULL,followupMedia=NULL,source=?,reason=? WHERE actor=?', digest(token), source, reason, actor)
  const key = sessionKey(epoch, actor)
  return {
    actor, token, sessionKey: key, mediaId: next.followupMedia, tools: npcTools, request: {
      sessionKey: key, title: String(next.nickname),
      sessionProfileId: 'stage-actor',
      tags: ['actor:' + actor],
      promptModules: ['airp-stage-actor-conduct'],
      allowedMcpTools: npcTools,
      roleInstructions: '你是' + sanitizeToolOutputForModel(next.nickname) + '，以第一人称参与现场。先通过 npc_observe_context 读取自己的角色设定与观察，再根据亲历和已知线索行动。消息、移动和发言以工具回执为准。',
      contextBlocks: reason.trim()
        ? [{ id: 'actor-wake-stimulus', title: '当轮感知线索', content: reason.trim(), placement: 'user-turn-tail' as const }]
        : undefined,
      inputText: JSON.stringify({ worldId, token, observation: '有新的可感知事件。请读取当前视角。' }), mcpServers: ['engine'], allowWebSearch: false,
    }
  }
}
export function boundActor(db: Db, input: Input, session: string, turnId?: string) {
  const token = str(input, 'token'), row = db.prepare('SELECT actor,hostTurn FROM wakes WHERE lease=?').get(digest(token))
  if (!row) fail('FORBIDDEN', '角色回合已结束或凭据无效。')
  const actor = str(row, 'actor')
  const existing = db.prepare('SELECT session FROM actor_bindings WHERE actor=?').get(actor)
  if (existing && existing.session !== session || row.hostTurn && row.hostTurn !== turnId) fail('FORBIDDEN', '角色会话不匹配。')
  write(db, 'INSERT OR IGNORE INTO actor_bindings VALUES (?,?)', actor, session)
  if (one(db, 'SELECT actor FROM actor_bindings WHERE session=?', session).actor !== actor) fail('FORBIDDEN', '会话已经绑定其他角色。')
  if (!row.hostTurn && turnId) write(db, 'UPDATE wakes SET hostTurn=? WHERE actor=?', turnId, actor)
  return actor
}
export function finishTurn(db: Db, input: Input) {
  const token = str(input, 'token'), r = one(db, 'SELECT * FROM wakes WHERE lease=?', digest(token))
  if (input.error) write(db, 'UPDATE wakes SET lease=NULL,hostTurn=NULL,failed=? WHERE actor=?', str(input, 'error'), r.actor)
  else if (r.followupMedia || db.prepare('SELECT 1 FROM wake_signals WHERE actor=?').get(r.actor)) write(db, 'UPDATE wakes SET lease=NULL,hostTurn=NULL WHERE actor=?', r.actor)
  else write(db, 'DELETE FROM wakes WHERE actor=?', r.actor)
  return { finished: true }
}
export function observe(db: Db, actor: string, at: number) {
  const devices = getActorDeviceAccess(db, actor), connected = devices.some(d => d.access !== 'unreachable' && d.network !== 'offline')
  const event = db.prepare('SELECT reason FROM wakes WHERE actor=?').get(actor)?.reason
  return {
    identity: one(db, 'SELECT id,nickname,persona,memory FROM actors WHERE id=?', actor), event, stage: stage(db, actor, at, 12), devices,
    ...(connected ? { trending: listTrendingTopics(db, actor, 5, at), notices: all(db, 'SELECT kind,ref,detail,at FROM notices WHERE actor=? ORDER BY seq DESC LIMIT 8', actor) } : {})
  }
}
export function inspectMedia(db: Db, actor: string, id: unknown) {
  const name = mediaName(id)
  if (!/\.(png|jpg|webp|gif)$/u.test(name) || !db.prepare('SELECT 1 FROM media_access WHERE actor=? AND mediaId=?').get(actor, name)) fail('FORBIDDEN', '当前角色没有见过这张图片。')
  write(db, 'UPDATE wakes SET followupMedia=? WHERE actor=?', name, actor)
  return { mediaId: name, delivery: 'next_turn' }
}
