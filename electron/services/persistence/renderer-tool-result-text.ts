// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import type { RendererToolResultLocator } from '@shared/chat/rendererToolResultReadback'

// Internal to the host. Provider JSON cannot manufacture a committed readback.
export const committedToolResult = Symbol('committedToolResult')
export interface CommittedToolResult {
  readonly toolName: string
  readonly preview: string
  readonly locator: RendererToolResultLocator
}

const INLINE_OUTPUT_CHARACTERS = 8 * 1024
const DATA_IMAGE_BASE64_RE = /data:[\w.+-]+\/[\w.+-]+(?:;[^,;\s]+)*;base64,/iu
const NON_DEFERRED_TOOLS = new Set(['file_edit', 'file_write', 'apply_patch', 'web_search', 'publish_ui'])
const GENERIC_TEXT_FIELDS = ['output', 'content', 'text', 'stdout', 'body', 'result'] as const
const GREP_PREVIEW_ROWS = 6
const GLOB_PREVIEW_ENTRIES = 20

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && !DATA_IMAGE_BASE64_RE.test(value)
}

export function textBoundaryBefore(text: string, end: number): number {
  const before = text.charCodeAt(end - 1)
  const after = text.charCodeAt(end)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? end - 1 : end
}

function abbreviate(text: string, maxChars = 256): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, textBoundaryBefore(text, maxChars))}…`
}

function wrapData(result: Record<string, unknown>, data: Record<string, unknown>, shortened: Record<string, unknown>): string {
  return JSON.stringify(data === result ? shortened : { ...result, data: shortened })
}

export function splitRendererToolResult(name: string, text: string) {
  const isMcp = /^mcp_[a-f0-9]{32}$/u.test(name)
  if (text.length <= INLINE_OUTPUT_CHARACTERS) return
  if (DATA_IMAGE_BASE64_RE.test(text) || text.includes('bundleDigest')) return
  const logical = resolveBuiltinToolLogicalName(name)
  const lower = name.toLowerCase()
  if (!isMcp && (NON_DEFERRED_TOOLS.has(logical) || NON_DEFERRED_TOOLS.has(lower))) return

  const parsed = parseJson(text)
  const result = record(parsed)
  if (!result) {
    if (isMcp) return
    return {
      output: text,
      preview: () => abbreviate(text),
    }
  }
  if (result.ok === false || result.isError === true || result.success === false
      || result.status === 'failed' || result.status === 'blocked') return

  if (isMcp) {
    if (result.ok !== true || result.structuredContent !== undefined || result._meta !== undefined || !Array.isArray(result.content)) return
    const values: string[] = []
    let characters = 0
    for (const member of result.content as unknown[]) {
      const part = record(member)
      if (part?.type !== 'text' || !isText(part.text)) return
      values.push(part.text)
      characters += part.text.length
    }
    if (characters <= INLINE_OUTPUT_CHARACTERS) return
    return {
      output: values.join(''),
      preview: () => JSON.stringify({ ...result, content: [{ type: 'text', text: abbreviate(values[0] ?? '') }] }),
    }
  }

  const data = record(result.data) ?? result

  // 1. Command execution & session polling
  if (logical === 'run_command' || logical === 'task_output'
      || lower === 'exec_command' || lower === 'run_command'
      || lower === 'control_command' || lower === 'write_stdin') {
    const output = data.output
    if (!isText(output) || output.length <= INLINE_OUTPUT_CHARACTERS) return
    return {
      output,
      // Preserve command status, exit code and continuation fields in history pages.
      preview: () => wrapData(result, data, { ...data, output: abbreviate(output) }),
    }
  }

  // 2. File read
  if (logical === 'file_read' || lower === 'read' || lower === 'read_file' || lower === 'file_read') {
    if (isText(data.content) && data.content.length > INLINE_OUTPUT_CHARACTERS) {
      const content = data.content
      return {
        output: content,
        preview: () => wrapData(result, data, { ...data, content: abbreviate(content) }),
      }
    }
    if (Array.isArray(data.ranges) && data.ranges.length > 0) {
      const ranges: { startLine?: number; endLine?: number; content: string; raw: Record<string, unknown> }[] = []
      let characters = 0
      for (const entry of data.ranges as unknown[]) {
        const range = record(entry)
        if (!range || !isText(range.content)) return
        characters += range.content.length
        ranges.push({
          startLine: typeof range.startLine === 'number' ? range.startLine : undefined,
          endLine: typeof range.endLine === 'number' ? range.endLine : undefined,
          content: range.content,
          raw: range,
        })
      }
      if (characters <= INLINE_OUTPUT_CHARACTERS) return
      const output = ranges.length === 1
        ? ranges[0]!.content
        : ranges.map((range) => {
            const label = range.startLine !== undefined
              ? (range.endLine !== undefined ? `--- L${range.startLine}–L${range.endLine} ---\n` : `--- L${range.startLine} ---\n`)
              : ''
            return `${label}${range.content}`
          }).join('\n')
      const first = ranges[0]!
      return {
        output,
        preview: () => wrapData(result, data, {
          ...data,
          ranges: [{ ...first.raw, content: abbreviate(first.content) }],
        }),
      }
    }
  }

  // 3. Search / Grep
  if (logical === 'search_files' || logical === 'grep' || lower === 'grep' || lower === 'search_files') {
    if (Array.isArray(data.rows) && data.rows.length > 0) {
      const rows = data.rows.map(record).filter((entry): entry is Record<string, unknown> => entry !== undefined)
      if (rows.length > 0) {
        const totalMatches = typeof data.totalMatches === 'number' && Number.isSafeInteger(data.totalMatches)
          ? data.totalMatches
          : rows.length
        const previewRows = rows.slice(0, GREP_PREVIEW_ROWS).map((row) => (
          typeof row.text === 'string' && row.text.length > 256
            ? { ...row, text: abbreviate(row.text) }
            : row
        ))
        const previewJson = wrapData(result, data, { ...data, totalMatches, rows: previewRows })
        if (previewJson.length < text.length) {
          const output = rows.map((row) => {
            const file = typeof row.path === 'string' ? row.path : ''
            const line = typeof row.line === 'number' ? `:${row.line}` : ''
            const body = typeof row.text === 'string' ? row.text : JSON.stringify(row)
            return file ? `${file}${line}: ${body}` : body
          }).join('\n')
          return { output, preview: () => previewJson }
        }
      }
    }
    if (Array.isArray(data.counts) && data.counts.length > 0) {
      const counts = data.counts.map(record).filter((entry): entry is Record<string, unknown> => entry !== undefined)
      if (counts.length > 0) {
        const totalMatches = typeof data.totalMatches === 'number' && Number.isSafeInteger(data.totalMatches)
          ? data.totalMatches
          : counts.reduce((sum, item) => sum + (typeof item.count === 'number' && Number.isSafeInteger(item.count) ? item.count : 1), 0)
        const previewJson = wrapData(result, data, { ...data, totalMatches, counts: counts.slice(0, GLOB_PREVIEW_ENTRIES) })
        if (previewJson.length < text.length) {
          const output = counts.map((item) => (
            typeof item.path === 'string'
              ? `${item.path}: ${typeof item.count === 'number' ? item.count : 1}`
              : JSON.stringify(item)
          )).join('\n')
          return { output, preview: () => previewJson }
        }
      }
    }
  }

  // 4. List Files / Glob
  if (logical === 'glob_files' || logical === 'glob' || lower === 'glob' || lower === 'glob_files' || lower === 'list_files') {
    for (const key of ['entries', 'matches', 'files'] as const) {
      const rawList = data[key]
      if (!Array.isArray(rawList) || rawList.length <= GLOB_PREVIEW_ENTRIES) continue
      const entries = rawList.filter((item): item is string => typeof item === 'string')
      if (entries.length !== rawList.length) continue
      const totalCount = typeof data.totalCount === 'number' && Number.isSafeInteger(data.totalCount)
        ? data.totalCount
        : entries.length
      const previewJson = wrapData(result, data, {
        ...data,
        totalCount,
        [key]: entries.slice(0, GLOB_PREVIEW_ENTRIES),
      })
      if (previewJson.length < text.length) {
        return { output: entries.join('\n'), preview: () => previewJson }
      }
    }
  }

  // 5. Web Fetch
  if (lower === 'web_fetch') {
    for (const key of ['excerpt', 'content'] as const) {
      const value = data[key]
      if (isText(value) && value.length > INLINE_OUTPUT_CHARACTERS) {
        return {
          output: value,
          preview: () => wrapData(result, data, { ...data, [key]: abbreviate(value) }),
        }
      }
    }
  }

  // 6. Generic structured / JSON large tool outputs
  for (const field of GENERIC_TEXT_FIELDS) {
    const value = data[field]
    if (isText(value) && value.length > INLINE_OUTPUT_CHARACTERS) {
      return {
        output: value,
        preview: () => wrapData(result, data, { ...data, [field]: abbreviate(value) }),
      }
    }
  }

  return {
    output: text,
    preview: () => abbreviate(text),
  }
}

/** A prefix cut in the middle of a JSON container cannot drive structured tool controls. */
export function preservesRendererToolResultShape(preview: string): boolean {
  const first = preview.trimStart()[0]
  return !preview.endsWith('…') || first !== '{' && first !== '['
}

export function hashRendererToolResult(name: string, text: string): string {
  return createHash('sha256').update(name).update('\0').update(text).digest('hex')
}
