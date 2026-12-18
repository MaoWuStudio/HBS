// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { buildChatRenderParts, type ChatRenderPart } from '@/features/chat/activity/chatRenderParts'
import { indexUniqueProviderToolCalls } from '@/features/chat/activity/providerToolCallIdentityIndex'
import { providerToolCallIdentityKey } from '@shared/providers/providerToolCallReference'
import {
  describeRuntimeCapabilityShortLine,
  summarizeRuntimeCapabilityShortLine,
} from '@/features/runtime/runtimeCapabilityShortLine'
import type { RuntimeCapabilityChainItem } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { describeProviderActivity, readMessageProviderActivities } from '../activity/providerActivityPresentation'

import {
  createConversationExportMarkdownFormatter as createMarkdownFormatter,
  createConversationExportPlainTextFormatter as createPlainFormatter,
  sanitizeInline,
  describeToolCall,
  type ConversationExportOptions,
} from '@shared/conversations/conversationExport'
export { CONVERSATION_EXPORT_AUTO_FILE_THRESHOLD_BYTES, getUtf8ByteLength, shouldAutoWriteConversationExportFile, normalizeConversationExportFileText, buildConversationExportBaseName } from '@shared/conversations/conversationExport'
export type { ConversationExportOptions, ConversationExportFormat, ConversationExportResult } from '@shared/conversations/conversationExport'

function describeRuntimeItem(item: RuntimeCapabilityChainItem, t: ConversationExportOptions['t']): string {
  const line = describeRuntimeCapabilityShortLine(item, t)
  return line.label
}

function appendRuntimeChainActivity(
  lines: string[],
  items: RuntimeCapabilityChainItem[],
  t: ConversationExportOptions['t'],
  isComplete: boolean,
) {
  if (items.length === 0) return
  if (items.length === 1) {
    lines.push(describeRuntimeItem(items[0], t))
    return
  }
  const summary = summarizeRuntimeCapabilityShortLine(items, t, { isComplete })
  const meta = summary.meta ? ` (${summary.meta})` : ''
  lines.push(`${summary.label}${meta}`)
  for (const item of items) {
    lines.push(`  - ${describeRuntimeItem(item, t)}`)
  }
}

function collectToolActivityLines(message: ChatMessage, t: ConversationExportOptions['t']): string[] {
  const parts = buildChatRenderParts(message)
  const lines: string[] = []
  const seenToolCallIdentities = new Set<string>()
  for (const activity of readMessageProviderActivities(message)) {
    lines.push(`${describeProviderActivity(activity, t)}${activity.query ? `: ${activity.query}` : ''}`)
  }

  for (const part of parts) {
    switch (part.type) {
      case 'runtime-capability-chain':
        appendRuntimeChainActivity(lines, part.items, t, message.isComplete !== false)
        break
      case 'tool-call':
        seenToolCallIdentities.add(providerToolCallIdentityKey(
          part.toolCall.id,
          part.toolCall.providerToolCallRef,
        ))
        lines.push(describeToolCall(part.toolCall, t))
        break
      case 'tool-group':
      case 'plan-tool-chain':
        for (const toolCall of part.toolCalls) {
          seenToolCallIdentities.add(providerToolCallIdentityKey(
            toolCall.id,
            toolCall.providerToolCallRef,
          ))
          lines.push(describeToolCall(toolCall, t))
        }
        break
      case 'workflow-status-chain':
        for (const item of part.items) {
          lines.push(`${item.workflowName} (${item.status})`)
        }
        break
      default:
        break
    }
  }

  for (const toolCall of indexUniqueProviderToolCalls(message.toolCalls ?? []).values()) {
    const identity = providerToolCallIdentityKey(
      toolCall.id,
      toolCall.providerToolCallRef,
    )
    if (!seenToolCallIdentities.has(identity)) {
      lines.push(describeToolCall(toolCall, t))
    }
  }

  return lines
    .map((line) => {
      if (line.startsWith('  - ')) {
        const child = sanitizeInline(line.slice(4))
        return child ? `  - ${child}` : ''
      }
      return sanitizeInline(line)
    })
    .filter(Boolean)
}

function projectText(message: ChatMessage): string[] {
  const parts = buildChatRenderParts(message).filter((part): part is Extract<ChatRenderPart, { type: 'text' }> => part.type === 'text').map((part) => part.content).filter(Boolean)
  return parts.length ? parts : [message.content ?? '']
}
export function buildConversationExportMarkdown(messages: ChatMessage[], options: ConversationExportOptions) {
  const formatter = createConversationExportMarkdownFormatter(options)
  return formatter.build([formatter.formatPage(messages)])
}
export function buildConversationExportPlainText(messages: ChatMessage[], options: ConversationExportOptions) {
  const formatter = createConversationExportPlainTextFormatter(options)
  return formatter.build([formatter.formatPage(messages)])
}

export function createConversationExportMarkdownFormatter(options: ConversationExportOptions) {
  return createMarkdownFormatter({ ...options, projectText, projectActivity: collectToolActivityLines })
}

export function createConversationExportPlainTextFormatter(options: ConversationExportOptions) {
  return createPlainFormatter({ ...options, projectText, projectActivity: collectToolActivityLines })
}
