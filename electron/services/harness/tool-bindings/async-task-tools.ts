// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import {
  assertObjectJsonSchema,
  type HarnessTool,
  type HarnessToolDefinition,
  type HarnessToolResolver,
  type JsonValue,
  type ObjectJsonSchema,
} from '@hongbaoshu/harness-core'
import { isAgentExecutionActive } from '@shared/agents/agentTasks'
import { canReadAgentReport, readAgentReport } from '../agents/agent-task-reports'
import { isAgentReportPriority, type AgentTaskProfileOption } from '@shared/agents/agentTaskTools'
import {
  ASYNC_TASK_V2_TOOL_SPECS,
  type AsyncTaskV2ErrorEnvelope,
  type AsyncTaskV2ToolName,
} from '@shared/agents/asyncTaskToolContractsV2'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { StageWorkflowDefinition } from '@shared/workflows/stageWorkflows'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import {
  listSessionInboxEvents,
  sessionInboxResultRef,
  readAgentExecutionContract,
  type SessionInboxEventRecord,
} from '../../persistence/database/session-async-state-store'
import {
  listManagedTaskServicesForSession,
  transferManagedTaskService,
} from '../../tools/runtime-command/managed-task-service-registry'
import {
  listProviderNeutralCommandTasks,
  subscribeProviderNeutralCommandTaskUpdates,
} from '../../tools/runtime-command/provider-neutral-command-executor'
import {
  controlTaskWorktree,
  listTaskWorktreeSummaries,
} from '../../workspace/registry/task-worktree-lifecycle-service'
import { resolveAgentTaskScope, resolveAgentTaskWork, type AgentTaskScope, type AgentTaskWork } from '../agents/agent-task-authority'
import { canonicalizeAgentRouteProvider, computeRouteScopeDigest, resolveAgentRouteScopeIdentity } from '../agents/agent-task-context-fork'
import type { AgentTaskService } from '../agents/agent-task-service'
import type { StageWorkflowService } from '../agents/stage-workflow-service'
import { estimateUtf8Tokens, readTaskResultPage, type StoredAsyncResultRecord } from '../agents/task-result-reader'
import { currentChatTurnControlService } from '../sessions/chat-turn-control-service'
import { createHbsHarnessToolResolver, type HbsHarnessToolHostOutcome } from './tool-resolver'

export const ASYNC_ORCHESTRATION_V2_TOOL_NAMES = [
  'list_task_activity',
  'dispatch_agent_task',
  'followup_agent_task',
  'send_agent_message',
  'interrupt_agent',
  'wait_for_activity',
  'read_task_result',
  'start_workflow',
  'control_workflow',
  'transfer_task_service',
  'control_task_worktree',
] as const satisfies readonly AsyncTaskV2ToolName[]

export interface HbsHarnessAsyncToolsV2Options {
  readonly service: AgentTaskService
  readonly workflows?: StageWorkflowService
  readonly sessionId: string
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly createScope: (dispatch?: boolean) => AgentTaskScope | Promise<AgentTaskScope>
  readonly work?: AgentTaskWork
  readonly signal?: AbortSignal
  readonly profiles?: readonly AgentTaskProfileOption[]
  readonly profileError?: string
  readonly spawnEnabled?: boolean
  readonly workflowStartEnabled?: boolean
  readonly workspacePath?: string
  readonly getExecutionContext?: () => ToolExecutionContext | undefined
  readonly provider?: string
  readonly model?: string
}

function v2Error(
  code: string,
  message: string,
  effect: AsyncTaskV2ErrorEnvelope['effect'],
  retry: AsyncTaskV2ErrorEnvelope['retry'],
  extras?: { current_ref?: string; detail_ref?: string },
): AsyncTaskV2ErrorEnvelope {
  return {
    ok: false,
    code,
    message,
    effect,
    retry,
    ...(extras?.current_ref ? { current_ref: extras.current_ref } : {}),
    ...(extras?.detail_ref ? { detail_ref: extras.detail_ref } : {}),
  }
}

const V2_REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/u

function completedEnvelope(payload: unknown): HbsHarnessToolHostOutcome {
  const text = JSON.stringify(payload)
  const programData = JSON.parse(text) as JsonValue
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && (payload as { ok?: unknown }).ok === false) {
    const rawCode = (payload as { code?: unknown }).code
    const reasonCode = typeof rawCode === 'string' && V2_REASON_CODE_PATTERN.test(rawCode)
      ? rawCode
      : 'async_tool_failed'
    const retry = (payload as { retry?: unknown }).retry
    const retryable = retry === 'immediate' || retry === 'observe'
    return {
      status: 'failed',
      retryable,
      reasonCode,
      content: [{ type: 'text', text }],
      programData,
    }
  }
  return {
    status: 'completed',
    content: [{ type: 'text', text }],
    programData,
  }
}

function checkedObjectSchema(raw: Record<string, unknown>): ObjectJsonSchema {
  assertObjectJsonSchema(raw)
  return raw
}

function encodeListCursor(kind: string, snapshotRef: string, nextIndex: number): string {
  const raw = JSON.stringify([kind, snapshotRef, nextIndex])
  const sig = createHash('sha256').update(`hbs-list-cursor:v2:${raw}`).digest('hex').slice(0, 12)
  return Buffer.from(`${sig}.${raw}`, 'utf8').toString('base64url')
}

