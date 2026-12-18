// SPDX-License-Identifier: MPL-2.0
import { TODO_WRITE_TOOL_NAME } from './runtimeTodoContracts'

/**
 * Dispatch-only inbound aliases. Older sessions and persisted transcripts still
 * carry these names, so Host dispatch and history rendering must keep accepting
 * them. They must never reach a Provider tool surface, a prompt, or new UI text.
 */
export const LEGACY_UPDATE_RUNTIME_TODOS_TOOL_NAME = 'update_runtime_todos' as const
export const LEGACY_UPDATE_PLAN_TOOL_NAME = 'update_plan' as const
export const RUNTIME_TODO_METADATA_KEY = 'runtimeTodoList' as const
export const RUNTIME_TODO_SCHEMA_VERSION = 1

export type RuntimeTodoStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'blocked' | 'skipped'

export interface RuntimeTodoEvidenceRef {
  kind: string
  id?: string
  label?: string
  path?: string
  status?: string
  at?: string
}

export interface RuntimeTodoItem {
  id: string
  title: string
  activeForm?: string
  status: RuntimeTodoStatus
  createdAt: string
  updatedAt: string
  notes?: string
  source?: string
  planStepId?: string
  workflowRunId?: string
  completedAt?: string
  evidenceRefs?: RuntimeTodoEvidenceRef[]
  lastToolName?: string
  lastToolStatus?: string
}

export interface RuntimeTodoList {
  schemaVersion: 1
  listId: string
  sessionId?: string
  title?: string
  source?: string
  createdAt: string
  updatedAt: string
  activeItemId?: string
  items: RuntimeTodoItem[]
}

export interface RuntimeTodoUpdateItem {
  id?: unknown
  title?: unknown
  content?: unknown
  activeForm?: unknown
  todo?: unknown
  step?: unknown
  status?: unknown
  notes?: unknown
  source?: unknown
  planStepId?: unknown
  workflowRunId?: unknown
  evidenceRefs?: unknown
}

export interface RuntimeTodoUpdateInput {
  steps?: unknown
  items?: unknown
  todos?: unknown
  explanation?: unknown
  title?: unknown
  activeItemId?: unknown
  merge?: unknown
  source?: unknown
}

export function isRuntimeTodoUpdateToolName(toolName: unknown): boolean {
  return typeof toolName === 'string'
    && (toolName === TODO_WRITE_TOOL_NAME
      || toolName === LEGACY_UPDATE_PLAN_TOOL_NAME
      || toolName === LEGACY_UPDATE_RUNTIME_TODOS_TOOL_NAME)
}

export function normalizeRuntimeTodoUpdateToolName(toolName: string): string {
  return isRuntimeTodoUpdateToolName(toolName)
    ? TODO_WRITE_TOOL_NAME
    : toolName
}

export function normalizeRuntimeTodoUpdateToolInput(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): RuntimeTodoUpdateInput {
  if (toolName === LEGACY_UPDATE_PLAN_TOOL_NAME) {
    return {
      steps: Array.isArray(args.steps) ? args.steps : [],
      explanation: args.explanation,
    }
  }
  return {
    todos: Array.isArray(args.todos) ? args.todos : undefined,
    items: Array.isArray(args.items) ? args.items : undefined,
    explanation: args.explanation,
    title: args.title,
    activeItemId: args.activeItemId,
    merge: args.merge,
  }
}

export interface RuntimeTodoSummary {
  total: number
  completed: number
  pending: number
  running: number
  failed: number
  blocked: number
  skipped: number
  state: 'done' | 'running' | 'error' | 'blocked' | 'pending'
  activeTitle?: string
}

export type RuntimeTodoProgressRole = 'completed' | 'active' | 'next' | 'attention' | 'more'

export interface RuntimeTodoProgressRow {
  id: string
  title: string
  status: RuntimeTodoStatus
  role: RuntimeTodoProgressRole
  label: string
}

export interface RuntimeTodoProgressModel {
  headline: string
  rows: RuntimeTodoProgressRow[]
  hiddenCount: number
}

