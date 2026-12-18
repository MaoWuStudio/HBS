// SPDX-License-Identifier: MPL-2.0

export type RegexSafetyViolationCode =
  | 'empty_pattern'
  | 'pattern_too_long'
  | 'nesting_too_deep'
  | 'redos_nested_quantifier'
  | 'redos_overlapping_alternation'
  | 'invalid_flags'
  | 'syntax_error'

export type RegexCompileFailure = Readonly<{
  ok: false
  code: RegexSafetyViolationCode
  message: string
  pattern: string
  flags: string
}>

export type RegexCompileSuccess = Readonly<{
  ok: true
  regex: RegExp
  pattern: string
  flags: string
}>

export type RegexCompileResult = RegexCompileSuccess | RegexCompileFailure

export type CompileSafeRegexOptions = Readonly<{
  defaultFlags?: string | undefined
  forceFlags?: string | undefined
  parseSlashLiteral?: boolean | undefined
  allowLegacyEscapeFallback?: boolean | undefined
  maxLength?: number | undefined
  maxNestingDepth?: number | undefined
}>

const VALID_REGEX_FLAGS = new Set(['d', 'g', 'i', 'm', 's', 'u', 'v', 'y'])
const FLAG_CANONICAL_ORDER = ['d', 'g', 'i', 'm', 's', 'u', 'v', 'y'] as const
const DEFAULT_MAX_PATTERN_LENGTH = 4096
const DEFAULT_MAX_NESTING_DEPTH = 16
const REGEX_CACHE_LIMIT = 256

interface CachedRegexSource {
  readonly source: string
  readonly flags: string
}

const compiledCache = new Map<string, CachedRegexSource>()

function getCachedSource(key: string): CachedRegexSource | undefined {
  const existing = compiledCache.get(key)
  if (!existing) return undefined
  compiledCache.delete(key)
  compiledCache.set(key, existing)
  return existing
}

function setCachedSource(key: string, entry: CachedRegexSource): void {
  if (compiledCache.has(key)) {
    compiledCache.delete(key)
  } else if (compiledCache.size >= REGEX_CACHE_LIMIT) {
    const oldestKey = compiledCache.keys().next().value
    if (oldestKey !== undefined) compiledCache.delete(oldestKey)
  }
  compiledCache.set(key, entry)
}

export function escapeRegexLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function canonicalizeFlags(rawFlags: string): { ok: true; flags: string } | { ok: false; invalidFlag: string } {
  const seen = new Set<string>()
  for (const ch of rawFlags) {
    if (!VALID_REGEX_FLAGS.has(ch)) {
      return { ok: false, invalidFlag: ch }
    }
    seen.add(ch)
  }
  if (seen.has('u') && seen.has('v')) {
    return { ok: false, invalidFlag: 'uv' }
  }
  const ordered = FLAG_CANONICAL_ORDER.filter((flag) => seen.has(flag)).join('')
  return { ok: true, flags: ordered }
}

export function parseRegexLiteralOrPattern(
  raw: string,
  defaultFlags = 'gu',
): { pattern: string; flags: string } {
  if (raw.length >= 2 && raw[0] === '/') {
    let lastUnescapedSlash = -1
    let inCharClass = false
    for (let i = 1; i < raw.length; i += 1) {
      const ch = raw[i]!
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '[' && !inCharClass) {
        inCharClass = true
        continue
      }
      if (ch === ']' && inCharClass) {
        inCharClass = false
        continue
      }
      if (ch === '/' && !inCharClass) {
        lastUnescapedSlash = i
      }
    }
    if (lastUnescapedSlash > 1) {
      const candidateBody = raw.slice(1, lastUnescapedSlash)
      const candidateFlags = raw.slice(lastUnescapedSlash + 1)
      if (/^[a-z]*$/u.test(candidateFlags)) {
        const normalizedFlags = canonicalizeFlags(candidateFlags)
        if (normalizedFlags.ok) {
          return { pattern: candidateBody, flags: normalizedFlags.flags }
        }
      }
    }
  }
  return { pattern: raw, flags: defaultFlags }
}

interface ParsedQuantifier {
  readonly endIndex: number
  readonly isUnbounded: boolean
  readonly isVariable: boolean
  readonly maxCount: number
}

function parseQuantifierAt(pattern: string, index: number): ParsedQuantifier | null {
  const ch = pattern[index]
  if (ch === '*') {
    const end = pattern[index + 1] === '?' ? index + 2 : index + 1
    return { endIndex: end, isUnbounded: true, isVariable: true, maxCount: Number.POSITIVE_INFINITY }
  }
  if (ch === '+') {
    const end = pattern[index + 1] === '?' ? index + 2 : index + 1
    return { endIndex: end, isUnbounded: true, isVariable: true, maxCount: Number.POSITIVE_INFINITY }
  }
  if (ch === '?') {
    const end = pattern[index + 1] === '?' ? index + 2 : index + 1
    return { endIndex: end, isUnbounded: false, isVariable: true, maxCount: 1 }
  }
  if (ch === '{') {
    const slice = pattern.slice(index)
    const match = /^\{(\d+)(?:,(\d*))?\}\??/u.exec(slice)
    if (!match) return null
    const min = Number(match[1])
    const hasComma = match[0].includes(',')
    const maxRaw = match[2]
    const maxCount = !hasComma
      ? min
      : maxRaw === '' || maxRaw === undefined
        ? Number.POSITIVE_INFINITY
        : Number(maxRaw)
    const isUnbounded = maxCount === Number.POSITIVE_INFINITY || maxCount >= 10
    const isVariable = maxCount !== min
    return { endIndex: index + match[0].length, isUnbounded, isVariable, maxCount }
  }
  return null
}

