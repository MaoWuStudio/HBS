// SPDX-License-Identifier: MPL-2.0
import type { TranslationKey, TranslationParams } from '../i18n/core'
import type { ChatMessage, ToolCall as ToolCallType } from '../chat/workbenchMessageProtocol'
import { providerToolCallIdentityKey } from '../providers/providerToolCallReference'
import { describeProviderActivity, readMessageProviderActivities } from '../providers/providerActivityPresentation'
import { chatQuoteSourceLabel, readMessageQuotes } from './userTurnQuotePresentation'
import { isChatWebReferenceSource } from '../chat/chatReferenceSource'

export type ConversationExportFormat = 'markdown' | 'plain'

export type ConversationExportOptions = {
  t: (key: TranslationKey, params?: TranslationParams) => string
  exportedAt?: Date
  includeToolActivity?: boolean
  sourceLabel?: string
  projectActivity?: (message: ChatMessage, t: ConversationExportOptions['t']) => string[]
  projectText?: (message: ChatMessage) => string[]
}

export type ConversationExportResult = {
  content: string
  messageCount: number
  toolActivityCount: number
  exportedAt: string
  /** One-based body/reference lines, excluding headings, standalone attachments and activity summaries. */
  searchableLines?: readonly number[]
}

export const CONVERSATION_EXPORT_AUTO_FILE_THRESHOLD_BYTES = 80 * 1024

function trimLines(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[^\S\n]+$/g, ''))
    .join('\n')
    .trim()
}

function sanitizeVisibleText(value: string): string {
  return trimLines(value)
}

export function sanitizeInline(value: string): string {
  return sanitizeVisibleText(value).replace(/\s+/g, ' ').trim()
}

function readSafePath(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const text = value.trim()
  if (!text) {
    return undefined
  }
  return sanitizeInline(text)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? sanitizeInline(value) : undefined
}

function formatTimestamp(timestamp: number): string {
  const date = Number.isFinite(timestamp) ? new Date(timestamp) : new Date()
  if (Number.isNaN(date.getTime())) {
    return new Date().toISOString()
  }
  return date.toISOString()
}

function getAssistantLabel(message: ChatMessage): string {
  if (message.agentName?.trim()) return message.agentName.trim()
  if (message.modelLabel?.trim()) return message.modelLabel.trim()
  if (message.providerLabel?.trim()) return message.providerLabel.trim()
  if (message.modelId?.trim()) return message.modelId.trim()
  switch (message.backendType) {
    case 'codex':
      return 'Codex'
    case 'claude_code':
      return 'Claude Code'
    case 'native_agent':
      return 'HBS Agent'
    default:
      return 'Assistant'
  }
}

function getRoleLabel(message: ChatMessage, t: ConversationExportOptions['t']): string {
  if (message.role === 'user') return t('messageList.export.roleUser')
  if (message.role === 'system') return t('messageList.export.roleSystem')
  return getAssistantLabel(message)
}

function formatToolCallStatus(status: ToolCallType['status'], t: ConversationExportOptions['t']): string {
  switch (status) {
    case 'completed':
      return t('messageList.export.statusCompleted')
    case 'failed':
      return t('messageList.export.statusFailed')
    case 'running':
      return t('messageList.export.statusRunning')
    case 'pending':
      return t('messageList.export.statusPending')
    default:
      return status
  }
}

function safeToolCallTarget(toolCall: ToolCallType): string {
  const args = toolCall.arguments ?? {}
  const path = readSafePath(args.path)
    ?? readSafePath(args.workspaceFile)
    ?? readSafePath(args.sourceFile)
    ?? readSafePath(args.destinationFile)
  const command = toolCall.name === 'run_read_only_command' ? readString(args.command) : undefined
  return path ?? command ?? ''
}

export function describeToolCall(toolCall: ToolCallType, t: ConversationExportOptions['t']): string {
  const status = formatToolCallStatus(toolCall.status, t)
  const target = safeToolCallTarget(toolCall)
  return target
    ? `${toolCall.name} (${status}) - ${target}`
    : `${toolCall.name} (${status})`
}

