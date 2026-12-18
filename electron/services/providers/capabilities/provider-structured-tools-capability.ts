// SPDX-License-Identifier: MPL-2.0
import {
  buildProviderStructuredToolsCapabilityProjection,
  fingerprintProviderEndpoint,
  resolveProviderStructuredToolsEndpoint,
} from '@shared/providers/modelCapabilities'
import type {
  ProviderStructuredToolsCapabilityProjection,
  ProviderStructuredToolsEvidence,
} from '@shared/providers/providerStructuredToolsCapability'
import {
  PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_SCHEMA_VERSION,
  getProviderStructuredToolsCapabilityStore,
  type ProviderStructuredToolsCapabilityStore,
  type ProviderStructuredToolsCapabilityStoredEntry,
} from './provider-structured-tools-capability-store'

/**
 * 结构化工具能力记录是**只写遥测**，不是请求装配的决策输入。
 *
 * 这里曾经是一台会拒发请求的状态机：连续失败证据把通道标记为 unavailable，
 * 冷却期内直接拒绝带工具的请求，重探测回合只要模型没实际调用工具就再次降级。
 * 但"这一回合不需要工具"在聊天型会话里是常态而非故障，于是通道被永久钉死，
 * 随后 tools[] 被剥掉、历史里却仍留着工具转录，模型只能用文本模仿工具调用——
 * 系统亲手制造了它要防的那种失败。
 *
 * 工具随请求发送，provider 拒绝时将错误交给模型或用户。本模块只负责观测，
 * 记录证据、投影给 UI 展示，不再影响任何一次请求怎么发。
 */
export const PROVIDER_STRUCTURED_TOOLS_FAILURE_THRESHOLD = 2
const PROVIDER_STRUCTURED_TOOLS_FAILURE_WINDOW_MS = 60 * 1_000
const MAX_PROVIDER_STRUCTURED_TOOLS_CAPABILITY_ENTRIES = 512

const STRUCTURED_TOOLS_SAFETY_ONLY_EVIDENCE = new Set<ProviderStructuredToolsEvidence>([
  'textual_pseudo_tool_call',
  'provider_textual_tool_call_unsupported',
])

/**
 * Textual pseudo-call markers are response-local safety observations. They are
 * deliberately excluded from Provider structured-tools capability inference.
 */
export function isProviderTextualToolSafetyEvidence(
  evidence: ProviderStructuredToolsEvidence | undefined,
) {
  return evidence !== undefined && STRUCTURED_TOOLS_SAFETY_ONLY_EVIDENCE.has(evidence)
}

export type ProviderStructuredToolsIdentity = {
  provider: string
  model: string
  endpointFingerprint: string
  protocolProfile: string
  protocolVersion: string
  key: string
}

export type ProviderStructuredToolsObservedAvailability = 'available' | 'suspect' | 'unavailable'

export type ProviderStructuredToolsCapabilityEntry = {
  identity: ProviderStructuredToolsIdentity
  availability: ProviderStructuredToolsObservedAvailability
  evidence?: ProviderStructuredToolsEvidence
  observedAt: number
  failureCount?: number
  firstFailureAt?: number
  /**
   * 进程内单调递增的观测序号，只用来排定「这条证据是不是在某次请求进行中写下的」。
   * 墙钟时间不能承担这个判断：失败后立刻重试是最常见的恢复路径，而它的两次观测
   * 常常落在同一毫秒，用时间戳比较会把恢复永久挡在门外。序号不跨进程，也不入库。
   */
  observedSeq: number
}

/**
 * 一次请求的观测句柄。它不再是"许可证"——请求永远发得出去；它只记录发起时的
 * 已知状态，以便在证据表明通道恢复时通知 UI。
 */
export type ProviderStructuredToolsAttempt = {
  identity: ProviderStructuredToolsIdentity
  priorAvailability: ProviderStructuredToolsObservedAvailability | 'unknown'
  startedAt: number
  startedSeq: number
  projection: ProviderStructuredToolsCapabilityProjection
}

const capabilityEntries = new Map<string, ProviderStructuredToolsCapabilityEntry>()
let observationSeq = 0
let configuredStore: ProviderStructuredToolsCapabilityStore | null | undefined

function nextObservationSeq() {
  observationSeq += 1
  return observationSeq
}

function boundedIdentityPart(value: unknown, fallback: string) {
  return typeof value === 'string' && value.trim()
    ? value.trim()
    : fallback
}

