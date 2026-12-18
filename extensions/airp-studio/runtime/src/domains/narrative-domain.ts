// SPDX-License-Identifier: MPL-2.0
import { all, choice, type Db, enqueue, fail, type Input, one, str, write } from '../types.js'
import { activeNarrative, type Intent, objectStates, rewind, settle } from '../engine/gm-arbiter.js'
import { position } from '../engine/locomotion.js'
import { perceivedFacts, presentActors, visibleObjects, worldbook } from '../engine/perception-and-lore.js'
import { clockScene } from '../engine/world-clock.js'

export function stage(db: Db, actor: string, at: number, historyLimit = -1) {
  const where = position(db, actor, at), node = one(db, 'SELECT id,name FROM nodes WHERE id=?', where.node)
  const lines = where.inTransit ? [] : activeNarrative(db, where.node, actor, historyLimit)
  return {
    actor, clock: clockScene(db, at), node, position: where, lines, present: presentActors(db, actor),
    affordances: where.inTransit ? [] : visibleObjects(db, where.node), objectStates: where.inTransit ? {} : objectStates(db, where.node, actor), observations: perceivedFacts(db, actor),
    lore: worldbook(db, actor, [node.name, ...lines.slice(-4).map(r => r.text)].join('\n'), at)
  }
}
export function narrativeAction(db: Db, actor: string, action: string, input: Input, at: number) {
  const here = position(db, actor, at)
  if (here.inTransit) fail('IN_TRANSIT', '到达后可以参与现场叙事。')
  if (action === 'rewind' || action === 'edit' || action === 'swipe') {
    const entry = rewind(db, here.node, str(input, 'messageId'), actor)
    if (action === 'swipe' && entry.actor !== actor && presentActors(db, actor).some(a => a.id === entry.actor)) {
      enqueue(db, str(entry, 'actor'), '从当前现场分支重新选择一次发言或行动。', at)
      return { regenerating: true, actor: entry.actor }
    }
    if (entry.actor !== actor) fail('FORBIDDEN', '只可修改自己的叙事分支。')
    if (action === 'rewind') return { head: entry.parent }
  }
  if (action === 'settle') {
    const pending = all(db, 'SELECT p.* FROM pending_intents p JOIN actors a ON a.id=p.actor AND a.node=p.node WHERE p.node=? AND NOT EXISTS(SELECT 1 FROM journeys WHERE actor=p.actor) ORDER BY p.at,p.rowid', here.node)
    if (!pending.length) fail('NO_INTENTS', '当前现场没有待结算的意图。')
    const intents: Intent[] = pending.map(r => ({ actor: str(r, 'actor'), text: str(r, 'text'), kind: choice(r.kind, ['say', 'act']), effect: choice(r.effect, ['hold', 'release', 'use']), ...(r.object ? { object: str(r, 'object') } : {}) }))
    for (const p of pending) write(db, 'DELETE FROM pending_intents WHERE actor=?', p.actor)
    const result = settle(db, here.node, intents, at)
    for (const p of presentActors(db, actor)) if (p.id !== actor) enqueue(db, str(p, 'id'), '现场的动作已经结算。', at)
    return result
  }
  const kind = choice(input.kind ?? 'say', ['say', 'act']), intent: Intent = { actor, kind, text: str(input, 'text') }
  if (input.object !== undefined) {
    intent.object = str(input, 'object')
    intent.effect = choice(input.effect ?? 'use', ['hold', 'release', 'use'])
    if (!visibleObjects(db, here.node).includes(intent.object)) fail('NOT_PRESENT', '此处没有该物件。')
  }
  if (action === 'declareIntent') {
    write(db, 'INSERT OR REPLACE INTO pending_intents VALUES (?,?,?,?,?,?,?)', actor, here.node, kind, intent.text, intent.object ?? null, at, intent.effect ?? 'use')
    return { declared: true }
  }
  const result = settle(db, here.node, [intent], at)
  for (const witness of presentActors(db, actor)) if (witness.id !== actor) enqueue(db, String(witness.id), '现场有了新的发言或动作。', at)
  return result
}
