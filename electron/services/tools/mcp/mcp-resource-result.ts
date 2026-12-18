// SPDX-License-Identifier: MPL-2.0
import type { McpResourceMethod } from '@shared/tools/mcpResourceTools'

/** Adapt protocol resources to the existing durable MCP result/media bridge. */
export function mcpResourceToolResult(method: McpResourceMethod, value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('mcp_resource_result_invalid')
  const result = value as Record<string, unknown>
  if (method !== 'resources/read') {
    const key = method === 'resources/list' ? 'resources' : 'resourceTemplates'
    if (!Array.isArray(result[key]) || result.nextCursor != null && typeof result.nextCursor !== 'string') throw new Error('mcp_resource_catalog_invalid')
    const entries = (result[key] as unknown[]).map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('mcp_resource_catalog_entry_invalid')
      const { _meta: _private, ...publicEntry } = entry as Record<string, unknown>
      return publicEntry
    })
    const data = { [key]: entries, ...(typeof result.nextCursor === 'string' ? { nextCursor: result.nextCursor } : {}) }
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, _meta: { resourceProtocolResult: value } }
  }
  if (!Array.isArray(result.contents)) throw new Error('mcp_resource_contents_invalid')
  const content: Record<string, unknown>[] = []
  for (const entry of result.contents as unknown[]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('mcp_resource_content_invalid')
    const item = entry as Record<string, unknown>
    if (typeof item.uri !== 'string' || typeof item.text !== 'string' && typeof item.blob !== 'string') throw new Error('mcp_resource_content_invalid')
    // Preserve arbitrary media as embedded resources. Known image formats also
    // flow through the same model image validation as MCP tool images.
    content.push({ type: 'resource', resource: item })
    if (typeof item.blob === 'string' && typeof item.mimeType === 'string' && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(item.mimeType)) {
      content.push({ type: 'image', mimeType: item.mimeType, data: item.blob })
    }
  }
  return { content, _meta: { resourceProtocolResult: value } }
}