const RUNTIME_TODO_STATUSES = new Set<RuntimeTodoStatus>([
  'pending',
  'in_progress',
  'completed',
  'failed',
  'blocked',
  'skipped',
])

function isZhLocale(locale: string | undefined) {
  return Boolean(locale && /^zh\b/i.test(locale))
}

function remainingCount(summary: RuntimeTodoSummary) {
  return summary.pending + summary.running + summary.blocked
}

function formatRuntimeTodoLegacyLine(summary: RuntimeTodoSummary) {
  const stateSuffix = summary.failed > 0
    ? ` | ${summary.failed} failed`
    : summary.blocked > 0
      ? ` | ${summary.blocked} blocked`
      : ''
  const activeSuffix = summary.activeTitle ? ` | Now ${summary.activeTitle}` : ''
  return `Todo ${summary.completed}/${summary.total}${stateSuffix}${activeSuffix}`
}

function formatRuntimeTodoLocalizedHeadline(summary: RuntimeTodoSummary, locale: string | undefined) {
  const left = remainingCount(summary)
  if (isZhLocale(locale)) {
    if (summary.failed > 0) {
      return `\u5f85\u529e ${summary.completed}/${summary.total} \u00b7 ${summary.failed} \u9879\u5931\u8d25`
    }
    if (summary.blocked > 0) {
      return `\u5f85\u529e ${summary.completed}/${summary.total} \u00b7 ${summary.blocked} \u9879\u53d7\u963b`
    }
    if (summary.state === 'done') {
      return `\u5df2\u5b8c\u6210 ${summary.completed}/${summary.total} \u9879`
    }
    if (summary.activeTitle) {
      const prefix = summary.running > 0 ? '\u6b63\u5728' : '\u4e0b\u4e00\u6b65'
      return `${prefix}\uff1a${summary.activeTitle} \u00b7 \u5df2\u5b8c\u6210 ${summary.completed}/${summary.total} \u00b7 \u5269\u4f59 ${left}`
    }
    return `\u5f85\u529e ${summary.completed}/${summary.total} \u00b7 \u5269\u4f59 ${left}`
  }

  if (summary.failed > 0) {
    return `Todo ${summary.completed}/${summary.total} · ${summary.failed} failed`
  }
  if (summary.blocked > 0) {
    return `Todo ${summary.completed}/${summary.total} · ${summary.blocked} blocked`
  }
  if (summary.state === 'done') {
    return `Done ${summary.completed}/${summary.total}`
  }
  if (summary.activeTitle) {
    const prefix = summary.running > 0 ? 'Now' : 'Next'
    return `${prefix}: ${summary.activeTitle} · Done ${summary.completed}/${summary.total} · ${left} left`
  }
  return `Todo ${summary.completed}/${summary.total} · ${left} left`
}

function runtimeTodoProgressLabel(role: RuntimeTodoProgressRole, status: RuntimeTodoStatus, locale: string | undefined) {
  if (isZhLocale(locale)) {
    if (role === 'completed') return '\u5b8c\u6210'
    if (role === 'active') return status === 'pending' ? '\u4e0b\u4e00\u6b65' : '\u6b63\u5728'
    if (role === 'next') return '\u4e0b\u4e00\u6b65'
    if (role === 'attention') return status === 'blocked' ? '\u53d7\u963b' : '\u5931\u8d25'
    return '\u66f4\u591a'
  }

  if (role === 'completed') return 'Done'
  if (role === 'active') return status === 'pending' ? 'Next' : 'Now'
  if (role === 'next') return 'Next'
  if (role === 'attention') return status === 'blocked' ? 'Blocked' : 'Failed'
  return 'More'
}

