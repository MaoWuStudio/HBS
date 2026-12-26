// SPDX-License-Identifier: MPL-2.0
import { createExecCommandJsonSchema, createWriteStdinJsonSchema } from '../commands/unifiedExecToolContract'
import { AGENT_REPORT_PRIORITIES, SUBAGENT_DISPATCH_AUTHORIZATION } from './agentTaskTools'

export const ASYNC_TASK_V2_TOOL_NAMES = [
  'list_task_activity',
  'dispatch_agent_task',
  'followup_agent_task',
  'send_agent_message',
  'interrupt_agent',
  'wait_for_activity',
  'read_task_result',
  'start_workflow',
  'control_workflow',
  'exec_command',
  'control_command',
  'transfer_task_service',
  'control_task_worktree',
] as const

export type AsyncTaskV2ToolName = typeof ASYNC_TASK_V2_TOOL_NAMES[number]

export type AsyncTaskSurfaceVersion = 'v1' | 'v2'

export const ASYNC_TOOL_SURFACE_METADATA_KEY = 'asyncToolSurfaceVersion'

export function readAsyncTaskSurfaceVersion(
  metadata: Record<string, unknown> | null | undefined,
): AsyncTaskSurfaceVersion {
  return metadata?.[ASYNC_TOOL_SURFACE_METADATA_KEY] === 'v2' ? 'v2' : 'v1'
}

export interface AsyncTaskV2ErrorEnvelope {
  readonly ok: false
  readonly code: string
  readonly message: string
  readonly effect: 'not_started' | 'none' | 'confirmed' | 'unknown'
  readonly retry: 'observe' | 'after_change' | 'safe_same_request' | 'never'
  readonly current_ref?: string
  readonly detail_ref?: string
}

export interface AsyncTaskV2ToolSpec {
  readonly name: AsyncTaskV2ToolName
  readonly concurrency: 'parallel_safe' | 'serial'
  readonly description: string
  readonly createInputSchema: () => Record<string, unknown>
}

const nonEmptyString = () => ({ type: 'string', minLength: 1 } as const)

