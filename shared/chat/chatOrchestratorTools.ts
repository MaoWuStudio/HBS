// SPDX-License-Identifier: MPL-2.0
export const EXIT_PLAN_MODE_TOOL_NAME = 'exit_plan_mode' as const
export const REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME = 'request_orchestrator_review' as const

export const ORCHESTRATOR_TOOL_NAMES = Object.freeze([
  EXIT_PLAN_MODE_TOOL_NAME,
  REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME,
] as const)

export type OrchestratorReviewReason =
  | 'blocker'
  | 'verification_failed'
  | 'user_steering'
  | 'progress_review'
  | 'completion_review'

export const ORCHESTRATOR_REVIEW_REASONS = Object.freeze([
  'blocker',
  'verification_failed',
  'user_steering',
  'progress_review',
  'completion_review',
] as const satisfies readonly OrchestratorReviewReason[])

export const EXIT_PLAN_MODE_DESCRIPTION =
  '结束当前规划/审查回合，并将完整执行计划移交执行模型在下一回合执行。仅在任务需要修改文件、执行变更操作或运行外部副作用时调用；纯问答、代码解释或审查直接回复用户，不要调用此工具。'

export const REQUEST_ORCHESTRATOR_REVIEW_DESCRIPTION =
  '将进展与问题报告交回规划模型审查：用于遇到计划外阻塞或设计抉择、测试/校验连续失败、执行中收到用户补充消息、长任务阶段性进度核验，或复杂多步改动收尾验收。调用后请立即结束当前执行回合。'

export interface ExitPlanModeArgs {
  readonly plan: string
}

export interface RequestOrchestratorReviewArgs {
  readonly report: string
  readonly reason?: OrchestratorReviewReason
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isOrchestratorReviewReason(value: unknown): value is OrchestratorReviewReason {
  return typeof value === 'string'
    && (ORCHESTRATOR_REVIEW_REASONS as readonly string[]).includes(value)
}

export function createExitPlanModeParameters() {
  return {
    type: 'object',
    properties: {
      plan: {
        type: 'string',
        minLength: 1,
        description:
          '自包含的执行计划：包含具体改动文件、关键符号、实施步骤、定向验证命令、注意事项及简短的「需重新规划条件（Re-plan if）」。',
      },
    },
    required: ['plan'],
    additionalProperties: false,
  } as const
}

export function createRequestOrchestratorReviewParameters() {
  return {
    type: 'object',
    properties: {
      report: {
        type: 'string',
        minLength: 1,
        description:
          '向规划模型汇报的状态与问题说明：已完成内容、验证结果、遇到的阻塞或前提偏差，以及需要规划模型决策的选项。',
      },
      reason: {
        type: 'string',
        enum: ORCHESTRATOR_REVIEW_REASONS,
        description:
          '交回原因：blocker（前提不符或需设计决策）、verification_failed（测试或校验连续失败）、user_steering（执行中收到用户新消息）、progress_review（长任务阶段性进度汇报）、completion_review（多步/复杂任务收尾核验）。',
      },
    },
    required: ['report'],
    additionalProperties: false,
  } as const
}

export function parseExitPlanModeArgs(value: unknown): ExitPlanModeArgs | null {
  if (!isPlainRecord(value)) return null
  if (Object.keys(value).some((key) => key !== 'plan')) return null
  if (typeof value.plan !== 'string') return null
  const plan = value.plan.trim()
  return plan.length > 0 ? { plan } : null
}

export function parseRequestOrchestratorReviewArgs(
  value: unknown,
): RequestOrchestratorReviewArgs | null {
  if (!isPlainRecord(value)) return null
  if (Object.keys(value).some((key) => key !== 'report' && key !== 'reason')) return null
  if (typeof value.report !== 'string') return null
  const report = value.report.trim()
  if (report.length === 0) return null
  if (value.reason !== undefined && !isOrchestratorReviewReason(value.reason)) return null
  return value.reason !== undefined ? { report, reason: value.reason } : { report }
}
