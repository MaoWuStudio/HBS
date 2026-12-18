// SPDX-License-Identifier: MPL-2.0
export const DEFAULT_GLOB_IGNORED_SEGMENTS = new Set([
  '.git',
  '.hongbaoshu',
  'node_modules',
])

export function normalizeGlobPath(value: string) {
  return value.replace(/\\/g, '/').replace(/^\.\//, '')
}

function escapeRegexChar(value: string) {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&')
}

/** Glob character classes stay within one path segment. A leading ] is literal,
 * so [[] and []] also provide unambiguous spellings for bracketed filenames. */
function characterClass(pattern: string, start: number): { source: string; end: number } | undefined {
  let first = start + 1
  const negate = pattern[first] === '!' || pattern[first] === '^'
  if (negate) first++
  let end = first + (pattern[first] === ']' ? 1 : 0)
  while (end < pattern.length && pattern[end] !== ']') end++
  if (end === pattern.length || end === first) return undefined
  const members = pattern.slice(first, end)
  if (members.includes('/')) return undefined
  const source = `(?!/)[${negate ? '^' : ''}${members.replace(/[\\\[\]^]/g, '\\$&')}]`
  try { new RegExp(source); return { source, end } }
  catch { return undefined } // Preserve malformed/unclosed bracket text literally.
}

function braceAlternatives(pattern: string, start: number): { branches: string[]; end: number } | undefined {
  const branches: string[] = []
  let depth = 1, first = start + 1
  for (let index = first; index < pattern.length; index++) {
    const group = pattern[index] === '[' ? characterClass(pattern, index) : undefined
    if (group) { index = group.end; continue }
    if (pattern[index] === '{') depth++
    if (pattern[index] === '}' && --depth === 0) {
      if (index === start + 1) return undefined
      branches.push(pattern.slice(first, index))
      return { branches, end: index }
    }
    if (pattern[index] === ',' && depth === 1) { branches.push(pattern.slice(first, index)); first = index + 1 }
  }
  return undefined
}

function globPatternToRegexSource(normalized: string): string {
  let source = ''
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]
    const next = normalized[index + 1]
    const group = char === '[' ? characterClass(normalized, index) : undefined
    if (group) { source += group.source; index = group.end; continue }
    if (char === '*' && next === '*') {
      if (normalized[index + 2] === '/') {
        source += '(?:.*/)?'
        index += 2
      } else {
        source += '.*'
        index += 1
      }
      continue
    }
    if (char === '*') {
      source += '[^/]*'
      continue
    }
    if (char === '?') {
      source += '[^/]'
      continue
    }
    if (char === '{') {
      const group = braceAlternatives(normalized, index)
      if (group) {
        const alternatives = group.branches.map(globPatternToRegexSource).join('|')
        source += `(?:${alternatives})`
        index = group.end
        continue
      }
    }
    source += escapeRegexChar(char)
  }
  return source
}

export function globPatternToRegExp(pattern: string) {
  return new RegExp(`^${globPatternToRegexSource(normalizeGlobPath(pattern.trim()))}$`, 'i')
}

function expandPathBraceAlternatives(normalized: string, maxBranches = 64): string[] | null {
  let candidates = [normalized]
  while (true) {
    let expanded = false
    const next: string[] = []
    for (const current of candidates) {
      let targetGroup: { start: number; end: number; branches: string[] } | undefined
      for (let index = 0; index < current.length; index += 1) {
        const group = current[index] === '[' ? characterClass(current, index) : undefined
        if (group) { index = group.end; continue }
        if (current[index] === '{') {
          const brace = braceAlternatives(current, index)
          if (brace) {
            if (brace.branches.some(branch => branch.includes('/') || branch.includes('**'))) {
              targetGroup = { start: index, end: brace.end, branches: brace.branches }
              break
            }
            index = brace.end
          }
        }
      }
      if (!targetGroup) {
        next.push(current)
        continue
      }
      expanded = true
      const before = current.slice(0, targetGroup.start)
      const after = current.slice(targetGroup.end + 1)
      for (const branch of targetGroup.branches) {
        next.push(`${before}${branch}${after}`)
        if (next.length > maxBranches) return null
      }
    }
    candidates = next
    if (!expanded) return candidates
  }
}

function collectSinglePatternDescendantPrefixes(normalized: string, prefixes: RegExp[]): boolean {
  for (let index = 0; index < normalized.length; index += 1) {
    const group = normalized[index] === '[' ? characterClass(normalized, index) : undefined
    if (group) { index = group.end; continue }
    if (normalized[index] === '{') {
      const brace = braceAlternatives(normalized, index)
      if (brace) {
        if (brace.branches.some(branch => branch.includes('/') || branch.includes('**'))) return false
        index = brace.end
        continue
      }
    }
    if (normalized[index] === '/') prefixes.push(globPatternToRegExp(normalized.slice(0, index)))
    if (normalized[index] === '*' && normalized[index + 1] === '*') {
      const prefix = globPatternToRegExp(normalized.slice(0, index)).source.slice(1, -1)
      prefixes.push(new RegExp(`^${prefix}.*$`, 'i'))
      return true
    }
  }
  return true
}

/** Match directory prefixes that can still lead to a match. Globstars may cross
 * any remaining separator. Path-spanning brace alternatives are expanded soundly
 * (falling back to unpruned only on combinatorial explosion). Uses the same glob grammar. */
export function createGlobDescendantMatcher(pattern: string): (directory: string) => boolean {
  const normalized = normalizeGlobPath(pattern.trim())
  const branches = expandPathBraceAlternatives(normalized)
  if (!branches) return () => true
  const prefixes: RegExp[] = []
  for (const branch of branches) {
    if (!collectSinglePatternDescendantPrefixes(branch, prefixes)) return () => true
  }
  return directory => {
    const candidate = normalizeGlobPath(directory)
    return prefixes.some(prefix => prefix.test(candidate))
  }
}

export function globExplicitlyTargetsIgnoredPath(relativeSearchRoot: string, pattern = '') {
  const normalizedSearchRoot = normalizeGlobPath(relativeSearchRoot).toLocaleLowerCase()
  const normalizedPattern = normalizeGlobPath(pattern).toLocaleLowerCase()
  const rootSegments = normalizedSearchRoot.split('/').filter(Boolean)
  if (rootSegments.some((segment) => DEFAULT_GLOB_IGNORED_SEGMENTS.has(segment))) {
    return true
  }
  const combined = `${normalizedSearchRoot === '.' ? '' : `${normalizedSearchRoot}/`}${normalizedPattern}`
  for (const segment of DEFAULT_GLOB_IGNORED_SEGMENTS) {
    if (
      combined === segment
      || combined.startsWith(`${segment}/`)
      || combined.includes(`/${segment}/`)
    ) {
      return true
    }
  }
  return false
}

export function shouldSkipDefaultGlobPath(relativePath: string, explicitIgnoredTarget: boolean) {
  if (explicitIgnoredTarget) return false
  const segments = normalizeGlobPath(relativePath).split('/').filter(Boolean)
  return segments.some((segment) => DEFAULT_GLOB_IGNORED_SEGMENTS.has(segment.toLocaleLowerCase()))
}
