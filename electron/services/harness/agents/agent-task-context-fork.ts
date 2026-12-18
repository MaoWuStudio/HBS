// SPDX-License-Identifier: MPL-2.0
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { HBS_USER_FILE_ATTACHMENTS_METADATA_KEY, readHbsUserFileAttachments } from '../../persistence/database/hbs-user-file-attachments'
import { resolveDirectModelProtocol } from '../../ai/direct-model-protocol'
import { readInstalledProviderAdapterProtocolSync } from '../../providers/adapters/provider-adapter-registry'
import { normalizeProtocolAdapterId } from '@shared/providers/providerAdapterContracts'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  planHarnessSessionLivePrefixBranch,
  iterateJson,
  type HarnessContentPart,
  type HarnessContextCheckpoint,
  type HarnessMessage,
  type HarnessSessionSnapshot,
  type HarnessToolCall,
  type HarnessTurnSnapshot,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import { resolveProviderCredentialRouteBaseUrl } from '@shared/providers/googleVertex'
import {
  DEEPSEEK_FALLBACK_MODEL,
  MINIMAX_DEFAULT_MODEL,
  OPENAI_CODEX_MODEL,
  resolveProviderRouteBaseUrl,
  XAI_DEFAULT_MODEL,
} from '@shared/providers/providerDefaults'
import { getActiveProviderApiKeyEntry, getProviderApiKeyEntries, loadConfig } from '../../config/config-store'
import {
  HbsHarnessStorage,
  issueHbsHarnessSourceRevisionToken,
  loadHbsHarnessCoreSnapshotInDatabase,
} from '../../persistence/database/hbs-harness-storage'
import { putImmutableAsyncResult } from './task-result-reader'

export type AgentTaskContextMode = 'fresh' | 'fork' | 'portable'
export type AgentTaskContextFidelity = 'fresh' | 'native_prefix' | 'portable' | 'configured_handoff'

export interface AgentRouteScopeIdentity {
  readonly provider: string
  readonly protocol: string
  readonly endpointScope: string
  readonly credentialScope: string
  readonly modelId: string
  readonly toolProtocol: string
}

export interface FrozenAgentContextForkPlan {
  readonly modeRequested: AgentTaskContextMode
  readonly modeApplied: AgentTaskContextMode
  readonly fidelity: AgentTaskContextFidelity
  readonly routeScopeMatch: boolean
  readonly parentRouteDigest: string
  readonly childRouteDigest: string
  readonly sourceSessionId: string
  readonly sourceRevisionToken?: string
  readonly plannedSnapshot?: HarnessSessionSnapshot
  readonly matchedPrefixBytes: number | 'unknown'
  readonly firstDivergence: string | null
  readonly omittedPrivateTypes: readonly string[]
  readonly convertedGroups: number
  readonly cut: {
    readonly empty: boolean
    readonly retainedTurnCount: number
    readonly retainedMessageCount: number
    readonly boundaryMessageId?: string
    readonly stopReason?: string
  }
}

export type PlanAgentTaskContextForkOutcome =
  | { readonly ok: true; readonly plan: FrozenAgentContextForkPlan; readonly detailRef: string }
  | {
      readonly ok: false
      readonly code: 'fork_route_incompatible' | 'fork_source_unavailable'
      readonly message: string
      readonly effect: 'not_started'
      readonly retry: 'after_change'
    }