function collectTextParts(message: ChatMessage): string[] {
  const text = message.segments?.filter((segment) => segment.type === 'text').map((segment) => segment.content).filter(Boolean) ?? []
  return (text.length ? text : [message.content ?? '']).map(sanitizeVisibleText).filter(Boolean)
}

function collectReferenceParts(message: ChatMessage, t: ConversationExportOptions['t']): string[] {
  if (message.role !== 'user') return []
  return readMessageQuotes(message.meta).map(quote => {
    const source = chatQuoteSourceLabel(quote)
    const locator = quote.source ? isChatWebReferenceSource(quote.source) ? quote.source.url : quote.source.relativePath : undefined
    // Do not mistake a URI scheme's "s:/" for a Windows drive. Everything
    // after that scheme still receives credential, metadata and path redaction.
    const webPrefix = locator && quote.source && isChatWebReferenceSource(quote.source) ? /^https?:\/\//iu.exec(locator)?.[0] : undefined
    const safeLocator = locator && webPrefix
      ? webPrefix + sanitizeVisibleText(locator.slice(webPrefix.length))
      : locator ? sanitizeInline(locator) : undefined
    const origin = [source === locator ? safeLocator : source ? sanitizeInline(source) : undefined,
      locator && locator !== source ? safeLocator : undefined].filter(Boolean).join(' · ')
    const role = t(quote.sourceRole === 'user' ? 'messageList.export.roleUser' : quote.sourceRole === 'system' ? 'messageList.export.roleSystem' : 'messageList.export.roleAssistant')
    const lines = [`${t('messageList.export.quote')} (${role})${origin ? ` · ${t('messageList.export.source')}: ${origin}` : ''}`,
      ...sanitizeVisibleText(quote.text).split(/\r\n|\n|\r/u).map(line => `> ${line}`)]
    if (quote.annotation) lines.push('', `${t('messageList.export.annotation')}:`, ...sanitizeVisibleText(quote.annotation.note).split(/\r\n|\n|\r/u).map(line => `> ${line}`))
    const annotationId = quote.annotation?.id
    const associated = annotationId ? message.attachments?.filter(attachment => attachment.annotationIds?.includes(annotationId)) ?? [] : []
    if (associated.length) lines.push('', `${t('messageList.export.attachments')}:`, ...associated.map(attachment => `> - ${sanitizeInline(attachment.name)}`))
    return lines.join('\n')
  })
}
function collectToolActivityLines(message: ChatMessage, t: ConversationExportOptions['t']): string[] {
  const seen = new Set<string>()
  const calls = (message.toolCalls ?? []).filter((tool) => {
    const key = providerToolCallIdentityKey(tool.id, tool.providerToolCallRef)
    if (seen.has(key)) return false
    seen.add(key); return true
  }).map((tool) => sanitizeInline(describeToolCall(tool, t)))
  const provider = readMessageProviderActivities(message).map((activity) => sanitizeInline(`${describeProviderActivity(activity, t)}${activity.query ? `: ${activity.query}` : ''}`))
  return [...provider, ...calls]
}

function attachmentLines(message: ChatMessage, t: ConversationExportOptions['t']): string[] {
  const attachments = message.attachments ?? []
  if (attachments.length === 0) {
    return []
  }
  return attachments.map((attachment) => {
    const type = attachment.type === 'image' ? t('messageList.export.attachmentImage') : t('messageList.export.attachmentFile')
    return `${type}: ${sanitizeInline(attachment.name)}`
  })
}

function activityLines(message: ChatMessage, options: Required<ConversationExportOptions>): string[] {
  if (!options.includeToolActivity) return []
  return options.projectActivity(message, options.t).map((line) => line.startsWith('  - ')
    ? `  - ${sanitizeInline(line.slice(4))}` : sanitizeVisibleText(line)).filter(Boolean)
}

