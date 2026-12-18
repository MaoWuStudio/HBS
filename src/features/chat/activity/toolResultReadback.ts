// SPDX-License-Identifier: MPL-2.0
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { getCanonicalToolRegistryEntry, getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'
import { readToolCallFileChange } from '@shared/runtime/readback/toolCallDisplay'

type CompletedToolData = { toolName: string; data: Record<string, unknown> }
const parsedResults = new WeakMap<ToolCall, { raw: string; display?: string; result: CompletedToolData | null }>()

export function isToolResultRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const resultRecords = new WeakMap<ToolCall, { raw: string; record: Record<string, unknown> | null }>()

export function parseToolResultRecord(call: ToolCall): Record<string, unknown> | null {
  const raw = call.result
  if (!raw) return null
  const cached = resultRecords.get(call)
  if (cached?.raw === raw) return cached.record
  let record: Record<string, unknown> | null = null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isToolResultRecord(parsed)) record = parsed
  } catch { /* Plain text is also a valid tool result. */ }
  resultRecords.set(call, { raw, record })
  return record
}

/** Read only the known durable text and live Core result wrappers. */
export function readCompletedToolData(call: ToolCall): CompletedToolData | null {
  if (call.status !== 'completed' || !call.result) return null
  const cached = parsedResults.get(call)
  if (cached?.raw === call.result && cached.display === call.displayJson) return cached.result
  const result = decodeCompletedToolData(call)
  parsedResults.set(call, { raw: call.result, display: call.displayJson, result })
  return result
}

function decodeCompletedToolData(call: ToolCall): CompletedToolData | null {
  let record: unknown = parseToolResultRecord(call)
  if (!isToolResultRecord(record)) return null
  if (Array.isArray(record.content) && record.status === 'completed') {
    const text = record.content.filter((part) => isToolResultRecord(part) && part.type === 'text' && typeof part.text === 'string')
      .map((part) => (part as { text: string }).text).join('')
    try { record = JSON.parse(text) } catch { return null }
  }
  if (!isToolResultRecord(record)) return null
  let data: Record<string, unknown> = record
  for (let layer = 0; layer < 2; layer += 1) {
    if (data.ok === false || data.success === false || ['failed', 'blocked', 'cancelled'].includes(String(data.status))) return null
    if (isToolResultRecord(data.data) && (typeof data.ok === 'boolean' || typeof data.toolName === 'string')) data = data.data
    else break
  }
  if (data.ok === false || data.success === false || ['failed', 'blocked', 'cancelled'].includes(String(data.status))) return null
  const entry = getCanonicalToolRegistryEntry(call.name) ?? getCanonicalToolRegistryEntryByWireName(call.name)
  const name = entry?.logicalName ?? call.name
  const display = name === 'file_write' || name === 'file_edit' ? readToolCallFileChange(call.displayJson) : undefined
  return { toolName: name, data: display && display.path === data.path ? { ...data, ...display } : data }
}
