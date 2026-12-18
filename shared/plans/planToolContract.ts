// SPDX-License-Identifier: MPL-2.0
import type { PlanStepDto } from './planProtocol'
import { isNativeRuntimeToolName } from '../commands/nativeRuntimeToolNameContract'

export const PLAN_NATIVE_TOOL_NAMES = [
  'list_plans',
  'read_plan',
  'create_plan',
  'modify_plan',
  'update_plan_step',
  'plan_apply_patch',
  'add_annotation',
] as const

export const PLAN_PERSISTENCE_NATIVE_TOOL_NAMES = [
  'list_plans',
  'read_plan',
  'create_plan',
  'modify_plan',
  'update_plan_step',
  'plan_apply_patch',
  'add_annotation',
] as const satisfies readonly (typeof PLAN_NATIVE_TOOL_NAMES)[number][]

export const PLAN_NATIVE_MUTATION_TOOL_NAMES = [
  'create_plan',
  'modify_plan',
  'update_plan_step',
  'plan_apply_patch',
  'add_annotation',
] as const

export type PlanScopedCommandRisk = 'read' | 'write' | 'control'

export interface PlanScopedCommand {
  id: string
  syntax: string
  intent: string
  toolNames: readonly (typeof PLAN_NATIVE_TOOL_NAMES)[number][]
  risk: PlanScopedCommandRisk
}

export interface PlanScopedCommandSet {
  id: string
  label: string
  scope: 'plan-document' | 'workflow-plan-refinement'
  description: string
  commands: readonly PlanScopedCommand[]
}

export const PLAN_SCOPED_COMMAND_SET = {
  id: 'plan.scope.v0',
  label: 'Plan scoped command set v0',
  scope: 'plan-document',
  description: 'Compact Plan-domain command map. Commands are expression hints; persistence still uses host Plan tools.',
  commands: [
    {
      id: 'ctx.tools',
      syntax: 'ctx.tools',
      intent: 'Inspect which Plan-domain actions are currently mounted.',
      toolNames: [],
      risk: 'control',
    },
    {
      id: 'ctx.need',
      syntax: 'ctx.need domain="plan.write" reason="<why>"',
      intent: 'Request Plan write capability when the current turn needs persisted changes.',
      toolNames: [],
      risk: 'control',
    },
    {
      id: 'plan.read',
      syntax: 'plan.read current',
      intent: 'Read or confirm the current Plan before changing it.',
      toolNames: ['list_plans', 'read_plan'],
      risk: 'read',
    },
    {
      id: 'plan.create',
      syntax: 'plan.create title="<title>"',
      intent: 'Create a Plan draft from a scoped task or Workflow template.',
      toolNames: ['create_plan'],
      risk: 'write',
    },
    {
      id: 'plan.update',
      syntax: 'plan.update field="<field>" value="<value>"',
      intent: 'Persist high-level Plan metadata or content changes.',
      toolNames: ['modify_plan'],
      risk: 'write',
    },
    {
      id: 'plan.complete',
      syntax: 'plan.complete current',
      intent: 'Mark the whole Plan lifecycle status as completed.',
      toolNames: ['modify_plan'],
      risk: 'write',
    },
    {
      id: 'plan.step',
      syntax: 'plan.step <step_ref> status=<pending|in_progress|completed|failed|skipped>',
      intent: 'Persist a Plan step status or field update.',
      toolNames: ['update_plan_step'],
      risk: 'write',
    },
    {
      id: 'plan.apply_patch',
      syntax: 'plan.apply_patch operations=[<explicit patch operations>]',
      intent: 'Persist explicit Plan structure, block target/context/verification bindings, refs, checkpoint, annotation, or status operations through the scoped Plan mount guard.',
      toolNames: ['plan_apply_patch'],
      risk: 'write',
    },
    {
      id: 'plan.note',
      syntax: 'plan.note <step_ref> type=verification text="<evidence and risk>"',
      intent: 'Add a step-scoped Plan annotation to an existing step. Do not use this to store freeform Plan document body or Markdown logs.',
      toolNames: ['add_annotation'],
      risk: 'write',
    },
  ],
} as const satisfies PlanScopedCommandSet

export const PLAN_STEP_STATUS_VALUES = [
  'pending',
  'in_progress',
  'completed',
  'failed',
  'skipped',
] as const satisfies readonly PlanStepDto['status'][]

const PLAN_STEP_STATUS_ALIASES: Record<string, PlanStepDto['status']> = {
  todo: 'pending',
  waiting: 'pending',
  doing: 'in_progress',
  running: 'in_progress',
  'in-progress': 'in_progress',
  inprogress: 'in_progress',
  done: 'completed',
  complete: 'completed',
  passed: 'completed',
  pass: 'completed',
  fail: 'failed',
  failure: 'failed',
  skip: 'skipped',
}

function uniqueStrings(values: readonly string[]) {
  return Array.from(new Set(values.filter(Boolean)))
}

