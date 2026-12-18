// SPDX-License-Identifier: MPL-2.0
import { all, type Db, type Input, integer, list, object, one, parse, str, strings, write, fail } from '../types.js'
import { position } from './locomotion.js'

export function presentActors(db: Db, actor: string) {
  return all(db, `SELECT id,nickname,avatar,handle FROM actors WHERE node=(SELECT node FROM actors WHERE id=?)
    AND NOT EXISTS(SELECT 1 FROM journeys WHERE actor=actors.id) AND NOT EXISTS(SELECT 1 FROM journeys WHERE actor=?) ORDER BY id`, actor, actor)
}
export function perceivedFacts(db: Db, actor: string) {
  // IDs and absence of a projection can themselves reveal the underlying fact.
  return all(db, 'SELECT views FROM facts ORDER BY id').flatMap(row => {
    try {
      const view = object(parse(row.views))[actor]
      return typeof view === 'string' && view ? [view] : []
    } catch { return [] }
  })
}
function selectors(raw: unknown) {
  const v = object(raw)
  return {
    keywords: strings(v.keywords ?? []), pattern: v.pattern === undefined ? '' : str(v, 'pattern'), nodes: strings(v.nodes ?? []),
    present: strings(v.present ?? []), audience: strings(v.audience ?? [])
  }
}
export function putKnowledge(db: Db, input: Input) {
  const id = str(input, 'id')
  if (input.kind === 'fact') {
    const views = object(input.views)
    for (const [actor, projection] of Object.entries(views)) {
      one(db, 'SELECT id FROM actors WHERE id=?', actor)
      if (typeof projection !== 'string') fail('INVALID_INPUT', '观察投影需要文本。')
    }
    write(db, 'INSERT INTO facts VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET truth=excluded.truth,views=excluded.views', id, str(input, 'truth'), JSON.stringify(views))
  } else if (input.kind === 'lore') {
    const filters = selectors(input.triggers ?? {})
    if (filters.pattern) { try { new RegExp(filters.pattern, 'iu') } catch { fail('INVALID_INPUT', '无效的世界书正则。') } }
    write(db, 'INSERT INTO lore VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET text=excluded.text,triggers=excluded.triggers', id, str(input, 'text'), JSON.stringify(input.triggers ?? {}))
  } else fail('INVALID_INPUT', '未知知识类型。')
  return { id }
}
export function deleteKnowledge(db: Db, input: Input) {
  const id = str(input, 'id')
  if (input.kind === 'fact') write(db, 'DELETE FROM facts WHERE id=?', id)
  else if (input.kind === 'lore') write(db, 'DELETE FROM lore WHERE id=?', id)
  else fail('INVALID_INPUT', '未知知识类型。')
  return { id, deleted: true }
}
function* matchingLore(db: Db, actor: string, observation: string, at: number) {
  const location = position(db, actor, at), present = new Set(presentActors(db, actor).map(r => r.id))
  for (const row of all(db, 'SELECT * FROM lore ORDER BY id')) {
    try {
      const s = selectors(parse(row.triggers))
      if (s.audience.length && !s.audience.includes(actor) || s.nodes.length && (location.inTransit || !s.nodes.includes(location.node)) || s.present.some(id => !present.has(id))) continue
      if ((s.keywords.length || s.pattern) && !s.keywords.some(k => observation.toLowerCase().includes(k.toLowerCase())) && !(s.pattern && new RegExp(s.pattern, 'iu').test(observation))) continue
      yield { id: str(row, 'id'), text: str(row, 'text') }
    } catch { /* A malformed imported selector cannot make another entry visible. */ }
  }
}
export function worldbook(db: Db, actor: string, observation: string, at: number) {
  const entries: string[] = [], deferred: string[] = []
  // The extension has no provider tokenizer. Estimate CJK characters individually and ordinary text at four bytes per token.
  let budget = 10000
  for (const row of matchingLore(db, actor, observation, at)) {
    let cjk = 0
    const ordinary = row.text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, () => { cjk++; return '' })
    const cost = cjk + Math.ceil(Buffer.byteLength(ordinary) / 4) + 4
    if (cost > budget) deferred.push(row.id)
    else {
      entries.push(row.text);
      budget -= cost
    }
  }
  return { entries, deferred }
}
export function readLoreEntry(db: Db, actor: string, input: Input, at: number, observation: string) {
  const id = str(input, 'entryId'), offset = integer(input.offset ?? 0, 'offset')
  const query = observation + '\n' + (typeof input.query === 'string' ? input.query : '')
  for (const row of matchingLore(db, actor, query, at)) if (row.id === id) {
    const chars = [...row.text], text = chars.slice(offset, offset + 1800).join('')
    return { id, text, nextOffset: offset + 1800 < chars.length ? offset + 1800 : null }
  }
  return fail('NOT_FOUND', '当前观察中没有这条世界书记录。')
}
export function visibleObjects(db: Db, node: string) { return list(parse(one(db, 'SELECT objects FROM nodes WHERE id=?', node).objects)).map(String) }
