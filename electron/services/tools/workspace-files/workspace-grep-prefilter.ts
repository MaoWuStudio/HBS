// SPDX-License-Identifier: MPL-2.0
function escapeRegexChar(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&')
}

function isSafeIgnoreCaseCodePoint(cp: number): boolean {
  return (
    (cp >= 0x20 && cp <= 0x7e)
    || (cp >= 0x3000 && cp <= 0x9fff)
    || (cp >= 0xff00 && cp <= 0xffef)
  )
}

function extractUsableLiterals(run: string, ignoreCase: boolean): string[] {
  if (!run) return []
  if (!ignoreCase) {
    return Buffer.byteLength(run, 'utf8') >= 2 ? [run] : []
  }
  const results: string[] = []
  let segment = ''
  for (const ch of run) {
    const cp = ch.codePointAt(0)!
    if (isSafeIgnoreCaseCodePoint(cp)) {
      segment += ch
    } else {
      if (Buffer.byteLength(segment, 'utf8') >= 2) results.push(segment)
      segment = ''
    }
  }
  if (Buffer.byteLength(segment, 'utf8') >= 2) results.push(segment)
  return results
}

function clauseStrength(clause: ReadonlyArray<string>): number {
  let minBytes = Infinity
  for (const literal of clause) {
    const bytes = Buffer.byteLength(literal, 'utf8')
    if (bytes < minBytes) minBytes = bytes
  }
  return Number.isFinite(minBytes) ? minBytes : 0
}

function readQuantifier(
  pattern: string,
  index: number,
): { min: number; nextIndex: number } | 'none' | 'invalid' {
  if (index >= pattern.length) return 'none'
  const ch = pattern[index]!
  if (ch === '*' || ch === '?') {
    const lazy = pattern[index + 1] === '?' ? 1 : 0
    return { min: 0, nextIndex: index + 1 + lazy }
  }
  if (ch === '+') {
    const lazy = pattern[index + 1] === '?' ? 1 : 0
    return { min: 1, nextIndex: index + 1 + lazy }
  }
  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}(\?)?/u.exec(pattern.slice(index))
    if (!match) return 'invalid'
    const min = Number(match[1])
    const max = match[2] !== undefined && match[2] !== '' ? Number(match[2]) : Infinity
    if (!Number.isSafeInteger(min) || min > max) return 'invalid'
    return { min, nextIndex: index + match[0].length }
  }
  return 'none'
}

function scanInlineFlags(pattern: string): { safe: boolean; hasIgnoreCase: boolean } {
  let hasIgnoreCase = false
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern[index]!
    if (ch === '\\') {
      if (index + 1 >= pattern.length || pattern[index + 1] === 'Q') {
        return { safe: false, hasIgnoreCase: false }
      }
      index += 1
      continue
    }
    if (ch === '[') {
      let cursor = index + 1
      if (pattern[cursor] === '^') cursor += 1
      if (pattern[cursor] === ']') cursor += 1
      while (cursor < pattern.length && pattern[cursor] !== ']') {
        if (pattern[cursor] === '\\') {
          cursor += 2
          continue
        }
        if (pattern[cursor] === '[') {
          return { safe: false, hasIgnoreCase: false }
        }
        cursor += 1
      }
      if (cursor >= pattern.length) return { safe: false, hasIgnoreCase: false }
      index = cursor
      continue
    }
    if (ch === '(' && pattern[index + 1] === '?') {
      const rest = pattern.slice(index + 2)
      if (rest.startsWith(':')) continue
      const named = /^(?:P?<[A-Za-z_][A-Za-z0-9_]*>)/u.exec(rest)
      if (named) continue
      const flagsMatch = /^([A-Za-z-]+)([:)])/u.exec(rest)
      if (!flagsMatch) return { safe: false, hasIgnoreCase: false }
      const flags = flagsMatch[1]!
      if (!/^[imsU-]+$/u.test(flags)) return { safe: false, hasIgnoreCase: false }
      if (flags.includes('i')) hasIgnoreCase = true
    }
  }
  return { safe: true, hasIgnoreCase }
}