function buildMarkdownMessage(message: ChatMessage, options: Required<ConversationExportOptions>): {
  content: string
  toolActivityCount: number
  searchableLines: number[]
} {
  const role = getRoleLabel(message, options.t)
  const timestamp = formatTimestamp(message.timestamp)
  const lines = [`## ${role} · ${timestamp}`]
  const model = message.role === 'assistant' && getAssistantLabel(message) !== role ? getAssistantLabel(message) : ''
  if (model) {
    lines.push('', `${options.t('messageList.export.model')}: ${sanitizeInline(model)}`)
  }

  const textParts = [...options.projectText(message).map(sanitizeVisibleText).filter(Boolean), ...collectReferenceParts(message, options.t)]
  const textStart = lines.join('\n').split('\n').length + 2
  const searchableLines = message.role === 'user' || message.role === 'assistant'
    ? Array.from({ length: textParts.length ? textParts.join('\n').split('\n').length : 0 }, (_, index) => textStart + index) : []
  if (textParts.length > 0) {
    lines.push('', ...textParts)
  }

  const attachments = attachmentLines(message, options.t)
  if (attachments.length > 0) {
    lines.push('', `### ${options.t('messageList.export.attachments')}`)
    lines.push(...attachments.map((line) => `- ${line}`))
  }

  const toolLines = activityLines(message, options)
  if (toolLines.length > 0) {
    lines.push('', `### ${options.t('messageList.export.toolActivity')}`)
    lines.push(...toolLines.map((line) => line.startsWith('  - ') ? line : `- ${line}`))
  }

  return {
    content: lines.join('\n').trim(),
    toolActivityCount: toolLines.length,
    searchableLines,
  }
}

function buildPlainMessage(message: ChatMessage, options: Required<ConversationExportOptions>): {
  content: string
  toolActivityCount: number
} {
  const role = getRoleLabel(message, options.t)
  const timestamp = formatTimestamp(message.timestamp)
  const lines = [`[${role} · ${timestamp}]`]

  const textParts = [...options.projectText(message).map(sanitizeVisibleText).filter(Boolean), ...collectReferenceParts(message, options.t)]
  if (textParts.length > 0) {
    lines.push('', ...textParts)
  }

  const attachments = attachmentLines(message, options.t)
  if (attachments.length > 0) {
    lines.push('', `[${options.t('messageList.export.attachments')}]`)
    lines.push(...attachments.map((line) => `- ${line}`))
  }

  const toolLines = activityLines(message, options)
  if (toolLines.length > 0) {
    lines.push('', `[${options.t('messageList.export.toolActivity')}]`)
    lines.push(...toolLines.map((line) => `- ${line}`))
  }

  return {
    content: lines.join('\n').trim(),
    toolActivityCount: toolLines.length,
  }
}

function normalizeOptions(options: ConversationExportOptions): Required<ConversationExportOptions> {
  return {
    t: options.t,
    exportedAt: options.exportedAt ?? new Date(),
    includeToolActivity: options.includeToolActivity ?? true,
    sourceLabel: options.sourceLabel ?? 'HBS',
    projectActivity: options.projectActivity ?? collectToolActivityLines,
    projectText: options.projectText ?? collectTextParts,
  }
}

export function buildConversationExportMarkdown(
  messages: ChatMessage[],
  options: ConversationExportOptions,
): ConversationExportResult {
  const formatter = createConversationExportMarkdownFormatter(options)
  return formatter.build([formatter.formatPage(messages)])
}

type ConversationExportMarkdownPage = Pick<ConversationExportResult, 'content' | 'messageCount' | 'toolActivityCount'> & {
  readonly lineCount: number
  readonly searchableLines: readonly number[]
}