function nowIso() {
  return new Date().toISOString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeIsoString(value: unknown, fallback: string) {
  const text = readString(value)
  if (!text) {
    return fallback
  }
  const timestamp = Date.parse(text)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : fallback
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function createTodoId(title: string, index: number) {
  return `todo_${hashText(`${index}:${title}`)}`
}

function activeTodoTitle(item: RuntimeTodoItem) {
  return item.activeForm ?? item.title
}

function canActivateRuntimeTodo(item: RuntimeTodoItem) {
  return item.status === 'pending'
    || item.status === 'in_progress'
    || item.status === 'blocked'
    || item.status === 'failed'
}

function normalizeRuntimeTodoStatus(value: unknown, fallback: RuntimeTodoStatus = 'pending'): RuntimeTodoStatus {
  return typeof value === 'string' && RUNTIME_TODO_STATUSES.has(value as RuntimeTodoStatus)
    ? value as RuntimeTodoStatus
    : fallback
}

function normalizeEvidencePath(value: unknown): string | undefined {
  const text = readString(value)
  if (!text) {
    return undefined
  }
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)
    || text.startsWith('/')
    || text.startsWith('//')
    || text.startsWith('\\\\')
    || text.startsWith('./')
    || text.startsWith('.\\')
    || text.startsWith('../')
    || text.startsWith('..\\')
  ) {
    return undefined
  }
  const normalized = text.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (
    normalized.includes(':')
    || normalized.startsWith('.hongbaoshu/')
    || normalized === '.hongbaoshu'
    || normalized.includes('runtime-command-log')
    || normalized.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    return undefined
  }
  return normalized
}

function normalizeEvidenceRef(value: unknown, fallbackAt: string): RuntimeTodoEvidenceRef | null {
  if (!isRecord(value)) {
    return null
  }
  const kind = readString(value.kind) ?? 'tool'
  const path = normalizeEvidencePath(value.path)
  const ref: RuntimeTodoEvidenceRef = {
    kind,
    ...(readString(value.id) ? { id: readString(value.id) } : {}),
    ...(readString(value.label) ? { label: readString(value.label) } : {}),
    ...(path ? { path } : {}),
    ...(readString(value.status) ? { status: readString(value.status) } : {}),
    at: normalizeIsoString(value.at, fallbackAt),
  }
  return ref
}

function normalizeEvidenceRefs(value: unknown, fallbackAt: string) {
  if (!Array.isArray(value)) {
    return undefined
  }
  const refs = value
    .map((item) => normalizeEvidenceRef(item, fallbackAt))
    .filter((item): item is RuntimeTodoEvidenceRef => Boolean(item))
  return refs.length ? refs.slice(-12) : undefined
}

function evidenceKey(ref: RuntimeTodoEvidenceRef) {
  return [
    ref.kind,
    ref.id ?? '',
    ref.label ?? '',
    ref.path ?? '',
    ref.status ?? '',
  ].join(':')
}

function mergeEvidenceRefs(
  current: RuntimeTodoEvidenceRef[] | undefined,
  incoming: RuntimeTodoEvidenceRef[] | undefined,
) {
  if (!current?.length && !incoming?.length) {
    return undefined
  }
  const refs: RuntimeTodoEvidenceRef[] = []
  const seen = new Set<string>()
  for (const ref of [...(current ?? []), ...(incoming ?? [])]) {
    const key = evidenceKey(ref)
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    refs.push(ref)
  }
  return refs.slice(-12)
}