function skipEscape(pattern: string, index: number): number {
  const next = pattern[index + 1]
  if (next === undefined) return index + 1
  if ((next === 'p' || next === 'P' || next === 'u' || next === 'k') && pattern[index + 2] === '{') {
    const closeBrace = pattern.indexOf('}', index + 3)
    if (closeBrace !== -1) return closeBrace + 1
  }
  return index + 2
}

interface GroupFrame {
  hasUnboundedQuantifier: boolean
  hasVariableMultiQuantifier: boolean
  readonly branches: string[]
  branchStart: number
}

function hasOverlappingAlternation(branches: readonly string[]): boolean {
  if (branches.length < 2) return false
  const normalized: string[] = []
  for (const branch of branches) {
    const trimmed = branch.trim()
    if (!trimmed) return true
    normalized.push(trimmed)
  }
  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      const left = normalized[i]!
      const right = normalized[j]!
      if (left === right) return true
      // Catch classic literal-prefix overlap like (a|aa)+ or (ab|a)+.
      if (/^[A-Za-z0-9_\u4e00-\u9fff]+$/u.test(left) && /^[A-Za-z0-9_\u4e00-\u9fff]+$/u.test(right)) {
        if (left.startsWith(right) || right.startsWith(left)) {
          return true
        }
      }
    }
  }
  return false
}

export function analyzeRegexSafety(
  pattern: string,
  options?: { readonly maxLength?: number | undefined; readonly maxNestingDepth?: number | undefined },
): { readonly safe: true } | { readonly safe: false; readonly code: RegexSafetyViolationCode; readonly message: string } {
  if (!pattern) {
    return { safe: false, code: 'empty_pattern', message: '正则表达式不能为空。' }
  }
  const maxLength = options?.maxLength ?? DEFAULT_MAX_PATTERN_LENGTH
  if (pattern.length > maxLength) {
    return {
      safe: false,
      code: 'pattern_too_long',
      message: `正则表达式长度超过上限（${maxLength} 字符）。`,
    }
  }
  const maxNestingDepth = options?.maxNestingDepth ?? DEFAULT_MAX_NESTING_DEPTH
  const stack: GroupFrame[] = []
  let inCharClass = false
  let index = 0

  while (index < pattern.length) {
    const ch = pattern[index]!
    if (ch === '\\') {
      index = skipEscape(pattern, index)
      const quant = parseQuantifierAt(pattern, index)
      if (quant) {
        const top = stack[stack.length - 1]
        if (top) {
          if (quant.isUnbounded) top.hasUnboundedQuantifier = true
          if (quant.isVariable && quant.maxCount > 1) top.hasVariableMultiQuantifier = true
        }
        index = quant.endIndex
      }
      continue
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false
        index += 1
        const quant = parseQuantifierAt(pattern, index)
        if (quant) {
          const top = stack[stack.length - 1]
          if (top) {
            if (quant.isUnbounded) top.hasUnboundedQuantifier = true
            if (quant.isVariable && quant.maxCount > 1) top.hasVariableMultiQuantifier = true
          }
          index = quant.endIndex
        }
        continue
      }
      index += 1
      continue
    }

    if (ch === '[') {
      inCharClass = true
      index += 1
      if (pattern[index] === '^') index += 1
      if (pattern[index] === ']') index += 1
      continue
    }

    if (ch === '(') {
      if (stack.length + 1 > maxNestingDepth) {
        return {
          safe: false,
          code: 'nesting_too_deep',
          message: `正则表达式分组嵌套层级过深（超过 ${maxNestingDepth} 层）。`,
        }
      }
      let bodyStart = index + 1
      if (pattern[bodyStart] === '?') {
        if (pattern[bodyStart + 1] === ':' || pattern[bodyStart + 1] === '=' || pattern[bodyStart + 1] === '!') {
          bodyStart += 2
        } else if (pattern[bodyStart + 1] === '<' && (pattern[bodyStart + 2] === '=' || pattern[bodyStart + 2] === '!')) {
          bodyStart += 3
        } else if (pattern[bodyStart + 1] === '<') {
          const nameEnd = pattern.indexOf('>', bodyStart + 2)
          if (nameEnd !== -1) bodyStart = nameEnd + 1
        }
      }
      stack.push({
        hasUnboundedQuantifier: false,
        hasVariableMultiQuantifier: false,
        branches: [],
        branchStart: bodyStart,
      })
      index = bodyStart
      continue
    }

    if (ch === '|' && stack.length > 0) {
      const top = stack[stack.length - 1]!
      top.branches.push(pattern.slice(top.branchStart, index))
      top.branchStart = index + 1
      index += 1
      continue
    }

    if (ch === ')' && stack.length > 0) {
      const closed = stack.pop()!
      closed.branches.push(pattern.slice(closed.branchStart, index))
      index += 1
      const quant = parseQuantifierAt(pattern, index)
      if (quant) {
        const repeatingOuter = quant.maxCount > 1
        if (
          (closed.hasUnboundedQuantifier && repeatingOuter)
          || (closed.hasVariableMultiQuantifier && quant.isUnbounded)
        ) {
          return {
            safe: false,
            code: 'redos_nested_quantifier',
            message: '检测到可能导致卡死的嵌套重复量词（ReDoS 风险），请简化表达式。',
          }
        }
        if (quant.isUnbounded && hasOverlappingAlternation(closed.branches)) {
          return {
            safe: false,
            code: 'redos_overlapping_alternation',
            message: '检测到重复分组内存在重叠分支（ReDoS 风险），请避免重叠前缀的重复选择。',
          }
        }
        const parent = stack[stack.length - 1]
        if (parent) {
          if (quant.isUnbounded || closed.hasUnboundedQuantifier) parent.hasUnboundedQuantifier = true
          if ((quant.isVariable && quant.maxCount > 1) || closed.hasVariableMultiQuantifier) {
            parent.hasVariableMultiQuantifier = true
          }
        }
        index = quant.endIndex
      } else {
        const parent = stack[stack.length - 1]
        if (parent) {
          if (closed.hasUnboundedQuantifier) parent.hasUnboundedQuantifier = true
          if (closed.hasVariableMultiQuantifier) parent.hasVariableMultiQuantifier = true
        }
      }
      continue
    }

    const quant = parseQuantifierAt(pattern, index + 1)
    if (quant && ch !== '^' && ch !== '$') {
      const top = stack[stack.length - 1]
      if (top) {
        if (quant.isUnbounded) top.hasUnboundedQuantifier = true
        if (quant.isVariable && quant.maxCount > 1) top.hasVariableMultiQuantifier = true
      }
      index = quant.endIndex
      continue
    }

    index += 1
  }

  return { safe: true }
}

