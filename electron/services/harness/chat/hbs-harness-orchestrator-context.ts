// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessExternalContext, HarnessModelMessage, HarnessSteeringBoundary, HarnessTurnInput, HarnessTurnSnapshot, JsonObject,
} from '@hongbaoshu/harness-core'
import {
  EXIT_PLAN_MODE_TOOL_NAME, REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME, isOrchestratorReviewReason, type OrchestratorReviewReason,
} from '@shared/chat/chatOrchestratorTools'
import type { ActiveOrchestratorTurnConfig } from './hbs-harness-orchestrator-tools'

const STAGE_ID = 'orchestrator-stage'
export const ORCHESTRATOR_RULES_ID = 'orchestrator-rules'

function isStageReceipt(entry: HarnessExternalContext): boolean {
  return entry.id === STAGE_ID && entry.metadata?.source === 'hbs-orchestrator'
}

const PLANNER_RULES = [
  '你负责双模协作的规划与审查，按本轮宿主阶段记录行动。此前阶段记录和交接仅作历史。规划与审查均为只读，可阅读、检索、运行只读查询或向用户提问。',
  '规划时，纯问答或解释可直接回复用户。明确的小改动用 1–3 句写清步骤、验证方式和重规划条件；复杂任务先只读核实关键文件、调用链和约束。用 exit_plan_mode 提交自包含计划，成功后结束回合。',
  '审查时，结合本次交接报告、最新用户消息与工作区现状，必要时只读核验。尚有剩余步骤、验证缺口或用户的新要求时，提交更新的剩余执行计划；完成且验证充分时直接答复用户。确需授权或决策时向用户提问。',
  '涉及多阶段或跨模块任务时，可在计划中要求执行模型以 completion_review 交回核验。',
].join('\n')
const EXECUTOR_RULES = [
  '你负责双模协作的执行。按本轮宿主交接的计划和当前会话权限逐步实施、验证。此前阶段记录和交接仅作历史。',
  '行号偏移或缺少导入等局部差异可直接处理。遇到计划外重大分歧、阻塞或连续验证失败时，调用 request_orchestrator_review，以 blocker 或 verification_failed 汇报已完成的工作、验证结果和剩余问题。',
  '执行中收到用户补充或修改要求时，以 user_steering 交回。收到阶段性核验提醒或计划要求最终验收时，以 progress_review 或 completion_review 汇报。成功交回即结束本轮。',
  '短小任务按计划完成并验证通过时，可以直接向用户汇报结果。',
].join('\n')

const SHARED_MODEL_RULES = [
  '执行当前宿主阶段记录指定的职责。', '规划与审查阶段', PLANNER_RULES, '执行阶段', EXECUTOR_RULES,
].join('\n')

const REVIEW_REASONS: Record<OrchestratorReviewReason, string> = {
  blocker: '执行遇阻 / 前提偏差 / 需设计决策',
  verification_failed: '测试或校验连续失败',
  user_steering: '执行期间收到用户补充消息',
  progress_review: '长任务阶段性进度审查',
  completion_review: '多步/复杂任务收尾核验',
}

export function buildOrchestratorRules(config: Readonly<ActiveOrchestratorTurnConfig>): HarnessExternalContext {
  const rules = config.sharedModelRoute ? SHARED_MODEL_RULES : config.phase === 'executing' ? EXECUTOR_RULES : PLANNER_RULES
  return { id: ORCHESTRATOR_RULES_ID, label: '双模协作规则', metadata: { placement: 'session_prefix',
    ...(config.sharedModelRoute ? { separateSystemPromptCacheBlocks: true } : {}) },
    content: [{ type: 'text', text: rules }] }
}