function normalizeRuntimeTodoItem(
  value: unknown,
  options: {
    index: number
    now: string
    existing?: RuntimeTodoItem
    source?: string
    touchUpdatedAt?: boolean
  },
): RuntimeTodoItem | null {
  if (!isRecord(value)) {
    return null
  }
  const title = readString(value.title)
    ?? readString(value.content)
    ?? readString(value.todo)
    ?? readString(value.step)
    ?? options.existing?.title
  if (!title) {
    return null
  }
  const id = readString(value.id) ?? options.existing?.id ?? createTodoId(title, options.index)
  const status = normalizeRuntimeTodoStatus(value.status, options.existing?.status ?? 'pending')
  const createdAt = normalizeIsoString(value.createdAt, options.existing?.createdAt ?? options.now)
  const updatedAt = options.touchUpdatedAt
    ? options.now
    : normalizeIsoString(value.updatedAt, options.existing?.updatedAt ?? options.now)
  const incomingEvidence = normalizeEvidenceRefs(value.evidenceRefs, options.now)
  const completedAt = status === 'completed'
    ? normalizeIsoString(value.completedAt, options.existing?.completedAt ?? options.now)
    : undefined
  return {
    id,
    title,
    ...(readString(value.activeForm) ? { activeForm: readString(value.activeForm) } : options.existing?.activeForm ? { activeForm: options.existing.activeForm } : {}),
    status,
    createdAt,
    updatedAt,
    ...(readString(value.notes) ? { notes: readString(value.notes) } : options.existing?.notes ? { notes: options.existing.notes } : {}),
    ...(readString(value.source) ? { source: readString(value.source) } : options.existing?.source ? { source: options.existing.source } : options.source ? { source: options.source } : {}),
    ...(readString(value.planStepId) ? { planStepId: readString(value.planStepId) } : options.existing?.planStepId ? { planStepId: options.existing.planStepId } : {}),
    ...(readString(value.workflowRunId) ? { workflowRunId: readString(value.workflowRunId) } : options.existing?.workflowRunId ? { workflowRunId: options.existing.workflowRunId } : {}),
    ...(completedAt ? { completedAt } : {}),
    ...(mergeEvidenceRefs(options.existing?.evidenceRefs, incomingEvidence)?.length
      ? { evidenceRefs: mergeEvidenceRefs(options.existing?.evidenceRefs, incomingEvidence) }
      : {}),
    ...(options.existing?.lastToolName ? { lastToolName: options.existing.lastToolName } : {}),
    ...(options.existing?.lastToolStatus ? { lastToolStatus: options.existing.lastToolStatus } : {}),
  }
}

function enforceSingleActiveRuntimeTodo(
  items: RuntimeTodoItem[],
  requestedActiveItemId?: string,
): { items: RuntimeTodoItem[]; activeItemId?: string } {
  const requested = requestedActiveItemId
    ? items.find((item) => item.id === requestedActiveItemId)
    : undefined
  const requestedOpen = requested && canActivateRuntimeTodo(requested) ? requested : undefined
  const canonicalActive = requested?.status === 'in_progress'
    ? requested
    : items.find((item) => item.status === 'in_progress')
      ?? requestedOpen
      ?? items.find((item) => item.status === 'pending')

  const nextItems = items.map((item) => {
    if (item.status !== 'in_progress' || item.id === canonicalActive?.id) {
      return item
    }
    return {
      ...item,
      status: 'pending' as RuntimeTodoStatus,
    }
  })

  return {
    items: nextItems,
    ...(canonicalActive ? { activeItemId: canonicalActive.id } : {}),
  }
}

