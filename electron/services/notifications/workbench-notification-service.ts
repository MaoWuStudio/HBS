// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'
import {
  DEFAULT_WORKBENCH_NOTIFICATION_PREFERENCES,
  type WorkbenchNotificationKind,
  type WorkbenchNotificationPreferences,
  type WorkbenchNotificationPreferencesPatch,
  type WorkbenchNotificationPresentation,
} from '@shared/contracts/workbenchNotifications'
import type { WorkbenchAttentionEvent } from './workbench-notification-events'

export interface WorkbenchNotificationEventContext {
  readonly contactName?: string | undefined
  readonly topicHint?: string | undefined
  readonly detail?: string | undefined
}

interface NotificationPorts {
  readonly isWindowFocused?: (window: BrowserWindow) => boolean
  readonly isSessionInLiveVoiceCall?: (sessionId: string) => boolean
  readStored: () => unknown
  writeStored: (value: Record<string, unknown>) => void
  desktopSupported: () => boolean
  sessionTitle: (id: string) => string | null
  describeEvent?: (event: WorkbenchAttentionEvent) => WorkbenchNotificationEventContext | null | undefined
  desktop: (window: BrowserWindow, notification: WorkbenchNotificationPresentation, silent: boolean) => void
  sound: () => void
  now?: () => Date
}

const GENERIC_SESSION_TITLES = new Set(['', '新对话', 'New Chat', 'Untitled'])