export const PLAN_STEP_STATUS_CONTRACT = [
  `Valid plan step status values: ${PLAN_STEP_STATUS_VALUES.join(', ')}.`,
  'Use completed for passed work, failed for failed work, and skipped for intentionally skipped work.',
  'Do not use blocked as a step status; record the blocking reason with add_annotation.',
].join(' ')

export const PLAN_VERIFICATION_ANNOTATION_TEMPLATE = [
  'Verification: <manual test | screenshot review | trace review | command output | other>',
  'Result: <completed | failed | skipped | blocked>',
  'Evidence: <what proves the result>',
  'Remaining risk: <none | concrete residual risk>',
  'Next action: <optional unblock or follow-up>',
].join('\n')

export function getPlanScopedCommandToolNames(
  commandSet: PlanScopedCommandSet = PLAN_SCOPED_COMMAND_SET,
) {
  return uniqueStrings(commandSet.commands
    .flatMap((command) => command.toolNames))
}

const PLAN_SELECTION_BLOCKED_TOOL_NAMES = new Set<string>([
  ...PLAN_NATIVE_TOOL_NAMES,
  'file_write',
  'file_edit',
])

export const PLAN_SELECTION_AI_ALLOWED_TOOLS: string[] = []

export function buildPlanTargetPolicyPrompt(plan?: { id?: string | null } | null) {
  const planId = plan?.id?.trim()
  return [
    '[Plan target policy]',
    planId
      ? `Target Plan id: ${planId}.`
      : 'Target Plan id: unknown.',
    'When the user says 当前 Plan, current Plan, this Plan, or the Plan above, use the exact Plan id shown in this scope as context.',
    'Do not switch to another Plan with the same title or an active status unless the user explicitly asks to change target.',
    'If the target Plan id is unknown, ask the user to select or mount the exact Plan instead of guessing from titles or status.',
    'When runtime context includes Object refs, preserve relevant document, file, and Plan refs in the proposed result.',
    'The host owns Plan persistence. Return a proposal and do not claim a state change without a structured callable tool result.',
  ].join('\n')
}

export function buildPlanScopedCommandSetPrompt(
  commandSet: PlanScopedCommandSet = PLAN_SCOPED_COMMAND_SET,
) {
  void commandSet
  return [
    '[Plan context boundary]',
    'Dedicated Plan commands are not part of the provider tool surface.',
    'Use the mounted Plan only as product context and return analysis or a proposed edit for host review.',
  ].join('\n')
}

export function buildPlanDocumentSelectionAiResponseContractPrompt() {
  return [
    '[Plan document selection response contract]',
    'Return a user-facing suggestion for the selected Plan document text that the host can compile into a block-local edit proposal.',
    'For rewrite/edit/proofread/format requests, return exactly one replacement text block for the selected text unless the user explicitly asks for analysis only.',
    'Do not wrap the replacement in labels such as "建议版本", "修改说明", "Output", "Evidence", or completion text.',
    'When a precise structured edit is useful, you may instead return one fenced JSON object using version "hongbaoshu.document-edit-plan.v1" with summary and operations[]. Each operation should use type "replaceSelection", "patchBlockText", "replaceAllMatches", "insertBelow", or "createAnnotation".',
    'For surgical edits inside the selected Plan block, prefer type "patchBlockText" with matchText and replacementText so the host can preview and apply only the changed span.',
    'In structured edit plans, operation.markdown or operation.replacementText must contain only the text that should be applied to the Plan document; put explanations in summary or explanation, never inside operation text fields.',
    'Do not call tools or include hidden runtime bookkeeping.',
    'Do not include process notes, tool-call summaries, status reports, or completion acknowledgements.',
    'If no correction is needed, return the selected text unchanged as the replacement text; never return only a status sentence.',
    'Do not claim the Plan document was changed unless a host write tool actually changed it.',
  ].join('\n')
}

export function normalizePlanStepStatusInput(value: unknown): PlanStepDto['status'] | null {
  const raw = typeof value === 'string'
    ? value.trim()
    : value === null || value === undefined
      ? ''
      : String(value).trim()
  if (!raw) {
    return null
  }
  const normalized = raw.toLowerCase().replace(/\s+/g, '_')
  const canonical = PLAN_STEP_STATUS_ALIASES[normalized] ?? normalized
  return (PLAN_STEP_STATUS_VALUES as readonly string[]).includes(canonical)
    ? canonical as PlanStepDto['status']
    : null
}

export function assertPlanStepStatusInput(value: unknown): PlanStepDto['status'] {
  const normalized = normalizePlanStepStatusInput(value)
  if (!normalized) {
    throw new Error(`Invalid plan step status "${String(value ?? '')}". ${PLAN_STEP_STATUS_CONTRACT}`)
  }
  return normalized
}

export function mergePlanSelectionAllowedTools(skillTools: readonly string[] = []) {
  return Array.from(new Set(
    skillTools
      .map((toolName) => toolName.trim())
      .filter((toolName) => (
        isNativeRuntimeToolName(toolName)
        && !PLAN_SELECTION_BLOCKED_TOOL_NAMES.has(toolName)
      )),
  ))
}