export function normalizeRuntimeTodoList(
  value: unknown,
  options: { sessionId?: string; now?: string } = {},
): RuntimeTodoList | null {
  if (!isRecord(value)) {
    return null
  }
  const now = options.now ?? nowIso()
  const rawItems = Array.isArray(value.items)
    ? value.items
    : Array.isArray(value.todos)
      ? value.todos
      : []
  const items = rawItems
    .map((item, index) => normalizeRuntimeTodoItem(item, { index, now }))
    .filter((item): item is RuntimeTodoItem => Boolean(item))
  const listId = readString(value.listId) ?? `runtime_todos_${hashText(options.sessionId ?? now)}`
  const active = enforceSingleActiveRuntimeTodo(items, readString(value.activeItemId))
  return {
    schemaVersion: RUNTIME_TODO_SCHEMA_VERSION,
    listId,
    ...(readString(value.sessionId) ? { sessionId: readString(value.sessionId) } : options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(readString(value.title) ? { title: readString(value.title) } : {}),
    ...(readString(value.source) ? { source: readString(value.source) } : {}),
    createdAt: normalizeIsoString(value.createdAt, now),
    updatedAt: normalizeIsoString(value.updatedAt, now),
    ...(active.activeItemId ? { activeItemId: active.activeItemId } : {}),
    items: active.items,
  }
}

export function deriveRuntimeTodoListFromSessionMetadata(metadata: unknown): RuntimeTodoList | null {
  if (!isRecord(metadata)) {
    return null
  }
  return normalizeRuntimeTodoList(metadata[RUNTIME_TODO_METADATA_KEY])
}

export function applyRuntimeTodoUpdate(
  current: RuntimeTodoList | null,
  update: RuntimeTodoUpdateInput,
  options: { sessionId?: string; now?: string } = {},
): RuntimeTodoList {
  const now = options.now ?? nowIso()
  const source = readString(update.source)
  const rawItems = Array.isArray(update.steps)
    ? update.steps
    : Array.isArray(update.todos)
      ? update.todos
      : Array.isArray(update.items)
        ? update.items
        : []
  const currentItems = current?.items ?? []
  const existingById = new Map(currentItems.map((item) => [item.id, item]))
  const existingByTitle = new Map(currentItems.map((item) => [item.title.toLowerCase(), item]))
  const normalizedIncoming = rawItems
    .map((item, index) => {
      const record = isRecord(item) ? item : {}
      const id = readString(record.id)
      const title = readString(record.title) ?? readString(record.content) ?? readString(record.todo) ?? readString(record.step)
      const existing = (id ? existingById.get(id) : undefined)
        ?? (title ? existingByTitle.get(title.toLowerCase()) : undefined)
      const normalized = normalizeRuntimeTodoItem(item, {
        index,
        now,
        existing,
        source,
        touchUpdatedAt: true,
      })
      if (!normalized) {
        throw new TypeError(`Todo item ${index + 1} requires non-empty content.`)
      }
      return normalized
    })

  let items = normalizedIncoming
  if (update.merge === true && current) {
    const nextById = new Map(current.items.map((item) => [item.id, item]))
    for (const item of normalizedIncoming) {
      nextById.set(item.id, item)
    }
    items = [...nextById.values()]
  }

  const active = enforceSingleActiveRuntimeTodo(items, readString(update.activeItemId))

  return {
    schemaVersion: RUNTIME_TODO_SCHEMA_VERSION,
    listId: current?.listId ?? `runtime_todos_${hashText(options.sessionId ?? now)}`,
    ...(options.sessionId ? { sessionId: options.sessionId } : current?.sessionId ? { sessionId: current.sessionId } : {}),
    ...(readString(update.title) ? { title: readString(update.title) } : readString(update.explanation) ? { title: readString(update.explanation) } : current?.title ? { title: current.title } : {}),
    ...(source ? { source } : current?.source ? { source: current.source } : {}),
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
    ...(active.activeItemId ? { activeItemId: active.activeItemId } : {}),
    items: active.items,
  }
}

export function summarizeRuntimeTodoList(list: RuntimeTodoList | null): RuntimeTodoSummary | null {
  if (!list || list.items.length === 0) {
    return null
  }
  const completed = list.items.filter((item) => item.status === 'completed').length
  const skipped = list.items.filter((item) => item.status === 'skipped').length
  const failed = list.items.filter((item) => item.status === 'failed').length
  const blocked = list.items.filter((item) => item.status === 'blocked').length
  const running = list.items.filter((item) => item.status === 'in_progress').length
  const pending = list.items.filter((item) => item.status === 'pending').length
  const activeItem = (list.activeItemId ? list.items.find((item) => item.id === list.activeItemId) : undefined)
    ?? list.items.find((item) => item.status === 'in_progress')
    ?? list.items.find((item) => item.status === 'pending')
  const state = failed > 0
    ? 'error'
    : blocked > 0
      ? 'blocked'
      : running > 0
        ? 'running'
        : completed + skipped >= list.items.length
          ? 'done'
          : 'pending'
  return {
    total: list.items.length,
    completed,
    pending,
    running,
    failed,
    blocked,
    skipped,
    state,
    ...(activeItem ? { activeTitle: activeTodoTitle(activeItem) } : {}),
  }
}

export function formatRuntimeTodoShortLine(
  list: RuntimeTodoList | null,
  options: { locale?: string } = {},
) {
  const summary = summarizeRuntimeTodoList(list)
  if (!summary) {
    return null
  }
  if (!options.locale) {
    return formatRuntimeTodoLegacyLine(summary)
  }
  return formatRuntimeTodoLocalizedHeadline(summary, options.locale)
}

export function buildRuntimeTodoProgressModel(
  list: RuntimeTodoList | null,
  options: { locale?: string; limit?: number } = {},
): RuntimeTodoProgressModel | null {
  const summary = summarizeRuntimeTodoList(list)
  if (!list || !summary) {
    return null
  }

  const limit = Math.max(1, Math.min(6, options.limit ?? 4))
  const activeItem = (list.activeItemId ? list.items.find((item) => item.id === list.activeItemId) : undefined)
    ?? list.items.find((item) => item.status === 'in_progress')
    ?? list.items.find((item) => item.status === 'pending')
  const attentionItems = list.items.filter((item) => item.status === 'failed' || item.status === 'blocked')
  const completedItems = list.items.filter((item) => item.status === 'completed')
  const nextItems = list.items.filter((item) => item.status === 'pending' && item.id !== activeItem?.id)
  const candidates: RuntimeTodoItem[] = []

  for (const item of attentionItems.slice(0, 1)) {
    candidates.push(item)
  }
  const recentCompleted = completedItems[completedItems.length - 1]
  if (recentCompleted) {
    candidates.push(recentCompleted)
  }
  if (activeItem) {
    candidates.push(activeItem)
  }
  for (const item of nextItems) {
    candidates.push(item)
  }

  const seen = new Set<string>()
  const rows: RuntimeTodoProgressRow[] = []
  for (const item of candidates) {
    if (seen.has(item.id) || rows.length >= limit) {
      continue
    }
    seen.add(item.id)
    const role: RuntimeTodoProgressRole = item.status === 'completed'
      ? 'completed'
      : item.status === 'failed' || item.status === 'blocked'
        ? 'attention'
        : item.id === activeItem?.id
          ? 'active'
          : 'next'
    rows.push({
      id: item.id,
      title: item.id === activeItem?.id ? activeTodoTitle(item) : item.title,
      status: item.status,
      role,
      label: runtimeTodoProgressLabel(role, item.status, options.locale),
    })
  }

  const hiddenCount = Math.max(0, list.items.length - seen.size)
  if (hiddenCount > 0 && rows.length < limit) {
    rows.push({
      id: `${list.listId}:more`,
      title: isZhLocale(options.locale)
        ? `\u8fd8\u6709 ${hiddenCount} \u9879\u672a\u5c55\u5f00`
        : `${hiddenCount} more not shown`,
      status: 'pending',
      role: 'more',
      label: runtimeTodoProgressLabel('more', 'pending', options.locale),
    })
  }

  return {
    headline: formatRuntimeTodoShortLine(list, options) ?? formatRuntimeTodoLegacyLine(summary),
    rows,
    hiddenCount,
  }
}

export function buildRuntimeTodoSnapshotModel(
  list: RuntimeTodoList | null,
  options: { locale?: string } = {},
): RuntimeTodoProgressModel | null {
  if (!list || list.items.length === 0) {
    return null
  }
  const summary = summarizeRuntimeTodoList(list)
  if (!summary) {
    return null
  }
  const activeItem = (list.activeItemId ? list.items.find((item) => item.id === list.activeItemId) : undefined)
    ?? list.items.find((item) => item.status === 'in_progress')
    ?? list.items.find((item) => item.status === 'pending')

  return {
    headline: formatRuntimeTodoShortLine(list, options) ?? formatRuntimeTodoLegacyLine(summary),
    rows: list.items.map((item) => {
      const role: RuntimeTodoProgressRole = item.status === 'completed'
        ? 'completed'
        : item.status === 'failed' || item.status === 'blocked'
          ? 'attention'
          : item.id === activeItem?.id
            ? 'active'
            : item.status === 'skipped'
              ? 'more'
              : 'next'
      return {
        id: item.id,
        title: item.id === activeItem?.id ? activeTodoTitle(item) : item.title,
        status: item.status,
        role,
        label: runtimeTodoProgressLabel(role, item.status, options.locale),
      }
    }),
    hiddenCount: 0,
  }
}
