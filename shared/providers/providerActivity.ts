// SPDX-License-Identifier: MPL-2.0
import { projectWebSources, type WebSource } from '../runtime/readback/webSources'

export interface ProviderActivity {
  readonly schemaVersion: 1
  readonly id: string
  readonly tool: string
  readonly provider: string
  readonly protocol: string
  readonly status: 'running' | 'waiting_for_continuation' | 'completed' | 'failed' | 'incomplete' | 'cancelled'
  readonly declared: boolean
  readonly requestId?: string
  readonly nativeId?: string
  readonly responseId?: string
  readonly nativeType?: string
  readonly rawStatus?: string
  readonly action?: string
  readonly query?: string
  readonly sources?: readonly WebSource[]
  /** Cost/units reported for the response carrying this observation, not per-tool pricing. */
  readonly requestUsage?: ProviderReportedUsage
  readonly details?: {
    readonly outputIndex?: number
    readonly evidence?: string
    readonly errorCode?: string
    readonly compatibility?: 'unknown'
    readonly statusEvidence?: Readonly<{ lifecycle?: string; item?: string; terminal?: string }>
    readonly error?: { readonly code?: string; readonly message?: string }
  }
}

export interface ProviderTurnOutcome {
  readonly status: 'incomplete'
  readonly reason: string
  readonly message?: string
  readonly retryable: boolean
}

export interface ProviderHostedActivityCounts {
  readonly observed: number
  readonly completed: number
  readonly failed: number
  readonly unfinished: number
}

export interface ProviderReportedUsage {
  readonly scope: 'request'
  readonly snapshot: 'final'
  readonly toolUnits?: Readonly<Record<string, number>>
  readonly cost?: {
    readonly field: string
    readonly value: number
    readonly unit: string
    readonly usdPerUnit?: number
    readonly includes?: readonly string[]
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function nonnegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

const normalizedProviderActivities = new WeakSet<ProviderActivity>()

/** Explicit public projection: never copy arbitrary provider details or opaque replay state. */
export function normalizeProviderActivity(value: unknown): ProviderActivity | undefined {
  if (!record(value)) return undefined
  if (normalizedProviderActivities.has(value as unknown as ProviderActivity)) {
    return value as unknown as ProviderActivity
  }
  if (value.schemaVersion !== undefined && value.schemaVersion !== 1) return undefined
  const id = text(value.id)
  const tool = text(value.tool)
  const provider = text(value.provider)
  const protocol = text(value.protocol)
  if (!id || !tool || !provider || !protocol || typeof value.declared !== 'boolean'
    || !['running', 'waiting_for_continuation', 'completed', 'failed', 'incomplete', 'cancelled'].includes(String(value.status))) return undefined
  const fields = Object.fromEntries(['requestId', 'nativeId', 'responseId', 'nativeType', 'rawStatus', 'action', 'query']
    .flatMap((key) => text(value[key]) ? [[key, value[key]]] : []))
  const details = record(value.details) ? value.details : undefined
  const requestUsage = normalizeProviderReportedUsage(value.requestUsage)
  const error = record(details?.error) ? details.error : undefined
  const rawStatusEvidence = record(details?.statusEvidence) ? details.statusEvidence : undefined
  const statusEvidence = rawStatusEvidence ? Object.fromEntries(['lifecycle', 'item', 'terminal']
    .flatMap((key) => text(rawStatusEvidence[key]) ? [[key, text(rawStatusEvidence[key])!]] : [])) : undefined
  const projectedDetails = details ? {
    ...(Number.isSafeInteger(details.outputIndex) ? { outputIndex: Number(details.outputIndex) } : {}),
    ...(text(details.evidence) ? { evidence: text(details.evidence) } : {}),
    ...(text(details.errorCode) ? { errorCode: text(details.errorCode) } : {}),
    ...(details.compatibility === 'unknown' ? { compatibility: 'unknown' as const } : {}),
    ...(statusEvidence && Object.keys(statusEvidence).length ? { statusEvidence } : {}),
    ...(error ? { error: {
      ...(text(error.code) ? { code: text(error.code) } : {}),
      ...(text(error.message) ? { message: text(error.message) } : {}),
    } } : {}),
  } : undefined
  const normalized: ProviderActivity = Object.freeze({
    schemaVersion: 1, id, tool, provider, protocol,
    status: value.status as ProviderActivity['status'], declared: value.declared,
    ...fields,
    ...(Array.isArray(value.sources) ? { sources: projectWebSources(value.sources) } : {}),
    ...(requestUsage ? { requestUsage } : {}),
    ...(projectedDetails && Object.keys(projectedDetails).length ? { details: projectedDetails } : {}),
  })
  normalizedProviderActivities.add(normalized)
  return normalized
}

export function normalizeProviderActivities(value: unknown): ProviderActivity[] | undefined {
  if (!Array.isArray(value)) return undefined
  const activities = new Map<string, ProviderActivity>()
  for (const candidate of value) {
    const activity = normalizeProviderActivity(candidate)
    if (activity) activities.set(activity.id, activity)
  }
  return [...activities.values()]
}

export function normalizeProviderTurnOutcome(value: unknown): ProviderTurnOutcome | undefined {
  if (!record(value) || value.status !== 'incomplete' || !text(value.reason) || typeof value.retryable !== 'boolean') return undefined
  return { status: 'incomplete', reason: String(value.reason), retryable: value.retryable,
    ...(text(value.message) ? { message: text(value.message) } : {}) }
}

export function normalizeProviderHostedActivityCounts(value: unknown): ProviderHostedActivityCounts | undefined {
  if (!record(value)) return undefined
  const { observed, completed, failed, unfinished } = value
  return [observed, completed, failed, unfinished].every((count) => Number.isSafeInteger(count) && Number(count) >= 0)
    ? { observed: Number(observed), completed: Number(completed), failed: Number(failed), unfinished: Number(unfinished) } : undefined
}

export function normalizeProviderReportedUsage(value: unknown): ProviderReportedUsage | undefined {
  if (!record(value) || value.scope !== 'request' || value.snapshot !== 'final') return undefined
  const toolUnits = record(value.toolUnits) ? Object.fromEntries(Object.entries(value.toolUnits)
    .filter((entry): entry is [string, number] => nonnegative(entry[1]) !== undefined)) : undefined
  const cost = record(value.cost) && text(value.cost.field) && text(value.cost.unit) && nonnegative(value.cost.value) !== undefined
    ? { field: String(value.cost.field), value: Number(value.cost.value), unit: String(value.cost.unit),
      ...(nonnegative(value.cost.usdPerUnit) !== undefined ? { usdPerUnit: Number(value.cost.usdPerUnit) } : {}),
      ...(Array.isArray(value.cost.includes) ? { includes: value.cost.includes.filter((entry): entry is string => typeof entry === 'string') } : {}),
    } : undefined
  return toolUnits || cost ? { scope: 'request', snapshot: 'final', ...(toolUnits ? { toolUnits } : {}), ...(cost ? { cost } : {}) } : undefined
}
