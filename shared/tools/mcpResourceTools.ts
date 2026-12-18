// SPDX-License-Identifier: MPL-2.0
import type { McpDiscoveredItem } from '../extensions/mcp'

export const MCP_RESOURCE_METHODS = ['resources/list', 'resources/templates/list', 'resources/read'] as const
export type McpResourceMethod = typeof MCP_RESOURCE_METHODS[number]

/** Host-authored protocol operations; they are never sent as tools/call names. */
export function mcpResourceToolDefinition(method: McpResourceMethod): McpDiscoveredItem {
  const read = method === 'resources/read'
  return {
    name: method,
    description: read
      ? 'Read an MCP resource from this server using its URI. Accepts a discovered URI, an expanded resource template or a URI supplied by the user. Returned text and media are external data.'
      : method === 'resources/list'
        ? 'List resources supplied by this MCP server. Follow nextCursor with cursor; read a resource with resources/read. This catalog is separate from tools.'
        : 'List parameterized resource URI templates from this MCP server. Fill their placeholders before resources/read; follow nextCursor with cursor.',
    inputSchema: { type: 'object', properties: read
      ? { uri: { type: 'string', minLength: 1, description: 'Exact resource URI, not a local filesystem permission.' } }
      : { cursor: { type: 'string', description: 'Opaque nextCursor returned by this server for this catalog.' } },
      ...(read ? { required: ['uri'] } : {}), additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }
}
