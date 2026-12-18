// SPDX-License-Identifier: MPL-2.0
import { all, type Db, fail, one, parse, str, uid, write } from '../types.js'

export interface Intent { actor: string; text: string; kind: 'say' | 'act'; object?: string; effect?: 'hold' | 'release' | 'use' }
export function objectStates(db: Db, node: string, viewer?: string) {
  const items = all(db, `WITH RECURSIVE branch(id) AS (SELECT head FROM stage_heads WHERE node=? UNION
    SELECT n.parent FROM narrative n JOIN branch b ON b.id=n.id WHERE n.parent IS NOT NULL)
    SELECT n.actor,e.name,e.effect FROM branch b JOIN narrative n ON b.id=n.id JOIN object_effects e ON e.line=n.id
    WHERE ? IS NULL OR EXISTS(SELECT 1 FROM narrative_witnesses w WHERE w.line=n.id AND w.actor=?) ORDER BY n.rowid`, node, viewer ?? null, viewer ?? null)
  const states = new Map<string, { holder: string | null; lastActor: string; effect: string }>()
  for (const item of items) {
    const name = str(item, 'name'), effect = str(item, 'effect'), actor = str(item, 'actor')
    const holder = effect === 'hold' ? actor : effect === 'release' ? null : states.get(name)?.holder ?? null
    states.set(name, { holder, lastActor: actor, effect })
  }
  return Object.fromEntries(states)
}
export function settle(db: Db, node: string, intents: Intent[], at: number, witnesses?: string[]) {
  const states = objectStates(db, node), won = new Set<string>(), lanes = intents.map(intent => {
    const holder = intent.object ? states[intent.object]?.holder : null
    const conflict = Boolean(intent.object && (won.has(intent.object) || holder && holder !== intent.actor))
    if (intent.object && !conflict) won.add(intent.object)
    return { actor: intent.actor, kind: intent.kind, object: intent.object, status: conflict ? 'deferred' : 'committed' }
  })
  const trace = uid(), settlement = intents.map((intent, i) => ({
    actor: intent.actor,
    text: lanes[i].status === 'committed' ? intent.text : '暂时没能接触到' + intent.object + '。'
  }))
  write(db, 'INSERT INTO gm_turn_traces VALUES (?,?,?,?,?,?)', trace, node, JSON.stringify(intents), JSON.stringify(lanes), JSON.stringify(settlement), at)
  const audience = witnesses ?? all(db, 'SELECT id FROM actors WHERE node=? AND NOT EXISTS(SELECT 1 FROM journeys WHERE actor=actors.id)', node).map(r => str(r, 'id'))
  let head = db.prepare('SELECT head FROM stage_heads WHERE node=?').get(node)?.head ?? null
  for (const [index, line] of settlement.entries()) {
    const id = uid()
    write(db, 'INSERT INTO narrative VALUES (?,?,?,?,?,?,?)', id, head, node, line.actor, line.text, trace, at)
    for (const actor of audience) write(db, 'INSERT INTO narrative_witnesses VALUES (?,?)', id, actor)
    const intent = intents[index]
    if (intent.object && lanes[index].status === 'committed') write(db, 'INSERT INTO object_effects VALUES (?,?,?)', id, intent.object, intent.effect ?? 'use')
    head = id
  }
  write(db, 'INSERT INTO stage_heads VALUES (?,?) ON CONFLICT(node) DO UPDATE SET head=excluded.head', node, head)
  return { traceId: trace, head, settlement }
}
export function recordEncounter(db: Db, a: string, b: string, node: string, at: number) {
  const name = str(one(db, 'SELECT nickname FROM actors WHERE id=?', b), 'nickname')
  return settle(db, node, [{ actor: a, text: '在路上和' + name + '打了个照面。', kind: 'act' }], at, [a, b])
}
export function traces(db: Db) {
  return all(db, 'SELECT * FROM gm_turn_traces ORDER BY at,rowid').map(r => ({ ...r, intents: parse(r.intents), lanes: parse(r.lanes), settlement: parse(r.settlement) }))
}
export function activeNarrative(db: Db, node: string, actor: string, limit = -1) {
  return all(db, `WITH RECURSIVE line(id,parent) AS (
    SELECT n.id,n.parent FROM stage_heads s JOIN narrative n ON n.id=s.head WHERE s.node=?
    UNION SELECT n.id,n.parent FROM line JOIN narrative n ON n.id=line.parent)
    SELECT n.id,n.actor,n.text,n.at FROM line JOIN narrative n ON n.id=line.id JOIN narrative_witnesses w ON w.line=n.id AND w.actor=? ORDER BY n.rowid DESC LIMIT ?`, node, actor, limit).reverse()
}
export function rewind(db: Db, node: string, id: string, viewer: string) {
  const item = activeNarrative(db, node, viewer).find(r => r.id === id)
  if (!item) fail('NOT_FOUND', '当前叙事分支中没有这一条记录。')
  const { parent } = one(db, 'SELECT parent FROM narrative WHERE id=?', id)
  write(db, 'UPDATE stage_heads SET head=? WHERE node=?', parent, node)
  return { actor: str(item, 'actor'), parent }
}