/** Projects Markdown history pages independently so only the exported text has to stay resident. */
export function createConversationExportMarkdownFormatter(options: ConversationExportOptions) {
  const normalized = normalizeOptions(options)
  return {
    formatPage(messages: readonly ChatMessage[]): ConversationExportMarkdownPage {
      const blocks = messages.map((message) => buildMarkdownMessage(message, normalized))
      let precedingLines = 0
      const searchableLines = blocks.flatMap((block) => {
        const lines = block.searchableLines.map((line) => precedingLines + line)
        precedingLines += block.content.split('\n').length + 1
        return lines
      })
      return {
        content: blocks.map((block) => block.content).join('\n\n'),
        messageCount: messages.length,
        toolActivityCount: blocks.reduce((sum, block) => sum + block.toolActivityCount, 0),
        lineCount: precedingLines,
        searchableLines,
      }
    },
    build(pages: readonly ConversationExportMarkdownPage[]): ConversationExportResult {
      const exportedAt = normalized.exportedAt.toISOString()
      const nonEmpty = pages.filter((page) => page.messageCount > 0)
      const messageCount = nonEmpty.reduce((sum, page) => sum + page.messageCount, 0)
      const header = [
        `# ${normalized.t('messageList.export.title')}`,
        '',
        `${normalized.t('messageList.export.generatedAt')}: ${exportedAt}`,
        `${normalized.t('messageList.export.source')}: ${sanitizeInline(normalized.sourceLabel)}`,
        `${normalized.t('messageList.export.messages')}: ${messageCount}`,
        `${normalized.t('messageList.export.includes')}: ${normalized.t('messageList.export.includesValue')}`,
        `${normalized.t('messageList.export.redaction')}: ${normalized.t('messageList.export.redactionValue')}`,
      ]
      let precedingLines = [...header, ''].join('\n\n').split('\n').length + 1
      const searchableLines = nonEmpty.flatMap((page) => {
        const lines = page.searchableLines.map((line) => precedingLines + line)
        precedingLines += page.lineCount
        return lines
      })
      return {
        content: [...header, '', ...nonEmpty.map((page) => page.content)].join('\n\n').trim() + '\n',
        messageCount,
        toolActivityCount: nonEmpty.reduce((sum, page) => sum + page.toolActivityCount, 0),
        exportedAt,
        searchableLines,
      }
    },
  }
}

export function buildConversationExportPlainText(
  messages: ChatMessage[],
  options: ConversationExportOptions,
): ConversationExportResult {
  const formatter = createConversationExportPlainTextFormatter(options)
  return formatter.build([formatter.formatPage(messages)])
}

type ConversationExportPlainTextPage = Pick<ConversationExportResult, 'content' | 'messageCount' | 'toolActivityCount'>

/** Projects history pages independently so only the exported text has to stay resident. */
export function createConversationExportPlainTextFormatter(options: ConversationExportOptions) {
  const normalized = normalizeOptions(options)
  return {
    formatPage(messages: readonly ChatMessage[]): ConversationExportPlainTextPage {
      const blocks = messages.map((message) => buildPlainMessage(message, normalized))
      return {
        content: blocks.map((block) => block.content).join('\n\n'),
        messageCount: messages.length,
        toolActivityCount: blocks.reduce((sum, block) => sum + block.toolActivityCount, 0),
      }
    },
    build(pages: readonly ConversationExportPlainTextPage[]): ConversationExportResult {
      const exportedAt = normalized.exportedAt.toISOString()
      const messageCount = pages.reduce((sum, page) => sum + page.messageCount, 0)
      const header = [
        normalized.t('messageList.export.title'),
        `${normalized.t('messageList.export.generatedAt')}: ${exportedAt}`,
        `${normalized.t('messageList.export.source')}: ${sanitizeInline(normalized.sourceLabel)}`,
        `${normalized.t('messageList.export.messages')}: ${messageCount}`,
        `${normalized.t('messageList.export.redaction')}: ${normalized.t('messageList.export.redactionValue')}`,
      ]
      const body = pages.filter((page) => page.messageCount > 0).map((page) => page.content)
      return {
        content: [...header, '', ...body].join('\n\n').trim() + '\n',
        messageCount,
        toolActivityCount: pages.reduce((sum, page) => sum + page.toolActivityCount, 0),
        exportedAt,
      }
    },
  }
}

export function getUtf8ByteLength(value: string): number {
  let length = 0
  for (const character of value) {
    const point = character.codePointAt(0)!
    length += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4
  }
  return length
}

export function shouldAutoWriteConversationExportFile(value: string): boolean {
  return getUtf8ByteLength(value) >= CONVERSATION_EXPORT_AUTO_FILE_THRESHOLD_BYTES
}

export function normalizeConversationExportFileText(
  value: string,
  options: { bom?: boolean; windowsLineEndings?: boolean } = {},
): string {
  const body = options.windowsLineEndings ? value.replace(/\r?\n/g, '\r\n') : value.replace(/\r\n?/g, '\n')
  return options.bom ? `\uFEFF${body}` : body
}

export function buildConversationExportBaseName(now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  return `hbs-conversation-${stamp}`
}