export const ASYNC_TASK_V2_TOOL_SPECS: Readonly<Record<AsyncTaskV2ToolName, AsyncTaskV2ToolSpec>> = Object.freeze({
  list_task_activity: Object.freeze({
    name: 'list_task_activity',
    concurrency: 'parallel_safe',
    description: 'List profiles or visible activities as compact summaries.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['profiles', 'agents', 'workflows', 'commands', 'inbox', 'worktrees'],
        },
        owner: nonEmptyString(),
        after: nonEmptyString(),
        page_tokens: { type: 'integer', minimum: 1 },
      },
      required: ['kind'],
      additionalProperties: false,
    }),
  }),
  dispatch_agent_task: Object.freeze({
    name: 'dispatch_agent_task',
    concurrency: 'parallel_safe',
    description: `Start one named delegated task. ${SUBAGENT_DISPATCH_AUTHORIZATION} Choose fresh, native fork, or portable history.`,
    createInputSchema: () => ({
      type: 'object',
      properties: {
        name: nonEmptyString(),
        title: nonEmptyString(),
        prompt: nonEmptyString(),
        profile_id: nonEmptyString(),
        context_mode: {
          type: 'string',
          enum: ['fresh', 'fork', 'portable'],
          description: 'Parent context handoff: "fresh" (default clean slate), "fork" (reuse parent prefix & prompt cache when relevant files/context are already loaded on the same route), or "portable" (sanitized cross-route history).',
        },
        isolation: { type: 'string', enum: ['inherit', 'worktree'] },
        output_schema: {
          type: 'string',
          minLength: 1,
          description: "JSON-encoded object schema for this execution's final output.",
        },
      },
      required: ['name', 'title', 'prompt'],
      additionalProperties: false,
    }),
  }),
  followup_agent_task: Object.freeze({
    name: 'followup_agent_task',
    concurrency: 'serial',
    description: 'Queue one new execution on an existing agent.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        target: nonEmptyString(),
        prompt: nonEmptyString(),
        if_execution: nonEmptyString(),
        output_schema: nonEmptyString(),
      },
      required: ['target', 'prompt'],
      additionalProperties: false,
    }),
  }),
  send_agent_message: Object.freeze({
    name: 'send_agent_message',
    concurrency: 'serial',
    description: 'Place coordination data in the target inbox without starting an idle target. A child may send a concise user-visible report to its parent with target="..", report and message.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        target: nonEmptyString(),
        message: nonEmptyString(),
        if_execution: nonEmptyString(),
        report: { type: 'string', enum: [...AGENT_REPORT_PRIORITIES] },
      },
      required: ['target', 'message'],
      additionalProperties: false,
    }),
  }),
  interrupt_agent: Object.freeze({
    name: 'interrupt_agent',
    concurrency: 'serial',
    description: 'Interrupt the exact execution resolved from a visible receipt.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        target: nonEmptyString(),
        if_execution: nonEmptyString(),
      },
      required: ['target'],
      additionalProperties: false,
    }),
  }),
  wait_for_activity: Object.freeze({
    name: 'wait_for_activity',
    concurrency: 'parallel_safe',
    description: 'Wait for any matching activity, user steering, or explicit timeout.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        targets: { type: 'array', items: nonEmptyString() },
        kinds: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['agent', 'message', 'workflow', 'command', 'interaction', 'service'],
          },
        },
        after: nonEmptyString(),
        timeout_ms: { type: 'integer', minimum: 0 },
      },
      required: [],
      additionalProperties: false,
    }),
  }),
  read_task_result: Object.freeze({
    name: 'read_task_result',
    concurrency: 'parallel_safe',
    description: 'Read one authorized immutable result, log, transcript, or manifest page.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        ref: nonEmptyString(),
        cursor: nonEmptyString(),
        page_tokens: { type: 'integer', minimum: 1 },
      },
      required: ['ref'],
      additionalProperties: false,
    }),
  }),
  start_workflow: Object.freeze({
    name: 'start_workflow',
    concurrency: 'parallel_safe',
    description: 'Schedule a dependency graph and return its durable receipt.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        title: nonEmptyString(),
        nodes: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: nonEmptyString(),
              title: nonEmptyString(),
              prompt: nonEmptyString(),
              depends_on: { type: 'array', items: nonEmptyString() },
              stage: nonEmptyString(),
              profile_id: nonEmptyString(),
              context_mode: {
          type: 'string',
          enum: ['fresh', 'fork', 'portable'],
          description: 'Parent context handoff: "fresh" (default clean slate), "fork" (reuse parent prefix & prompt cache when relevant files/context are already loaded on the same route), or "portable" (sanitized cross-route history).',
        },
              isolation: { type: 'string', enum: ['inherit', 'worktree'] },
              output_schema: nonEmptyString(),
            },
            required: ['id', 'title', 'prompt', 'depends_on'],
            additionalProperties: false,
          },
        },
        max_concurrency: { type: 'integer', minimum: 1 },
      },
      required: ['title', 'nodes'],
      additionalProperties: false,
    }),
  }),
  control_workflow: Object.freeze({
    name: 'control_workflow',
    concurrency: 'serial',
    description: 'Pause, resume, or cancel a versioned workflow.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        target: nonEmptyString(),
        action: { type: 'string', enum: ['pause', 'resume', 'cancel'] },
        if_revision: { type: 'integer', minimum: 0 },
      },
      required: ['target', 'action'],
      additionalProperties: false,
    }),
  }),
  exec_command: Object.freeze({
    name: 'exec_command',
    concurrency: 'serial',
    description: 'Run a governed command. A session service requires an explicit service lifetime.',
    createInputSchema: () => createExecCommandJsonSchema() as unknown as Record<string, unknown>,
  }),
  control_command: Object.freeze({
    name: 'control_command',
    concurrency: 'serial',
    description: 'Read logs, write stdin, or stop an existing command by its bound session handle.',
    createInputSchema: () => createWriteStdinJsonSchema() as unknown as Record<string, unknown>,
  }),
  transfer_task_service: Object.freeze({
    name: 'transfer_task_service',
    concurrency: 'serial',
    description: 'Transfer supervision of a live delegated service to its verified parent.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        resource_ref: nonEmptyString(),
        to: { type: 'string', enum: ['parent'] },
        if_revision: { type: 'integer', minimum: 0 },
      },
      required: ['resource_ref', 'to', 'if_revision'],
      additionalProperties: false,
    }),
  }),
  control_task_worktree: Object.freeze({
    name: 'control_task_worktree',
    concurrency: 'serial',
    description: 'Inspect or act on an admitted task worktree and its merge plan.',
    createInputSchema: () => ({
      type: 'object',
      properties: {
        ref: nonEmptyString(),
        action: {
          type: 'string',
          enum: ['inspect', 'prepare_merge', 'apply_merge', 'archive', 'restore'],
        },
        target_ref: nonEmptyString(),
        plan_ref: nonEmptyString(),
        if_revision: { type: 'integer', minimum: 0 },
      },
      required: ['ref', 'action'],
      additionalProperties: false,
    }),
  }),
})