function stageText(meta: JsonObject, planInHistory = false, reportInHistory = false): string {
  const lines = [meta.phase === 'planning' ? '本轮开始规划用户任务。'
    : meta.phase === 'executing' ? '本次交接进入执行阶段。' : '本次交接进入审查阶段。']
  if (isOrchestratorReviewReason(meta.reviewReason)) lines.push('交回原因：' + REVIEW_REASONS[meta.reviewReason])
  if (typeof meta.plan === 'string') lines.push(planInHistory
    ? `采用已交接的 exit_plan_mode 调用 ${meta.planCallId} 中的计划。` : '本次交接的计划：\n' + meta.plan)
  if (typeof meta.reviewReport === 'string') lines.push(reportInHistory
    ? `审查已交接的 request_orchestrator_review 调用 ${meta.reportCallId} 中的报告。` : '本次交回的报告：\n' + meta.reviewReport)
  return lines.join('\n')
}

function stage(config: Readonly<ActiveOrchestratorTurnConfig>, origin: JsonObject = {}): HarnessExternalContext {
  const metadata = { source: 'hbs-orchestrator', phase: config.phase, handoffDepth: config.handoffDepth, ...origin,
    ...(config.provider && config.model ? { provider: config.provider, model: config.model } : {}),
    ...(config.plan === undefined ? {} : { plan: config.plan }),
    ...(config.reviewReport === undefined ? {} : { reviewReport: config.reviewReport }),
    ...(config.reviewReason === undefined ? {} : { reviewReason: config.reviewReason }) }
  return { id: STAGE_ID, label: '宿主阶段记录', metadata,
    content: [{ type: 'text', text: stageText(metadata, typeof origin.planCallId === 'string', typeof origin.reportCallId === 'string') }] }
}

/** Standalone reconstruction (e.g. compaction without a live answer turn) needs the full active state. */
export function buildOrchestratorExternalContext(config: Readonly<ActiveOrchestratorTurnConfig>): readonly HarnessExternalContext[] {
  return [buildOrchestratorRules(config), stage(config)]
}

function *acceptedHandoffs(messages: Iterable<HarnessModelMessage>) {
  const pending = new Map<string, { name: string; text: string }>()
  let end = 0
  for (const message of messages) {
    end++
    for (const call of message.toolCalls ?? []) {
      const value = call.name === EXIT_PLAN_MODE_TOOL_NAME ? call.arguments?.plan
        : call.name === REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME ? call.arguments?.report : undefined
      if (typeof value === 'string') pending.set(call.id, { name: call.name, text: value.trim() })
    }
    const result = message.toolResult
    if (!result) continue
    const call = pending.get(result.callId)
    if (call && call.name === result.toolName && result.status === 'completed' && !result.isError) {
      yield { id: result.callId, ...call, end }
    }
    pending.delete(result.callId)
  }
}

type ProjectContext = NonNullable<NonNullable<HarnessTurnInput['lifecycle']>['projectContext']>