function decodeListCursor(cursor: string): { kind: string; snapshotRef: string; index: number } | null {
  try {
    const text = Buffer.from(cursor, 'base64url').toString('utf8')
    const dot = text.indexOf('.')
    if (dot !== 12) return null
    const sig = text.slice(0, 12)
    const body = text.slice(13)
    const expected = createHash('sha256').update(`hbs-list-cursor:v2:${body}`).digest('hex').slice(0, 12)
    if (sig !== expected) return null
    const parsed: unknown = JSON.parse(body)
    if (
      !Array.isArray(parsed)
      || parsed.length !== 3
      || typeof parsed[0] !== 'string'
      || typeof parsed[1] !== 'string'
      || !Number.isSafeInteger(parsed[2])
      || parsed[2] < 0
    ) {
      return null
    }
    return { kind: parsed[0], snapshotRef: parsed[1], index: parsed[2] }
  } catch {
    return null
  }
}

function paginateEntries<T>(
  kind: string,
  allItems: readonly T[],
  afterCursor: string | undefined,
  pageTokens = 2_500,
):
  | {
      ok: true
      items: readonly T[]
      page: { has_more: boolean; next_cursor?: string; snapshot_ref: string }
    }
  | AsyncTaskV2ErrorEnvelope {
  const snapshotRef = `snap:${createHash('sha256').update(JSON.stringify(allItems)).digest('hex').slice(0, 16)}`
  let startIndex = 0
  if (afterCursor !== undefined) {
    const decoded = decodeListCursor(afterCursor)
    if (!decoded || decoded.kind !== kind) {
      return v2Error('invalid_cursor', 'Activity pagination cursor is malformed or kind-mismatched.', 'none', 'after_change')
    }
    if (decoded.snapshotRef !== snapshotRef) {
      return v2Error('stale_cursor', 'Underlying activity list changed; restart pagination without `after`.', 'none', 'observe', {
        current_ref: snapshotRef,
      })
    }
    startIndex = decoded.index
  }
  const pageItems: T[] = []
  let usedTokens = 0
  let index = startIndex
  while (index < allItems.length) {
    const candidate = allItems[index]!
    const itemTokens = estimateUtf8Tokens(JSON.stringify(candidate))
    if (pageItems.length > 0 && usedTokens + itemTokens > pageTokens) {
      break
    }
    pageItems.push(candidate)
    usedTokens += itemTokens
    index += 1
  }
  const hasMore = index < allItems.length
  return {
    ok: true,
    items: pageItems,
    page: {
      has_more: hasMore,
      ...(hasMore ? { next_cursor: encodeListCursor(kind, snapshotRef, index) } : {}),
      snapshot_ref: snapshotRef,
    },
  }
}

