// SPDX-License-Identifier: MPL-2.0
export interface ComputerUseStructuredElement {
  readonly ref: string
  readonly seq: number
  readonly role: string
  readonly bbox: readonly [number, number, number, number]
  readonly name: string
  readonly automation_id?: string
  readonly value?: string
  readonly flags?: readonly string[]
  readonly added_or_changed?: boolean
}

const OUTER_OPEN = '<untrusted_ui_content>'
const OUTER_CLOSE = '</untrusted_ui_content>'
const LINE_HEAD_RE = /^(\+\s+)?(@[^\s:]+:(\d+))\s+\[([^\]]+)\]\s+\[([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)\]([\s\S]*)$/u
const LINE_TRUNCATED_MARKER_RE = /\s*…\[line_truncated total_bytes=\d+\](?:<\/untrusted_ui_content>)?$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function unescapeUiEntities(raw: string): string {
  return raw
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function readEscapedQuotedString(
  input: string,
  openQuoteIdx: number,
): { readonly value: string; readonly nextIndex: number } {
  let out = ''
  let i = openQuoteIdx + 1
  while (i < input.length) {
    const ch = input[i]!
    if (ch === '\\' && i + 1 < input.length) {
      out += input[i + 1]!
      i += 2
      continue
    }
    if (ch === '"' && (i + 1 >= input.length || input[i + 1] === ' ' || input[i + 1] === '\t')) {
      return { value: unescapeUiEntities(out), nextIndex: i + 1 }
    }
    out += ch
    i += 1
  }
  return { value: unescapeUiEntities(out), nextIndex: input.length }
}

function skipAsciiSpaces(input: string, startIndex: number): number {
  let i = startIndex
  while (i < input.length && (input[i] === ' ' || input[i] === '\t')) {
    i += 1
  }
  return i
}

function parseCompactObserveTail(rawTail: string): {
  readonly name: string
  readonly automationId?: string
  readonly value?: string
  readonly flags?: readonly string[]
} {
  const rest = rawTail.replace(LINE_TRUNCATED_MARKER_RE, '')
  let cursor = skipAsciiSpaces(rest, 0)
  let name = ''
  let automationId: string | undefined
  let value: string | undefined
  let flags: readonly string[] | undefined

  if (cursor < rest.length && rest[cursor] === '"') {
    const parsedName = readEscapedQuotedString(rest, cursor)
    name = parsedName.value
    cursor = skipAsciiSpaces(rest, parsedName.nextIndex)
  } else if (rest.startsWith(OUTER_OPEN, cursor)) {
    const closeIdx = rest.indexOf(OUTER_CLOSE, cursor + OUTER_OPEN.length)
    if (closeIdx >= 0) {
      name = unescapeUiEntities(rest.slice(cursor + OUTER_OPEN.length, closeIdx))
      cursor = skipAsciiSpaces(rest, closeIdx + OUTER_CLOSE.length)
    } else {
      name = unescapeUiEntities(rest.slice(cursor + OUTER_OPEN.length))
      cursor = rest.length
    }
  }

  while (cursor < rest.length) {
    if (rest.startsWith('aid=', cursor)) {
      cursor += 4
      if (cursor < rest.length && rest[cursor] === '"') {
        const parsedAid = readEscapedQuotedString(rest, cursor)
        automationId = parsedAid.value
        cursor = skipAsciiSpaces(rest, parsedAid.nextIndex)
      } else if (rest.startsWith(OUTER_OPEN, cursor)) {
        const closeIdx = rest.indexOf(OUTER_CLOSE, cursor + OUTER_OPEN.length)
        if (closeIdx >= 0) {
          automationId = unescapeUiEntities(rest.slice(cursor + OUTER_OPEN.length, closeIdx))
          cursor = skipAsciiSpaces(rest, closeIdx + OUTER_CLOSE.length)
        } else {
          automationId = unescapeUiEntities(rest.slice(cursor + OUTER_OPEN.length))
          cursor = rest.length
        }
      } else {
        let tokenEnd = cursor
        while (tokenEnd < rest.length && rest[tokenEnd] !== ' ' && rest[tokenEnd] !== '\t') {
          tokenEnd += 1
        }
        automationId = unescapeUiEntities(rest.slice(cursor, tokenEnd))
        cursor = skipAsciiSpaces(rest, tokenEnd)
      }
      continue
    }

    if (rest.startsWith('val="', cursor)) {
      const parsedVal = readEscapedQuotedString(rest, cursor + 4)
      value = parsedVal.value
      cursor = skipAsciiSpaces(rest, parsedVal.nextIndex)
      continue
    }

    if (rest.startsWith(`val=${OUTER_OPEN}`, cursor)) {
      const valStart = cursor + 4 + OUTER_OPEN.length
      const closeIdx = rest.indexOf(OUTER_CLOSE, valStart)
      if (closeIdx >= 0) {
        value = unescapeUiEntities(rest.slice(valStart, closeIdx))
        cursor = skipAsciiSpaces(rest, closeIdx + OUTER_CLOSE.length)
      } else {
        value = unescapeUiEntities(rest.slice(valStart))
        cursor = rest.length
      }
      continue
    }

    if (rest.startsWith(OUTER_OPEN, cursor) && !name) {
      const closeIdx = rest.indexOf(OUTER_CLOSE, cursor + OUTER_OPEN.length)
      if (closeIdx >= 0) {
        name = unescapeUiEntities(rest.slice(cursor + OUTER_OPEN.length, closeIdx))
        cursor = skipAsciiSpaces(rest, closeIdx + OUTER_CLOSE.length)
      } else {
        name = unescapeUiEntities(rest.slice(cursor + OUTER_OPEN.length))
        cursor = rest.length
      }
      continue
    }

    if (rest[cursor] === '{') {
      const closeBrace = rest.indexOf('}', cursor + 1)
      const rawFlags = closeBrace >= 0
        ? rest.slice(cursor + 1, closeBrace)
        : rest.slice(cursor + 1)
      const parsedFlags = rawFlags
        .split(',')
        .map(token => token.trim())
        .filter(Boolean)
      if (parsedFlags.length > 0) {
        flags = Object.freeze(parsedFlags)
      }
      cursor = closeBrace >= 0 ? skipAsciiSpaces(rest, closeBrace + 1) : rest.length
      continue
    }

    // Advance past any unexpected token so malformed substrings never loop infinitely.
    let nextSpace = cursor + 1
    while (nextSpace < rest.length && rest[nextSpace] !== ' ' && rest[nextSpace] !== '\t') {
      nextSpace += 1
    }
    cursor = skipAsciiSpaces(rest, nextSpace)
  }

  return {
    name,
    ...(automationId !== undefined ? { automationId } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(flags !== undefined ? { flags } : {}),
  }
}

function stripOuterUntrustedTags(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith(OUTER_OPEN)) {
    const closeIdx = trimmed.lastIndexOf(OUTER_CLOSE)
    if (closeIdx >= OUTER_OPEN.length) {
      return trimmed.slice(OUTER_OPEN.length, closeIdx).trim()
    }
  }
  return trimmed
}

/**
 * Parses compact Computer Use `elements_text` lines (`@snap_N:seq [role] [x1,y1,x2,y2] ...`)
 * into zero-regex structured objects for `run_tool_script` (`run_code`) `result.data`,
 * without adding any tokens to direct LLM `resultForModel` text payloads.
 */
export function parseCompactObserveElements(
  elementsText: unknown,
): readonly ComputerUseStructuredElement[] {
  if (typeof elementsText !== 'string' || !elementsText.trim()) {
    return Object.freeze([])
  }
  const body = stripOuterUntrustedTags(elementsText)
  if (!body) {
    return Object.freeze([])
  }

  const out: ComputerUseStructuredElement[] = []
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('(')) {
      continue
    }
    const head = LINE_HEAD_RE.exec(line)
    if (!head) {
      continue
    }
    const isDiffAdded = Boolean(head[1])
    const ref = head[2]!
    const seq = Number.parseInt(head[3]!, 10)
    const role = head[4]!
    const x1 = Number(head[5])
    const y1 = Number(head[6])
    const x2 = Number(head[7])
    const y2 = Number(head[8])
    if (!Number.isFinite(seq) || !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
      continue
    }

    const tail = parseCompactObserveTail(head[9] ?? '')

    out.push(Object.freeze({
      ref,
      seq,
      role,
      bbox: Object.freeze([x1, y1, x2, y2] as const),
      name: tail.name,
      ...(tail.automationId !== undefined ? { automation_id: tail.automationId } : {}),
      ...(tail.value !== undefined ? { value: tail.value } : {}),
      ...(tail.flags !== undefined ? { flags: tail.flags } : {}),
      ...(isDiffAdded ? { added_or_changed: true } : {}),
    }))
  }

  return Object.freeze(out)
}

export function projectComputerUseProgramData(
  capabilityName: string,
  data: unknown,
): unknown {
  if (!isRecord(data)) {
    return data
  }
  if (capabilityName === 'observe' && typeof data.elements_text === 'string') {
    return {
      ...data,
      elements: parseCompactObserveElements(data.elements_text),
    }
  }
  if (
    capabilityName === 'window_manage'
    && isRecord(data.initial_observation)
    && typeof data.initial_observation.elements_text === 'string'
  ) {
    return {
      ...data,
      initial_observation: {
        ...data.initial_observation,
        elements: parseCompactObserveElements(data.initial_observation.elements_text),
      },
    }
  }
  if (
    capabilityName === 'act'
    && isRecord(data.post_observation)
    && typeof data.post_observation.elements_text === 'string'
  ) {
    return {
      ...data,
      post_observation: {
        ...data.post_observation,
        elements: parseCompactObserveElements(data.post_observation.elements_text),
      },
    }
  }
  return data
}
