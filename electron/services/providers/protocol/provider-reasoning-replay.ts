// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isJsonObject, serializeCanonicalJson, type HarnessModelMessage, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import { readProviderContinuation, type ProviderContinuationScope } from './provider-continuation'

export type ProviderReasoningWireSummary = 'auto' | 'concise' | 'detailed'

interface ReasoningState {
  schemaVersion: 1
  epoch: string
  signature: string
  baselineEffort: string | null
  baselineSummary?: ProviderReasoningWireSummary | null
  effort: string | null
  /** Position relative to the assistant carrying this continuation, not an absolute transcript index. */
  change?: { offset: number; fingerprint: string }
  /** Additional fork transitions reconstructed before this sample had any native continuation evidence. */
  inheritedChanges?: { offset: number; fingerprint: string; effort: string }[]
}

export interface ProviderReasoningReplay {
  readonly baselineEffort: string | undefined
  readonly baselineSummary?: ProviderReasoningWireSummary
  readonly beforeMessages: ReadonlyMap<number, string>
  readonly beforeSuffix?: string
  readonly state?: JsonObject
}

const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const SUMMARIES = new Set<ProviderReasoningWireSummary>(['auto', 'concise', 'detailed'])
const validEffort = (value: unknown): value is string | null => value === null || typeof value === 'string' && EFFORTS.has(value)
const validBaselineSummary = (value: unknown): value is ProviderReasoningWireSummary | null | undefined => (
  value === undefined || value === null || (typeof value === 'string' && SUMMARIES.has(value as ProviderReasoningWireSummary))
)
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const fingerprint = (message: HarnessModelMessage) => digest(serializeCanonicalJson(message as unknown as JsonObject))

function readState(value: unknown): ReasoningState | undefined {
  if (value === undefined) return undefined
  if (!isJsonObject(value) || value.schemaVersion !== 1
    || typeof value.epoch !== 'string' || !value.epoch
    || typeof value.signature !== 'string'
    || !validEffort(value.baselineEffort) || !validEffort(value.effort)
    || !validBaselineSummary(value.baselineSummary)
    || value.change !== undefined && (!isJsonObject(value.change)
      || !Number.isSafeInteger(value.change.offset) || Number(value.change.offset) < 1
      || typeof value.change.fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(value.change.fingerprint)
      || value.effort === null)
    || value.inheritedChanges !== undefined && (!Array.isArray(value.inheritedChanges) || !value.inheritedChanges.every(change =>
      isJsonObject(change) && Number.isSafeInteger(change.offset) && Number(change.offset) >= 1
      && typeof change.fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(change.fingerprint)
      && typeof change.effort === 'string' && validEffort(change.effort)))) {
    return undefined
  }
  return value as unknown as ReasoningState
}

/**
 * Rebuild append-only effort changes from durable, route-scoped native continuations.
 * Nothing is written until the adapter emits a response continuation. A summary's
 * trailing instruction is request-local, so its temporary effort is never retained.
 */
