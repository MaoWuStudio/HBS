// SPDX-License-Identifier: MPL-2.0
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { readToolCallMcpDisplay } from '@shared/runtime/readback/toolCallDisplay'
import { isBrowserTool } from '@/features/browser/browserToolPresentation'
import { prettifyServerName } from '@/features/runtime/runtimeCapabilityShortLine'

export function mcpActivityIdentity(call: ToolCall) {
  const identity = call.displayJson ? readToolCallMcpDisplay(call.displayJson) : undefined
  const wrapper = call.name === 'access_mcp_service' && call.arguments?.action === 'call'
  const serverId = identity?.serverId ?? (wrapper && typeof call.arguments?.server_id === 'string' ? call.arguments.server_id.trim() : '')
  const toolName = identity?.toolName ?? (wrapper && typeof call.arguments?.tool_name === 'string' ? call.arguments.tool_name.trim() : '')
  if (!serverId || !toolName || !identity && /^mcp_[0-9a-f]{32}$/u.test(toolName) || isBrowserTool(call.name, call.displayJson)) return undefined
  return { serverId, toolName, serverName: identity?.serverName || prettifyServerName(serverId) }
}
