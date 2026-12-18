// SPDX-License-Identifier: MPL-2.0
/** Ranking only. The caller supplies the permitted subset on each search. */
const words = new Intl.Segmenter('und', { granularity: 'word' })
export const normalizeDiscoveryText = (value: string) => value.normalize('NFKC').trim().toLowerCase()
const stopwords = new Set('的 是 在 有 哪些 什么 可以 一个 和 一下 帮 帮我 请 把 将 做成 为 了 我 to the a of and is please for an with'.split(' '))
function terms(value: string): string[] {
  const result: string[] = []
  const identifiers = value.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2').replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2')
  for (const segment of words.segment(normalizeDiscoveryText(identifiers))) {
    if (segment.isWordLike) for (const word of segment.segment.match(/[\p{L}\p{N}]+/gu) ?? []) {
      if (!stopwords.has(word)) result.push(word)
    }
  }
  return result
}

interface SearchFields {
  id: string
  name?: string
  aliases?: readonly string[]
  summary?: string
  body?: string
  parameters?: string
}

function index(fields: SearchFields) {
  const frequencies = new Map<string, number>()
  const identifiers = [fields.id, fields.name ?? ''].filter(Boolean).map(normalizeDiscoveryText)
  const aliases = (fields.aliases ?? []).filter(Boolean).map(normalizeDiscoveryText)
  for (const [text, weight] of [[fields.id, 3], [fields.name, 3], [aliases.join(' '), 3], [fields.summary, 2],
    [fields.body, 1], [fields.parameters, 0.5]] as const) {
    if (text) for (const term of terms(text)) frequencies.set(term, (frequencies.get(term) ?? 0) + weight)
  }
  return { identifiers, aliases, frequencies, body: normalizeDiscoveryText([fields.summary, fields.body].join(' ')),
    length: [...frequencies.values()].reduce((sum, value) => sum + value, 0) }
}

export function createLocalSearch<T extends object>(fields: (entry: T) => SearchFields, options: { rejectWeakMatches?: boolean } = {}) {
  const documents = new WeakMap<T, ReturnType<typeof index>>()
  return (active: readonly T[], queries: readonly string[]) => {
    const candidates = active.map(entry => {
      let document = documents.get(entry)
      if (!document) {
        document = index(fields(entry))
        documents.set(entry, document)
      }
      return { entry, document, score: 0, exact: 0 }
    })
    const average = candidates.reduce((sum, item) => sum + item.document.length, 0) / (active.length || 1) || 1
    for (const query of queries) {
      const normalized = normalizeDiscoveryText(query)
      if (!normalized) continue
      const queryTerms = [...new Set(terms(query))]
      const meaningful = options.rejectWeakMatches && queryTerms.some(term => term.length > 1)
        ? queryTerms.filter(term => !/^\p{Script=Han}$/u.test(term)) : queryTerms
      const frequencies = meaningful.map(term => {
        const count = candidates.filter(item => item.document.frequencies.has(term)).length
        return { term, idf: Math.log(1 + (active.length - count + 0.5) / (count + 0.5)) }
      })
      for (const candidate of candidates) {
        const { document } = candidate
        const exact = document.identifiers.includes(normalized) ? 3 : document.aliases.includes(normalized) ? 2
          : options.rejectWeakMatches && document.aliases.some(alias => normalized.includes(alias)) ? 1 : 0
        candidate.exact = Math.max(candidate.exact, exact)
        if (document.identifiers.some(name => name.includes(normalized))) candidate.score += 3
        else if (document.aliases.some(alias => alias.includes(normalized))) candidate.score += 2
        else if (document.body.includes(normalized)) candidate.score += 1
        if (options.rejectWeakMatches && queryTerms.length > 1 && !exact && !document.body.includes(normalized)
          && ![...document.identifiers, ...document.aliases].some(label => normalized.includes(label) || label.includes(normalized))
          && frequencies.filter(({ term }) => document.frequencies.has(term)).length < 2) continue
        for (const { term, idf } of frequencies) {
          const tf = document.frequencies.get(term)
          if (tf) candidate.score += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * document.length / average))
        }
      }
    }
    return candidates.filter(item => item.exact || item.score > 0)
      .sort((left, right) => right.exact - left.exact || right.score - left.score)
      .map(item => item.entry)
  }
}
