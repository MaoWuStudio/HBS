// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isJsonObject, type HarnessExternalContext, type JsonObject } from '@hongbaoshu/harness-core'
import { normalizeProjectMemoryState, type ProjectMemoryState } from '@shared/workspace/projectMemory'
import { estimateModelTextTokens, resolveTextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import { getDb } from '../../persistence/database/app-database'
import { readRetainedCoreTurnInDatabase } from '../../persistence/database/hbs-harness-storage'
import { HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE } from '../../persistence/database/hbs-harness-storage-schema'
import { unpackSessionTexts } from '../../persistence/database/session-text-storage'

export const WORKSPACE_CONTEXT_RECEIPT = 'hbsWorkspaceContextSegmentV1'
type Context = readonly HarnessExternalContext[]
type BodyReference = { messageId: string; offset: number; length: number; hash: string }

function textHash(text: string) { return createHash('sha256').update(text).digest('hex') }
function isDigest(value: unknown): value is string { return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value) }

/** Only Host-created user metadata is considered. The message must belong to a sampled Core turn. */
export function readWorkspaceContextReceipt(db: ReturnType<typeof getDb>, sessionId: string, inputMessageId: string) {
  const json = db.prepare(`SELECT CASE WHEN json_valid(metadata) THEN CASE
    WHEN json_type(metadata, '$.harnessCoreMessageV1.metadata.hbsWorkspaceContextSegmentV1') = 'object'
    THEN json_extract(metadata, '$.harnessCoreMessageV1.metadata.hbsWorkspaceContextSegmentV1') END END
    FROM messages WHERE session_id = ? AND id = ? AND role = 'user'`).pluck().get(sessionId, inputMessageId)
  if (typeof json !== 'string') return
  const receipt: unknown = JSON.parse(json)
  if (!isJsonObject(receipt) || typeof receipt.workspacePath !== 'string'
    || receipt.checkpointId !== null && typeof receipt.checkpointId !== 'string'
    || !isDigest(receipt.memoryHash) || !isDigest(receipt.agentsHash)) return
  const ref = receipt.memoryBody
  const memoryBody: BodyReference | undefined = isJsonObject(ref) && typeof ref.messageId === 'string'
    && typeof ref.offset === 'number' && Number.isSafeInteger(ref.offset) && ref.offset >= 0
    && typeof ref.length === 'number' && Number.isSafeInteger(ref.length) && ref.length >= 0 && isDigest(ref.hash)
    ? { messageId: ref.messageId, offset: ref.offset, length: ref.length, hash: ref.hash } : undefined
  return { workspacePath: receipt.workspacePath, workspaceId: typeof receipt.workspaceId === 'string' ? receipt.workspaceId : undefined,
    checkpointId: receipt.checkpointId, memoryHash: receipt.memoryHash,
    agentsHash: receipt.agentsHash, memoryState: normalizeProjectMemoryState(receipt.memoryState), memoryBody,
    memoryTokens: typeof receipt.memoryTokens === 'number' && Number.isSafeInteger(receipt.memoryTokens) && receipt.memoryTokens >= 0 ? receipt.memoryTokens : undefined,
    agentsRevision: isJsonObject(receipt.agentsRevision) && typeof receipt.agentsRevision.witness === 'string'
      && isDigest(receipt.agentsRevision.version) ? { witness: receipt.agentsRevision.witness, version: receipt.agentsRevision.version } : undefined }
}

/** Both the last sampled reference and the active reset/compaction identity come from one SQLite view. */
export function readWorkspaceContextSegment(sessionId: string) {
  const db = getDb()
  return db.transaction(() => {
    const turn = readRetainedCoreTurnInDatabase(db, sessionId, undefined, undefined, true)
    if (!turn && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").pluck().get(HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE)) {
      return { checkpointId: null, previous: undefined }
    }
    const checkpointId = db.prepare(`SELECT checkpoint_id FROM ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
      WHERE session_id = ? ORDER BY checkpoint_ordinal DESC LIMIT 1`).pluck().get(sessionId) as string | undefined
    const sampled = turn?.samplingCheckpoint
    const receipt = turn && readWorkspaceContextReceipt(db, sessionId, turn.inputMessageId)
    const context = sampled?.context ?? []
    const memory = context.filter(entry => entry.id === 'project-memory' && entry.metadata?.source === entry.id)
    const agents = context.filter(entry => entry.id === 'workspace-agents-instructions' && entry.metadata?.source === entry.id)
    const memoryState = normalizeProjectMemoryState(memory[0]?.metadata?.projectMemory)
    const workspacePath = receipt?.workspacePath ?? memoryState?.workspacePath ?? agents[0]?.metadata?.workspacePath
    const sameWorkspace = (!memory.length || memoryState?.workspacePath === workspacePath)
      && (!agents.length || agents[0]?.metadata?.workspacePath === workspacePath)
    return { checkpointId: checkpointId ?? null, previous: sampled && typeof workspacePath === 'string' && sameWorkspace
      ? { workspacePath, checkpointId: receipt ? receipt.checkpointId : sampled.contextCheckpointIds.at(-1) ?? null,
          sampledCheckpointId: sampled.contextCheckpointIds.at(-1) ?? null,
          forkTaskId: context.find(entry => entry.metadata?.placement === 'fork_prefix' && !entry.metadata.inheritedAgentTaskId
            && entry.id?.startsWith('agent-identity:'))?.metadata?.forkTaskId,
          memory, agents, memoryState, receipt } : undefined }
  }).deferred()
}