export function compactNotificationPreview(raw: string | undefined, maxChars = 110): string {
  if (!raw) return ''
  const voiceBrief = /<voice_brief>([\s\S]*?)<\/voice_brief>/iu.exec(raw)
  const source = voiceBrief?.[1]?.trim() ? voiceBrief[1] : raw
  const separator = /^\|?[\s:-]+\|[\s|:-]*$/u
  let inTable = false
  const cleaned = source
    .replace(/<live_call_context>[\s\S]*?<\/live_call_context>/giu, '')
    .replace(/<voice_brief>|<\/voice_brief>/giu, '')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/u, '').trim())
    .map((line, index, lines) => {
      if (separator.test(line)) {
        inTable = true
        return ''
      }
      if (!line.includes('|')) inTable = false
      const row = inTable || line.startsWith('|') && line.endsWith('|') || separator.test(lines[index + 1] ?? '')
      return row ? line.replace(/`[^`]*`|\\\||\|+/gu, token => token.startsWith('|') ? ' ' : token) : line
    })
    .join(' ')
    .replace(/`([^`\n]+)`/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!cleaned) return ''
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(12, maxChars - 1)).trimEnd()}…`
}

export function formatWorkbenchNotificationCopy(input: {
  readonly kind: WorkbenchNotificationKind
  readonly baseTitle: string
  readonly contactName?: string | undefined
  readonly topicHint?: string | undefined
  readonly detail?: string | undefined
}): { title: string; body: string } {
  const trimmedTitle = input.baseTitle.trim()
  const contact = input.contactName?.trim()
  const topic = compactNotificationPreview(input.topicHint, 26)
  let title: string
  if (contact) {
    if (trimmedTitle && trimmedTitle !== contact && !GENERIC_SESSION_TITLES.has(trimmedTitle)) {
      title = `${contact} · ${trimmedTitle}`
    } else if (topic && topic !== contact) {
      title = `${contact} · ${topic}`
    } else {
      title = contact
    }
  } else if (!GENERIC_SESSION_TITLES.has(trimmedTitle)) {
    title = trimmedTitle
  } else if (topic) {
    title = compactNotificationPreview(input.topicHint, 32)
  } else {
    title = trimmedTitle || '新对话'
  }

  const cleanDetail = compactNotificationPreview(input.detail, 110)
  const fallbackBodies: Record<WorkbenchNotificationKind, string> = {
    completed: '这一轮已完成。',
    incomplete: '搜索未完成，已有内容已保留，可在会话中重试。',
    approval: 'AI 正在等待你的批准。',
    question: 'AI 有问题需要你回答。',
    failed: '这一轮因错误停下，请查看会话。',
    subagent_completed: '派出的子智能体任务已完成。',
  }
  let body: string
  switch (input.kind) {
    case 'completed':
      body = cleanDetail || fallbackBodies.completed
      break
    case 'incomplete':
      body = cleanDetail ? `部分完成（已有内容已保留）：${cleanDetail}` : fallbackBodies.incomplete
      break
    case 'approval':
      body = cleanDetail ? `等待批准：${cleanDetail}` : fallbackBodies.approval
      break
    case 'question':
      body = cleanDetail ? `待你确认：${cleanDetail}` : fallbackBodies.question
      break
    case 'subagent_completed':
      body = cleanDetail ? `子智能体已完成：${cleanDetail}` : fallbackBodies.subagent_completed
      break
    case 'failed':
      body = fallbackBodies.failed
      break
  }
  return { title, body }
}
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
const flags = ['approval', 'question', 'failed', 'subagentCompleted', 'system', 'sound'] as const
const time = (value: unknown): value is string => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
function storedRecord(value: unknown): Record<string, unknown> {
  if (value === undefined) return { schemaVersion: 1 }
  if (!record(value) || value.schemaVersion !== 1) throw new Error('通知配置版本无法读取，原配置已保留。')
  return value
}
function preferences(value: Record<string, unknown>): WorkbenchNotificationPreferences {
  const result = structuredClone(DEFAULT_WORKBENCH_NOTIFICATION_PREFERENCES)
  if (value.completed !== undefined) {
    if (!['always', 'unfocused', 'never'].includes(String(value.completed))) throw new Error('通知完成策略无法读取，原配置已保留。')
    result.completed = value.completed as WorkbenchNotificationPreferences['completed']
  }
  for (const key of flags) {
    if (value[key] === undefined) continue
    if (typeof value[key] !== 'boolean') throw new Error('通知配置格式无法读取，原配置已保留。')
    result[key] = value[key]
  }
  if (value.quietHours !== undefined) {
    if (!record(value.quietHours)) throw new Error('免打扰配置无法读取，原配置已保留。')
    const quiet = value.quietHours
    if (quiet.enabled !== undefined && typeof quiet.enabled !== 'boolean') throw new Error('免打扰开关无效。')
    if (quiet.start !== undefined && !time(quiet.start) || quiet.end !== undefined && !time(quiet.end)) throw new Error('免打扰时间无效。')
    result.quietHours = { enabled: typeof quiet.enabled === 'boolean' ? quiet.enabled : result.quietHours.enabled, start: typeof quiet.start === 'string' ? quiet.start : result.quietHours.start, end: typeof quiet.end === 'string' ? quiet.end : result.quietHours.end }
  }
  return result
}
function patchRecord(value: unknown): WorkbenchNotificationPreferencesPatch {
  if (!record(value) || Object.keys(value).some((key) => !['completed', ...flags, 'quietHours'].includes(key))) throw new Error('通知设置更新无效。')
  if (value.quietHours !== undefined && (!record(value.quietHours) || Object.keys(value.quietHours).some((key) => !['enabled', 'start', 'end'].includes(key)))) throw new Error('免打扰设置更新无效。')
  preferences(value)
  return value as WorkbenchNotificationPreferencesPatch
}

export function readWorkbenchNotificationPreferences(value: unknown): WorkbenchNotificationPreferences {
  return preferences(storedRecord(value))
}

/** Prepare only; the config owner can combine this with other same-file patches before one commit. */
export function prepareWorkbenchNotificationPreferences(currentValue: unknown, raw: unknown): Record<string, unknown> {
  const patch = patchRecord(raw), current = storedRecord(currentValue)
  const next = { ...current, ...patch, ...(patch.quietHours ? { quietHours: { ...(record(current.quietHours) ? current.quietHours : {}), ...patch.quietHours } } : {}) }
  preferences(next)
  return next
}

export function inQuietHours(quiet: WorkbenchNotificationPreferences['quietHours'], now: Date) {
  const at = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
  return quiet.enabled && (quiet.start <= quiet.end ? at >= quiet.start && at < quiet.end : at >= quiet.start || at < quiet.end)
}

export class WorkbenchNotificationService {
  private readonly seen = new Map<string, Set<string>>()
  private readonly terminal = new Map<string, { id: string; kind: 'completed' | 'incomplete' | 'failed' }>()
  constructor(private readonly ports: NotificationPorts) {}
  read() { return { preferences: readWorkbenchNotificationPreferences(this.ports.readStored()), desktopSupported: this.ports.desktopSupported() } }
  update(raw: unknown) {
    const next = prepareWorkbenchNotificationPreferences(this.ports.readStored(), raw)
    this.ports.writeStored(next)
    return this.read()
  }
  observe(event: WorkbenchAttentionEvent): void {
    const key = `${event.kind}:${event.id}`
    const seenScope = event.kind === 'subagent_completed' ? `subagents:${event.sessionId}` : event.sessionId
    const terminal = this.terminal.get(event.sessionId)
    if (terminal?.id === event.id && (terminal.kind === event.kind || terminal.kind === 'failed' || terminal.kind === 'incomplete') || this.seen.get(seenScope)?.has(key)) return
    if (event.kind === 'completed' || event.kind === 'failed' || event.kind === 'incomplete') { this.seen.delete(event.sessionId); this.terminal.set(event.sessionId, { id: event.id, kind: event.kind }) }
    else { const events = this.seen.get(seenScope) ?? new Set<string>(); events.add(key); this.seen.set(seenScope, events) }
    if ((event.kind === 'completed' || event.kind === 'subagent_completed') && this.ports.isSessionInLiveVoiceCall?.(event.sessionId)) return
    const settings = this.read().preferences
    const focused = () => this.ports.isWindowFocused?.(event.window) ?? event.window.isFocused()
    if (event.kind === 'completed') {
      if (settings.completed === 'never' || settings.completed === 'unfocused' && focused()) return
    } else if (event.kind === 'subagent_completed') {
      if (!settings.subagentCompleted || settings.completed !== 'always' && focused()) return
    } else if (event.kind === 'incomplete') { if (!settings.failed) return }
    else if (!settings[event.kind]) return
    const now = this.ports.now?.() ?? new Date()
    if (inQuietHours(settings.quietHours, now)) return
    const baseTitle = this.ports.sessionTitle(event.sessionId)
    if (baseTitle === null) return
    let context: WorkbenchNotificationEventContext | null | undefined
    try {
      context = this.ports.describeEvent?.(event)
    } catch {
      context = undefined
    }
    const { title, body } = formatWorkbenchNotificationCopy({
      kind: event.kind,
      baseTitle,
      contactName: context?.contactName,
      topicHint: context?.topicHint,
      detail: context?.detail ?? event.detail,
    })
    const notification = { id: event.id, sessionId: event.sessionId, kind: event.kind, title, body }
    try {
      if (settings.system && this.ports.desktopSupported()) this.ports.desktop(event.window, notification, !settings.sound)
      else if (settings.sound) this.ports.sound()
    } catch (error) {
      console.error('Failed to present workbench notification:', error)
    }
  }
}