export function compileSafeRegex(raw: string, options?: CompileSafeRegexOptions): RegexCompileResult {
  const defaultFlags = options?.defaultFlags ?? 'gu'
  const parseSlashLiteral = options?.parseSlashLiteral ?? true
  const allowLegacyEscapeFallback = options?.allowLegacyEscapeFallback ?? true

  const parsed = parseSlashLiteral
    ? parseRegexLiteralOrPattern(raw, defaultFlags)
    : { pattern: raw, flags: defaultFlags }
  const effectiveRawFlags = options?.forceFlags !== undefined ? options.forceFlags : parsed.flags

  const safety = analyzeRegexSafety(parsed.pattern, {
    maxLength: options?.maxLength,
    maxNestingDepth: options?.maxNestingDepth,
  })
  if (!safety.safe) {
    return {
      ok: false,
      code: safety.code,
      message: safety.message,
      pattern: parsed.pattern,
      flags: effectiveRawFlags,
    }
  }

  const normalizedFlags = canonicalizeFlags(effectiveRawFlags)
  if (!normalizedFlags.ok) {
    return {
      ok: false,
      code: 'invalid_flags',
      message: `包含不支持的正则标志：${normalizedFlags.invalidFlag}`,
      pattern: parsed.pattern,
      flags: effectiveRawFlags,
    }
  }

  const cacheKey = `${allowLegacyEscapeFallback ? '1' : '0'}:${normalizedFlags.flags}:${parsed.pattern}`
  const cached = getCachedSource(cacheKey)
  if (cached) {
    return {
      ok: true,
      regex: new RegExp(cached.source, cached.flags),
      pattern: parsed.pattern,
      flags: cached.flags,
    }
  }

  try {
    const compiled = new RegExp(parsed.pattern, normalizedFlags.flags)
    setCachedSource(cacheKey, { source: compiled.source, flags: compiled.flags })
    return {
      ok: true,
      regex: new RegExp(compiled.source, compiled.flags),
      pattern: parsed.pattern,
      flags: compiled.flags,
    }
  } catch (error) {
    if (allowLegacyEscapeFallback && normalizedFlags.flags.includes('u')) {
      const fallbackFlags = normalizedFlags.flags.replace(/u/gu, '')
      try {
        const compiled = new RegExp(parsed.pattern, fallbackFlags)
        setCachedSource(cacheKey, { source: compiled.source, flags: compiled.flags })
        return {
          ok: true,
          regex: new RegExp(compiled.source, compiled.flags),
          pattern: parsed.pattern,
          flags: compiled.flags,
        }
      } catch {
        // Fall through to original error reporting.
      }
    }
    return {
      ok: false,
      code: 'syntax_error',
      message: error instanceof Error ? error.message : '无效的正则表达式语法。',
      pattern: parsed.pattern,
      flags: normalizedFlags.flags,
    }
  }
}