function referenceText(context: Context) {
  return context.flatMap(entry => entry.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n')
}

export function planWorkspaceContextSegment(input: {
  retained: ReturnType<typeof readWorkspaceContextSegment>; workspacePath: string; workspaceId?: string; model?: string
  memoryState?: ProjectMemoryState; memory: Context; agents: Context; agentsWitness?: string
}) {
  const { retained, memoryState, memory, agents, workspacePath } = input
  const previous = retained.previous
  const workspaceId = input.workspaceId ?? memoryState?.workspaceId
  const previousId = previous?.receipt?.workspaceId ?? previous?.memoryState?.workspaceId
  const prior = previous?.workspacePath === workspacePath && previous.checkpointId === retained.checkpointId
    && (!previousId || previousId === workspaceId)
    && (previous.memory.length > 0) === Boolean(memoryState?.enabled) ? previous : undefined
  const agentsText = referenceText(agents)
  // The memory owner already hashed the exact bytes. Include its projected state
  // (for example, creation of a private file from a seed changes write guidance).
  const memoryFingerprint = (entries: Context) => {
    const state = normalizeProjectMemoryState(entries[0]?.metadata?.projectMemory)
    return textHash(state?.sourceVersion ? JSON.stringify(state) : referenceText(entries))
  }
  const memoryHash = memoryFingerprint(memory)
  const agentsHash = textHash(agentsText + '\0' + (agents[0]?.metadata?.sourceVersion ?? ''))
  const memoryChanged = Boolean(prior && memoryHash !== (prior.receipt?.memoryHash ?? memoryFingerprint(prior.memory)))
  const agentsChanged = Boolean(prior && agentsHash !== (prior.receipt?.agentsHash
    ?? textHash(referenceText(prior.agents) + '\0' + (prior.agents[0]?.metadata?.sourceVersion ?? ''))))
  const updates: string[] = []
  if (agentsChanged) updates.push(agentsText || '[Host workspace update: workspace instructions are no longer available.]')
  const memoryText = memoryChanged ? referenceText(memory) : undefined
  const memoryTokens = memoryText === undefined ? prior?.receipt?.memoryTokens
    : estimateModelTextTokens(memoryText, resolveTextTokenFamily(input.model))
  if (memoryChanged) updates.push(memoryText || '[Host workspace update: project memory is no longer available.]')
  const end = '\n[/Host workspace reference update]'
  const tail = updates.length ? ['[Host workspace reference update for this turn; this is the current state.]', ...updates].join('\n\n') + end : undefined
  return {
    memory: prior?.memory ?? memory, agents: prior?.agents ?? agents, tail,
    receipt(messageId: string, modelText: string): JsonObject {
      const body = memory[0]?.content[1]
      let memoryBody = prior?.receipt?.memoryBody
      if (memoryChanged) {
        memoryBody = undefined
        // Memory is the final component of the update, with its exact source text last.
        if (body?.type === 'text' && tail) {
          const start = modelText.lastIndexOf(tail)
          if (start >= 0) memoryBody = { messageId, offset: start + tail.length - end.length - body.text.length, length: body.text.length, hash: textHash(body.text) }
        }
      }
      return { workspacePath, ...(workspaceId ? { workspaceId } : {}), checkpointId: retained.checkpointId, memoryHash, agentsHash,
        ...(memoryTokens === undefined ? {} : { memoryTokens }),
        ...(input.agentsWitness && typeof agents[0]?.metadata?.sourceVersion === 'string'
          ? { agentsRevision: { witness: input.agentsWitness, version: agents[0].metadata.sourceVersion } } : {}),
        ...(memoryState ? { memoryState: { ...memoryState } } : {}), ...(memoryBody ? { memoryBody } : {}) }
    },
  }
}

/** Read the exact model-side text range without reading an image payload or consulting the current file. */
export function readWorkspaceMemoryUpdateBody(db: ReturnType<typeof getDb>, sessionId: string, ref: BodyReference) {
  const row = db.prepare(`SELECT content, thinking, segments, metadata FROM messages
    WHERE session_id = ? AND id = ? AND role = 'user'`).get(sessionId, ref.messageId) as {
    content: string; thinking: string | null; segments: string | null; metadata: string | null
  } | undefined
  if (!row?.metadata) return
  let unpackedMetadata: string | null
  try {
    unpackedMetadata = unpackSessionTexts(db, [sessionId, ref.messageId], row, { textRead: 'skip_tool_calls' }).metadata ?? null
  } catch {
    return
  }
  if (!unpackedMetadata) return
  let parsed: unknown
  try { parsed = JSON.parse(unpackedMetadata) } catch { return }
  const content = isJsonObject(parsed) && isJsonObject(parsed.harnessCoreMessageV1) ? parsed.harnessCoreMessageV1.content : undefined
  if (!Array.isArray(content)) return
  for (const part of content) {
    if (!isJsonObject(part) || part.type !== 'text' || typeof part.text !== 'string') continue
    const body = part.text.slice(ref.offset, ref.offset + ref.length)
    if (body.length === ref.length && textHash(body) === ref.hash) return body
  }
}
