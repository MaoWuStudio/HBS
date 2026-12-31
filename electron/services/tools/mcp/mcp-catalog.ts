// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_MCP_TOOL_TIMEOUT_MS, type McpDiscoveredItem } from '@shared/extensions/mcp'
import { isSpecType } from '@modelcontextprotocol/client'
import type { McpClientConnection } from './mcp-client'
import { describeMcpFailure } from './mcp-diagnostics'

type JsonRecord = Record<string, unknown>

const invalidCatalogItems = new WeakMap<unknown[], Readonly<{ invalid: readonly number[]; originalIndices: readonly number[] }>>()

export function filterMcpCatalogItems(items: unknown[], valid: (item: unknown) => boolean | 'unsupported'): unknown[] {
  const previous = invalidCatalogItems.get(items)
  const rejected = [...previous?.invalid ?? []]
  const originalIndices: number[] = []
  const retained = items.filter((item, index) => {
    const originalIndex = previous?.originalIndices[index] ?? index + 1
    const admission = valid(item)
    if (admission === true) { originalIndices.push(originalIndex); return true }
    if (admission !== 'unsupported') rejected.push(originalIndex)
    return false
  })
  if (retained.length === items.length) return items
  invalidCatalogItems.set(retained, { invalid: rejected, originalIndices })
  return retained
}

function sanitizeOptionalSchemaObject(schema: unknown, kind: 'input' | 'output'): unknown {
  if (!isJsonRecord(schema)) return schema
  let changed = false
  const next: JsonRecord = { ...schema }
  if (next.required === null) {
    delete next.required
    changed = true
  }
  if (next.properties === null) {
    next.properties = {}
    changed = true
  }
  if (
    kind === 'input' && next.type === undefined
    && (Object.keys(next).length === 0 || isJsonRecord(next.properties) || Array.isArray(next.anyOf) || Array.isArray(next.oneOf))
  ) {
    next.type = 'object'
    changed = true
  }
  return changed ? next : schema
}