function parseAfterSeq(after: string | undefined): number | null {
  if (after === undefined) return 0
  const match = /^seq:(\d+)$/u.exec(after.trim())
  if (!match) return null
  const value = Number(match[1])
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function mapEventProducerToWaitKind(
  event: SessionInboxEventRecord,
): 'agent' | 'message' | 'workflow' | 'command' | 'interaction' | 'service' {
  switch (event.producerKind) {
    case 'agent_task':
      return 'agent'
    case 'agent_message':
      return 'message'
    case 'stage_workflow':
      return 'workflow'
    case 'runtime_command':
      return 'command'
    case 'managed_service':
      return 'service'
  }
}

function describeV2DispatchAgentTask(
  baseDescription: string,
  profiles?: readonly AgentTaskProfileOption[],
  profileError?: string,
): string {
  if (profileError) {
    return `${baseDescription} Configured subagents could not be read: ${profileError}. Named configurations are unavailable; ordinary delegation without profile_id still inherits the parent.`
  }
  if (!profiles?.length) return baseDescription
  return [
    baseDescription,
    'Configured subagent roles (pass profile_id):',
    ...profiles.map(profile => {
      const modelNote = profile.modelSource === 'subagent_profile' && profile.model
        ? `${profile.provider ? `${profile.provider}/` : ''}${profile.model}`
        : 'inherit parent model'
      return `- ${profile.id} (${profile.name}): ${profile.role} [${modelNote}]`
    }),
  ].join('\n')
}

export function projectAsyncToolsV2Definitions(input?: Readonly<{
  spawnEnabled?: boolean
  workflowStartEnabled?: boolean
  includeCommands?: boolean
  profiles?: readonly AgentTaskProfileOption[]
  profileError?: string
}>): readonly HarnessToolDefinition[] {
  const names: AsyncTaskV2ToolName[] = [
    'list_task_activity',
    ...(input?.spawnEnabled === false ? [] : ['dispatch_agent_task' as const]),
    'followup_agent_task',
    'send_agent_message',
    'interrupt_agent',
    'wait_for_activity',
    'read_task_result',
    ...(input?.workflowStartEnabled === false ? [] : ['start_workflow' as const]),
    'control_workflow',
    ...(input?.includeCommands === false ? [] : ['exec_command' as const, 'control_command' as const]),
    'transfer_task_service',
    'control_task_worktree',
  ]
  return Object.freeze(names.map((name) => {
    const spec = ASYNC_TASK_V2_TOOL_SPECS[name]
    const inputSchema = checkedObjectSchema(spec.createInputSchema())
    const description = name === 'dispatch_agent_task'
      ? describeV2DispatchAgentTask(spec.description, input?.profiles, input?.profileError)
      : spec.description
    return Object.freeze({
      name: spec.name,
      description,
      inputSchema,
    })
  }))
}

export function adaptWorkspaceToolsForAsyncSurfaceV2(
  tools: readonly HarnessTool[],
): readonly HarnessTool[] {
  return Object.freeze(tools.map((tool): HarnessTool => {
    if (tool.name === 'exec_command') {
      const spec = ASYNC_TASK_V2_TOOL_SPECS.exec_command
      return Object.freeze({
        ...tool,
        description: spec.description,
        inputSchema: checkedObjectSchema(spec.createInputSchema()),
      })
    }
    if (tool.name === 'write_stdin') {
      const spec = ASYNC_TASK_V2_TOOL_SPECS.control_command
      return Object.freeze({
        ...tool,
        name: 'control_command',
        description: spec.description,
        inputSchema: checkedObjectSchema(spec.createInputSchema()),
      })
    }
    return tool
  }))
}

export function createHbsHarnessAsyncToolsV2Resolver(
  input: HbsHarnessAsyncToolsV2Options,
): HarnessToolResolver {
  const reportedWaitKeysInTurn = new Set<string>()

  const toolNames = ASYNC_ORCHESTRATION_V2_TOOL_NAMES.filter((name) => {
    if (name === 'dispatch_agent_task' && input.spawnEnabled === false) return false
    if (name === 'start_workflow' && input.workflowStartEnabled === false) return false
    if ((name === 'start_workflow' || name === 'control_workflow') && !input.workflows) return false
    return true
  })

  return createHbsHarnessToolResolver({
    sessionId: input.sessionId,
    turnId: input.turnId,
    registrations: toolNames.map((name) => {
      const spec = ASYNC_TASK_V2_TOOL_SPECS[name]
      const schema = checkedObjectSchema(spec.createInputSchema())
      return {
        capabilityId: `builtin.tool.async_v2.${name}`,
        definition: {
          name: spec.name,
          description: name === 'dispatch_agent_task'
            ? describeV2DispatchAgentTask(spec.description, input.profiles, input.profileError)
            : spec.description,
          inputSchema: schema,
        },
        concurrency: spec.concurrency,
      }
    }),
    executionPort: {
      execute: async (request): Promise<HbsHarnessToolHostOutcome> => {
        if (
          request.signal.aborted
          || input.signal?.aborted
          || getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.runtimeAuthorityGeneration
        ) {
          if (request.signal.aborted || input.signal?.aborted) {
            return {
              status: 'cancelled',
              reasonCode: 'async_tool_authority_revoked',
              content: [{ type: 'text', text: JSON.stringify(v2Error('authority_revoked', 'Turn authority was revoked.', 'none', 'never')) }],
            }
          }
          return {
            status: 'failed',
            retryable: false,
            reasonCode: 'async_tool_authority_revoked',
            content: [{ type: 'text', text: JSON.stringify(v2Error('authority_revoked', 'Turn authority was revoked.', 'none', 'never')) }],
          }
        }
        if (input.work) {
          try {
            resolveAgentTaskWork(input.work, input.sessionId)
          } catch (error) {
            return completedEnvelope(v2Error('authority_revoked', error instanceof Error ? error.message : String(error), 'none', 'never'))
          }
        }

        const args = (request.arguments ?? {}) as Record<string, unknown>
        const toolName = request.toolName as AsyncTaskV2ToolName
        const database = input.service.rawDatabase()
        const selfDoc = input.service.documentForChild(input.sessionId)
        const rootSessionId = selfDoc?.rootSessionId ?? input.sessionId

        try {
          switch (toolName) {
            case 'list_task_activity': {
              const kind = String(args.kind ?? '')
              const after = typeof args.after === 'string' ? args.after : undefined
              const pageTokens = typeof args.page_tokens === 'number' ? args.page_tokens : 2_500
              const ownerFilter = typeof args.owner === 'string' ? args.owner.trim() : undefined

              if (kind === 'profiles') {
                const parentDigest = input.provider
                  ? computeRouteScopeDigest(resolveAgentRouteScopeIdentity({ provider: input.provider, model: input.model }))
                  : undefined
                const entries = (input.profiles ?? []).map((profile) => {
                  const sameCanonical = input.provider
                    ? canonicalizeAgentRouteProvider(profile.provider) === canonicalizeAgentRouteProvider(input.provider)
                    : false
                  const childDigest = computeRouteScopeDigest(resolveAgentRouteScopeIdentity({
                    provider: profile.provider,
                    model: profile.model?.trim() || (sameCanonical ? input.model : undefined),
                  }))
                  const forkEligible = parentDigest !== undefined && parentDigest === childDigest
                  return {
                    ref: profile.id,
                    kind: 'profile' as const,
                    title: profile.name,
                    status: 'enabled',
                    revision: 0,
                    allowed_context_modes: forkEligible ? ['fresh', 'fork', 'portable'] : ['fresh', 'portable'],
                  }
                })
                return completedEnvelope(paginateEntries(kind, entries, after, pageTokens))
              }

              if (kind === 'agents') {
                const tasks = input.service.listForModel(input.sessionId)
                  .filter((task) => !ownerFilter || task.parentSessionId === ownerFilter)
                const entries = tasks.map((task) => {
                  const alias = input.service.readAliasForTask(task.id)
                  const latest = task.executions.at(-1)
                  const settledResultRef = latest && !isAgentExecutionActive(latest.status)
                    ? `result:${task.id}:${latest.id}`
                    : undefined
                  return {
                    ref: alias && task.parentSessionId === input.sessionId ? `./${alias}` : task.id,
                    kind: 'agent' as const,
                    title: task.title,
                    status: task.queuePaused ? 'paused' : (latest?.status ?? 'idle'),
                    revision: task.revision,
                    owner_ref: task.parentSessionId,
                    ...(latest ? { execution_ref: latest.id } : {}),
                    ...(settledResultRef ? { result_ref: settledResultRef } : {}),
                    ...(latest?.waitReason ? { block_reason: latest.waitReason } : {}),
                    updated_at: new Date(task.updatedAt).toISOString(),
                  }
                })
                return completedEnvelope(paginateEntries(kind, entries, after, pageTokens))
              }

              if (kind === 'workflows') {
                const workflows = (input.workflows?.listForModel(input.sessionId) ?? [])
                  .filter((wf) => !ownerFilter || wf.parentSessionId === ownerFilter)
                const entries = workflows.map((wf) => ({
                  ref: wf.id,
                  kind: 'workflow' as const,
                  title: wf.definition.title,
                  status: wf.status,
                  revision: wf.revision,
                  owner_ref: wf.parentSessionId,
                  ...(wf.resultRef ? { result_ref: wf.resultRef } : {}),
                  ...(wf.error ? { block_reason: wf.error } : {}),
                  updated_at: new Date(wf.updatedAt).toISOString(),
                }))
                return completedEnvelope(paginateEntries(kind, entries, after, pageTokens))
              }

              if (kind === 'commands') {
                const commandSnapshots = input.workspacePath
                  ? listProviderNeutralCommandTasks({ sessionId: input.sessionId, workspacePath: input.workspacePath })
                  : []
                const services = listManagedTaskServicesForSession(input.sessionId, database)
                const serviceByCommandId = new Map(services.map((s) => [s.commandTaskId, s]))
                const entries = [
                  ...commandSnapshots.map((cmd) => {
                    const svc = serviceByCommandId.get(cmd.taskId)
                    return {
                      ref: svc ? svc.resourceRef : cmd.taskId,
                      kind: 'command' as const,
                      title: (cmd.description ?? cmd.taskId).slice(0, 120),
                      status: svc ? svc.status : cmd.status,
                      revision: svc ? svc.revision : 0,
                      owner_ref: svc ? svc.ownerSessionId : input.sessionId,
                      updated_at: cmd.updatedAt,
                    }
                  }),
                  ...services
                    .filter((svc) => !commandSnapshots.some((cmd) => cmd.taskId === svc.commandTaskId))
                    .map((svc) => ({
                      ref: svc.resourceRef,
                      kind: 'command' as const,
                      title: svc.resourceRef,
                      status: svc.status,
                      revision: svc.revision,
                      owner_ref: svc.ownerSessionId,
                      updated_at: new Date(svc.updatedAt).toISOString(),
                    })),
                ]
                return completedEnvelope(paginateEntries(kind, entries, after, pageTokens))
              }

              if (kind === 'inbox') {
                const events = listSessionInboxEvents(database, input.sessionId)
                const entries = events.filter(ev => !ev.kind.startsWith('agent.report.') || readAgentReport(input.service, input.sessionId, ev)).map((ev) => {
                  const resultRef = sessionInboxResultRef(ev)
                  return {
                    ref: ev.eventId,
                    kind: 'inbox' as const,
                    title: `${ev.kind} (${ev.producerFactId})`,
                    status: ev.kind,
                    revision: ev.factVersion,
                    ...(ev.sourceSessionId ? { owner_ref: ev.sourceSessionId } : {}),
                    ...(resultRef ? { result_ref: resultRef } : {}),
                    updated_at: new Date(ev.createdAt).toISOString(),
                  }
                })
                return completedEnvelope(paginateEntries(kind, entries, after, pageTokens))
              }

              if (kind === 'worktrees') {
                const summaries = listTaskWorktreeSummaries(database, rootSessionId)
                const entries = summaries.map((wt) => ({
                  ref: wt.ref,
                  kind: 'worktree' as const,
                  title: wt.branch ?? wt.ref,
                  status: wt.state,
                  revision: wt.revision,
                  ...(wt.diff_ref ? { result_ref: wt.diff_ref } : {}),
                }))
                return completedEnvelope(paginateEntries(kind, entries, after, pageTokens))
              }

              return completedEnvelope(v2Error('invalid_arguments', `Unsupported activity kind "${kind}".`, 'none', 'after_change'))
            }

            case 'dispatch_agent_task': {
              const scope = await input.createScope(true)
              request.signal.throwIfAborted()
              const parent = resolveAgentTaskScope(scope)
              if (parent.parentSessionId !== input.sessionId || parent.parentTurnId !== input.turnId) {
                return completedEnvelope(v2Error('authority_mismatch', 'Parent scope mismatch.', 'not_started', 'never'))
              }
              const name = String(args.name ?? '').trim()
              const title = String(args.title ?? '').trim()
              const prompt = String(args.prompt ?? '')
              const contextMode = (args.context_mode as 'fresh' | 'fork' | 'portable' | undefined) ?? 'fresh'
              if (contextMode === 'fork') {
                const selectedProfile = typeof args.profile_id === 'string'
                  ? input.profiles?.find((p) => p.id === args.profile_id)
                  : undefined
                const childProvider = selectedProfile?.provider ?? parent.settings.provider
                const sameCanonical =
                  canonicalizeAgentRouteProvider(childProvider) === canonicalizeAgentRouteProvider(parent.settings.provider)
                const childModel = selectedProfile?.model?.trim()
                  || (sameCanonical ? parent.settings.model : undefined)
                const parentDigest = computeRouteScopeDigest(resolveAgentRouteScopeIdentity({
                  provider: parent.settings.provider,
                  model: parent.settings.model,
                }))
                const childDigest = computeRouteScopeDigest(resolveAgentRouteScopeIdentity({
                  provider: childProvider,
                  model: childModel,
                }))
                if (parentDigest !== childDigest) {
                  return completedEnvelope(v2Error(
                    'fork_route_incompatible',
                    'Native context_mode="fork" requires identical provider, protocol, endpoint, credential, and model scope. Use "portable" or "fresh".',
                    'not_started',
                    'after_change',
                  ))
                }
              }
              try {
                const task = input.service.spawn(
                  scope,
                  {
                    name,
                    title,
                    prompt,
                    ...(typeof args.profile_id === 'string' ? { profileId: args.profile_id } : {}),
                    contextMode,
                    ...(typeof args.isolation === 'string' ? { isolation: args.isolation as 'inherit' | 'worktree' } : {}),
                    ...(typeof args.output_schema === 'string' ? { outputSchema: args.output_schema } : {}),
                  },
                  request.invocationId,
                  request.callId,
                )
                const execution = task.executions[0]!
                const contract = readAgentExecutionContract(database, task.id, execution.id)
                const fidelity = contract?.fidelity
                  ?? (contextMode === 'fork' ? 'native_prefix' : contextMode === 'portable' ? 'portable' : 'fresh')
                return completedEnvelope({
                  ok: true,
                  task: {
                    ref: `./${name}`,
                    execution_ref: execution.id,
                    revision: task.revision,
                    receipt: execution.status === 'running' ? 'running' : execution.status === 'queued' ? 'queued' : 'created',
                    fidelity,
                    ...(contract?.detailRef ? { detail_ref: contract.detailRef } : { detail_ref: `fork-receipt:${task.id}` }),
                  },
                })
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error)
                if (msg.startsWith('agent_task_alias_conflict:')) {
                  const existingId = msg.slice('agent_task_alias_conflict:'.length)
                  return completedEnvelope(v2Error('alias_conflict', `Agent name "${name}" is already bound in this session.`, 'not_started', 'after_change', {
                    current_ref: existingId,
                  }))
                }
                if (msg.startsWith('agent_task_output_schema_invalid')) {
                  return completedEnvelope(v2Error('invalid_output_schema', msg, 'not_started', 'after_change'))
                }
                if (msg.includes('agent_task_native_profile_unavailable')) {
                  return completedEnvelope(v2Error('profile_unavailable', msg, 'not_started', 'after_change'))
                }
                if (msg.includes('agent_task_worktree_requires_single_git_workspace')) {
                  return completedEnvelope(v2Error('worktree_unavailable', msg, 'not_started', 'after_change'))
                }
                return completedEnvelope(v2Error('dispatch_failed', msg, 'not_started', 'after_change'))
              }
            }

            case 'followup_agent_task': {
              const scope = await input.createScope()
              request.signal.throwIfAborted()
              const parent = resolveAgentTaskScope(scope)
              const target = String(args.target ?? '').trim()
              const prompt = String(args.prompt ?? '')
              const ifExecution = typeof args.if_execution === 'string' ? args.if_execution : undefined
              const outputSchema = typeof args.output_schema === 'string' ? args.output_schema : undefined
              let taskId: string
              try {
                taskId = input.service.resolveTaskIdByAddress(input.sessionId, target)
                input.service.getForModel(input.sessionId, taskId)
              } catch {
                return completedEnvelope(v2Error('target_not_found', `Agent target "${target}" is not found or not visible.`, 'not_started', 'after_change'))
              }
              try {
                const updated = input.service.followup(input.sessionId, taskId, request.invocationId, prompt, parent.goalId, {
                  scope,
                  callId: request.callId,
                  ...(ifExecution ? { ifExecution } : {}),
                  ...(outputSchema ? { outputSchema } : {}),
                })
                const execution = updated.executions.find((e) => e.requestId === request.invocationId) ?? updated.executions.at(-1)!
                return completedEnvelope({
                  ok: true,
                  task: {
                    ref: target,
                    execution_ref: execution.id,
                    revision: updated.revision,
                    receipt: execution.status === 'queued' ? 'queued' : 'accepted',
                  },
                })
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error)
                if (msg.startsWith('agent_task_if_execution_conflict:')) {
                  const actual = msg.slice('agent_task_if_execution_conflict:'.length)
                  return completedEnvelope(v2Error(
                    'execution_conflict',
                    `Target agent latest execution changed (actual: ${actual}).`,
                    'not_started',
                    'observe',
                    { current_ref: actual },
                  ))
                }
                if (msg.startsWith('agent_task_output_schema_invalid')) {
                  return completedEnvelope(v2Error('invalid_output_schema', msg, 'not_started', 'after_change'))
                }
                return completedEnvelope(v2Error('followup_failed', msg, 'not_started', 'after_change'))
              }
            }

            case 'send_agent_message': {
              const target = String(args.target ?? '').trim()
              const message = String(args.message ?? '')
              const ifExecution = typeof args.if_execution === 'string' ? args.if_execution : undefined
              const report = args.report
              if (report !== undefined && (!input.work || !isAgentReportPriority(report) || target !== '..' || ifExecution !== undefined)) {
                return completedEnvelope(v2Error('invalid_report', 'Reports require active child work, target ".." and no if_execution.', 'not_started', 'after_change'))
              }
              let recipientInfo: { recipientSessionId: string; targetTaskId?: string }
              try {
                recipientInfo = input.service.resolveRecipientSessionByAddress(input.sessionId, target)
              } catch {
                return completedEnvelope(v2Error('target_not_found', `Recipient "${target}" could not be resolved.`, 'not_started', 'after_change'))
              }
              if (ifExecution !== undefined && recipientInfo.targetTaskId) {
                const visible = input.service.getForModel(input.sessionId, recipientInfo.targetTaskId)
                const latestId = visible.executions.at(-1)?.id
                if (latestId !== ifExecution) {
                  return completedEnvelope(v2Error(
                    'execution_conflict',
                    `Target execution is "${latestId ?? 'none'}", expected "${ifExecution}".`,
                    'not_started',
                    'observe',
                    latestId ? { current_ref: latestId } : undefined,
                  ))
                }
              }
              try {
                const stored = input.service.sendMailboxMessage({
                  senderSessionId: input.sessionId,
                  senderTurnId: input.turnId,
                  to: target,
                  ...(input.work && isAgentReportPriority(report) && { report: { work: input.work, priority: report } }),
                  message,
                  requestId: request.invocationId,
                  callId: request.callId,
                })
                return completedEnvelope({
                  ok: true,
                  event_ref: stored.message_ref,
                  target,
                  receipt: stored.status,
                })
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error)
                return completedEnvelope(v2Error('message_failed', msg, 'not_started', 'after_change'))
              }
            }

            case 'interrupt_agent': {
              const target = String(args.target ?? '').trim()
              const ifExecution = typeof args.if_execution === 'string' ? args.if_execution : undefined
              let taskId: string
              let visible: ReturnType<AgentTaskService['getForModel']>
              try {
                taskId = input.service.resolveTaskIdByAddress(input.sessionId, target)
                visible = input.service.getForModel(input.sessionId, taskId)
              } catch {
                return completedEnvelope(v2Error('target_not_found', `Agent target "${target}" was not found.`, 'none', 'after_change'))
              }
              const latest = visible.executions.at(-1)
              if (!latest) {
                return completedEnvelope(v2Error('unavailable', 'Target task has no executions.', 'none', 'never'))
              }
              if (ifExecution !== undefined && latest.id !== ifExecution) {
                return completedEnvelope(v2Error(
                  'execution_conflict',
                  `Latest execution is "${latest.id}", expected "${ifExecution}".`,
                  'none',
                  'observe',
                  { current_ref: latest.id },
                ))
              }
              if (!isAgentExecutionActive(latest.status)) {
                return completedEnvelope({
                  ok: true,
                  task: {
                    ref: target,
                    execution_ref: latest.id,
                    revision: visible.revision,
                    receipt: 'already_terminal',
                  },
                })
              }
              const updated = await input.service.interrupt(input.sessionId, taskId, latest.id)
              const afterExec = updated.executions.find((e) => e.id === latest.id) ?? latest
              return completedEnvelope({
                ok: true,
                task: {
                  ref: target,
                  execution_ref: latest.id,
                  revision: updated.revision,
                  receipt: afterExec.status === 'cancelled' ? 'cancelled' : 'cancel_requested',
                },
              })
            }

            case 'wait_for_activity': {
              const afterSeq = parseAfterSeq(typeof args.after === 'string' ? args.after : undefined)
              if (afterSeq === null) {
                return completedEnvelope(v2Error('invalid_cursor', 'The `after` cursor must have format "seq:<integer>".', 'none', 'after_change'))
              }
              const rawTargets = Array.isArray(args.targets) ? args.targets.map(String) : undefined
              const resolvedTargetIds = new Set<string>()
              if (rawTargets?.length) {
                for (const rawTarget of rawTargets) {
                  resolvedTargetIds.add(rawTarget)
                  try {
                    resolvedTargetIds.add(input.service.resolveTaskIdByAddress(input.sessionId, rawTarget))
                  } catch { /* Non-agent target ref such as workflow or service ref */ }
                }
              }
              const allowedKinds = Array.isArray(args.kinds) && args.kinds.length > 0
                ? new Set(args.kinds.map(String))
                : undefined
              const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined
              const turnControl = currentChatTurnControlService()

              const readCurrentSeqAndMatching = () => {
                const allEvents = listSessionInboxEvents(database, input.sessionId, afterSeq)
                const latestSeq = allEvents.length > 0
                  ? allEvents[allEvents.length - 1]!.seq
                  : (listSessionInboxEvents(database, input.sessionId).at(-1)?.seq ?? afterSeq)
                const matching = allEvents.filter((ev) => {
                  const waitKind = mapEventProducerToWaitKind(ev)
                  if (allowedKinds && !allowedKinds.has(waitKind)) return false
                  const isReport = ev.kind.startsWith('agent.report.')
                  const report = isReport && readAgentReport(input.service, input.sessionId, ev)
                  if (isReport && !report) return false
                  if (resolvedTargetIds.size > 0) {
                    const taskPart = report ? report.taskId : ev.producerFactId.split(':')[0]!
                    if (
                      !resolvedTargetIds.has(ev.producerFactId)
                      && !resolvedTargetIds.has(taskPart)
                      && !resolvedTargetIds.has(ev.eventId)
                    ) {
                      return false
                    }
                  }
                  return true
                })
                return { latestSeq, matching }
              }

              const hasAnyMatchingLiveWork = () => {
                const checkKind = (k: string) => !allowedKinds || allowedKinds.has(k)
                if (checkKind('agent') || checkKind('message')) {
                  const activeAgents = input.service.listForModel(input.sessionId).some((t) =>
                    t.parentSessionId === input.sessionId
                    && !t.queuePaused
                    && (resolvedTargetIds.size === 0 || resolvedTargetIds.has(t.id))
                    && t.executions.some((e) => isAgentExecutionActive(e.status)),
                  )
                  if (activeAgents) return true
                }
                if (checkKind('workflow') && input.workflows) {
                  const activeWf = input.workflows.listForModel(input.sessionId).some((wf) =>
                    wf.parentSessionId === input.sessionId
                    && (resolvedTargetIds.size === 0 || resolvedTargetIds.has(wf.id))
                    && wf.status === 'running',
                  )
                  if (activeWf) return true
                }
                if (checkKind('command') && input.workspacePath) {
                  const activeCmd = listProviderNeutralCommandTasks({
                    sessionId: input.sessionId,
                    workspacePath: input.workspacePath,
                  }).some((cmd) => cmd.status === 'running' || cmd.status === 'backgrounded')
                  if (activeCmd) return true
                }
                if (checkKind('service')) {
                  const activeSvc = listManagedTaskServicesForSession(input.sessionId, database)
                    .some((s) => s.ownerSessionId === input.sessionId && s.status === 'supervised')
                  if (activeSvc) return true
                }
                return false
              }

              const initialSnap = readCurrentSeqAndMatching()
              const currentCursor = `seq:${initialSnap.latestSeq}`
              if (turnControl?.hasPendingSteering(input.sessionId)) {
                return completedEnvelope({ ok: true, reason: 'steering', cursor: currentCursor, event_refs: [] })
              }
              if (turnControl?.hasPendingUserWork(input.sessionId)) {
                return completedEnvelope({ ok: true, reason: 'user_queued', cursor: currentCursor, event_refs: [] })
              }
              if (initialSnap.matching.length > 0) {
                const refs = initialSnap.matching.map((e) => e.eventId)
                const dedupKey = `${afterSeq}:${refs.join(',')}`
                if (reportedWaitKeysInTurn.has(dedupKey)) {
                  return completedEnvelope({ ok: true, reason: 'already_reported', cursor: currentCursor, event_refs: refs })
                }
                reportedWaitKeysInTurn.add(dedupKey)
                return completedEnvelope({ ok: true, reason: 'activity', cursor: currentCursor, event_refs: refs })
              }
              if (!hasAnyMatchingLiveWork()) {
                return completedEnvelope({ ok: true, reason: 'no_work', cursor: currentCursor, event_refs: [] })
              }
              if (timeoutMs === 0) {
                return completedEnvelope({ ok: true, reason: 'timeout', cursor: currentCursor, event_refs: [] })
              }

              if (input.work) input.service.waiting(input.work, 'children')
              try {
                const outcome = await new Promise<{
                  reason: 'activity' | 'steering' | 'user_queued' | 'timeout' | 'no_work'
                  cursor: string
                  event_refs: string[]
                }>((resolve, reject) => {
                  let timer: ReturnType<typeof setTimeout> | undefined
                  let pollTimer: ReturnType<typeof setInterval> | undefined
                  let detachSteering = () => {}
                  let detachCmd = () => {}
                  const clean = () => {
                    if (timer) clearTimeout(timer)
                    if (pollTimer) clearInterval(pollTimer)
                    detachSteering()
                    detachCmd()
                    request.signal.removeEventListener('abort', onAbort)
                    input.signal?.removeEventListener('abort', onAbort)
                  }
                  const onAbort = () => {
                    clean()
                    reject(request.signal.reason ?? input.signal?.reason ?? new Error('wait_cancelled'))
                  }
                  if (request.signal.aborted || input.signal?.aborted) {
                    onAbort()
                    return
                  }
                  const evaluate = () => {
                    try {
                      if (request.signal.aborted || input.signal?.aborted) {
                        onAbort()
                        return
                      }
                      const snap = readCurrentSeqAndMatching()
                      const cur = `seq:${snap.latestSeq}`
                      if (turnControl?.hasPendingSteering(input.sessionId)) {
                        clean()
                        resolve({ reason: 'steering', cursor: cur, event_refs: [] })
                        return
                      }
                      if (turnControl?.hasPendingUserWork(input.sessionId)) {
                        clean()
                        resolve({ reason: 'user_queued', cursor: cur, event_refs: [] })
                        return
                      }
                      if (snap.matching.length > 0) {
                        const refs = snap.matching.map((e) => e.eventId)
                        reportedWaitKeysInTurn.add(`${afterSeq}:${refs.join(',')}`)
                        clean()
                        resolve({ reason: 'activity', cursor: cur, event_refs: refs })
                        return
                      }
                      if (!hasAnyMatchingLiveWork()) {
                        clean()
                        resolve({ reason: 'no_work', cursor: cur, event_refs: [] })
                      }
                    } catch (err) {
                      clean()
                      reject(err)
                    }
                  }
                  request.signal.addEventListener('abort', onAbort, { once: true })
                  input.signal?.addEventListener('abort', onAbort, { once: true })
                  if (turnControl) {
                    detachSteering = turnControl.subscribeSteering(input.sessionId, evaluate)
                  }
                  detachCmd = subscribeProviderNeutralCommandTaskUpdates((u) => {
                    if (u.sessionId === input.sessionId) evaluate()
                  })
                  pollTimer = setInterval(evaluate, 50)
                  if (timeoutMs !== undefined) {
                    const deadline = Date.now() + timeoutMs
                    const tick = () => {
                      if (Date.now() < deadline) {
                        timer = setTimeout(tick, Math.min(deadline - Date.now(), 2_147_483_647))
                        return
                      }
                      const snap = readCurrentSeqAndMatching()
                      clean()
                      resolve({ reason: 'timeout', cursor: `seq:${snap.latestSeq}`, event_refs: [] })
                    }
                    timer = setTimeout(tick, Math.min(timeoutMs, 2_147_483_647))
                  }
                  evaluate()
                })
                return completedEnvelope({ ok: true, ...outcome })
              } finally {
                if (input.work && !request.signal.aborted && !input.signal?.aborted) {
                  input.service.waiting(input.work)
                }
              }
            }

            case 'read_task_result': {
              const ref = String(args.ref ?? '').trim()
              const cursor = typeof args.cursor === 'string' ? args.cursor : undefined
              const pageTokens = typeof args.page_tokens === 'number' ? args.page_tokens : undefined
              const pageOutcome = readTaskResultPage(database, {
                ref,
                callerSessionId: input.sessionId,
                callerRootSessionId: rootSessionId,
                callerTurnId: input.turnId,
                ...(cursor ? { cursor } : {}),
                ...(pageTokens ? { pageTokens } : {}),
                isSourceAuthorized: (stored: StoredAsyncResultRecord) => {
                  if (stored.resultRef.startsWith('report:')) return canReadAgentReport(input.service, input.sessionId, stored)
                  if (stored.sourceKind === 'agent_execution') {
                    const [taskId, executionId] = stored.sourceId.split(':')
                    if (taskId && executionId) {
                      return !input.service.isExecutionSourceRevoked(taskId, executionId)
                    }
                  }
                  if (stored.sourceKind === 'workflow' && input.workflows) {
                    try {
                      input.workflows.getForModel(input.sessionId, stored.sourceId)
                      return true
                    } catch {
                      return false
                    }
                  }
                  return true
                },
              })
              return completedEnvelope(pageOutcome)
            }

            case 'start_workflow': {
              if (!input.workflows) {
                return completedEnvelope(v2Error('unavailable', 'Workflow service is not installed.', 'not_started', 'never'))
              }
              const scope = await input.createScope(true)
              const rawNodes = Array.isArray(args.nodes) ? (args.nodes as Array<Record<string, unknown>>) : []
              request.signal.throwIfAborted()
              const definition: StageWorkflowDefinition = {
                title: String(args.title ?? '').trim(),
                ...(typeof args.max_concurrency === 'number' ? { maxConcurrency: args.max_concurrency } : {}),
                nodes: rawNodes.map((n) => ({
                  id: String(n.id ?? ''),
                  title: String(n.title ?? ''),
                  prompt: String(n.prompt ?? ''),
                  dependsOn: Array.isArray(n.depends_on) ? n.depends_on.map(String) : [],
                  ...(typeof n.stage === 'string' ? { stage: n.stage } : {}),
                  ...(typeof n.profile_id === 'string' ? { profileId: n.profile_id } : {}),
                })),
              }
              try {
                const wf = input.workflows.start(scope, definition, request.invocationId, request.callId)
                return completedEnvelope({
                  ok: true,
                  task: {
                    ref: wf.id,
                    revision: wf.revision,
                    receipt: 'accepted',
                  },
                })
              } catch (error) {
                return completedEnvelope(v2Error(
                  'workflow_invalid',
                  error instanceof Error ? error.message : String(error),
                  'not_started',
                  'after_change',
                ))
              }
            }

            case 'control_workflow': {
              if (!input.workflows) {
                return completedEnvelope(v2Error('unavailable', 'Workflow service is not installed.', 'none', 'never'))
              }
              const target = String(args.target ?? '').trim()
              const action = String(args.action ?? '') as 'pause' | 'resume' | 'cancel'
              const ifRevision = typeof args.if_revision === 'number' ? args.if_revision : undefined
              let currentWf: ReturnType<StageWorkflowService['getForModel']>
              try {
                currentWf = input.workflows.getForModel(input.sessionId, target)
              } catch {
                return completedEnvelope(v2Error('target_not_found', `Workflow "${target}" was not found.`, 'none', 'after_change'))
              }
              if (ifRevision !== undefined && currentWf.revision !== ifRevision) {
                return completedEnvelope(v2Error(
                  'revision_conflict',
                  `Workflow "${target}" revision is ${currentWf.revision}, expected ${ifRevision}.`,
                  'not_started',
                  'observe',
                  { current_ref: `rev:${currentWf.revision}` },
                ))
              }
              if (['completed', 'cancelled'].includes(currentWf.status)) {
                return completedEnvelope({
                  ok: true,
                  task: {
                    ref: currentWf.id,
                    revision: currentWf.revision,
                    receipt: 'already_terminal',
                  },
                })
              }
              const updated = await input.workflows.action({
                type: action,
                sessionId: input.sessionId,
                workflowId: target,
                requestId: request.invocationId,
              })
              const receipt = action === 'pause'
                ? 'paused'
                : action === 'resume'
                  ? 'resumed'
                  : updated.status === 'cancelled'
                    ? 'cancelled'
                    : 'cancel_requested'
              return completedEnvelope({
                ok: true,
                task: {
                  ref: updated.id,
                  revision: updated.revision,
                  receipt,
                },
              })
            }

            case 'transfer_task_service': {
              const resourceRef = String(args.resource_ref ?? '').trim()
              const ifRevision = Number(args.if_revision)
              const callerExecutionContext = input.getExecutionContext?.()
              const outcome = transferManagedTaskService({
                database,
                resourceRef,
                callerSessionId: input.sessionId,
                verifiedDirectParentSessionId: selfDoc?.parentSessionId,
                ifRevision,
                ...(callerExecutionContext ? { callerExecutionContext } : {}),
              })
              return completedEnvelope(outcome)
            }

            case 'control_task_worktree': {
              const rawRef = String(args.ref ?? '').trim()
              let resolvedRef = rawRef
              try {
                resolvedRef = input.service.resolveTaskIdByAddress(input.sessionId, rawRef)
              } catch { /* May already be a worktree-task:... ref */ }
              const action = String(args.action ?? '') as 'inspect' | 'prepare_merge' | 'apply_merge' | 'archive' | 'restore'
              const outcome = await controlTaskWorktree(database, {
                callerSessionId: input.sessionId,
                callerRootSessionId: rootSessionId,
                ref: resolvedRef,
                action,
                ...(typeof args.target_ref === 'string' ? { targetRef: args.target_ref } : {}),
                ...(typeof args.plan_ref === 'string' ? { planRef: args.plan_ref } : {}),
                ...(typeof args.if_revision === 'number' ? { ifRevision: args.if_revision } : {}),
              })
              return completedEnvelope(outcome)
            }

            default:
              return completedEnvelope(v2Error('unsupported_tool', `Unsupported V2 async tool "${toolName}".`, 'none', 'never'))
          }
        } catch (error) {
          if (request.signal.aborted || input.signal?.aborted) {
            return {
              status: 'cancelled',
              reasonCode: 'async_tool_cancelled',
              content: [{ type: 'text', text: JSON.stringify(v2Error('cancelled', 'Tool call cancelled.', 'unknown', 'observe')) }],
            }
          }
          return completedEnvelope(v2Error(
            'internal_error',
            error instanceof Error ? error.message : String(error),
            'unknown',
            'observe',
          ))
        }
      },
    },
  })
}
