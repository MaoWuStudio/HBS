// SPDX-License-Identifier: MPL-2.0

export interface VaultPublicEntry {
  readonly token: string
  readonly category: string
  readonly originalLength: number
  readonly previewMasked: string
}

export interface VaultLocalEntry {
  readonly token: string
  readonly category: string
  readonly original: string
}

export interface VaultRehydrationResult {
  readonly text: string
  readonly replacedCount: number
  readonly tokensUsed: readonly string[]
}

export interface StreamingVaultRehydrator {
  push(chunk: string): string
  flush(): string
}

function sanitizeCategoryLabel(category: string): string {
  const cleaned = category.trim().replace(/[⟦⟧[\]【】#\r\n]/gu, '')
  return cleaned || '实体'
}

function normalizeTokenLookupKey(rawInner: string): string {
  return rawInner.replace(/\s+/gu, '')
}

function maskPreviewForAudit(original: string): string {
  const chars = Array.from(original)
  if (chars.length <= 2) return '*'.repeat(Math.max(1, chars.length))
  if (chars.length <= 6) return `${chars[0]}***${chars[chars.length - 1]}`
  return `${chars.slice(0, 2).join('')}***${chars.slice(-2).join('')}`
}

const TOKEN_MATCH_RE = /[⟦[【]\s*([^⟦⟧[\]【】\r\n]{1,36}?#\d+)\s*[⟧\]】]/gu
const TOKEN_OPEN_CHARS = new Set(['⟦', '[', '【'])
const TOKEN_CLOSE_CHARS = new Set(['⟧', ']', '】'])

/**
 * Session-scoped bidirectional desensitization vault.
 * Original values stay strictly local; remote models only receive canonical typed tokens (`⟦类别#N⟧`).
 */
export class RegexSessionVault {
  private readonly categoryCounters = new Map<string, number>()
  private readonly originalToToken = new Map<string, string>()
  private readonly canonicalToEntry = new Map<string, VaultLocalEntry>()
  private readonly normalizedKeyToToken = new Map<string, string>()

  get size(): number {
    return this.canonicalToEntry.size
  }

  maskValue(original: string, category: string): string {
    if (!original) return original
    const existing = this.originalToToken.get(original)
    if (existing) return existing

    const label = sanitizeCategoryLabel(category)
    const nextIndex = (this.categoryCounters.get(label) ?? 0) + 1
    this.categoryCounters.set(label, nextIndex)

    const inner = `${label}#${nextIndex}`
    const token = `⟦${inner}⟧`
    const entry: VaultLocalEntry = Object.freeze({ token, category: label, original })
    this.originalToToken.set(original, token)
    this.canonicalToEntry.set(token, entry)
    this.normalizedKeyToToken.set(normalizeTokenLookupKey(inner), token)
    return token
  }

  lookupToken(rawInner: string): VaultLocalEntry | undefined {
    const canonical = this.normalizedKeyToToken.get(normalizeTokenLookupKey(rawInner))
    return canonical ? this.canonicalToEntry.get(canonical) : undefined
  }

  /** Re-masks any cleartext values already registered in this session vault. */
  maskKnownOriginals(text: string): string {
    if (!text || this.originalToToken.size === 0) return text
    const pairs = [...this.originalToToken.entries()].sort((a, b) => b[0].length - a[0].length)
    let current = text
    for (const [original, token] of pairs) {
      if (original && current.includes(original)) {
        current = current.split(original).join(token)
      }
    }
    return current
  }

  rehydrateText(text: string): VaultRehydrationResult {
    if (!text || this.canonicalToEntry.size === 0) {
      return { text, replacedCount: 0, tokensUsed: [] }
    }
    let replacedCount = 0
    const used = new Set<string>()
    TOKEN_MATCH_RE.lastIndex = 0
    const rehydrated = text.replace(TOKEN_MATCH_RE, (fullMatch, inner: string) => {
      const entry = this.lookupToken(inner)
      if (!entry) return fullMatch
      replacedCount += 1
      used.add(entry.token)
      return entry.original
    })
    return {
      text: replacedCount > 0 ? rehydrated : text,
      replacedCount,
      tokensUsed: [...used],
    }
  }

  verifyRequiredTokens(
    text: string,
    requiredTokens?: readonly string[],
  ): { readonly missingTokens: readonly string[] } {
    const targets = requiredTokens ?? [...this.canonicalToEntry.keys()]
    if (!targets.length) return { missingTokens: [] }
    const present = new Set<string>()
    TOKEN_MATCH_RE.lastIndex = 0
    for (const match of text.matchAll(TOKEN_MATCH_RE)) {
      const entry = this.lookupToken(match[1] ?? '')
      if (entry) present.add(entry.token)
    }
    const missing = targets.filter((token) => {
      const entry = this.canonicalToEntry.get(token)
      if (!entry) return false
      return !present.has(token) && !text.includes(entry.original)
    })
    return { missingTokens: missing }
  }

  /** Safe summary without raw secrets — suitable for diagnostics or tool telemetry. */
  entries(): readonly VaultPublicEntry[] {
    return [...this.canonicalToEntry.values()].map((entry) => ({
      token: entry.token,
      category: entry.category,
      originalLength: Array.from(entry.original).length,
      previewMasked: maskPreviewForAudit(entry.original),
    }))
  }

  /** Local-UI-only cleartext mapping table; never serialize into cloud provider payloads. */
  rawEntriesForLocalUiOnly(): readonly VaultLocalEntry[] {
    return [...this.canonicalToEntry.values()]
  }
}

export function createStreamingVaultRehydrator(
  vault: RegexSessionVault,
  maxLookahead = 40,
): StreamingVaultRehydrator {
  let pending = ''
  const limit = Math.max(12, maxLookahead)

  const resolveBuffer = (flushAll: boolean): string => {
    if (!pending) return ''
    if (vault.size === 0) {
      const out = pending
      pending = ''
      return out
    }

    let output = ''
    let cursor = 0
    while (cursor < pending.length) {
      let openAt = -1
      for (let i = cursor; i < pending.length; i += 1) {
        if (TOKEN_OPEN_CHARS.has(pending[i]!)) {
          openAt = i
          break
        }
      }
      if (openAt === -1) {
        output += pending.slice(cursor)
        cursor = pending.length
        break
      }
      if (openAt > cursor) {
        output += pending.slice(cursor, openAt)
      }

      let closeAt = -1
      let lineBreakAt = -1
      const scanEnd = Math.min(pending.length, openAt + limit)
      for (let j = openAt + 1; j < scanEnd; j += 1) {
        const ch = pending[j]!
        if (ch === '\n' || ch === '\r') {
          lineBreakAt = j
          break
        }
        if (TOKEN_CLOSE_CHARS.has(ch)) {
          closeAt = j
          break
        }
        if (TOKEN_OPEN_CHARS.has(ch)) {
          // Nested opener means the earlier opener was plain text; re-scan starting at j.
          output += pending.slice(openAt, j)
          cursor = j
          openAt = -1
          break
        }
      }

      if (openAt === -1) {
        continue
      }

      if (closeAt !== -1) {
        const candidate = pending.slice(openAt, closeAt + 1)
        const inner = pending.slice(openAt + 1, closeAt)
        const entry = vault.lookupToken(inner)
        output += entry ? entry.original : candidate
        cursor = closeAt + 1
        continue
      }

      if (lineBreakAt !== -1) {
        output += pending.slice(openAt, lineBreakAt + 1)
        cursor = lineBreakAt + 1
        continue
      }

      if (flushAll || pending.length - openAt >= limit) {
        output += pending[openAt]!
        cursor = openAt + 1
        continue
      }

      // Incomplete potential token at tail of chunk — hold until next chunk or flush.
      pending = pending.slice(openAt)
      return output
    }

    pending = ''
    return output
  }

  return {
    push(chunk: string): string {
      if (!chunk) return ''
      if (vault.size === 0 && !pending) return chunk
      pending += chunk
      return resolveBuffer(false)
    },
    flush(): string {
      return resolveBuffer(true)
    },
  }
}

function foldSkeletonValue(segment: string): string {
  return segment.replace(/[\u4e00-\u9fff]+|\d+|[A-Za-z]+/gu, (match) => {
    const first = match.codePointAt(0) ?? 0
    if (first >= 0x4e00 && first <= 0x9fff) return `<汉字×${match.length}>`
    if (first >= 0x30 && first <= 0x39) return `<数字×${match.length}>`
    return `<字母×${match.length}>`
  })
}

/**
 * Produces a privacy-safe structural skeleton so a remote model can author bespoke regex rules
 * without ever seeing raw personal names, ID numbers, or confidential content.
 */
export function extractPrivacySafeSkeleton(sampleText: string, maxChars?: number): string {
  if (!sampleText) return ''
  const bounded = typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0 && sampleText.length > maxChars
    ? sampleText.slice(0, Math.floor(maxChars))
    : sampleText
  return bounded
    .split('\n')
    .map((line) => {
      const colonIndex = line.search(/[：:]/u)
      if (colonIndex > 0 && colonIndex <= 10) {
        const rawLabel = line.slice(0, colonIndex)
        const trimmedLabel = rawLabel.trim()
        // Keep short form-field labels (e.g. "姓名", "发文字号", "身份证号") while masking values.
        if (trimmedLabel.length > 0 && trimmedLabel.length <= 8 && !/\d/u.test(trimmedLabel)) {
          return `${rawLabel}${line[colonIndex]!}${foldSkeletonValue(line.slice(colonIndex + 1))}`
        }
      }
      return foldSkeletonValue(line)
    })
    .join('\n')
}