/** Reconstruct prior receipts at their immutable transcript boundaries; store only this turn's own context. */
export function createOrchestratorContextLifecycle(config: Readonly<ActiveOrchestratorTurnConfig>) {
  const positions = new Map<string, number>()
  const historical: HarnessExternalContext[] = []
  const isExecutor = config.phase === 'executing'
  return {
    beforeTurn({ session, turnId }: Readonly<HarnessSteeringBoundary>): readonly HarnessExternalContext[] {
      positions.clear()
      historical.length = 0
      session.messages.forEach((message, index) => positions.set(message.id, index + 1))
      const current = session.turns.find(turn => turn.id === turnId)
      let predecessor: HarnessTurnSnapshot | undefined
      for (const turn of session.turns) {
        if (turn.id === turnId) break
        if (turn.id === current?.continuationOf) predecessor = turn
        const entries = turn.samplingCheckpoint?.context
        const ownStage = entries?.find(isStageReceipt)
        if (!entries || !ownStage) continue
        const meta = ownStage.metadata
        if (config.sharedModelRoute) {
          // Older checkpoints stored only the turn's model. Replay their anchored receipts
          // consistently across roles, including records whose route is entirely unknown.
          const model = meta?.model ?? turn.modelId
          if ((model && model !== config.model) || (meta?.provider && meta.provider !== config.provider)) continue
        } else if ((meta?.phase === 'executing') !== isExecutor) continue
        for (const entry of entries) {
          if (entry === ownStage || entry.metadata?.source === 'hbs-orchestrator-step') historical.push(entry)
        }
      }
      // Core already restored the exact original turn context on a sampling retry.
      if (current?.retryOf) return []
      const origin: Record<string, string> = {}
      const anchor = session.messages.at(-1)?.id
      if (anchor) origin.anchorMessageId = anchor
      if (predecessor && (config.plan || config.reviewReport)) {
        const prior = predecessor.samplingCheckpoint?.context?.find(isStageReceipt)?.metadata
        const outputs = predecessor.outputMessageIds.flatMap(id => {
          const end = positions.get(id)
          return end === undefined ? [] : [session.messages[end - 1]!]
        })
        if (prior?.plan === config.plan && typeof prior?.planCallId === 'string') origin.planCallId = prior.planCallId
        for (const call of acceptedHandoffs(outputs)) {
          if (call.name === EXIT_PLAN_MODE_TOOL_NAME && call.text === config.plan) origin.planCallId = call.id
          if (call.name === REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME && call.text === config.reviewReport) origin.reportCallId = call.id
        }
      }
      return [stage(config, origin)]
    },
    projectContext({ context, messages, messageTimeline }: Parameters<ProjectContext>[0]): readonly HarnessExternalContext[] {
      const active = context.find(isStageReceipt)
      if (!active) return context // Legacy retry checkpoints retain their original projection.
      // Identifiers may be reused on a later turn. Index the earliest settled copy of each exact call.
      const calls = new Map<string, number>()
      for (const call of acceptedHandoffs(messages)) {
        const key = JSON.stringify([call.id, call.name, call.text])
        if (!calls.has(key)) calls.set(key, call.end)
      }
      const seen = new Set<string>()
      const compactedPrefix = messageTimeline.project(0)
      const place = (entry: HarnessExternalContext, current: boolean): HarnessExternalContext[] => {
        const meta = entry.metadata
        const anchor = meta?.anchorMessageId
        const count = typeof anchor === 'string' ? positions.get(anchor) : undefined
        // Step reminders may be produced after beforeTurn took its snapshot of message IDs.
        const sourceCount = count ?? (current && typeof meta?.sourceMessageCount === 'number'
          && meta.sourceMessageCount > positions.size ? meta.sourceMessageCount : undefined)
        if (!meta || sourceCount === undefined || sourceCount > messageTimeline.sourceMessageCount) {
          if (!current || entry.id !== STAGE_ID || !meta) return []
          return [{ id: entry.id, label: entry.label, content: [{ type: 'text', text: stageText(meta) }] }]
        }
        const index = messageTimeline.project(sourceCount)
        if (!current && index <= compactedPrefix) return []
        const key = JSON.stringify([anchor, entry.id])
        if (seen.has(key)) return []
        seen.add(key)
        // Full recovery state stays in the owning checkpoint, outside the model and its token estimate.
        const metadata = { placement: 'model_step', sourceMessageCount: sourceCount, projectedMessageIndex: index }
        if (entry.id !== STAGE_ID) return [{ ...entry, metadata }]
        const visible = (id: unknown, name: string, value: unknown) => typeof id === 'string'
          && (calls.get(JSON.stringify([id, name, value])) ?? Infinity) <= index
        const text = stageText(meta, visible(meta.planCallId, EXIT_PLAN_MODE_TOOL_NAME, meta.plan),
          visible(meta.reportCallId, REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME, meta.reviewReport))
        return [{ ...entry, metadata, content: [{ type: 'text', text }] }]
      }
      const currentKeys = new Set(context.map(entry => JSON.stringify([entry.metadata?.anchorMessageId, entry.id])))
      return [
        ...historical.flatMap(entry => currentKeys.has(JSON.stringify([entry.metadata?.anchorMessageId, entry.id])) ? [] : place(entry, false)),
        ...context.flatMap(entry => entry === active || entry.metadata?.source === 'hbs-orchestrator-step' ? place(entry, true) : [entry]),
      ]
    },
  }
}
