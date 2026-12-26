// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { measureSessionHistoryImages } from '../../persistence/database/session-image-storage'
import { getDb, getMessages, getSessionById, getSessionMetadata, type DbMessage } from '../../persistence/database/app-database'
import { readHbsHarnessCoreContextCheckpointsInDatabase } from '../../persistence/database/hbs-harness-storage'
import { HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE } from '../../persistence/database/hbs-harness-storage-schema'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from '../../persistence/database/product-visible-message-count'
import { createHarnessCoreContextCompactionFoldFromCheckpoint, readHarnessCoreContextCompactionSummary } from '../compaction/context-compaction-projection'
import { readLatestProjectMemoryLedger } from '../memory/project-memory-context'
import { resolveSessionRuntimeAssembly } from '../agents/agent-runtime-assembly'
import { resolveSessionCompaction } from '../agents/agent-runtime-context-policy'
import { loadConfig } from '../../config/config-store'
import { parseWorkspaceCollectionsSnapshot } from '@shared/workspace/workspaceCollections'
import { WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS } from '@shared/workspace/workspaceContextSummary'
import type {
  RuntimeLedgerActiveToolCallRef,
  RuntimeLedgerCompactionCheckpoint,
  RuntimeLedgerCompactionOverview,
  RuntimeLedgerSessionLineage,
  RuntimeLedgerWorkspaceFolder,
} from '@shared/runtime/runtimeContextLedgerContract'
import { readSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { defaultModelPromptProfile } from '@shared/prompts/prompt-envelope/compiler'
import { readRecordedSystemParts } from '../prompts/harness-tool-prefix'
import { buildChatDispatchSystemPromptEnvelope } from '../prompts/chat-dispatch-system-prompt-inventory'
import { readRetainedPromptReadback, systemPromptTokenTotal } from '../prompts/prompt-readback'
import { projectPromptContextDeclarations } from '../prompts/draft-prompt-context'
import { resolveEffectiveAgentRuntimePrompt } from '../prompts/agent-runtime-prompt'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { RUNTIME_CONTEXT_HYDRATION_AUTHORITY_INSTRUCTION } from './runtime-context-hydration'
import {
  readRuntimePromptModules,
  type RuntimePromptModuleReadback,
} from '../prompts/runtime-prompt-module-readback'
import { loadContextCompactionLedger, getContextCompactionLedgerPath } from '../compaction/context-compaction-store'
import {
  getRuntimeTurnCheckpointHistoryPath,
  loadRuntimeTurnCheckpointHistoryLedger,
} from '../sessions/runtime-turn-checkpoint-store'
import { resolveWorkspaceDocumentContextProjection } from '../../workspace/documents/document-context-policies'
import { listPlans } from '../../workspace/plans/plan-store-operations'
import { derivePlanScopeDescriptor } from '../plans/plan-scope'
import { selectContextCompactionSegmentsForAssembly } from '../compaction/context-compaction'
import {
  parseRuntimeTurnCheckpoint,
  RUNTIME_TURN_CHECKPOINT_METADATA_KEY,
} from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import {
  isRuntimeContextSourceActive,
  RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY,
  resolveActiveRuntimeContextSources,
  sortRuntimeContextSources,
} from '@shared/runtime/runtimeContextPolicy'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { buildRuntimeCommandSurface } from '@shared/tools/runtimeCommandSurface'
import { compileRuntimeToolSurface } from '@shared/tools/runtimeToolSurfaceCompiler'
import {
  buildCommandExecutionDiagnosticReadback,
} from '../../tools/runtime-command/diagnostics/command-execution-diagnostic-readback'
import { estimateModelTextTokens, resolveTextTokenFamily, type TextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import { estimateRuntimeContextLedgerHistoryTokens } from './runtime-context-ledger-token-estimate'
import {
  getRuntimeTraceSnapshotStore,
  type RuntimeTraceSnapshotReadbackSummary,
} from '../runtime-events/runtime-trace-snapshot-store'

export type RuntimeContextLedgerDetailLevel = 'summary' | 'prompt' | 'documents' | 'plan' | 'tools' | 'full'

function normalizeDetailLevel(value: unknown): RuntimeContextLedgerDetailLevel {
  return value === 'prompt'
    || value === 'documents'
    || value === 'plan'
    || value === 'tools'
    || value === 'full'
    ? value
    : 'summary'
}

function normalizeString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized || null
}

function normalizeWorkspacePath(value: unknown): string | null {
  const normalized = normalizeString(value)
  return normalized || null
}

function truncate(value: string | null | undefined, max = 1400): string {
  const normalized = value?.trim() ?? ''
  if (!normalized) return ''
  return normalized.length > max ? `${normalized.slice(0, max - 3)}...` : normalized
}

function normalizeAgentNameFromMetadata(metadata: Record<string, unknown>): string | null {
  const agentConfig = metadata.agentConfig && typeof metadata.agentConfig === 'object'
    ? metadata.agentConfig as Record<string, unknown>
    : null
  return normalizeString(agentConfig?.name)
    ?? normalizeString(metadata.agentName)
    ?? null
}

function countBy<T extends string>(values: T[]) {
  return values.reduce<Record<T, number>>((acc, value) => {
    acc[value] = (acc[value] ?? 0) + 1
    return acc
  }, {} as Record<T, number>)
}

function summarizeCapabilities(entries: RuntimeCapabilityEntry[]) {
  const risks = entries.map((entry) => entry.risk)
  const ready = entries.filter((entry) => entry.enabled && entry.mounted && entry.audit.executable).length
  return {
    total: entries.length,
    availability: {
      ready,
      unavailable: entries.length - ready,
    },
    risk: countBy(risks),
  }
}

function resolveWorkspacePathFromMetadata(metadata: Record<string, unknown>, fallback?: string | null) {
  return normalizeWorkspacePath(fallback)
    ?? normalizeWorkspacePath(metadata.preferredProjectPath)
    ?? normalizeWorkspacePath(metadata.preferredWorkspacePath)
    ?? null
}

function resolveSelectedRoute(input: {
  metadata: Record<string, unknown>
  backendType?: string | null
  apiProvider?: string | null
  model?: string | null
}) {
  const agentConfig = input.metadata.agentConfig && typeof input.metadata.agentConfig === 'object'
    ? input.metadata.agentConfig as Record<string, unknown>
    : {}
  return {
    backendType: normalizeString(input.backendType)
      ?? normalizeString(input.metadata.preferredBackendType)
      ?? normalizeString(input.metadata.backendType)
      ?? normalizeString(agentConfig.backendType),
    apiProvider: normalizeString(input.apiProvider)
      ?? normalizeString(input.metadata.preferredApiProvider)
      ?? normalizeString(input.metadata.apiProvider)
      ?? normalizeString(agentConfig.apiProvider),
    model: normalizeString(input.model)
      ?? normalizeString(input.metadata.preferredModelId)
      ?? normalizeString(input.metadata.model)
      ?? normalizeString(agentConfig.model),
  }
}

function pickCapabilityPreview(entries: RuntimeCapabilityEntry[]) {
  return entries.slice(0, 24).map((entry) => ({
    id: entry.id,
    name: entry.name,
    kind: entry.kind,
    risk: entry.risk,
    enabled: entry.enabled,
    mounted: entry.mounted,
    source: entry.sourceRef.name,
    auditState: entry.audit.state,
    reason: truncate(entry.audit.reason, 180),
  }))
}

function summarizePromptBlocks(blocks: RuntimePromptModuleReadback[], family: TextTokenFamily) {
  return blocks.map((block) => ({
    id: block.id,
    title: block.title,
    source: block.source,
    scope: block.scope,
    tags: block.tags,
    tokenBudgetHint: block.tokenBudgetHint,
      contentHash: block.contentHash,
      ...(block.readError ? { readError: block.readError } : {}),
    estimatedTokens: block.content === undefined ? block.tokenBudgetHint ?? 0 : estimateModelTextTokens(block.content, family),
    excerpt: truncate(block.content, 900),
  }))
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function readSessionMessageCount(session: unknown): number {
  const value = readRecord(session)?.messageCount
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

const MAX_INLINE_AGENTS_BYTES = 65_536
const MAX_SCANNED_AGENTS_BYTES = 512 * 1024

function normalizePathKey(value: string): string {
  const trimmed = value.replace(/[\\/]+$/u, '') || value
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function isInsideFolderRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const rootNorm = normalizePathKey(rootRealPath)
  const candidateNorm = normalizePathKey(candidateRealPath)
  if (rootNorm === candidateNorm) return true
  const relative = path.relative(rootNorm, candidateNorm)
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function readWorkspaceFolderInstructionsSync(
  folderPath: string,
  family: TextTokenFamily,
): RuntimeLedgerWorkspaceFolder['instructions'] {
  const missing = {
    present: false,
    estimatedTokens: 0,
    budgetTokens: WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS,
  }
  try {
    const rootRealPath = fs.realpathSync(folderPath)
    for (const fileName of ['AGENTS.md', 'CLAUDE.md'] as const) {
      const candidatePath = path.join(rootRealPath, fileName)
      let stat: fs.Stats
      try {
        stat = fs.statSync(candidatePath)
      } catch {
        continue
      }
      if (!stat.isFile() || stat.size === 0) continue
      const candidateRealPath = fs.realpathSync(candidatePath)
      if (!isInsideFolderRoot(rootRealPath, candidateRealPath)) continue
      if (stat.size > MAX_SCANNED_AGENTS_BYTES) {
        const notice = `Workspace ${fileName} exceeds the ${MAX_SCANNED_AGENTS_BYTES}-byte scan ceiling (${stat.size} bytes).`
        return {
          present: true,
          fileName,
          mode: 'index',
          totalLines: 0,
          estimatedTokens: estimateModelTextTokens(notice, family),
          budgetTokens: WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS,
          excerpt: notice,
          content: notice,
        }
      }
      const raw = fs.readFileSync(candidateRealPath)
      if (raw.includes(0)) continue
      const normalized = raw.toString('utf8').replace(/^\uFEFF/u, '').replace(/\r\n/g, '\n')
      const trimmed = normalized.trim()
      if (!trimmed) continue
      const lines = (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n')
      const estimatedTokens = estimateModelTextTokens(trimmed, family)
      const isInline = raw.byteLength <= MAX_INLINE_AGENTS_BYTES && estimatedTokens <= WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS
      const cleanedExcerpt = trimmed.replace(/\s+/g, ' ')
      const excerpt = cleanedExcerpt.length <= 180 ? cleanedExcerpt : `${cleanedExcerpt.slice(0, 180)}…`
      return {
        present: true,
        fileName,
        mode: isInline ? 'inline' : 'index',
        totalLines: lines.length,
        estimatedTokens: isInline ? estimatedTokens : Math.min(estimatedTokens, WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS),
        budgetTokens: WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS,
        excerpt,
        content: trimmed,
      }
    }
  } catch {
    // Unreadable or absent folder isolates cleanly without failing the ledger.
  }
  return missing
}

function resolveWorkspaceFoldersSync(
  workspacePath: string | null,
  metadata: Record<string, unknown>,
  family: TextTokenFamily,
): RuntimeLedgerWorkspaceFolder[] {
  const folderPaths: string[] = []
  const seen = new Set<string>()
  const addPath = (candidate: string | null | undefined) => {
    const normalized = normalizeString(candidate)
    if (!normalized) return
    const key = normalizePathKey(normalized)
    if (seen.has(key)) return
    seen.add(key)
    folderPaths.push(normalized)
  }
  try {
    const config = loadConfig()
    const workspaces = Array.isArray(config.workspaces) ? config.workspaces : []
    const byId = new Map<string, string>()
    for (const ws of workspaces) {
      if (ws && typeof ws.id === 'string' && typeof ws.path === 'string' && ws.path.trim()) {
        byId.set(ws.id, ws.path.trim())
      }
    }
    const collections = parseWorkspaceCollectionsSnapshot(config.workspaceCollections).collections
    const preferredCollectionId = normalizeString(metadata.preferredWorkspaceCollectionId)
    let matchedCollection = preferredCollectionId
      ? collections.find(entry => entry.id === preferredCollectionId)
      : undefined
    if (!matchedCollection && workspacePath) {
      const targetKey = normalizePathKey(workspacePath)
      const matchedWorkspace = workspaces.find(ws => ws && typeof ws.path === 'string' && normalizePathKey(ws.path) === targetKey)
      if (matchedWorkspace) {
        matchedCollection = collections.find(entry => entry.workspaceIds.includes(matchedWorkspace.id))
      }
    }
    if (matchedCollection) {
      for (const id of matchedCollection.workspaceIds) addPath(byId.get(id))
    }
  } catch {
    // Config read failure falls back to the single workspace path.
  }
  addPath(workspacePath)
  return folderPaths.map(folderPath => ({
    path: folderPath,
    name: path.basename(folderPath.replace(/[\\/]+$/u, '')) || folderPath,
    instructions: readWorkspaceFolderInstructionsSync(folderPath, family),
  }))
}

function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function extractProviderAnchorFromMessageMetadata(meta: Record<string, unknown> | null): {
  anchorTokens: number | null
  contextWindowTokens: number | null
} {
  if (!meta) return { anchorTokens: null, contextWindowTokens: null }
  const sources: Record<string, unknown>[] = [meta]
  const coreEnv = readRecord(meta.harnessCoreMessageV1)
  const observations = coreEnv && Array.isArray(coreEnv.modelMetadata) ? coreEnv.modelMetadata : []
  for (let i = observations.length - 1; i >= 0; i -= 1) {
    const obs = readRecord(observations[i])
    if (!obs) continue
    const val = obs.kind === 'hbs_provider_metadata' ? readRecord(obs.value) : obs
    if (val) sources.push(val)
  }
  let anchorTokens: number | null = null
  let contextWindowTokens: number | null = null
  for (const source of sources) {
    const budget = readRecord(source.runtimeContextBudget)
    if (budget) {
      if (contextWindowTokens === null && typeof budget.contextWindowTokens === 'number' && Number.isFinite(budget.contextWindowTokens) && budget.contextWindowTokens > 0) {
        contextWindowTokens = Math.round(budget.contextWindowTokens)
      }
      if (anchorTokens === null && typeof budget.estimatedPromptTokens === 'number' && Number.isFinite(budget.estimatedPromptTokens) && budget.estimatedPromptTokens >= 0) {
        anchorTokens = Math.round(budget.estimatedPromptTokens)
      }
    }
    const accounting = readRecord(source.contextAccounting)
    if (accounting) {
      if (accounting.stage === 'usage' && typeof accounting.anchorTokens === 'number' && Number.isFinite(accounting.anchorTokens) && accounting.anchorTokens >= 0) {
        anchorTokens = Math.round(accounting.anchorTokens)
      } else if (anchorTokens === null && typeof accounting.estimatedPromptTokens === 'number' && Number.isFinite(accounting.estimatedPromptTokens) && accounting.estimatedPromptTokens >= 0) {
        anchorTokens = Math.round(accounting.estimatedPromptTokens)
      }
    }
    const dispatch = readRecord(source.providerDispatchRecord)
    if (dispatch && anchorTokens === null && typeof dispatch.estimatedPromptTokens === 'number' && Number.isFinite(dispatch.estimatedPromptTokens) && dispatch.estimatedPromptTokens >= 0) {
      anchorTokens = Math.round(dispatch.estimatedPromptTokens)
    }
  }
  return { anchorTokens, contextWindowTokens }
}

function readSqliteCompactionAndLineage(
  sessionId: string,
  metadata: Record<string, unknown>,
  family: TextTokenFamily,
): {
  lineage: RuntimeLedgerSessionLineage
  compaction: RuntimeLedgerCompactionOverview
  activeDbMessages: DbMessage[]
  totalVisibleMessages: number | null
} {
  const parentSessionId = normalizeString(metadata.parentSessionId)
  const branchedFromMessageId = normalizeString(metadata.branchedFromMessageId)
  let branchBoundarySequence: number | null = null
  const checkpoints: RuntimeLedgerCompactionCheckpoint[] = []
  let activeDbMessages: DbMessage[] = []
  let totalVisibleMessages: number | null = null

  try {
    const db = getDb()
    const totalRow = db.prepare(`
      SELECT COUNT(*) AS count
      FROM messages
      WHERE session_id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
    `).get(sessionId) as { count?: number } | undefined
    if (typeof totalRow?.count === 'number' && Number.isSafeInteger(totalRow.count) && totalRow.count >= 0) {
      totalVisibleMessages = totalRow.count
    }

    if (branchedFromMessageId) {
      const boundaryRow = db.prepare(`
        SELECT history_sequence AS seq
        FROM messages
        WHERE session_id = ? AND id = ?
      `).get(sessionId, branchedFromMessageId) as { seq?: number } | undefined
      if (typeof boundaryRow?.seq === 'number' && Number.isSafeInteger(boundaryRow.seq) && boundaryRow.seq >= 0) {
        branchBoundarySequence = boundaryRow.seq
      }
    }

    const hasCheckpointsTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE),
    )
    const rawCheckpoints = hasCheckpointsTable
      ? (() => {
          try {
            return readHbsHarnessCoreContextCheckpointsInDatabase(db, sessionId)
          } catch {
            return []
          }
        })()
      : []

    const rangeCountStmt = db.prepare(`
      SELECT COUNT(*) AS count
      FROM messages
      WHERE session_id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
        AND history_sequence >= ? AND history_sequence <= ?
    `)
    const rangeFirstStmt = db.prepare(`
      SELECT id
      FROM messages
      WHERE session_id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
        AND history_sequence >= ? AND history_sequence <= ?
      ORDER BY history_sequence ASC LIMIT 1
    `)
    const rangeLastStmt = db.prepare(`
      SELECT id
      FROM messages
      WHERE session_id = ? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
        AND history_sequence >= ? AND history_sequence <= ?
      ORDER BY history_sequence DESC LIMIT 1
    `)

    for (let index = 0; index < rawCheckpoints.length; index += 1) {
      const cp = rawCheckpoints[index]!
      let summary = ''
      let trigger: 'manual' | 'automatic' = 'automatic'
      let sourceProjection: 'full' | 'tool_results' = 'full'
      let createdAt = typeof cp.createdAt === 'number' && Number.isFinite(cp.createdAt)
        ? new Date(cp.createdAt).toISOString()
        : ''
      try {
        const fold = createHarnessCoreContextCompactionFoldFromCheckpoint(cp)
        summary = fold.summary ?? ''
        trigger = fold.trigger === 'manual' ? 'manual' : 'automatic'
        sourceProjection = fold.sourceProjection === 'tool_results' ? 'tool_results' : 'full'
        if (fold.createdAt) createdAt = fold.createdAt
      } catch {
        try {
          summary = readHarnessCoreContextCompactionSummary(cp)
        } catch {
          summary = cp.summary.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').trim()
        }
        sourceProjection = cp.sourceProjection === 'tool_results' ? 'tool_results' : 'full'
      }
      const prevEnd = index > 0 ? rawCheckpoints[index - 1]!.sourceMessageCount : 0
      const startSequence = Math.max(1, prevEnd + 1)
      const endSequence = Math.max(startSequence, cp.sourceMessageCount)
      const countRow = rangeCountStmt.get(sessionId, startSequence, endSequence) as { count?: number } | undefined
      const firstRow = rangeFirstStmt.get(sessionId, startSequence, endSequence) as { id?: string } | undefined
      const lastRow = rangeLastStmt.get(sessionId, startSequence, endSequence) as { id?: string } | undefined
      checkpoints.push({
        id: cp.id,
        ordinal: index,
        createdAt,
        trigger,
        sourceProjection,
        summary,
        summaryTokens: estimateModelTextTokens(summary, family),
        startSequence,
        endSequence,
        visibleMessageCount: typeof countRow?.count === 'number' && Number.isSafeInteger(countRow.count) ? countRow.count : 0,
        firstVisibleMessageId: typeof firstRow?.id === 'string' ? firstRow.id : null,
        lastVisibleMessageId: typeof lastRow?.id === 'string' ? lastRow.id : null,
        estimatedTokensBefore: typeof cp.estimatedTokensBefore === 'number' && Number.isFinite(cp.estimatedTokensBefore) ? Math.max(0, Math.round(cp.estimatedTokensBefore)) : null,
        estimatedTokensAfter: typeof cp.estimatedTokensAfter === 'number' && Number.isFinite(cp.estimatedTokensAfter) ? Math.max(0, Math.round(cp.estimatedTokensAfter)) : null,
        inherited: branchBoundarySequence !== null && endSequence <= branchBoundarySequence,
      })
    }

    const latestFullCheckpoint = [...checkpoints].reverse().find(cp => cp.sourceProjection !== 'tool_results')
    const latestCheckpoint = checkpoints.at(-1)
    const afterSequence = latestFullCheckpoint?.endSequence ?? 0

    type ActiveRow = {
      id: string
      sessionId: string
      role: string
      content: string
      thinking: string | null
      toolCalls: string | null
      metadata: string | null
      historySequence: number | null
      timestamp: number
      isComplete: number
    }
    const activeRows = db.prepare(`
      SELECT
        id,
        session_id AS sessionId,
        role,
        content,
        thinking,
        tool_calls AS toolCalls,
        metadata,
        history_sequence AS historySequence,
        timestamp,
        is_complete AS isComplete
      FROM messages
      WHERE session_id = ? AND history_sequence > ?
      ORDER BY history_sequence ASC
    `).all(sessionId, afterSequence) as ActiveRow[]

    let visibleMessageCount = 0
    let firstVisibleMessageId: string | null = null
    let lastVisibleMessageId: string | null = null
    let conversationTokens = 0
    let toolResultTokens = 0
    let providerAnchorTokens: number | null = null
    let contextWindowTokens: number | null = null
    const collectedToolCalls: RuntimeLedgerActiveToolCallRef[] = []

    const activeVisibleRows: DbMessage[] = []
    for (const row of activeRows) {
      const parsedMeta = parseJsonObjectSafe(row.metadata)
      const coreEnv = parsedMeta ? readRecord(parsedMeta.harnessCoreMessageV1) : null
      if (row.role === 'tool') {
        const toolText = typeof row.content === 'string' ? row.content : ''
        if (toolText) {
          toolResultTokens += estimateModelTextTokens(toolText, family)
        } else if (coreEnv && Array.isArray(coreEnv.content)) {
          const coreText = coreEnv.content
            .map(part => (readRecord(part)?.type === 'text' && typeof readRecord(part)?.text === 'string' ? String(readRecord(part)!.text) : ''))
            .join('\n')
          if (coreText) toolResultTokens += estimateModelTextTokens(coreText, family)
        }
        continue
      }
      const coreMeta = coreEnv ? readRecord(coreEnv.metadata) : null
      const isNestedHistoryOnly = Boolean(
        row.role === 'assistant'
        && coreEnv?.modelVisibility === 'history_only'
        && readRecord(coreMeta?.harnessNestedToolSourceV1)?.parentCallId,
      )
      if (isNestedHistoryOnly) continue

      visibleMessageCount += 1
      if (!firstVisibleMessageId) firstVisibleMessageId = row.id
      lastVisibleMessageId = row.id
      activeVisibleRows.push({
        id: row.id,
        sessionId: row.sessionId,
        role: row.role as DbMessage['role'],
        content: row.content,
        thinking: row.thinking ?? undefined,
        toolCalls: row.toolCalls ?? undefined,
        metadata: row.metadata ?? undefined,
        historySequence: row.historySequence ?? undefined,
        timestamp: row.timestamp,
        isComplete: row.isComplete !== 0,
      })

      if (row.role === 'user' || row.role === 'assistant') {
        conversationTokens += estimateModelTextTokens(row.content, family)
      }
      if (row.toolCalls) {
        try {
          const calls = JSON.parse(row.toolCalls) as unknown
          if (Array.isArray(calls)) {
            for (const rawCall of calls) {
              const call = readRecord(rawCall)
              if (!call || typeof call.id !== 'string' || typeof call.name !== 'string') continue
              const hasResult = call.result !== undefined && call.result !== null
              collectedToolCalls.push({
                messageId: row.id,
                callId: call.id,
                name: call.name,
                hasResult,
              })
              if (hasResult && !coreEnv) {
                const serialized = typeof call.result === 'string' ? call.result : JSON.stringify(call.result)
                toolResultTokens += estimateModelTextTokens(serialized, family)
              }
            }
          }
        } catch {
          // Ignore malformed legacy toolCalls JSON.
        }
      }
    }

    for (let index = activeRows.length - 1; index >= 0; index -= 1) {
      const row = activeRows[index]!
      if (row.role !== 'assistant') continue
      const parsedMeta = parseJsonObjectSafe(row.metadata)
      const extracted = extractProviderAnchorFromMessageMetadata(parsedMeta)
      if (providerAnchorTokens === null && extracted.anchorTokens !== null) {
        providerAnchorTokens = extracted.anchorTokens
      }
      if (contextWindowTokens === null && extracted.contextWindowTokens !== null) {
        contextWindowTokens = extracted.contextWindowTokens
      }
      if (providerAnchorTokens !== null && contextWindowTokens !== null) break
    }

    activeDbMessages = activeVisibleRows
    return {
      lineage: {
        parentSessionId,
        branchedFromMessageId,
        branchBoundarySequence,
      },
      compaction: {
        checkpoints,
        activeWindow: {
          afterSequence,
          visibleMessageCount,
          firstVisibleMessageId,
          lastVisibleMessageId,
          conversationTokens,
          toolResultTokens,
          activeSummaryTokens: latestCheckpoint?.summaryTokens ?? 0,
          providerAnchorTokens,
          contextWindowTokens,
          activeToolCalls: collectedToolCalls.slice(-120),
        },
      },
      activeDbMessages,
      totalVisibleMessages,
    }
  } catch {
    return {
      lineage: {
        parentSessionId,
        branchedFromMessageId,
        branchBoundarySequence,
      },
      compaction: {
        checkpoints: [],
        activeWindow: {
          afterSequence: 0,
          visibleMessageCount: 0,
          firstVisibleMessageId: null,
          lastVisibleMessageId: null,
          conversationTokens: 0,
          toolResultTokens: 0,
          activeSummaryTokens: 0,
          providerAnchorTokens: null,
          contextWindowTokens: null,
          activeToolCalls: [],
        },
      },
      activeDbMessages: [],
      totalVisibleMessages: null,
    }
  }
}

function summarizeRuntimeCheckpoint(runtimeCheckpoint: NonNullable<ReturnType<typeof parseRuntimeTurnCheckpoint>>) {
  return {
    version: runtimeCheckpoint.version,
    id: runtimeCheckpoint.id,
    sessionId: runtimeCheckpoint.sessionId,
    status: runtimeCheckpoint.status,
    createdAt: runtimeCheckpoint.createdAt,
    updatedAt: runtimeCheckpoint.updatedAt,
    workspacePath: runtimeCheckpoint.workspacePath ?? '',
    backendType: runtimeCheckpoint.backendType ?? '',
    apiProvider: runtimeCheckpoint.apiProvider ?? '',
    model: runtimeCheckpoint.model ?? '',
    historyMessageCount: runtimeCheckpoint.historyMessageCount,
    retainedMessageCount: runtimeCheckpoint.retainedMessageCount,
    estimatedInputTokens: runtimeCheckpoint.estimatedInputTokens,
    estimatedRetainedTokens: runtimeCheckpoint.estimatedRetainedTokens,
    compactionSegmentIds: runtimeCheckpoint.compactionSegmentIds,
    supersedesCheckpointIds: runtimeCheckpoint.supersedesCheckpointIds ?? [],
    supersededByCheckpointId: runtimeCheckpoint.supersededByCheckpointId ?? '',
    recoverySourceCheckpointId: runtimeCheckpoint.recoverySourceCheckpointId ?? '',
    recoveryPromptInjectedAt: runtimeCheckpoint.recoveryPromptInjectedAt ?? '',
    currentUserPreview: runtimeCheckpoint.currentUserPreview ?? '',
    responsePreview: runtimeCheckpoint.responsePreview ?? '',
    errorMessage: runtimeCheckpoint.errorMessage ?? '',
    reason: runtimeCheckpoint.reason ?? '',
  }
}

function readRuntimeTraceSnapshotReadbackSummaries(sessionId: string): RuntimeTraceSnapshotReadbackSummary[] {
  try {
    return getRuntimeTraceSnapshotStore().listRuntimeTraceSnapshotSummaries(sessionId)
  } catch {
    return []
  }
}

function buildRuntimeTraceReadback(summaries: RuntimeTraceSnapshotReadbackSummary[]) {
  const recent = summaries.slice(0, 12).map((summary) => ({
    traceId: summary.traceId,
    messageId: summary.messageId,
    target: summary.target,
    createdAt: summary.createdAt,
    completedAt: summary.completedAt ?? null,
    eventCount: summary.eventCount,
    runtimeEventDraftCount: summary.runtimeEventDraftCount,
    eventKinds: [...summary.eventKinds],
    eventPhases: [...summary.eventPhases],
  }))
  return {
    schemaVersion: 1,
    source: 'runtime_trace_snapshot_readbacks' as const,
    modelVisible: false,
    canCreateRuntimeEvent: false,
    canExpandToolSurface: false,
    summaryCount: summaries.length,
    totalEventCount: summaries.reduce((sum, summary) => sum + summary.eventCount, 0),
    runtimeEventDraftCarrierCount: summaries.reduce(
      (sum, summary) => sum + summary.runtimeEventDraftCount,
      0,
    ),
    targets: countBy(summaries.map((summary) => summary.target)),
    eventKinds: countBy(summaries.flatMap((summary) => summary.eventKinds)),
    eventPhases: countBy(summaries.flatMap((summary) => summary.eventPhases)),
    recent,
  }
}

export function resolveRuntimeCheckpointLedger(input: { sessionId: string }) {
  const metadata = getSessionMetadata(input.sessionId) ?? {}
  const runtimeCheckpoint = parseRuntimeTurnCheckpoint(metadata[RUNTIME_TURN_CHECKPOINT_METADATA_KEY] ?? null)
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    runtimeCheckpoint: runtimeCheckpoint ? summarizeRuntimeCheckpoint(runtimeCheckpoint) : null,
  }
}

export function sessionLedgerAssembly(input: {
  sessionId: string; workspacePath?: string | null; backendType?: string | null; apiProvider?: string | null; model?: string | null
}, metadata: Record<string, unknown>, includeRuntimeAssembly: boolean) {
  const workspacePath = resolveWorkspacePathFromMetadata(metadata, input.workspacePath)
  const selected = readSessionExecutionRoute(metadata)
  const requestedRoute = resolveSelectedRoute({ metadata, backendType: input.backendType ?? selected?.backendType,
    apiProvider: input.apiProvider ?? selected?.apiProvider, model: input.model ?? selected?.model })
  const hasScene = String(metadata.sessionProfile).startsWith('secretary-') || metadata.sessionProfile === 'extension-agent' || metadata.workspaceSlot !== undefined || metadata.extensionAssistantApp !== undefined || metadata.preferredWorkspaceCollectionId !== undefined
  const runtimeAssembly = includeRuntimeAssembly || hasScene
    ? resolveSessionRuntimeAssembly(input.sessionId, {
        workspacePath,
        metadata, persistMetadata: false,
        ...(requestedRoute.model && { route: requestedRoute }),
      })
    : null
  return { workspacePath, selected, runtimeAssembly }
}

export function resolveRuntimeContextLedger(input: {
  sessionId: string
  workspacePath?: string | null
  detailLevel?: RuntimeContextLedgerDetailLevel
  backendType?: string | null
  apiProvider?: string | null
  model?: string | null
}) {
  const detailLevel = normalizeDetailLevel(input.detailLevel)
  const includeRuntimeAssembly = detailLevel === 'full' || detailLevel === 'prompt' || detailLevel === 'tools'
  const includePromptDetails = detailLevel === 'full' || detailLevel === 'prompt'
  const includeDocuments = detailLevel === 'full' || detailLevel === 'documents'
  const includePlan = detailLevel === 'full' || detailLevel === 'plan'
  const includeTools = detailLevel === 'full' || detailLevel === 'tools'
  const includeFullHistory = detailLevel === 'full'
  const metadata = getSessionMetadata(input.sessionId) ?? {}
  const session = getSessionById(input.sessionId)
  const { workspacePath, selected, runtimeAssembly } = sessionLedgerAssembly(input, metadata, includeRuntimeAssembly)
  const hasSessionPolicyOverride = Boolean(metadata[RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY])
  const compaction = runtimeAssembly?.compactionPrompt ? runtimeAssembly : resolveSessionCompaction(loadConfig(), metadata,
    undefined, undefined, undefined, { sessionId: input.sessionId, workspacePath })
  const runtimeContextPolicy = runtimeAssembly?.runtimeContextPolicy ?? compaction.runtimeContextPolicy
  const activeContextSources = resolveActiveRuntimeContextSources(runtimeContextPolicy)
  const agentPresetSourceEnabled = isRuntimeContextSourceActive(runtimeContextPolicy, 'agent-preset')
  const promptLibrarySourceEnabled = isRuntimeContextSourceActive(runtimeContextPolicy, 'prompt-library')
  const documentsSourceEnabled = isRuntimeContextSourceActive(runtimeContextPolicy, 'documents')
  const planSourceEnabled = isRuntimeContextSourceActive(runtimeContextPolicy, 'plan')
  const toolsSourceEnabled = isRuntimeContextSourceActive(runtimeContextPolicy, 'tools')
  const contextScopePrompt = includePromptDetails && !runtimeAssembly?.modelTuning?.disabledPromptBlockIds.includes('context-scope') ? RUNTIME_CONTEXT_HYDRATION_AUTHORITY_INSTRUCTION : ''
  const documents = includeDocuments && documentsSourceEnabled
    ? resolveWorkspaceDocumentContextProjection(workspacePath)
    : null
  const promptBlockIds = agentPresetSourceEnabled
    ? runtimeAssembly?.promptAssemblySnapshot?.resolvedPromptModuleIds
      ?? []
    : []
  const promptBlocks = includePromptDetails && promptBlockIds.length > 0
    ? readRuntimePromptModules({ ids: promptBlockIds, workspacePath, sessionId: input.sessionId })
    : []
  const sessionAgentName = normalizeAgentNameFromMetadata(metadata)
  const sessionPlan = includePlan && planSourceEnabled ? listPlans({ scope: 'session', sessionId: input.sessionId }).focus : null
  const globalPlan = includePlan && planSourceEnabled ? listPlans({ scope: 'global' }).focus : null
  const focusedPlan = includePlan && planSourceEnabled
    ? sessionPlan ?? globalPlan
    : null
  const planScope = includePlan && planSourceEnabled
    ? derivePlanScopeDescriptor(focusedPlan, {
        sessionId: input.sessionId,
      })
    : null
  const capabilityBroker = getCapabilityBroker()
  const retained = includePromptDetails
    ? capabilityBroker.getPromptReadback(input.sessionId) ?? readRetainedPromptReadback(input.sessionId, metadata) : undefined
  const recorded = includePromptDetails && !retained ? readRecordedSystemParts(input.sessionId, metadata) : undefined
  const route = retained?.route ?? recorded?.route ?? resolveSelectedRoute({
    metadata,
    backendType: input.backendType ?? selected?.backendType ?? runtimeAssembly?.route?.backendType,
    apiProvider: input.apiProvider ?? selected?.apiProvider ?? runtimeAssembly?.route?.apiProvider,
    model: input.model ?? selected?.model ?? runtimeAssembly?.route?.model,
  })
  const family = resolveTextTokenFamily(route.model)
  const sqliteHistory = includeFullHistory
    ? readSqliteCompactionAndLineage(input.sessionId, metadata, family)
    : null
  // When Core checkpoints exist, only inspect post-checkpoint active messages so
  // 4,000+ message sessions never stall Main deserializing superseded history.
  const messages = includeFullHistory
    ? (sqliteHistory && sqliteHistory.compaction.checkpoints.length > 0
        ? sqliteHistory.activeDbMessages
        : getMessages(input.sessionId, { imageRead: 'text' }))
    : []
  const workspaceFolders = includeDocuments || includeFullHistory
    ? resolveWorkspaceFoldersSync(workspacePath, metadata, family)
    : undefined
  const runtimeAssemblyToolsSourceEnabled = toolsSourceEnabled && Boolean(runtimeAssembly)
  const rawCapabilities = runtimeAssemblyToolsSourceEnabled
    ? runtimeAssembly?.capabilityEntries ?? []
    : []
  const capabilityEntries = rawCapabilities
  const permittedTools = runtimeAssemblyToolsSourceEnabled
    ? runtimeAssembly?.permittedTools ?? []
    : []
  const compiledToolSurface = compileRuntimeToolSurface({
    requestedAllowedTools: permittedTools,
    requestedAllowedToolsSource: 'profile-default',
    capabilityEntries,
    toolsSourceEnabled: runtimeAssemblyToolsSourceEnabled,
    source: 'runtime-context-ledger',
  })
  const commandSurface = runtimeAssemblyToolsSourceEnabled
    ? buildRuntimeCommandSurface({
        capabilities: compiledToolSurface.capabilityEntries,
        scope: {
          sessionId: input.sessionId,
          ...(workspacePath ? { workspacePath } : {}),
        },
        limit: 48,
      })
    : null
  const requestPrefix = includeTools ? capabilityBroker.getHarnessCoreRequestPrefix(input.sessionId) : undefined
  const requestSnapshot = requestPrefix ? {
    ...(requestPrefix.providerDeclaration ? { providerDeclaration: requestPrefix.providerDeclaration } : {}),
    tools: requestPrefix.tools.map(tool => ({ name: tool.name,
    revision: createHash('sha256').update(`current-tool-definition\0${tool.name}\0${JSON.stringify(tool, null, 2)}`).digest('hex'),
  })) } : null
  const latestCommandExecutionDiagnosticSnapshot = includeTools
    ? capabilityBroker.getCommandExecutionDiagnosticSnapshot(input.sessionId) ?? null
    : null
  const commandExecutionDiagnostics = includeTools
    ? buildCommandExecutionDiagnosticReadback({
        latestSnapshot: latestCommandExecutionDiagnosticSnapshot,
      })
    : null
  const runtimeTraceReadback = includeTools
    ? buildRuntimeTraceReadback(readRuntimeTraceSnapshotReadbackSummaries(input.sessionId))
    : null
  const estimateTokens = (text?: string | null) => estimateModelTextTokens(text ?? undefined, family)
  const promptBlockSummaries = summarizePromptBlocks(promptBlocks, family)
  const chatDispatchSystemPromptMirror = includePromptDetails
    ? capabilityBroker.getChatDispatchSystemPromptMirror(input.sessionId) ?? null
    : null
  const providerTurnSettlementProjection = includePromptDetails
    ? capabilityBroker.getProviderTurnSettlementProjection(input.sessionId) ?? null
    : null
  const promptBlockTokens = promptBlockSummaries.reduce((sum, block) => sum + block.estimatedTokens, 0)
  const effectivePromptSegments = !includePromptDetails ? [] : retained?.effectivePromptSegments ?? (recorded
    ? buildChatDispatchSystemPromptEnvelope(recorded.parts, { personaSections: runtimeAssembly?.promptParts.sections,
      modelTuning: runtimeAssembly?.modelTuning, modelProfile: defaultModelPromptProfile({ ...route, provider: route.apiProvider }) })
    : projectPromptContextDeclarations(route, runtimeAssembly, workspacePath, loadConfig(), { sessionId: input.sessionId })).effectivePromptSegments
  const systemPromptTokens = includePromptDetails ? systemPromptTokenTotal(effectivePromptSegments) : capabilityBroker.getPromptReadbackTokens(input.sessionId)
  const documentTokens = documents?.pinned.reduce((sum, entry) => sum + estimateTokens(entry.excerpt), 0) ?? 0
  const contextScopeTokens = estimateTokens(contextScopePrompt)
  const promptAppendTokens = runtimeAssembly
    ? estimateTokens(resolveEffectiveAgentRuntimePrompt(runtimeAssembly).append) : 0
  const historyTokens = estimateRuntimeContextLedgerHistoryTokens(messages, family)
  // Project-memory ledger inspection deserializes the full Core turn snapshot;
  // skip it on `summary` reads (such as composer compaction controls) where
  // `projectMemory` is unused so 2,000+ message sessions open without blocking Main.
  const projectMemory = includeFullHistory
    ? (() => { try { return readLatestProjectMemoryLedger(input.sessionId) } catch { return null } })()
    : null
  const runtimeCheckpoint = parseRuntimeTurnCheckpoint(metadata[RUNTIME_TURN_CHECKPOINT_METADATA_KEY] ?? null)
  const compactionLedger = includeFullHistory ? (() => {
    if (!workspacePath) {
      return null
    }
    try {
      return loadContextCompactionLedger(workspacePath)
    } catch {
      return null
    }
  })() : null
  const checkpointHistoryLedger = includeFullHistory ? (() => {
    if (!workspacePath) {
      return null
    }
    try {
      return loadRuntimeTurnCheckpointHistoryLedger(workspacePath, input.sessionId)
    } catch {
      return null
    }
  })() : null
  const selectedCompactionSegments = compactionLedger
    ? selectContextCompactionSegmentsForAssembly({
        currentSessionId: input.sessionId,
        parentSessionId: normalizeString(metadata.parentSessionId) ?? undefined,
        rootSessionId: normalizeString(metadata.rootSessionId) ?? input.sessionId,
        segments: compactionLedger.segments,
        attachmentEdges: compactionLedger.attachmentEdges,
        maxSegments: 6,
      })
    : []

  const effectiveTotalMessageCount = includeFullHistory
    ? (sqliteHistory?.totalVisibleMessages ?? Math.max(readSessionMessageCount(session), messages.length))
    : readSessionMessageCount(session)

  return {
    version: 1,
    detailLevel,
    projectMemory,
    ...(sqliteHistory ? { lineage: sqliteHistory.lineage, compaction: sqliteHistory.compaction } : {}),
    generatedAt: new Date().toISOString(),
    session: {
      id: input.sessionId,
      title: session?.title ?? input.sessionId,
      messageCount: effectiveTotalMessageCount,
    },
    workspace: {
      path: workspacePath,
      ...(workspaceFolders ? { folders: workspaceFolders } : {}),
    },
    route: {
      ...route,
    },
    contextPolicy: {
      profileId: runtimeAssembly?.promptAssemblySnapshot?.profileId ?? null,
      profileName: runtimeAssembly?.promptAssemblySnapshot?.profileName ?? null,
      scope: hasSessionPolicyOverride ? 'session' : 'profile',
      globalTokenBudget: runtimeContextPolicy.globalTokenBudget,
      ...(compaction.compactionPrompt && { compactionPrompt: compaction.compactionPrompt }),
      ...(runtimeContextPolicy.compaction ? { compaction: runtimeContextPolicy.compaction } : {}),
      activeSources: activeContextSources,
      sources: sortRuntimeContextSources(runtimeContextPolicy.sources),
      updatedAt: runtimeContextPolicy.updatedAt ?? null,
    },
    stats: {
      ...(systemPromptTokens === undefined ? {} : { systemPromptTokens }),
      estimatedTotalTokens: (systemPromptTokens ?? 0) + historyTokens + (projectMemory?.estimatedTokens ?? 0),
      contextScopeTokens,
      promptAppendTokens,
      promptBlockTokens,
      documentTokens,
      historyTokens,
      ...(includeFullHistory ? { historyImages: measureSessionHistoryImages(getDb(), messages) } : {}),
      historyMessages: effectiveTotalMessageCount,
    },
    prompt: {
      profileId: runtimeAssembly?.promptAssemblySnapshot?.profileId ?? null,
      profileName: runtimeAssembly?.promptAssemblySnapshot?.profileName ?? sessionAgentName,
      libraryAccessEnabled: promptLibrarySourceEnabled,
      resolvedPromptModuleIds: agentPresetSourceEnabled
        ? runtimeAssembly?.promptAssemblySnapshot?.resolvedPromptModuleIds ?? []
        : [],
      resolvedPromptModules: agentPresetSourceEnabled
        ? runtimeAssembly?.promptAssemblySnapshot?.resolvedPromptModules ?? []
        : [],
      skippedPromptModuleIds: runtimeAssembly?.promptAssemblySnapshot?.skippedPromptModuleIds ?? [],
      unresolvedPromptModuleIds: agentPresetSourceEnabled ? runtimeAssembly?.promptAssemblySnapshot?.unresolvedPromptModuleIds ?? [] : [],
      promptModuleReadErrors: agentPresetSourceEnabled ? runtimeAssembly?.promptAssemblySnapshot?.promptModuleReadErrors ?? [] : [],
      disabledPromptModuleIds: agentPresetSourceEnabled
        ? runtimeAssembly?.promptAssemblySnapshot?.disabledPromptModuleIds ?? []
        : [],
      hashes: agentPresetSourceEnabled && runtimeAssembly?.promptAssemblySnapshot
        ? {
            baseSystemPromptHash: runtimeAssembly.promptAssemblySnapshot.baseSystemPromptHash,
            promptModuleContentHash: runtimeAssembly.promptAssemblySnapshot.promptModuleContentHash,
            compiledSystemPromptHash: runtimeAssembly.promptAssemblySnapshot.compiledSystemPromptHash,
          }
        : null,
      blocks: promptBlockSummaries,
      ...(includePromptDetails ? { effectivePromptSegments, segmentBasis: retained || recorded ? 'sampled' : 'configuration' } : {}),
      chatDispatchSystemPromptMirror: chatDispatchSystemPromptMirror
        ? {
            schemaVersion: chatDispatchSystemPromptMirror.schemaVersion,
            source: chatDispatchSystemPromptMirror.source,
            compiledSystemPromptHash: chatDispatchSystemPromptMirror.compiledSystemPromptHash,
            compiledSystemPromptLength: chatDispatchSystemPromptMirror.compiledSystemPromptLength,
            blockCount: chatDispatchSystemPromptMirror.blocks.length,
            cacheProjection: {
              expectedStableThrough: chatDispatchSystemPromptMirror.cacheProjection.expectedStableThrough,
              lastTurnDeltaBlocks: [...chatDispatchSystemPromptMirror.cacheProjection.lastTurnDeltaBlocks],
              blockHashes: chatDispatchSystemPromptMirror.cacheProjection.blockHashes.map((block) => ({
                index: block.index,
                sourceSegments: [...block.sourceSegments],
                cacheAffinity: block.cacheAffinity,
                hash: block.hash,
                cumulativeHash: block.cumulativeHash,
              })),
            },
            ...(chatDispatchSystemPromptMirror.promptEnvelopeSnapshot
              ? { promptEnvelopeSnapshot: chatDispatchSystemPromptMirror.promptEnvelopeSnapshot }
              : {}),
            ...(chatDispatchSystemPromptMirror.providerMessageOverlays
              ? {
                  providerMessageOverlays: {
                    schemaVersion: chatDispatchSystemPromptMirror.providerMessageOverlays.schemaVersion,
                    source: chatDispatchSystemPromptMirror.providerMessageOverlays.source,
                    blockCount: chatDispatchSystemPromptMirror.providerMessageOverlays.blocks.length,
                    blocks: chatDispatchSystemPromptMirror.providerMessageOverlays.blocks.map((block) => ({
                      id: block.id,
                      source: block.source,
                      role: block.role,
                      providerPayload: block.providerPayload,
                      placement: block.placement,
                      cacheProjection: block.cacheProjection,
                      effectiveMutability: block.effectiveMutability,
                      effectiveCacheAffinity: block.effectiveCacheAffinity,
                      stableCacheEligible: block.stableCacheEligible,
                      present: block.present,
                      textLength: block.textLength ?? null,
                      contentHash: block.contentHash ?? null,
                    })),
                  },
                }
              : {}),
            blocks: chatDispatchSystemPromptMirror.blocks.map((block) => ({
              id: block.id,
              source: block.source,
              placement: block.placement,
              cacheProjection: block.cacheProjection,
              effectiveMutability: block.effectiveMutability,
              effectiveCacheAffinity: block.effectiveCacheAffinity,
              stableCacheEligible: block.stableCacheEligible,
              present: block.present,
              textLength: block.textLength ?? null,
              contentHash: block.contentHash ?? null,
            })),
          }
        : null,
      providerTurnSettlementProjection: providerTurnSettlementProjection
        ? {
            schemaVersion: providerTurnSettlementProjection.schemaVersion,
            source: providerTurnSettlementProjection.source,
            settlement: { ...providerTurnSettlementProjection.settlement },
            eventCount: providerTurnSettlementProjection.events.length,
            events: providerTurnSettlementProjection.events.map((event) => ({
              kind: event.kind,
              sourceChunkType: event.sourceChunkType,
              toolFactAuthority: event.toolFactAuthority,
              canCreateHbsToolFact: event.canCreateHbsToolFact,
              ...(typeof event.textLength === 'number' ? { textLength: event.textLength } : {}),
              ...(event.contentHash ? { contentHash: event.contentHash } : {}),
              ...(event.providerCallId ? { providerCallId: event.providerCallId } : {}),
              ...(event.toolName ? { toolName: event.toolName } : {}),
              ...(event.runtimeStatus ? { runtimeStatus: event.runtimeStatus } : {}),
              ...(event.finishReason ? { finishReason: event.finishReason } : {}),
              ...(event.errorCode ? { errorCode: event.errorCode } : {}),
              ...(typeof event.httpStatus === 'number' ? { httpStatus: event.httpStatus } : {}),
            })),
          }
        : null,
    },
    documents: documents
      ? {
          manifestPath: documents.manifestPath,
          pinned: documents.pinned,
          excluded: documents.excluded,
        }
      : {
          manifestPath: null,
          pinned: [],
          excluded: [],
        },
    runtimeCheckpoint: runtimeCheckpoint ? summarizeRuntimeCheckpoint(runtimeCheckpoint) : null,
    runtimeCheckpointHistory: {
      historyPath: workspacePath ? getRuntimeTurnCheckpointHistoryPath(workspacePath, input.sessionId) : null,
      totalEntries: checkpointHistoryLedger?.entries.length ?? 0,
      recentEntries: checkpointHistoryLedger?.entries.slice(0, 12).map((entry) => ({
        id: entry.id,
        checkpointId: entry.checkpointId,
        event: entry.event,
        status: entry.status,
        recordedAt: entry.recordedAt,
        supersededByCheckpointId: entry.supersededByCheckpointId ?? '',
        reason: entry.reason ?? '',
        updatedAt: entry.checkpoint.updatedAt,
        estimatedRetainedTokens: entry.checkpoint.estimatedRetainedTokens,
        compactionSegmentIds: entry.checkpoint.compactionSegmentIds,
        recoverySourceCheckpointId: entry.checkpoint.recoverySourceCheckpointId ?? '',
      })) ?? [],
    },
    contextCompaction: {
      ledgerPath: workspacePath ? getContextCompactionLedgerPath(workspacePath) : null,
      totalSegments: compactionLedger?.segments.length ?? 0,
      totalAttachmentEdges: compactionLedger?.attachmentEdges.length ?? 0,
      selectedForAssemblyCount: selectedCompactionSegments.length,
      selectedForAssembly: selectedCompactionSegments.map((segment) => ({
        id: segment.id,
        channel: segment.channel,
        trigger: segment.trigger,
        scope: segment.scope,
        createdAt: segment.createdAt,
        createdBy: segment.createdBy,
        sourceRefs: segment.sourceRefs.slice(0, 4),
        summary: truncate(segment.summary, 600),
        structured: segment.structured ?? null,
        tokenStats: segment.tokenStats ?? null,
        quality: segment.quality ?? null,
      })),
    },
    plan: {
      includedInContextScope: false,
      sessionPlan: sessionPlan
        ? {
            id: sessionPlan.metadata?.id ?? null,
            title: sessionPlan.metadata?.title ?? 'Untitled Plan',
            status: sessionPlan.metadata?.status ?? 'active',
            stepCount: sessionPlan.steps?.length ?? 0,
          }
        : null,
      globalPlan: globalPlan
        ? {
            id: globalPlan.metadata?.id ?? null,
            title: globalPlan.metadata?.title ?? 'Untitled Plan',
            status: globalPlan.metadata?.status ?? 'active',
            stepCount: globalPlan.steps?.length ?? 0,
          }
        : null,
      scope: planScope,
    },
    tools: {
      requestSnapshot,
      allowedTools: compiledToolSurface.allowedTools,
      compiledSurface: {
        schemaVersion: compiledToolSurface.schemaVersion,
        source: compiledToolSurface.source,
        toolsSourceEnabled: compiledToolSurface.toolsSourceEnabled,
        visible: compiledToolSurface.visibleToolNames.length,
        executable: compiledToolSurface.executableToolNames.length,
        visibleToolNames: compiledToolSurface.visibleToolNames,
        executableToolNames: compiledToolSurface.executableToolNames,
      },
      commandSurface: commandSurface
        ? {
            schemaVersion: commandSurface.schemaVersion,
            generatedAt: commandSurface.generatedAt,
            scope: commandSurface.scope,
            states: commandSurface.states,
            visible: commandSurface.visible,
            executable: commandSurface.executable,
            items: commandSurface.items
              .slice(0, 12)
              .map((item) => ({
                capabilityId: item.capabilityId,
                capabilityName: item.capabilityName,
                commandState: item.commandState,
                risk: item.risk,
                scopeSummary: item.scopeSummary,
                reason: truncate(item.reason, 180),
              })),
          }
        : null,
      commandExecutionDiagnostics,
      runtimeTraceReadback,
      mcpServers: includeTools && toolsSourceEnabled
        ? runtimeAssembly?.mcpServerAssets.map((asset) => ({
            id: asset.id,
            name: asset.name,
            transport: asset.transport,
            enabled: asset.enabled,
          })) ?? []
        : [],
      capabilitySummary: summarizeCapabilities(compiledToolSurface.capabilityEntries),
      capabilities: pickCapabilityPreview(compiledToolSurface.capabilityEntries),
    },
  }
}