function sanitizeRawToolCandidate(item: unknown): unknown {
  if (!isJsonRecord(item)) return item
  let changed = false
  const next: JsonRecord = { ...item }
  for (const field of ['description', 'title', 'outputSchema', 'annotations', 'icons', 'execution', '_meta'] as const) {
    if (next[field] === null) {
      delete next[field]
      changed = true
    }
  }
  if (isJsonRecord(next.annotations)) {
    let annotationsChanged = false
    const cleanedAnnotations: JsonRecord = { ...next.annotations }
    for (const key of ['title', 'readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
      if (cleanedAnnotations[key] === null) {
        delete cleanedAnnotations[key]
        annotationsChanged = true
      }
    }
    if (annotationsChanged) {
      next.annotations = cleanedAnnotations
      changed = true
    }
  }
  const normalizedInput = sanitizeOptionalSchemaObject(next.inputSchema, 'input')
  if (normalizedInput !== next.inputSchema) {
    next.inputSchema = normalizedInput
    changed = true
  }
  const normalizedOutput = sanitizeOptionalSchemaObject(next.outputSchema, 'output')
  if (normalizedOutput !== next.outputSchema) {
    next.outputSchema = normalizedOutput
    changed = true
  }
  return changed ? next : item
}

/** Keep official per-item validation without discarding valid siblings. The
 * SDK still validates the remaining page envelope; diagnostics stay off wire. */
export function normalizeMcpCatalogResponse(method: string | undefined, result: JsonRecord): JsonRecord {
  const key = method === 'tools/list' ? 'tools' : method === 'resources/list' ? 'resources' : method === 'prompts/list' ? 'prompts' : undefined
  if (!key || !isJsonRecord(result) || !Array.isArray(result[key])) return result
  const sourceItems = key === 'tools'
    ? result[key].map(sanitizeRawToolCandidate)
    : result[key]
  const valid = key === 'tools' ? isSpecType.Tool : key === 'resources' ? isSpecType.Resource : isSpecType.Prompt
  const items = filterMcpCatalogItems(sourceItems, valid)
  if (items === result[key]) return result
  return { ...result, [key]: items }
}

export function normalizeDiscoveredItems(value: unknown, key: 'tools' | 'resources' | 'prompts'): McpDiscoveredItem[] {
  if (!isJsonRecord(value) || !Array.isArray(value[key])) {
    throw new Error('mcp_discovery_payload_invalid')
  }
  const items = value[key]
  return items.map((rawItem): McpDiscoveredItem => {
    const item = key === 'tools' ? sanitizeRawToolCandidate(rawItem) : rawItem
    if (!isJsonRecord(item)) throw new Error('mcp_discovery_payload_invalid')
    const itemRecord = item
    const { description: rawDescription, annotations: rawAnnotations, ...otherFields } = itemRecord
    const name = typeof itemRecord.name === 'string'
      ? itemRecord.name
      : typeof itemRecord.uri === 'string'
        ? itemRecord.uri
        : null
    if (name === null) throw new Error('mcp_discovery_payload_invalid')
    const annotations = rawAnnotations && typeof rawAnnotations === 'object' && !Array.isArray(rawAnnotations)
      ? rawAnnotations as Record<string, unknown>
      : null
    const discovered: McpDiscoveredItem = {
      ...otherFields,
      name,
    }
    if (typeof rawDescription === 'string') {
      discovered.description = rawDescription
    }
    if (key === 'tools') {
      discovered.inputSchema = normalizeMcpInputSchema(itemRecord.inputSchema)
    }
    if (annotations) {
      discovered.annotations = {
        ...annotations,
        ...(typeof annotations.readOnlyHint === 'boolean' ? { readOnlyHint: annotations.readOnlyHint } : {}),
        ...(typeof annotations.destructiveHint === 'boolean' ? { destructiveHint: annotations.destructiveHint } : {}),
        ...(typeof annotations.idempotentHint === 'boolean' ? { idempotentHint: annotations.idempotentHint } : {}),
        ...(typeof annotations.openWorldHint === 'boolean' ? { openWorldHint: annotations.openWorldHint } : {}),
      }
      for (const annotationKey of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        if (typeof annotations[annotationKey] !== 'boolean') delete discovered.annotations[annotationKey]
      }
    }
    return discovered
  })
}

function normalizeMcpInputSchema(value: unknown): Record<string, unknown> {
  const sanitized = sanitizeOptionalSchemaObject(value, 'input')
  if (!isJsonRecord(sanitized)) throw new Error('mcp_discovery_payload_invalid')
  if (sanitized.type !== undefined && sanitized.type !== 'object') {
    throw new Error('mcp_discovery_payload_invalid')
  }
  return sanitized
}

function isJsonRecord(value: unknown): value is JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export async function requestOptionalList(
  client: Pick<McpClientConnection, 'request'>,
  method: 'tools/list' | 'resources/list' | 'prompts/list',
  key: 'tools' | 'resources' | 'prompts',
  errors: string[],
  timeoutMs = DEFAULT_MCP_TOOL_TIMEOUT_MS,
  signal?: AbortSignal,
  itemWarnings: string[] = errors,
): Promise<McpDiscoveredItem[]> {
  const collected: McpDiscoveredItem[] = []
  const seenCursors = new Set<string>()
  const observer = method === 'tools/list' ? { toolCatalogLoad: Symbol() } : undefined
  let cursor: string | undefined
  let pageCount = 0
  try {
    while (true) {
      signal?.throwIfAborted()
      pageCount += 1
      let rejectAbort: (error: unknown) => void
      const cancelled = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
      const onAbort = () => rejectAbort(signal!.reason)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
      let result: unknown
      try {
        // Each page is an ordinary SDK request. Pagination has no independent
        // wall-clock/page/item budget, and cursors remain opaque server values.
        result = await Promise.race([
          client.request(
            method,
            cursor === undefined ? undefined : { cursor },
            timeoutMs,
            signal,
            observer,
          ),
          cancelled,
        ])
        signal?.throwIfAborted()
      } catch (error) {
        if (signal?.aborted || ['cancelled', 'host', 'forbidden', 'needs-auth'].includes(describeMcpFailure(error).kind)) throw error
        errors.push(`${method} incomplete at page ${pageCount}: ${describeMcpFailure(error).message}`)
        return collected
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
      if (!isJsonRecord(result) || !Array.isArray(result[key])) {
        throw new Error('mcp_discovery_payload_invalid')
      }
      for (const index of invalidCatalogItems.get(result[key])?.invalid ?? []) {
        itemWarnings.push(`${method} incomplete: invalid item ${index} on page ${pageCount}`)
      }
      for (const [index, item] of result[key].entries()) {
        try {
          const [normalized] = normalizeDiscoveredItems({ [key]: [item] }, key)
          collected.push(normalized!)
        } catch {
          itemWarnings.push(`${method} incomplete: invalid item ${index + 1} on page ${pageCount}`)
        }
      }

      const nextCursor = result.nextCursor
      if (nextCursor === undefined || nextCursor === null) return collected
      if (typeof nextCursor !== 'string') throw new Error('mcp_discovery_payload_invalid')
      if (seenCursors.has(nextCursor)) {
        throw new Error(`${method} returned a repeated pagination cursor`)
      }
      seenCursors.add(nextCursor)
      cursor = nextCursor
    }
  } catch (error) {
    if (signal?.aborted || ['cancelled', 'host', 'forbidden', 'needs-auth'].includes(describeMcpFailure(error).kind)
      && !(error instanceof Error && error.message === 'mcp_discovery_payload_invalid')) throw error
    errors.push(`${method} incomplete at page ${pageCount}: ${describeMcpFailure(error).message}`)
    return collected
  }
}

/** Use the same authorized connection for routing, task support and output schemas. */
export async function prepareMcpToolCall(
  client: McpClientConnection,
  timeoutMs: number,
  signal?: AbortSignal,
  options?: { forceRefresh?: boolean },
): Promise<void> {
  if (!client.needsToolCatalog) return
  if (!options?.forceRefresh && client.hasFreshToolCatalog) return
  const warnings: string[] = []
  await requestOptionalList(client, 'tools/list', 'tools', warnings, timeoutMs, signal)
  if (signal?.aborted) throw new Error('MCP request aborted')
  if (warnings.length) console.warn('[MCP] Tool discovery:', warnings.join('; '))
}
