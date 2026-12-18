// SPDX-License-Identifier: MPL-2.0
export type MarkdownDocumentFrontmatterField = string | string[]

export interface ParsedMarkdownDocumentFrontmatter {
  fields: Record<string, MarkdownDocumentFrontmatterField>
  body: string
}

export function normalizeMarkdownDocumentPath(path: string | null | undefined): string {
  return (typeof path === 'string' ? path : '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
    .trim()
}

export function getMarkdownDocumentEntryName(path: string): string {
  return normalizeMarkdownDocumentPath(path).split('/').filter(Boolean).at(-1) ?? ''
}

export function stripMarkdownDocumentExtension(path: string): string {
  return normalizeMarkdownDocumentPath(path).replace(/\.(?:md|markdown|mdx|txt)$/iu, '')
}

export function stripMarkdownDocumentOrderPrefix(value: string): string {
  return value.replace(/^\s*(?:\d{2,4}[._\-\s]+|\d{1,4}[_-]+|\d{1,4}\.\s+)/u, '').trim()
}

export function resolveMarkdownDocumentFallbackTitle(path: string): string {
  const stem = stripMarkdownDocumentExtension(getMarkdownDocumentEntryName(path))
  return stripMarkdownDocumentOrderPrefix(stem) || stem || 'Untitled document'
}

export function parseMarkdownDocumentScalar(value: string): MarkdownDocumentFrontmatterField {
  const trimmed = value.trim().replace(/^["']|["']$/g, '')
  if (
    trimmed.startsWith('[')
    && trimmed.endsWith(']')
  ) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((item) => item.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
  }
  return trimmed
}

export function parseMarkdownDocumentFrontmatter(raw: string | undefined): ParsedMarkdownDocumentFrontmatter {
  const source = raw ?? ''
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(source)
  if (!match) {
    return { fields: {}, body: source }
  }
  const fields: Record<string, MarkdownDocumentFrontmatterField> = {}
  for (const line of match[1].split(/\r?\n/u)) {
    const parsed = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/u.exec(line)
    if (!parsed) {
      continue
    }
    fields[parsed[1]] = parseMarkdownDocumentScalar(parsed[2])
  }
  return {
    fields,
    body: source.slice(match[0].length),
  }
}

function getMarkdownDocumentFieldValue(
  fields: Record<string, MarkdownDocumentFrontmatterField>,
  key: string,
): MarkdownDocumentFrontmatterField | undefined {
  if (fields[key] !== undefined) {
    return fields[key]
  }
  const normalizedKey = key.toLowerCase()
  const matchedKey = Object.keys(fields).find((fieldKey) => fieldKey.toLowerCase() === normalizedKey)
  return matchedKey ? fields[matchedKey] : undefined
}

export function getMarkdownDocumentFieldString(
  fields: Record<string, MarkdownDocumentFrontmatterField>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = getMarkdownDocumentFieldValue(fields, key)
    if (Array.isArray(value)) {
      const first = value.find(Boolean)
      if (first) {
        return first
      }
      continue
    }
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return undefined
}

export function getMarkdownDocumentFieldStringList(
  fields: Record<string, MarkdownDocumentFrontmatterField>,
  ...keys: string[]
): string[] {
  return [...new Set(keys.flatMap((key) => {
    const value = getMarkdownDocumentFieldValue(fields, key)
    if (Array.isArray(value)) {
      return value
    }
    return typeof value === 'string' ? value.split(',') : []
  }).map((item) => item.trim()).filter(Boolean))]
}

export function cleanInlineMarkdown(value: string): string {
  let cleaned = value
    .replace(/!\[([^\]]*)\]\([^)]+\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu, (_match, target: string, alias?: string) => alias || target)
    .replace(/[`*_~>#]/gu, '')
  let previous: string
  do {
    previous = cleaned
    cleaned = cleaned.replace(/<[^>]+>/gu, '')
  } while (cleaned !== previous)
  return cleaned
    .replace(/\s+/gu, ' ')
    .trim()
}

export function resolveMarkdownDocumentTitle(input: {
  path: string
  content?: string
  parsed?: ParsedMarkdownDocumentFrontmatter
  providedTitle?: string | null
  providedTitlePriority?: 'before-heading' | 'after-heading'
}): string {
  const parsed = input.parsed ?? parseMarkdownDocumentFrontmatter(input.content)
  const frontmatterTitle = getMarkdownDocumentFieldString(parsed.fields, 'title')
  if (frontmatterTitle) {
    return frontmatterTitle
  }
  const providedTitle = input.providedTitle?.trim()
  if (providedTitle && input.providedTitlePriority === 'before-heading') {
    return providedTitle
  }
  const headingTitle = /^\s{0,3}#(?!#)\s+(.+?)\s*#*\s*$/mu.exec(parsed.body)?.[1]?.trim()
  if (headingTitle) {
    return cleanInlineMarkdown(headingTitle)
  }
  return providedTitle || resolveMarkdownDocumentFallbackTitle(input.path)
}

export function resolveMarkdownDocumentSummary(input: {
  content?: string
  parsed?: ParsedMarkdownDocumentFrontmatter
  maxLength: number
}): string {
  const parsed = input.parsed ?? parseMarkdownDocumentFrontmatter(input.content)
  const frontmatterSummary = getMarkdownDocumentFieldString(parsed.fields, 'summary', 'description')
  if (frontmatterSummary) {
    return frontmatterSummary.length > input.maxLength
      ? `${frontmatterSummary.slice(0, Math.max(0, input.maxLength - 3))}...`
      : frontmatterSummary
  }

  const body = parsed.body
    .replace(/```[\s\S]*?```/gu, '\n')
    .replace(/~~~[\s\S]*?~~~/gu, '\n')
  const chunks: string[] = []
  for (const rawLine of body.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || /^#{1,6}\s/u.test(line) || /^[-*_]{3,}$/u.test(line) || /^<!--/u.test(line)) {
      continue
    }
    const cleaned = cleanInlineMarkdown(
      line
        .replace(/^\s*(?:[-*+]|\d+\.)\s+/u, '')
        .replace(/^\s*>\s?/u, ''),
    )
    if (!cleaned) {
      continue
    }
    chunks.push(cleaned)
    if (chunks.join(' ').length >= input.maxLength) {
      break
    }
  }
  const summary = chunks.join(' ').trim()
  return summary.length > input.maxLength ? `${summary.slice(0, Math.max(0, input.maxLength - 3))}...` : summary
}