interface ParseOutcome {
  readonly clauses: string[][]
  readonly nextIndex: number
}

function parseAlternation(
  pattern: string,
  startIndex: number,
  expectClosingParen: boolean,
  ignoreCase: boolean,
): ParseOutcome | null {
  const branches: string[][][] = []
  let index = startIndex
  while (true) {
    const seq = parseSequence(pattern, index, ignoreCase)
    if (!seq) return null
    branches.push(seq.clauses)
    index = seq.nextIndex
    if (index < pattern.length && pattern[index] === '|') {
      index += 1
      continue
    }
    break
  }
  if (expectClosingParen) {
    if (index >= pattern.length || pattern[index] !== ')') return null
    index += 1
  } else if (index !== pattern.length) {
    return null
  }
  if (branches.length === 1) {
    return { clauses: branches[0]!, nextIndex: index }
  }
  if (branches.some((branch) => branch.length === 0)) {
    return { clauses: [], nextIndex: index }
  }
  const unionSet = new Set<string>()
  for (const branch of branches) {
    let best = branch[0]!
    let bestScore = clauseStrength(best)
    for (let i = 1; i < branch.length; i += 1) {
      const score = clauseStrength(branch[i]!)
      if (score > bestScore) {
        best = branch[i]!
        bestScore = score
      }
    }
    for (const literal of best) unionSet.add(literal)
    if (unionSet.size > 32) return { clauses: [], nextIndex: index }
  }
  return { clauses: [[...unionSet]], nextIndex: index }
}

function skipBracedEscapePayload(pattern: string, braceIndex: number): number | null {
  if (pattern[braceIndex] !== '{') return braceIndex
  const close = pattern.indexOf('}', braceIndex + 1)
  return close === -1 ? null : close + 1
}

