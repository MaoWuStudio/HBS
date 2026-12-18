// SPDX-License-Identifier: MPL-2.0
export type RuntimeTaskCenterSource = 'legacy_runtime_command' | 'provider_neutral_command'

export type RuntimeTaskCenterStatus =
  | 'running'
  | 'backgrounded'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'timed_out'
  | 'orphaned_unconfirmed'

export type RuntimeTaskCenterAuthority = 'live' | 'durable_or_live' | 'recovered'
export type RuntimeTaskCenterSection = 'active' | 'attention' | 'finished'

export interface LegacyRuntimeCommandTaskInput {
  taskId: string
  command?: string
  status: Exclude<RuntimeTaskCenterStatus, 'timed_out'>
  startedAt: string
  completedAt?: string
  durationMs: number
  backgrounded: boolean
  exitCode?: number | null
  reasonCode?: string
  message?: string
}

export interface ProviderNeutralCommandTaskInput {
  taskId: string
  status: Exclude<RuntimeTaskCenterStatus, 'blocked'>
  description?: string
  createdAt?: string
  updatedAt?: string
  exitCode?: number | null
  reasonCode?: string
  message?: string
  historicalResult?: import('@shared/runtime/runtimeCommandTask').ProviderNeutralCommandTaskHistoricalResult
  historyError?: import('@shared/runtime/runtimeCommandTask').ProviderNeutralCommandTaskLifecycleSnapshot['historyError']
}

export interface RuntimeTaskCenterTask {
  key: string
  source: RuntimeTaskCenterSource
  taskId: string
  status: RuntimeTaskCenterStatus
  authority: RuntimeTaskCenterAuthority
  section: RuntimeTaskCenterSection
  displayLabel: string
  createdAt?: string
  updatedAt?: string
  durationMs?: number
  exitCode?: number | null
  reasonCode?: string
  message?: string
  canMoveToBackground: boolean
  canCancel: boolean
  canReadOutput: boolean
  historicalResult?: ProviderNeutralCommandTaskInput['historicalResult']
  historyError?: ProviderNeutralCommandTaskInput['historyError']
  canRemoveHistory?: boolean
}

export interface RuntimeTaskCenterProjectionInput {
  legacyTasks?: readonly LegacyRuntimeCommandTaskInput[]
  providerNeutralTasks?: readonly ProviderNeutralCommandTaskInput[]
}

const SECTION_ORDER: Record<RuntimeTaskCenterSection, number> = {
  active: 0,
  attention: 1,
  finished: 2,
}

const AUTHORITY_ORDER: Record<RuntimeTaskCenterAuthority, number> = {
  live: 0,
  durable_or_live: 1,
  recovered: 2,
}

function normalizeStatus(
  status: LegacyRuntimeCommandTaskInput['status'],
  reasonCode?: string,
): RuntimeTaskCenterStatus {
  const normalizedReason = reasonCode?.trim().toLowerCase() ?? ''
  if (status === 'failed' && normalizedReason.includes('timeout')) {
    return 'timed_out'
  }
  return status
}

function taskSection(status: RuntimeTaskCenterStatus): RuntimeTaskCenterSection {
  if (status === 'running' || status === 'backgrounded') {
    return 'active'
  }
  if (status === 'blocked' || status === 'orphaned_unconfirmed') {
    return 'attention'
  }
  return 'finished'
}

function taskAuthority(
  source: RuntimeTaskCenterSource,
  status: RuntimeTaskCenterStatus,
): RuntimeTaskCenterAuthority {
  if (status === 'orphaned_unconfirmed') {
    return 'recovered'
  }
  if (
    source === 'legacy_runtime_command'
    && (status === 'running' || status === 'backgrounded' || status === 'blocked')
  ) {
    return 'live'
  }
  if (
    source === 'provider_neutral_command'
    && (status === 'running' || status === 'backgrounded')
  ) {
    return 'live'
  }
  return 'durable_or_live'
}

function safeProviderDescriptionLabel(description?: string) {
  const normalized = description
    ?.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() ?? ''
  if (!normalized) {
    return 'Command'
  }
  return [...normalized].slice(0, 200).join('')
}

function safeLegacyCommandLabel(command?: string) {
  const normalized = command?.replace(/\s+/g, ' ').trim() ?? ''
  if (!normalized) {
    return 'Command'
  }
  const firstToken = normalized.match(/^(?:"([^"]+)"|'([^']+)'|([^\s]+))/)?.slice(1).find(Boolean) ?? ''
  const basename = firstToken.split(/[\\/]/).filter(Boolean).pop() ?? ''
  if (!/^[\p{L}\p{N}_.@+-]{1,64}$/u.test(basename) || basename.includes('=')) {
    return 'Command'
  }
  const withoutExtension = basename.replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
  return `${withoutExtension || 'Command'} command`
}