function sha256Short(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

export function canonicalizeAgentRouteProvider(provider: string): string {
  const normalized = provider.trim().toLowerCase()
  return normalized === 'vertex' ? 'google-vertex' : normalized
}

function resolveEffectiveEndpointForRoute(
  provider: string,
  explicitBaseUrl: string | undefined,
  providerRecord: ReturnType<typeof loadConfig>['providers'][string] | undefined,
): string {
  if (explicitBaseUrl?.trim()) {
    return explicitBaseUrl.trim()
  }
  const entries = getProviderApiKeyEntries(providerRecord)
  const activeEntry = getActiveProviderApiKeyEntry(providerRecord)
  try {
    const credentialBaseUrl = resolveProviderCredentialRouteBaseUrl({
      provider,
      channelBaseUrl: providerRecord?.baseUrl,
      credential: activeEntry ?? {},
      credentialCount: entries.length,
    })
    if (credentialBaseUrl?.trim()) {
      return credentialBaseUrl.trim()
    }
  } catch {
    // Fall back to safe string/preset inspection when an unreadable sentinel is stored.
  }
  if (typeof providerRecord?.baseUrl === 'string' && providerRecord.baseUrl.trim()) {
    return providerRecord.baseUrl.trim()
  }
  try {
    const presetBaseUrl = resolveProviderRouteBaseUrl(provider, undefined)
    if (presetBaseUrl?.trim()) {
      return presetBaseUrl.trim()
    }
  } catch {
    // Ignore invalid preset normalization.
  }
  return provider
}

function resolveDefaultModelForRoute(
  provider: string,
  providerRecord: ReturnType<typeof loadConfig>['providers'][string] | undefined,
): string {
  const legacySelected = (providerRecord as { selectedModel?: unknown } | undefined)?.selectedModel
  const configured = (
    providerRecord?.defaultModel?.trim()
    || (typeof legacySelected === 'string' ? legacySelected.trim() : '')
  )
  if (configured) return configured
  if (provider === 'openai-codex') return OPENAI_CODEX_MODEL
  if (provider === 'xai') return XAI_DEFAULT_MODEL
  if (provider === 'deepseek') return DEEPSEEK_FALLBACK_MODEL
  if (provider === 'minimax') return MINIMAX_DEFAULT_MODEL
  return ''
}

export function resolveAgentRouteScopeIdentity(input: Readonly<{
  provider: string
  model?: string
  baseUrl?: string
  credentialKey?: string
}>): AgentRouteScopeIdentity {
  const provider = canonicalizeAgentRouteProvider(input.provider)
  const config = loadConfig()
  const providerRecord = config.providers?.[provider] ?? (
    input.provider.trim().toLowerCase() !== provider
      ? config.providers?.[input.provider.trim().toLowerCase()]
      : undefined
  )
  const activeEntry = getActiveProviderApiKeyEntry(providerRecord)
  const endpoint = resolveEffectiveEndpointForRoute(provider, input.baseUrl, providerRecord)
  const rawBaseUrl = endpoint.replace(/\/+$/u, '')
    .toLowerCase()
  const rawCredential = input.credentialKey
    ?? (providerRecord?.authType === 'oauth'
      ? `oauth:${providerRecord.activeOAuthCredentialId ?? 'default'}`
      : (activeEntry?.apiKey ?? providerRecord?.apiKey ?? 'default'))
  const adapterId = normalizeProtocolAdapterId(providerRecord?.protocolAdapterId)
  const explicitModel = input.model?.trim() ?? ''
  const modelId = explicitModel || resolveDefaultModelForRoute(provider, providerRecord)
  const protocol = resolveDirectModelProtocol({
    provider, model: modelId, baseUrl: endpoint,
    ...(providerRecord?.openaiProtocol ? { openaiProtocol: providerRecord.openaiProtocol } : {}),
    ...(providerRecord?.modelProtocols ? { modelProtocols: providerRecord.modelProtocols } : {}),
    ...(adapterId ? { protocolAdapterId: adapterId } : {}),
  }, adapterId ? readInstalledProviderAdapterProtocolSync(adapterId) : undefined)
  return Object.freeze({
    provider,
    protocol,
    endpointScope: sha256Short(adapterId ? JSON.stringify([provider, rawBaseUrl, adapterId]) : `${provider}:${rawBaseUrl}`),
    credentialScope: sha256Short(`${provider}:${rawCredential}`),
    modelId,
    toolProtocol: protocol,
  })
}

export function computeRouteScopeDigest(identity: AgentRouteScopeIdentity): string {
  return sha256Short(JSON.stringify([
    identity.provider,
    identity.protocol,
    identity.endpointScope,
    identity.credentialScope,
    identity.modelId,
    identity.toolProtocol,
  ]))
}

export function compareOutboundPrefixBytes(
  parentPrefixBytes: Buffer,
  childPrefixBytes: Buffer,
): { matchedBytes: number; firstDivergenceByteOffset: number | null } {
  const minLen = Math.min(parentPrefixBytes.byteLength, childPrefixBytes.byteLength)
  let index = 0
  while (index < minLen && parentPrefixBytes[index] === childPrefixBytes[index]) {
    index += 1
  }
  const identical = index === parentPrefixBytes.byteLength && index === childPrefixBytes.byteLength
  return {
    matchedBytes: index,
    firstDivergenceByteOffset: identical ? null : index,
  }
}

function hasVisiblePortableContent(parts: readonly HarnessContentPart[]): boolean {
  return parts.some((part) => part.type !== 'text' || part.text.length > 0)
}

function sanitizePortableMessage(
  message: HarnessMessage,
  omittedSet: Set<string>,
): HarnessMessage | null {
  if (message.modelVisibility === 'history_only' || message.delivery === 'async') {
    omittedSet.add('history_only')
    return null
  }
  if (message.reasoning && message.reasoning.length > 0) {
    omittedSet.add('reasoning')
  }
  if (message.metadata !== undefined) {
    omittedSet.add('provider_metadata')
  }
  if (message.providerContinuation !== undefined) {
    omittedSet.add('provider_continuation')
  }
  const cleanParts: HarnessContentPart[] = []
  if (message.finalOutput !== undefined) {
    cleanParts.push({ type: 'text', text: message.finalOutput.canonicalJson })
  } else {
    for (const part of message.content) {
      if (part.type === 'text') {
        cleanParts.push({ type: 'text', text: part.text })
      } else if (part.type === 'image') {
        if (part.source.type === 'base64') {
          cleanParts.push({
            type: 'image',
            source: { type: 'base64', mediaType: part.source.mediaType, data: part.source.data },
            ...(part.detail ? { detail: part.detail } : {}),
            ...(part.name ? { name: part.name } : {}),
            ...(part.width ? { width: part.width } : {}),
            ...(part.height ? { height: part.height } : {}),
          })
        } else {
          // Never leak authenticated upstream URLs across providers; record reference marker.
          omittedSet.add('authenticated_image_url')
          cleanParts.push({
            type: 'text',
            text: `[Omitted external image reference${part.name ? `: ${part.name}` : ''}]`,
          })
        }
      } else if (part.type === 'file') {
        if (part.source.type === 'base64') {
          cleanParts.push({
            type: 'file',
            source: { type: 'base64', mediaType: part.source.mediaType, data: part.source.data },
            ...(part.detail ? { detail: part.detail } : {}),
            ...(part.name ? { name: part.name } : {}),
            ...(part.slice ? { slice: part.slice } : {}),
          })
        } else if (part.source.url.startsWith('hongbaoshu://stored-file/') || isChatAttachmentReadAddress(part.source.url)) {
          cleanParts.push({
            type: 'file',
            source: {
              type: 'url',
              url: part.source.url,
              mediaType: part.source.mediaType,
              ...(part.source.byteLength !== undefined ? { byteLength: part.source.byteLength } : {}),
              ...(part.source.sha256 ? { sha256: part.source.sha256 } : {}),
            },
            ...(part.detail ? { detail: part.detail } : {}),
            ...(part.name ? { name: part.name } : {}),
            ...(part.slice ? { slice: part.slice } : {}),
          })
        } else {
          omittedSet.add('authenticated_file_url')
          cleanParts.push({
            type: 'text',
            text: `[Omitted external file reference${part.name ? `: ${part.name}` : ` (${part.source.mediaType})`}]`,
          })
        }
      }
    }
  }
  const cleanToolCalls: HarnessToolCall[] | undefined = message.toolCalls?.length
    ? message.toolCalls.map((call) => ({
        id: call.id,
        name: call.name,
        arguments: call.arguments,
        argumentsJson: call.argumentsJson,
        ...(call.async !== undefined ? { async: call.async } : {}),
      }))
    : undefined
  if (message.role === 'assistant' && !cleanToolCalls?.length && !hasVisiblePortableContent(cleanParts)) {
    omittedSet.add('empty_assistant')
    return null
  }
  const files = message.role === 'user' ? readHbsUserFileAttachments(message.metadata) : []
  const portableFiles = files.map(file => ({
    type: file.type,
    attachmentId: file.attachmentId,
    attachmentIndex: file.attachmentIndex,
    name: file.name,
    content: file.content,
    ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    ...(file.storedFile ? { storedFile: { ...file.storedFile } } : {}),
  }))
  return {
    // Local image addresses and historical tool arguments refer to this session-scoped ID.
    id: message.id,
    ...(portableFiles.length ? { metadata: {
      [HBS_USER_FILE_ATTACHMENTS_METADATA_KEY]: { schemaVersion: 1, files: portableFiles },
    } } : {}),
    role: message.role,
    content: cleanParts,
    createdAt: message.createdAt,
    ...(cleanToolCalls ? { toolCalls: cleanToolCalls } : {}),
    ...(message.toolResult
      ? {
          toolResult: {
            callId: message.toolResult.callId,
            toolName: message.toolResult.toolName,
            status: message.toolResult.status,
            isError: message.toolResult.isError,
          },
        }
      : {}),
  }
}

function checkpointMatchesMessages(
  checkpoint: HarnessContextCheckpoint,
  messages: readonly HarnessMessage[],
): boolean {
  if (
    !Number.isSafeInteger(checkpoint.sourceMessageCount)
    || checkpoint.sourceMessageCount < 0
    || checkpoint.sourceMessageCount > messages.length
    || checkpoint.sourceMessageIds.length !== checkpoint.sourceMessageCount
  ) {
    return false
  }
  for (let i = 0; i < checkpoint.sourceMessageCount; i += 1) {
    if (messages[i]?.id !== checkpoint.sourceMessageIds[i]) return false
  }
  return true
}

function reconcilePortableToolPairings(
  candidates: readonly { readonly originalId: string; readonly message: HarnessMessage }[],
  omittedSet: Set<string>,
): readonly { readonly originalId: string; readonly message: HarnessMessage }[] {
  // Pass 1: find which toolCall IDs actually receive a valid matching toolResult
  // before a non-async interruption or end of settled portable transcript.
  const validCallIds = new Set<string>()
  const validResultMessageIds = new Set<string>()
  const pending = new Map<string, { name: string; async: boolean }>()

  for (const { message } of candidates) {
    if (message.role === 'tool' && message.toolResult) {
      const owner = pending.get(message.toolResult.callId)
      if (owner && owner.name === message.toolResult.toolName) {
        validCallIds.add(message.toolResult.callId)
        validResultMessageIds.add(message.id)
        pending.delete(message.toolResult.callId)
      }
      continue
    }
    // Any non-tool message interrupts unsettled synchronous tool calls.
    for (const [callId, entry] of [...pending.entries()]) {
      if (!entry.async) pending.delete(callId)
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      for (const call of message.toolCalls) {
        if (!pending.has(call.id)) {
          pending.set(call.id, { name: call.name, async: call.async === true })
        }
      }
    }
  }

  // Pass 2: strip unsettled tool calls, orphan tool results, and resulting empty assistant messages.
  const reconciled: Array<{ readonly originalId: string; readonly message: HarnessMessage }> = []
  for (const entry of candidates) {
    const { originalId, message } = entry
    if (message.role === 'tool') {
      if (!message.toolResult || !validResultMessageIds.has(message.id)) {
        omittedSet.add('orphan_tool_result')
        continue
      }
      reconciled.push(entry)
      continue
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      const settledCalls = message.toolCalls.filter((call) => validCallIds.has(call.id))
      if (settledCalls.length !== message.toolCalls.length) {
        omittedSet.add('unsettled_tool_call')
      }
      if (settledCalls.length === 0) {
        if (!hasVisiblePortableContent(message.content)) {
          omittedSet.add('empty_assistant')
          continue
        }
        const { toolCalls: _dropped, ...withoutCalls } = message
        reconciled.push({ originalId, message: withoutCalls })
        continue
      }
      reconciled.push({
        originalId,
        message: settledCalls.length === message.toolCalls.length
          ? message
          : { ...message, toolCalls: settledCalls },
      })
      continue
    }
    reconciled.push(entry)
  }
  return reconciled
}

export function buildPortableSnapshot(
  baseSnapshot: HarnessSessionSnapshot,
  childSessionId: string,
): {
  snapshot: HarnessSessionSnapshot
  omittedPrivateTypes: readonly string[]
  convertedGroups: number
} {
  const omittedSet = new Set<string>()
  const seenIds = new Set<string>()
  const rawCandidates: Array<{ readonly originalId: string; readonly message: HarnessMessage }> = []
  for (const msg of baseSnapshot.messages) {
    if (seenIds.has(msg.id)) continue
    seenIds.add(msg.id)
    const sanitized = sanitizePortableMessage(msg, omittedSet)
    if (sanitized) {
      rawCandidates.push({ originalId: msg.id, message: sanitized })
    }
  }

  const reconciledEntries = reconcilePortableToolPairings(rawCandidates, omittedSet)
  const idMap = new Map<string, string>()
  const portableIndexById = new Map<string, number>()
  const portableMessages: HarnessMessage[] = []
  for (const { originalId, message } of reconciledEntries) {
    idMap.set(originalId, message.id)
    portableIndexById.set(message.id, portableMessages.length)
    portableMessages.push(message)
  }

  // Prefix count mapping from baseSnapshot.messages index -> surviving portableMessages count.
  const survivingPrefixCounts: number[] = [0]
  let survivingSoFar = 0
  for (const msg of baseSnapshot.messages) {
    if (idMap.has(msg.id)) survivingSoFar += 1
    survivingPrefixCounts.push(survivingSoFar)
  }

  // Merge retry/continuation turns sharing the same surviving user inputMessageId
  // and filter out dropped/empty message references so turn/message invariants hold.
  const mergedTurns: Array<{
    status: Exclude<HarnessTurnSnapshot['status'], 'running'>
    startedAt: number
    completedAt: number
    inputMessageId: string
    steeringSet: Set<string>
    outputSet: Set<string>
  }> = []
  const turnByInputId = new Map<string, (typeof mergedTurns)[number]>()

  for (const turn of baseSnapshot.turns) {
    const mappedInputId = idMap.get(turn.inputMessageId)
    const inputIdx = mappedInputId !== undefined ? portableIndexById.get(mappedInputId) : undefined
    if (mappedInputId === undefined || inputIdx === undefined || portableMessages[inputIdx]?.role !== 'user') {
      continue
    }
    const status: Exclude<HarnessTurnSnapshot['status'], 'running'> =
      turn.status === 'running' ? 'cancelled' : turn.status
    let acc = turnByInputId.get(mappedInputId)
    if (!acc) {
      acc = {
        status,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt ?? turn.startedAt,
        inputMessageId: mappedInputId,
        steeringSet: new Set<string>(),
        outputSet: new Set<string>(),
      }
      turnByInputId.set(mappedInputId, acc)
      mergedTurns.push(acc)
    } else {
      acc.status = status
      acc.completedAt = Math.max(acc.completedAt, turn.completedAt ?? turn.startedAt)
    }
    for (const rawSid of turn.steeringMessageIds ?? []) {
      const sid = idMap.get(rawSid)
      const sIdx = sid !== undefined ? portableIndexById.get(sid) : undefined
      if (sid !== undefined && sIdx !== undefined && sIdx > inputIdx && portableMessages[sIdx]?.role === 'user') {
        acc.steeringSet.add(sid)
      }
    }
    for (const rawOid of turn.outputMessageIds) {
      const oid = idMap.get(rawOid)
      const oIdx = oid !== undefined ? portableIndexById.get(oid) : undefined
      if (
        oid !== undefined
        && oIdx !== undefined
        && oIdx > inputIdx
        && (portableMessages[oIdx]?.role === 'assistant' || portableMessages[oIdx]?.role === 'tool')
      ) {
        acc.outputSet.add(oid)
      }
    }
  }

  const usedOutputIds = new Set<string>()
  const usedSteeringIds = new Set<string>()
  const portableTurns: HarnessTurnSnapshot[] = mergedTurns.map((acc, idx) => {
    const steeringMessageIds = [...acc.steeringSet]
      .filter((id) => !usedSteeringIds.has(id))
      .sort((a, b) => portableIndexById.get(a)! - portableIndexById.get(b)!)
    for (const id of steeringMessageIds) usedSteeringIds.add(id)

    const outputMessageIds = [...acc.outputSet]
      .filter((id) => !usedOutputIds.has(id))
      .sort((a, b) => portableIndexById.get(a)! - portableIndexById.get(b)!)
    for (const id of outputMessageIds) usedOutputIds.add(id)

    const lastSteeringIdx = steeringMessageIds.length > 0
      ? portableIndexById.get(steeringMessageIds[steeringMessageIds.length - 1]!)!
      : -1
    const lastOutputIdx = outputMessageIds.length > 0
      ? portableIndexById.get(outputMessageIds[outputMessageIds.length - 1]!)!
      : -1
    const effectiveStatus = acc.status === 'completed' && lastSteeringIdx >= 0 && lastOutputIdx <= lastSteeringIdx
      ? 'cancelled'
      : acc.status

    return {
      id: `portable-turn:${childSessionId.slice(0, 8)}:${idx}`,
      status: effectiveStatus,
      startedAt: acc.startedAt,
      completedAt: Math.max(acc.startedAt, acc.completedAt),
      inputMessageId: acc.inputMessageId,
      ...(steeringMessageIds.length > 0 ? { steeringMessageIds } : {}),
      outputMessageIds,
    }
  })

  // Carry verified context checkpoints (reset and summary) remapped onto surviving portableMessages.
  const portableCheckpoints: HarnessContextCheckpoint[] = []
  const seenSourceCounts = new Set<number>()
  for (const [cpIdx, cp] of baseSnapshot.contextCheckpoints.entries()) {
    if (cp.sourceProjection === 'tool_results') {
      omittedSet.add('tool_result_checkpoint')
      continue
    }
    if (!checkpointMatchesMessages(cp, baseSnapshot.messages)) continue
    const mappedCount = survivingPrefixCounts[cp.sourceMessageCount] ?? 0
    if (mappedCount > portableMessages.length) continue
    if (cp.summary.length === 0 && mappedCount === 0) continue
    if (seenSourceCounts.has(mappedCount)) {
      const existingIdx = portableCheckpoints.findIndex((item) => item.sourceMessageCount === mappedCount)
      if (existingIdx >= 0) portableCheckpoints.splice(existingIdx, 1)
    }
    seenSourceCounts.add(mappedCount)
    if (cp.metadata !== undefined) omittedSet.add('checkpoint_metadata')
    const cleanSummary: HarnessContentPart[] = cp.summary.flatMap((part): HarnessContentPart[] => (
      part.type === 'text' ? [{ type: 'text', text: part.text }] : []
    ))
    portableCheckpoints.push({
      id: `portable-cp:${childSessionId.slice(0, 8)}:${cpIdx}`,
      createdAt: cp.createdAt,
      sourceMessageCount: mappedCount,
      sourceMessageIds: portableMessages.slice(0, mappedCount).map((m) => m.id),
      summary: cleanSummary,
      estimatedTokensBefore: cp.estimatedTokensBefore,
      estimatedTokensAfter: cp.estimatedTokensAfter,
    })
  }

  return {
    snapshot: {
      schemaVersion: baseSnapshot.schemaVersion,
      id: childSessionId,
      revision: 0,
      createdAt: baseSnapshot.createdAt,
      updatedAt: baseSnapshot.updatedAt,
      messages: portableMessages,
      turns: portableTurns,
      contextCheckpoints: portableCheckpoints,
    },
    omittedPrivateTypes: [...omittedSet].sort(),
    convertedGroups: portableTurns.length,
  }
}

export function planAndPersistAgentTaskContextFork(
  database: Database.Database,
  input: Readonly<{
    taskId: string
    childSessionId: string
    rootSessionId: string
    parentSessionId: string
    parentTurnId: string
    modeRequested: AgentTaskContextMode
    parentRoute: AgentRouteScopeIdentity
    childRoute: AgentRouteScopeIdentity
    parentSystemPrompt?: string
    childSystemPrompt?: string
    createdAt?: number
  }>,
): PlanAgentTaskContextForkOutcome {
  const createdAt = input.createdAt ?? Date.now()
  const backfillModelRoute = (
    route: AgentRouteScopeIdentity,
    peerModelId: string,
  ): AgentRouteScopeIdentity => {
    const recomputed = resolveAgentRouteScopeIdentity({ provider: route.provider, model: peerModelId })
    return Object.freeze({
      ...route,
      modelId: peerModelId,
      protocol: recomputed.protocol,
      toolProtocol: recomputed.toolProtocol,
    })
  }
  const effectiveParentRoute: AgentRouteScopeIdentity =
    !input.parentRoute.modelId && input.childRoute.modelId && input.parentRoute.provider === input.childRoute.provider
      ? backfillModelRoute(input.parentRoute, input.childRoute.modelId)
      : input.parentRoute
  const effectiveChildRoute: AgentRouteScopeIdentity =
    !input.childRoute.modelId && effectiveParentRoute.modelId && input.parentRoute.provider === input.childRoute.provider
      ? backfillModelRoute(input.childRoute, effectiveParentRoute.modelId)
      : input.childRoute
  const parentRouteDigest = computeRouteScopeDigest(effectiveParentRoute)
  const childRouteDigest = computeRouteScopeDigest(effectiveChildRoute)
  const routeScopeMatch = parentRouteDigest === childRouteDigest
  const detailRef = `fork-receipt:${input.taskId}`

  if (input.modeRequested === 'fresh') {
    const plan: FrozenAgentContextForkPlan = Object.freeze({
      modeRequested: 'fresh',
      modeApplied: 'fresh',
      fidelity: 'fresh',
      routeScopeMatch,
      parentRouteDigest,
      childRouteDigest,
      sourceSessionId: input.parentSessionId,
      matchedPrefixBytes: 0,
      firstDivergence: 'mode_fresh',
      omittedPrivateTypes: [],
      convertedGroups: 0,
      cut: { empty: true, retainedTurnCount: 0, retainedMessageCount: 0, stopReason: 'empty_source' },
    })
    persistForkReceiptResult(database, input.rootSessionId, input.parentSessionId, input.taskId, detailRef, plan, createdAt)
    return { ok: true, plan, detailRef }
  }

  if (input.modeRequested === 'fork' && !routeScopeMatch) {
    const divergence = input.parentRoute.provider !== input.childRoute.provider
      ? 'provider_mismatch'
      : input.parentRoute.protocol !== input.childRoute.protocol
        ? 'protocol_mismatch'
        : input.parentRoute.endpointScope !== input.childRoute.endpointScope
          ? 'endpoint_scope_mismatch'
          : input.parentRoute.credentialScope !== input.childRoute.credentialScope
            ? 'credential_scope_mismatch'
            : 'model_mismatch'
    return {
      ok: false,
      code: 'fork_route_incompatible',
      message: `Native context_mode="fork" requires an identical route scope (${divergence}). Use context_mode="portable" for cross-provider/model public history projection or "fresh" for a clean slate.`,
      effect: 'not_started',
      retry: 'after_change',
    }
  }

  const sourceSnapshot = database.transaction(() => loadHbsHarnessCoreSnapshotInDatabase(database, input.parentSessionId))()
  if (!sourceSnapshot) {
    const emptyPlan: FrozenAgentContextForkPlan = Object.freeze({
      modeRequested: input.modeRequested,
      modeApplied: input.modeRequested,
      fidelity: input.modeRequested === 'fork' ? 'native_prefix' : 'portable',
      routeScopeMatch,
      parentRouteDigest,
      childRouteDigest,
      sourceSessionId: input.parentSessionId,
      matchedPrefixBytes: 0,
      firstDivergence: 'empty_parent_transcript',
      omittedPrivateTypes: [],
      convertedGroups: 0,
      cut: { empty: true, retainedTurnCount: 0, retainedMessageCount: 0, stopReason: 'empty_source' },
    })
    persistForkReceiptResult(database, input.rootSessionId, input.parentSessionId, input.taskId, detailRef, emptyPlan, createdAt)
    return { ok: true, plan: emptyPlan, detailRef }
  }

  const branchResult = planHarnessSessionLivePrefixBranch({
    snapshot: sourceSnapshot,
    targetSessionId: input.childSessionId,
    createdAt,
    beforeTurnId: input.parentTurnId,
    includeClosedRunningTurnPrefix: true,
    // Strip ephemeral parent metadata; child owns its own clean metadata.
    metadata: {},
  })

  if (input.modeRequested === 'fork') {
    const token = issueHbsHarnessSourceRevisionToken({
      sourceSessionId: input.parentSessionId,
      messages: branchResult.snapshot.messages,
    })
    const parentPrompt = input.parentSystemPrompt ?? sourceSnapshot.systemPrompt ?? ''
    const childPrompt = input.childSystemPrompt ?? parentPrompt
    let comparison
    if (parentPrompt === childPrompt) {
      let matchedBytes = 0
      for (const chunk of iterateJson([parentPrompt, branchResult.snapshot.messages] as unknown as JsonValue)) {
        matchedBytes += Buffer.byteLength(chunk)
      }
      comparison = { matchedBytes, firstDivergenceByteOffset: null }
    } else {
      // Distinct encoded JSON strings diverge before their following array comma.
      comparison = compareOutboundPrefixBytes(
        Buffer.from('[' + JSON.stringify(parentPrompt)), Buffer.from('[' + JSON.stringify(childPrompt)),
      )
    }
    const plan: FrozenAgentContextForkPlan = Object.freeze({
      modeRequested: 'fork',
      modeApplied: 'fork',
      fidelity: 'native_prefix',
      routeScopeMatch: true,
      parentRouteDigest,
      childRouteDigest,
      sourceSessionId: input.parentSessionId,
      sourceRevisionToken: token,
      plannedSnapshot: branchResult.snapshot,
      matchedPrefixBytes: comparison.matchedBytes,
      firstDivergence: comparison.firstDivergenceByteOffset === null
        ? 'post_cut_assignment'
        : `system_or_prefix_byte_${comparison.firstDivergenceByteOffset}`,
      omittedPrivateTypes: [],
      convertedGroups: 0,
      cut: {
        empty: branchResult.cut.empty,
        retainedTurnCount: branchResult.cut.retainedTurnCount,
        retainedMessageCount: branchResult.cut.retainedMessageCount,
        ...(branchResult.cut.boundaryMessageId ? { boundaryMessageId: branchResult.cut.boundaryMessageId } : {}),
        ...(branchResult.cut.stopReason ? { stopReason: branchResult.cut.stopReason } : {}),
      },
    })
    persistForkReceiptResult(database, input.rootSessionId, input.parentSessionId, input.taskId, detailRef, plan, createdAt)
    return { ok: true, plan, detailRef }
  }

  // Portable mode: reconstruct sanitized public transcript.
  const portable = buildPortableSnapshot(branchResult.snapshot, input.childSessionId)
  const portableEmpty = branchResult.cut.empty || portable.snapshot.messages.length === 0
  const plan: FrozenAgentContextForkPlan = Object.freeze({
    modeRequested: 'portable',
    modeApplied: 'portable',
    fidelity: 'portable',
    routeScopeMatch,
    parentRouteDigest,
    childRouteDigest,
    sourceSessionId: input.parentSessionId,
    plannedSnapshot: portable.snapshot,
    matchedPrefixBytes: routeScopeMatch ? 0 : 'unknown',
    firstDivergence: routeScopeMatch ? 'portable_sanitized_projection' : 'cross_route_portable',
    omittedPrivateTypes: portable.omittedPrivateTypes,
    convertedGroups: portable.convertedGroups,
    cut: {
      empty: portableEmpty,
      retainedTurnCount: portable.snapshot.turns.length,
      retainedMessageCount: portable.snapshot.messages.length,
      ...(branchResult.cut.boundaryMessageId ? { boundaryMessageId: branchResult.cut.boundaryMessageId } : {}),
      ...(branchResult.cut.stopReason ? { stopReason: branchResult.cut.stopReason } : {}),
    },
  })
  persistForkReceiptResult(database, input.rootSessionId, input.parentSessionId, input.taskId, detailRef, plan, createdAt)
  return { ok: true, plan, detailRef }
}

function persistForkReceiptResult(
  database: Database.Database,
  rootSessionId: string,
  ownerSessionId: string,
  taskId: string,
  detailRef: string,
  plan: FrozenAgentContextForkPlan,
  createdAt: number,
): void {
  const receiptPayload = {
    mode_requested: plan.modeRequested,
    mode_applied: plan.modeApplied,
    fidelity: plan.fidelity,
    source_cut: plan.cut,
    route_scope_match: plan.routeScopeMatch,
    matched_prefix_bytes: plan.matchedPrefixBytes,
    first_divergence: plan.firstDivergence,
    omitted_private_types: plan.omittedPrivateTypes,
    converted_groups: plan.convertedGroups,
  }
  putImmutableAsyncResult(database, {
    resultRef: detailRef,
    rootSessionId,
    ownerSessionId,
    sourceKind: 'fork_receipt',
    sourceId: taskId,
    mediaType: 'application/json',
    structured: receiptPayload,
    summary: `Context ${plan.modeApplied} (${plan.fidelity}): ${plan.cut.retainedTurnCount} turn(s), ${plan.cut.retainedMessageCount} message(s)`,
    createdAt,
  })
}

export async function materializePlannedContextForkIntoChild(
  database: Database.Database,
  plan: FrozenAgentContextForkPlan,
  signal: AbortSignal,
): Promise<void> {
  if (!plan.plannedSnapshot || plan.cut.empty) return
  const storage = new HbsHarnessStorage({ resolveDatabase: () => database })
  const existing = await storage.load(plan.plannedSnapshot.id)
  if (existing) return
  if (plan.modeApplied === 'fork' && plan.sourceRevisionToken) {
    await storage.importSession({
      snapshot: plan.plannedSnapshot,
      expectedSource: { kind: 'source_revision', token: plan.sourceRevisionToken },
      signal,
    })
    return
  }
  await storage.importSession({
    snapshot: plan.plannedSnapshot,
    expectedSource: { kind: 'absent' },
    signal,
  })
}