export function planProviderReasoningReplay(
  request: Readonly<HarnessModelRequest>,
  scope: Readonly<ProviderContinuationScope>,
  options: Readonly<{
    supported: boolean
    canUpdate: boolean
    effort?: string
    summary?: ProviderReasoningWireSummary
    signature: string
    forkBaselines?: readonly Readonly<{ messageIndex: number; effort: string; summary?: ProviderReasoningWireSummary }>[]
    lastForkMessageIndex?: number
  }>,
): ProviderReasoningReplay {
  const empty = () => new Map<number, string>()
  if (!options.supported) {
    return {
      baselineEffort: options.effort,
      ...(options.summary ? { baselineSummary: options.summary } : {}),
      beforeMessages: empty(),
    }
  }
  const records: { index: number; state: ReasoningState | undefined }[] = []
  for (const [index, message] of request.messages.entries()) {
    if (message.role !== 'assistant') continue
    const native = readProviderContinuation(message, scope)
    if (native) records.push({ index, state: readState(native.reasoningReplay) })
  }
  const previous = records.at(-1)
  const latest = previous?.state
  const fresh = (): ProviderReasoningReplay => ({
    baselineEffort: options.effort,
    ...(options.summary ? { baselineSummary: options.summary } : {}),
    beforeMessages: empty(),
    ...(request.trailingUserInstruction !== undefined ? {} : { state: {
      schemaVersion: 1,
      epoch: digest(JSON.stringify([request.sessionId, request.requestId ?? request.turnId, request.messages.length, options.signature, options.effort, options.summary ?? null, latest?.epoch])),
      signature: options.signature,
      baselineEffort: options.effort ?? null,
      ...(options.summary ? { baselineSummary: options.summary } : {}),
      effort: options.effort ?? null,
    } }),
  })
  const forks = options.forkBaselines ?? []
  const firstFork = forks[0]
  const requestedEffort = options.effort ?? (
    request.trailingUserInstruction !== undefined
      ? (latest?.effort ?? latest?.baselineEffort ?? forks.at(-1)?.effort ?? undefined)
      : undefined
  )
  if (!options.canUpdate || requestedEffort === undefined) return fresh()
  if (!latest && !firstFork || latest && latest.signature !== options.signature) return fresh()
  const baselineEffort = latest ? latest.baselineEffort : firstFork!.effort
  const baselineSummary = latest ? latest.baselineSummary : firstFork!.summary
  if (options.summary !== undefined && baselineSummary !== options.summary && request.trailingUserInstruction === undefined) {
    return fresh()
  }

  const updates = new Map<number, string>()
  let effective = baselineEffort
  for (const record of records) {
    const state = record.state
    if (!latest || !state || state.epoch !== latest.epoch) continue
    if (
      state.signature !== latest.signature
      || state.baselineEffort !== latest.baselineEffort
      || (state.baselineSummary ?? null) !== (latest.baselineSummary ?? null)
    ) return fresh()
    const recordedChanges = [...state.inheritedChanges ?? [],
      ...(state.change && state.effort ? [{ ...state.change, effort: state.effort }] : [])]
    for (const change of recordedChanges) {
      const target = record.index - change.offset
      const user = request.messages[target]
      // Compaction/rewind may have removed or rewritten the original boundary.
      // Keep the real current setting and rebuild a prefix; never move an update.
      if (!user || user.role !== 'user' || fingerprint(user) !== change.fingerprint) return fresh()
      if (updates.has(target) && updates.get(target) !== change.effort) return fresh()
      updates.set(target, change.effort)
      effective = change.effort
    }
    if (effective !== state.effort) return fresh()
  }
  const newUpdates = new Map<number, string>()
  const lastNativeIndex = latest ? previous!.index : -1
  let target = 0
  const applyChange = (from: number, effort: string): boolean => {
    if (effective === effort) return true
    target = Math.max(target, from)
    while (target < request.messages.length && request.messages[target]!.role !== 'user') target++
    if (target >= request.messages.length) return false
    updates.set(target, effort)
    newUpdates.set(target, effort)
    effective = effort
    return true
  }
  // The next descendant's parent baseline is the previous child's effort. Never move
  // a transition into inherited messages, or replace a change evidenced by native history.
  for (let index = 1; index < forks.length; index++) {
    const boundary = forks[index - 1]!.messageIndex
    if (boundary > lastNativeIndex && !applyChange(boundary, forks[index]!.effort)) return fresh()
  }
  let beforeSuffix: string | undefined
  if (effective !== requestedEffort) {
    if (request.trailingUserInstruction !== undefined) {
      beforeSuffix = requestedEffort
    } else {
      const boundary = Math.max(lastNativeIndex + 1, options.lastForkMessageIndex ?? 0)
      if (!applyChange(boundary, requestedEffort)) return fresh()
    }
  }
  const changes = [...newUpdates].map(([target, effort]) => ({ effort, offset: request.messages.length - target, fingerprint: fingerprint(request.messages[target]!) }))
  const change = changes.pop()
  return {
    baselineEffort: baselineEffort ?? undefined,
    ...(baselineSummary ? { baselineSummary } : {}),
    beforeMessages: updates,
    ...(beforeSuffix ? { beforeSuffix } : {}),
    ...(request.trailingUserInstruction !== undefined ? {} : { state: {
      schemaVersion: 1, epoch: latest?.epoch ?? digest(JSON.stringify([request.sessionId, request.requestId ?? request.turnId, request.messages.length, options.signature, baselineEffort, baselineSummary ?? null])),
      signature: options.signature, baselineEffort,
      ...(baselineSummary ? { baselineSummary } : {}),
      effort: requestedEffort,
      ...(changes.length ? { inheritedChanges: changes } : {}),
      ...(change ? { change: { offset: change.offset, fingerprint: change.fingerprint } } : {}),
    } }),
  }
}