export function createProviderStructuredToolsIdentity(input: {
  provider?: unknown
  model?: unknown
  endpoint?: unknown
  protocolProfile?: unknown
  protocolVersion?: unknown
}): ProviderStructuredToolsIdentity {
  const provider = boundedIdentityPart(input.provider, 'openai-compatible').toLowerCase()
  const model = boundedIdentityPart(input.model, 'unknown-model')
  const protocolProfile = boundedIdentityPart(input.protocolProfile, 'openai-compatible').toLowerCase()
  const protocolVersion = boundedIdentityPart(input.protocolVersion, '1')
  const endpointFingerprint = fingerprintProviderEndpoint(
    resolveProviderStructuredToolsEndpoint(provider, input.endpoint),
  )
  return {
    provider,
    model,
    endpointFingerprint,
    protocolProfile,
    protocolVersion,
    key: [provider, endpointFingerprint, model, protocolProfile, protocolVersion].join('\u0000'),
  }
}

function projectionFor(
  identity: ProviderStructuredToolsIdentity,
  entry?: ProviderStructuredToolsCapabilityEntry,
): ProviderStructuredToolsCapabilityProjection {
  return buildProviderStructuredToolsCapabilityProjection({
    provider: identity.provider,
    model: identity.model,
    endpointFingerprint: identity.endpointFingerprint,
    protocolProfile: identity.protocolProfile,
    protocolVersion: identity.protocolVersion,
    structuredToolsAvailability: entry?.availability === 'suspect'
      ? 'unknown'
      : entry?.availability ?? 'unknown',
    evidence: entry?.evidence,
    observedAt: entry?.observedAt,
  })!
}

function capEntries() {
  if (capabilityEntries.size <= MAX_PROVIDER_STRUCTURED_TOOLS_CAPABILITY_ENTRIES) return
  const oldest = [...capabilityEntries.entries()]
    .sort((left, right) => left[1].observedAt - right[1].observedAt)
    .slice(0, capabilityEntries.size - MAX_PROVIDER_STRUCTURED_TOOLS_CAPABILITY_ENTRIES)
  for (const [key] of oldest) capabilityEntries.delete(key)
}

function activeStore() {
  if (configuredStore === null) return undefined
  return configuredStore ?? getProviderStructuredToolsCapabilityStore()
}

function getEntry(identity: ProviderStructuredToolsIdentity) {
  const memoryEntry = capabilityEntries.get(identity.key)
  if (memoryEntry) return memoryEntry
  const stored = activeStore()?.load(identity)
  if (!stored) return undefined
  // Entries written by the legacy DSML compatibility path must not continue
  // gating structured tools after upgrading to the protocol-core boundary.
  if (isProviderTextualToolSafetyEvidence(stored.evidence)) return undefined
  const entry: ProviderStructuredToolsCapabilityEntry = {
    identity,
    // `probing` 只存在于拆除探测状态机之前写下的旧记录里；它描述的是一次进行中的
    // 探测租约，而不是一条能力证据，因此按"待复核"读回。
    availability: stored.availability === 'probing' ? 'suspect' : stored.availability,
    evidence: stored.evidence,
    observedAt: stored.observedAt,
    failureCount: stored.failureCount,
    firstFailureAt: stored.firstFailureAt,
    // 上一个进程的观测序号无意义；读回的记录一律排在本进程所有观测之前。
    observedSeq: 0,
  }
  capabilityEntries.set(identity.key, entry)
  capEntries()
  return entry
}

function setEntry(entry: ProviderStructuredToolsCapabilityEntry) {
  capabilityEntries.set(entry.identity.key, entry)
  capEntries()
  const { observedSeq: _processLocalOrdering, ...durable } = entry
  const stored: ProviderStructuredToolsCapabilityStoredEntry = {
    schemaVersion: PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_SCHEMA_VERSION,
    ...durable,
  }
  try {
    activeStore()?.commit(stored)
  } catch {
    // Runtime capability gating remains conservative in memory when durable
    // storage is temporarily unavailable. Failed writes never grant support.
  }
}

export function readProviderStructuredToolsCapability(
  identity: ProviderStructuredToolsIdentity,
): ProviderStructuredToolsCapabilityProjection {
  return projectionFor(identity, getEntry(identity))
}

/**
 * 开始一次带工具的请求观测。永远不拒绝——它不再有 `allowed`，也不写任何状态。
 */
export function beginProviderStructuredToolsAttempt(
  identity: ProviderStructuredToolsIdentity,
  now = Date.now(),
): ProviderStructuredToolsAttempt {
  const current = getEntry(identity)
  return {
    identity,
    priorAvailability: current?.availability ?? 'unknown',
    startedAt: now,
    startedSeq: observationSeq,
    projection: projectionFor(identity, current),
  }
}