function legacyProjection(task: LegacyRuntimeCommandTaskInput): RuntimeTaskCenterTask {
  const status = normalizeStatus(task.status, task.reasonCode)
  const source: RuntimeTaskCenterSource = 'legacy_runtime_command'
  return {
    key: `${source}:${task.taskId}`,
    source,
    taskId: task.taskId,
    status,
    authority: taskAuthority(source, status),
    section: taskSection(status),
    displayLabel: safeLegacyCommandLabel(task.command),
    createdAt: task.startedAt,
    updatedAt: task.completedAt ?? task.startedAt,
    durationMs: Math.max(0, Number.isFinite(task.durationMs) ? task.durationMs : 0),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.reasonCode ? { reasonCode: task.reasonCode } : {}),
    ...(task.message ? { message: task.message } : {}),
    canMoveToBackground: status === 'running' && !task.backgrounded,
    canCancel: status === 'running' || status === 'backgrounded' || status === 'blocked',
    canReadOutput: true,
  }
}

function providerNeutralProjection(
  task: ProviderNeutralCommandTaskInput,
): RuntimeTaskCenterTask {
  const source: RuntimeTaskCenterSource = 'provider_neutral_command'
  return {
    key: `${source}:${task.taskId}`,
    source,
    taskId: task.taskId,
    status: task.status,
    authority: taskAuthority(source, task.status),
    section: taskSection(task.status),
    displayLabel: safeProviderDescriptionLabel(task.status === 'orphaned_unconfirmed' ? task.historicalResult?.description ?? task.description : task.description),
    ...(task.createdAt ? { createdAt: task.createdAt } : {}),
    ...(task.updatedAt ? { updatedAt: task.updatedAt } : {}),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.reasonCode ? { reasonCode: task.reasonCode } : {}),
    ...(task.message ? { message: task.message } : {}),
    canMoveToBackground: task.status === 'running',
    canCancel: task.status === 'running' || task.status === 'backgrounded',
    canReadOutput: true,
    ...(task.status === 'orphaned_unconfirmed' && task.historicalResult ? { historicalResult: task.historicalResult } : {}),
    ...(task.historyError ? { historyError: task.historyError } : {}),
    canRemoveHistory: task.status !== 'running' && task.status !== 'backgrounded',
  }
}

function readTimestamp(value?: string) {
  const parsed = value ? Date.parse(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : 0
}

function shouldReplaceProjection(
  current: RuntimeTaskCenterTask,
  candidate: RuntimeTaskCenterTask,
) {
  const authorityDiff = AUTHORITY_ORDER[candidate.authority] - AUTHORITY_ORDER[current.authority]
  if (authorityDiff !== 0) {
    return authorityDiff < 0
  }
  return readTimestamp(candidate.updatedAt ?? candidate.createdAt)
    > readTimestamp(current.updatedAt ?? current.createdAt)
}

export function buildRuntimeTaskCenterProjection(
  input: RuntimeTaskCenterProjectionInput,
): readonly RuntimeTaskCenterTask[] {
  const tasks = new Map<string, RuntimeTaskCenterTask>()
  const add = (candidate: RuntimeTaskCenterTask) => {
    const current = tasks.get(candidate.key)
    if (!current || shouldReplaceProjection(current, candidate)) {
      tasks.set(candidate.key, candidate)
    }
  }

  for (const task of input.legacyTasks ?? []) {
    add(legacyProjection(task))
  }
  for (const task of input.providerNeutralTasks ?? []) {
    add(providerNeutralProjection(task))
  }

  return [...tasks.values()].sort((left, right) => (
    SECTION_ORDER[left.section] - SECTION_ORDER[right.section]
    || readTimestamp(right.updatedAt ?? right.createdAt) - readTimestamp(left.updatedAt ?? left.createdAt)
    || left.key.localeCompare(right.key)
  ))
}

export function projectProviderNeutralLifecycleFromTaskCenter(
  tasks: readonly RuntimeTaskCenterTask[],
): readonly ProviderNeutralCommandTaskInput[] {
  return tasks.flatMap((task) => {
    if (
      task.source !== 'provider_neutral_command'
      || task.status === 'running'
      || task.status === 'blocked'
    ) {
      return []
    }
    return [{
      taskId: task.taskId,
      status: task.status,
      ...(task.displayLabel !== 'Command' ? { description: task.displayLabel } : {}),
      ...(task.createdAt ? { createdAt: task.createdAt } : {}),
      ...(task.updatedAt ? { updatedAt: task.updatedAt } : {}),
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
      ...(task.reasonCode ? { reasonCode: task.reasonCode } : {}),
      ...(task.message ? { message: task.message } : {}),
    }]
  })
}