function parseSequence(
  pattern: string,
  startIndex: number,
  ignoreCase: boolean,
): ParseOutcome | null {
  const clauses: string[][] = []
  let currentRun = ''
  const flushRun = () => {
    for (const literal of extractUsableLiterals(currentRun, ignoreCase)) {
      clauses.push([literal])
    }
    currentRun = ''
  }

  let index = startIndex
  while (index < pattern.length) {
    const ch = pattern[index]!
    if (ch === '|' || ch === ')') break
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') return null

    if (ch === '^' || ch === '$') {
      flushRun()
      const quant = readQuantifier(pattern, index + 1)
      if (quant === 'invalid') return null
      index = quant === 'none' ? index + 1 : quant.nextIndex
      continue
    }

    if (ch === '.') {
      flushRun()
      const quant = readQuantifier(pattern, index + 1)
      if (quant === 'invalid') return null
      index = quant === 'none' ? index + 1 : quant.nextIndex
      continue
    }

    if (ch === '[') {
      flushRun()
      let cursor = index + 1
      if (pattern[cursor] === '^') cursor += 1
      if (pattern[cursor] === ']') cursor += 1
      while (cursor < pattern.length && pattern[cursor] !== ']') {
        if (pattern[cursor] === '\\') {
          cursor += 2
          continue
        }
        if (pattern[cursor] === '[') return null
        cursor += 1
      }
      if (cursor >= pattern.length) return null
      const quant = readQuantifier(pattern, cursor + 1)
      if (quant === 'invalid') return null
      index = quant === 'none' ? cursor + 1 : quant.nextIndex
      continue
    }

    if (ch === '(') {
      let bodyStart = index + 1
      if (pattern[bodyStart] === '?') {
        const rest = pattern.slice(bodyStart + 1)
        if (rest.startsWith(':')) {
          bodyStart += 2
        } else {
          const named = /^(?:P?<[A-Za-z_][A-Za-z0-9_]*>)/u.exec(rest)
          if (named) {
            bodyStart += 1 + named[0].length
          } else {
            const flagsMatch = /^([imsU-]+)([:)])/u.exec(rest)
            if (!flagsMatch) return null
            if (flagsMatch[2] === ')') {
              flushRun()
              index = bodyStart + 1 + flagsMatch[0].length
              continue
            }
            bodyStart += 1 + flagsMatch[0].length
          }
        }
      }
      flushRun()
      const group = parseAlternation(pattern, bodyStart, true, ignoreCase)
      if (!group) return null
      const quant = readQuantifier(pattern, group.nextIndex)
      if (quant === 'invalid') return null
      const min = quant === 'none' ? 1 : quant.min
      if (min >= 1) {
        clauses.push(...group.clauses)
      }
      index = quant === 'none' ? group.nextIndex : quant.nextIndex
      continue
    }

    if (ch === '\\') {
      if (index + 1 >= pattern.length) return null
      const escCp = pattern.codePointAt(index + 1)!
      const esc = String.fromCodePoint(escCp)
      const afterEscChar = index + 1 + esc.length
      if (/^[A-Za-z0-9]$/u.test(esc)) {
        flushRun()
        let afterEscape = afterEscChar
        if ((esc === 'p' || esc === 'P' || esc === 'u' || esc === 'x') && pattern[afterEscape] === '{') {
          const pastBrace = skipBracedEscapePayload(pattern, afterEscape)
          if (pastBrace === null) return null
          afterEscape = pastBrace
        } else if (esc === 'x') {
          afterEscape = Math.min(pattern.length, afterEscape + 2)
        }
        const quant = readQuantifier(pattern, afterEscape)
        if (quant === 'invalid') return null
        index = quant === 'none' ? afterEscape : quant.nextIndex
        continue
      }
      const quant = readQuantifier(pattern, afterEscChar)
      if (quant === 'invalid') return null
      if (quant === 'none') {
        if (escCp >= 0x20) currentRun += esc
        else flushRun()
        index = afterEscChar
      } else if (quant.min === 0) {
        flushRun()
        index = quant.nextIndex
      } else {
        if (escCp >= 0x20) currentRun += esc
        flushRun()
        index = quant.nextIndex
      }
      continue
    }

    const cp = pattern.codePointAt(index)!
    const char = String.fromCodePoint(cp)
    const afterChar = index + char.length
    const quant = readQuantifier(pattern, afterChar)
    if (quant === 'invalid') return null
    if (quant === 'none') {
      if (cp >= 0x20) currentRun += char
      else flushRun()
      index = afterChar
    } else if (quant.min === 0) {
      flushRun()
      index = quant.nextIndex
    } else {
      if (cp >= 0x20) currentRun += char
      flushRun()
      index = quant.nextIndex
    }
  }

  flushRun()
  return { clauses, nextIndex: index }
}

/**
 * Builds a 100% sound (zero false negatives) fast prefilter over UTF-8 text buffers.
 * Returns `null` whenever the pattern cannot be conservatively constrained to required
 * literal substrings, leaving ripgrep as the sole matcher.
 */
export function createRipgrepBufferPrefilter(
  pattern: string,
  caseInsensitive: boolean,
): ((utf8Bytes: Buffer) => boolean) | null {
  if (!pattern || pattern.length > 4096) return null
  const flagScan = scanInlineFlags(pattern)
  if (!flagScan.safe) return null
  const effectiveIgnoreCase = caseInsensitive || flagScan.hasIgnoreCase
  const parsed = parseAlternation(pattern, 0, false, effectiveIgnoreCase)
  if (!parsed || parsed.clauses.length === 0) return null

  const selectedClauses = [...parsed.clauses]
    .sort((left, right) => clauseStrength(right) - clauseStrength(left))
    .slice(0, 8)

  if (!effectiveIgnoreCase) {
    const bufferClauses = selectedClauses.map((clause) =>
      clause.map((literal) => Buffer.from(literal, 'utf8')),
    )
    return (utf8Bytes: Buffer) =>
      bufferClauses.every((clause) => clause.some((needle) => utf8Bytes.includes(needle)))
  }

  const regexClauses = selectedClauses.map(
    (clause) => new RegExp(clause.map(escapeRegexChar).join('|'), 'iu'),
  )
  return (utf8Bytes: Buffer) => {
    const text = utf8Bytes.toString('utf8')
    return regexClauses.every((matcher) => matcher.test(text))
  }
}