const STRUCTURED_TOOLS_SUCCESS_EVIDENCE = new Set<ProviderStructuredToolsEvidence>([
  'structured_tool_calls_success',
  'provider_structured_tool_call',
])

const STRUCTURED_TOOLS_HARD_FAILURE_EVIDENCE = new Set<ProviderStructuredToolsEvidence>([
  'tools_rejected',
  'schema_incompatible',
  'tool_result_replay_rejected',
])

const STRUCTURED_TOOLS_SOFT_FAILURE_EVIDENCE = new Set<ProviderStructuredToolsEvidence>([
  'finish_reason_payload_mismatch',
  'malformed_tool_call',
])

/**
 * Records Provider protocol evidence. Textual pseudo calls are accepted as a
 * typed safety observation for compatibility, but never persisted or projected
 * as structured-tools capability evidence.
 */
export function recordProviderStructuredToolsEvidence(
  identity: ProviderStructuredToolsIdentity,
  evidence: ProviderStructuredToolsEvidence,
  now = Date.now(),
): ProviderStructuredToolsCapabilityProjection {
  if (isProviderTextualToolSafetyEvidence(evidence)) {
    return projectionFor(identity, getEntry(identity))
  }
  if (STRUCTURED_TOOLS_SUCCESS_EVIDENCE.has(evidence)) {
    const entry: ProviderStructuredToolsCapabilityEntry = {
      identity,
      availability: 'available',
      evidence,
      observedAt: now,
      failureCount: 0,
      observedSeq: nextObservationSeq(),
    }
    setEntry(entry)
    return projectionFor(identity, entry)
  }

  const current = getEntry(identity)
  const continuesFailureWindow = Boolean(
    current?.evidence
    && STRUCTURED_TOOLS_SOFT_FAILURE_EVIDENCE.has(current.evidence)
    && typeof current.firstFailureAt === 'number'
    && now - current.firstFailureAt <= PROVIDER_STRUCTURED_TOOLS_FAILURE_WINDOW_MS,
  )
  const failureCount = STRUCTURED_TOOLS_HARD_FAILURE_EVIDENCE.has(evidence)
    ? PROVIDER_STRUCTURED_TOOLS_FAILURE_THRESHOLD
    : continuesFailureWindow
      ? (current?.failureCount ?? 1) + 1
      : 1
  const firstFailureAt = continuesFailureWindow ? current!.firstFailureAt! : now
  const unavailable = failureCount >= PROVIDER_STRUCTURED_TOOLS_FAILURE_THRESHOLD
  const entry: ProviderStructuredToolsCapabilityEntry = {
    identity,
    availability: unavailable ? 'unavailable' : 'suspect',
    evidence,
    observedAt: now,
    failureCount,
    firstFailureAt,
    observedSeq: nextObservationSeq(),
  }
  setEntry(entry)
  return projectionFor(identity, entry)
}

export function markProviderStructuredToolsSupported(
  attempt: ProviderStructuredToolsAttempt,
  now = Date.now(),
  evidence: 'structured_tool_calls_success' | 'provider_structured_tool_call' = 'structured_tool_calls_success',
): ProviderStructuredToolsCapabilityProjection {
  const current = getEntry(attempt.identity)
  // 只有在本次请求发起之后才写下的失败证据才比这次成功更新；发起之前记下的失败
  // 正是这次请求要去验证的对象，成功应当覆盖它。
  if (
    current?.availability === 'unavailable'
    && current.observedSeq > attempt.startedSeq
  ) {
    return projectionFor(attempt.identity, current)
  }
  return recordProviderStructuredToolsEvidence(
    attempt.identity,
    evidence,
    now,
  )
}

export function removeProviderToolsObservation(identity: ProviderStructuredToolsIdentity) {
  activeStore()?.remove(identity)
  capabilityEntries.delete(identity.key)
}

export function clearProviderStructuredToolsCapabilitiesForTest() {
  try {
    configuredStore?.clear()
  } catch {}
  capabilityEntries.clear()
  observationSeq = 0
  configuredStore = null
}

/** Injects a durable store. Passing null explicitly disables persistence. */
export function configureProviderStructuredToolsCapabilityStore(
  store: ProviderStructuredToolsCapabilityStore | null | undefined,
) {
  capabilityEntries.clear()
  configuredStore = store
}

/** Simulates a process restart while leaving the configured durable store intact. */
export function resetProviderStructuredToolsCapabilityMemoryForTest() {
  capabilityEntries.clear()
}
