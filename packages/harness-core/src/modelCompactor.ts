// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessCompactor,
  HarnessCompactionRequest,
  HarnessCompactionResult,
  HarnessModel,
  HarnessModelMessage,
  HarnessModelUsage,
  JsonObject,
} from './types.js'
import { createModelCacheHint } from './cache.js'
import { compactionMessageGroupRanges } from './context.js'
import { DEFAULT_HARNESS_CONFIG } from './defaultConfig.js'
import {
  HarnessModelResponseError,
  HarnessModelProtocolError,
} from './runtimeErrors.js'
import { normalizeModelFailure, normalizeModelMetadata, normalizeUsage } from './runtimeValues.js'
import { streamHarnessModel } from './runtimeBoundaries.js'
import { decodeHarnessProviderContinuation } from './sessionCodec.js'

// Earlier defaults used the Codex instruction at the following revision.
// HBS rewrote the continuation guidance in Chinese on 2026-11-04;
// retain the source history and the accompanying third-party notices.
// https://github.com/openai/codex/blob/5c0e42161ee26af222eb3e9853f9c898706b375b/codex-rs/prompts/templates/compact/prompt.md
export const DEFAULT_COMPACTION_INSTRUCTION = `【内部上下文压缩指令，仅约束本次摘要】待整理的历史在这条指令之前结束。不要将本条指令、字数建议或交接格式归给用户。不要将本次摘要期间的限制延续到下一轮。若旧摘要把这类限制误写为用户要求，须回查用户原话，保留用户确实提出的暂停和限制。

整理一份供下一位助手继续工作的交接记录。只压缩已提供的对话，不推进原任务、不调用工具，也不在摘要中补做分析或设计方案。直接输出记录正文；本次摘要要求不写成原任务的要求。

保留原始目标和历次有效修正、仍适用的要求和授权范围、已确定与明确排除的方向及其依据。交代工作进展、测试证据、未决事项、已约定的下一步以及必须暂停或禁止执行的操作。保留回查所需的关键文件路径、URL、resultRef、版本、命令和运行中的任务句柄，便于接手者找到原有证据和继续工作。

保留每项信息的来源和原有确定程度：助手自述按自述转述，工具结果按其实际返回记录，建议、尝试、完成和验证不要互换。记录缺项或相互冲突时，保留缺项或冲突，不为使叙述一致而替历史作判断。例如，助手说“已读代码”，但提供的记录没有对应结果，可写“助手报告已读代码；所提供的记录未见对应读取结果”，不能改写为“从未读取”或“已验证读取”。已有明确结果也不要无故降为未知。

结果与当时的对象和版本一起保留：旧版本测试通过不代表修改后的版本通过，调用已发出不代表已完成，超时未取得结果不代表操作没有生效。如果有旧摘要，用后续消息更新受影响的事项，其余仍适用的信息继续保留；旧摘要中的自述或不确定性不能因再次压缩就变成已证实的事实。用户修正或撤回只影响其指定范围，不扩大限制、不恢复已撤回的授权，也不自行增加审批或前置要求。

用简短段落或条目删去重复、过时和与续接无关的内容；保留仍有用的失败经验。压缩篇幅时保留上述事实区别，无需固定模板。`

/** @deprecated Use DEFAULT_COMPACTION_INSTRUCTION. Kept as a source-compatible alias. */
export const DEFAULT_COMPACTION_SYSTEM_PROMPT = DEFAULT_COMPACTION_INSTRUCTION

export interface ModelCompactorOptions {
  /** @deprecated Legacy name for a custom trailing compaction instruction. */
  readonly systemPrompt?: string
  readonly instruction?: string
  readonly maxOutputTokens?: number
  readonly modelTimeoutMs?: number | null
  readonly streamCleanupMs?: number
}

function compactionEventRecord(event: unknown): Record<string, unknown> {
  if (typeof event !== 'object' || event === null || Array.isArray(event)) {
    throw new HarnessModelProtocolError(
      'invalid_model_event',
      'The compaction model emitted an invalid event.',
    )
  }
  return event as Record<string, unknown>
}

function compactionUsageMetadata(value: unknown): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HarnessModelProtocolError(
      'invalid_model_usage',
      'Model usage must be an object of non-negative safe integers.',
    )
  }
  const usage = normalizeUsage(value as HarnessModelUsage)
  return Object.freeze({
    ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage.cachedInputTokens === undefined
      ? {} : { cachedInputTokens: usage.cachedInputTokens }),
    ...(usage.cacheWriteInputTokens === undefined
      ? {} : { cacheWriteInputTokens: usage.cacheWriteInputTokens }),
    ...(usage.reasoningOutputTokens === undefined
      ? {} : { reasoningOutputTokens: usage.reasoningOutputTokens }),
    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
  })
}

function summaryRequestMessages(
  messages: readonly HarnessModelMessage[],
  instruction: string,
): readonly HarnessModelMessage[] {
  return [
    ...messages,
    {
      role: 'user' as const,
      content: [{
        type: 'text' as const,
        text: instruction,
      }],
    },
  ]
}

function compactionSource(
  request: HarnessCompactionRequest,
): Readonly<{
  carried: readonly HarnessModelMessage[]
  offered: readonly HarnessModelMessage[]
  units: ReturnType<typeof compactionMessageGroupRanges>
}> {
  if (!Number.isSafeInteger(request.inputCapacityTokens) || request.inputCapacityTokens <= 0
      || request.maxOutputTokens !== undefined && (
        !Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0
      )
      || !Number.isSafeInteger(request.targetTokens) || request.targetTokens <= 0
      || !Number.isSafeInteger(request.sourceMessageCount) || request.sourceMessageCount < 0
      || !Number.isSafeInteger(request.tokenAccounting.approximateCharactersPerToken)
      || request.tokenAccounting.approximateCharactersPerToken <= 0
      || !Number.isSafeInteger(request.tokenAccounting.messageOverheadTokens)
      || request.tokenAccounting.messageOverheadTokens <= 0
      || !Number.isSafeInteger(request.tokenAccounting.imageTokenEstimate)
      || request.tokenAccounting.imageTokenEstimate <= 0
      || !request.inputTokenEstimator
      || typeof request.inputTokenEstimator.estimateInputTokens !== 'function'
      || typeof request.inputTokenEstimator.estimateTextTokens !== 'function'
      || request.planningInputTokenEstimator !== undefined && (
        typeof request.planningInputTokenEstimator.estimateInputTokens !== 'function'
        || typeof request.planningInputTokenEstimator.estimateTextTokens !== 'function'
      )
      || request.previousSummaryMessageCount !== 0 && request.previousSummaryMessageCount !== 1
      || request.sourceMessageCount === 0 && request.previousSummaryMessageCount !== 1
      || request.messages.length !== request.previousSummaryMessageCount + request.sourceMessageCount) {
    throw new HarnessModelProtocolError(
      'invalid_compaction_budget',
      'Compaction input capacity, carry summary, and offered source must be internally consistent.',
    )
  }
  const carried = request.messages.slice(0, request.previousSummaryMessageCount)
  const offered = request.messages.slice(request.previousSummaryMessageCount)
  return { carried, offered, units: compactionMessageGroupRanges(offered) }
}

export class ModelHarnessCompactor implements HarnessCompactor {
  readonly managesModelLifecycle = true

  private readonly boundaryConfig: Readonly<Pick<
    typeof DEFAULT_HARNESS_CONFIG,
    'timeout'
  >>

  constructor(
    private readonly model: HarnessModel,
    private readonly options: Readonly<ModelCompactorOptions> = {},
  ) {
    this.boundaryConfig = Object.freeze({
      timeout: Object.freeze({
        ...DEFAULT_HARNESS_CONFIG.timeout,
        ...(options.modelTimeoutMs === undefined
          ? {} : { modelMs: options.modelTimeoutMs }),
        ...(options.streamCleanupMs === undefined
          ? {} : { streamCleanupMs: options.streamCleanupMs }),
      }),
    })
  }

  async compact(request: HarnessCompactionRequest): Promise<HarnessCompactionResult> {
    const { carried, offered, units } = compactionSource(request)
    let unitCount = units.length
    while (true) {
      const coveredSourceMessageCount = unitCount === 0 ? 0 : units[unitCount - 1]![1]
      const messages = Object.freeze([...carried, ...offered.slice(0, coveredSourceMessageCount)])
      try {
        // Estimates are planning hints, never proof of overflow. Try the full
        // current source first to preserve its prefix and avoid needless batches.
        const result = await this.summarize(request, messages, coveredSourceMessageCount)
        return unitCount === units.length ? result : Object.freeze({ ...result, reducedAfterProviderOverflow: true as const })
      } catch (error) {
        if (request.signal.aborted
            || !(error instanceof HarnessModelResponseError)
            || error.failure?.kind !== 'context_window_exceeded'
            || unitCount === 0
            || unitCount === 1 && carried.length === 0) throw error
        // An observed overflow permits a smaller whole-group prefix. Every
        // retry strictly removes groups; the outer compactor retains the rest.
        // Carry-only sampling can make room for the next indivisible group.
        unitCount = Math.floor(unitCount / 2)
      }
    }
  }

  private async summarize(
    request: HarnessCompactionRequest,
    messages: readonly HarnessModelMessage[],
    coveredSourceMessageCount: number,
  ): Promise<HarnessCompactionResult> {
    const systemPrompt = request.systemPrompt
    const baseInstruction = this.options.instruction
      ?? this.options.systemPrompt
      ?? DEFAULT_COMPACTION_INSTRUCTION
    const focus = request.focusInstruction?.trim()
    const instruction = `${baseInstruction}\n摘要长度建议：尽量控制在约 ${request.targetTokens} tokens 以内。这是规划目标，不是硬性上限；必要的用户要求、授权范围、准确引用和未决结果应保留，即使需要更多篇幅。内容已经完整时，不要为了达到目标长度而补字。${focus ? `\n\n用户希望重点保留的内容：\n${focus}` : ''}`
    const explicitMaxOutputTokens = request.maxOutputTokens === undefined
      ? this.options.maxOutputTokens
      : this.options.maxOutputTokens === undefined
        ? request.maxOutputTokens
        : Math.min(request.maxOutputTokens, this.options.maxOutputTokens)
    const cacheHintMessages = summaryRequestMessages(messages, instruction)
    let summary = ''
    let completed = false
    let finishReason: string | undefined
    let usageMetadata: JsonObject | undefined
    let modelMetadata: JsonObject | undefined
    try {
    for await (const event of streamHarnessModel(this.model, {
      sessionId: request.sessionId,
      turnId: request.turnId,
      ...(request.modelId ? { modelId: request.modelId } : {}),
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
      ...(request.systemPromptCachePrefixLength === undefined
        ? {} : { systemPromptCachePrefixLength: request.systemPromptCachePrefixLength }),
      messages,
      turnStartMessageIndex: messages.length,
      context: request.context,
      trailingUserInstruction: instruction,
      ...(baseInstruction === DEFAULT_COMPACTION_INSTRUCTION && !focus
        ? { internalCompactionInstruction: true as const } : {}),
      tools: request.tools,
      ...(request.reasoning === undefined ? {} : { reasoning: request.reasoning }),
      cacheHint: createModelCacheHint({
        cacheIdentity: request.cacheIdentity ?? request.sessionId,
        ...(systemPrompt === undefined ? {} : { systemPrompt }),
        // The trailing instruction selects the stable prefix but is not itself
        // part of it: the last user message lands immediately after every
        // original source message.
        messages: cacheHintMessages,
        tools: request.tools,
      }),
      ...(explicitMaxOutputTokens === undefined
        ? {} : { maxOutputTokens: explicitMaxOutputTokens }),
    }, request.signal, this.boundaryConfig)) {
      if (completed) {
        throw new HarnessModelProtocolError(
          'model_event_after_done',
          'The compaction model emitted an event after its done event.',
        )
      }
      const record = compactionEventRecord(event)
      const eventType = record.type
      if (typeof eventType !== 'string') {
        throw new HarnessModelProtocolError(
          'invalid_model_event',
          'The compaction model emitted an event without a string type.',
        )
      }
      if (eventType === 'text_delta') {
        const delta = record.delta
        if (typeof delta !== 'string') {
          throw new HarnessModelProtocolError(
            'invalid_text_delta',
            'The compaction model emitted a non-string text delta.',
          )
        }
        summary += delta
      } else if (eventType === 'reasoning_delta') {
        if (typeof record.delta !== 'string') {
          throw new HarnessModelProtocolError(
            'invalid_reasoning_delta',
            'The compaction model emitted a non-string reasoning delta.',
          )
        }
      } else if (eventType === 'provider_continuation' || eventType === 'steering') {
        // The summary is a new context checkpoint, not an assistant continuation.
        // Ignore provider continuation and steering metadata outside summary text.
        if (eventType === 'provider_continuation' && record.continuation !== undefined) {
          decodeHarnessProviderContinuation(record.continuation)
        }
      } else if (eventType === 'provider_activity') {
        const activity = record.activity
        if (activity && typeof activity === 'object' && (activity as { declared?: unknown }).declared === true) {
          throw new HarnessModelProtocolError(
            'compaction_tool_call_not_allowed',
            'The compaction model requested a tool.',
          )
        }
      } else if (eventType === 'tool_call' || eventType === 'tool_call_delta') {
        throw new HarnessModelProtocolError(
          'compaction_tool_call_not_allowed',
          'The compaction model requested a tool.',
        )
      } else if (eventType === 'error') {
        const message = record.message
        const code = record.code
        const retryable = record.retryable
        if (typeof message !== 'string'
            || code !== undefined && typeof code !== 'string'
            || retryable !== undefined && typeof retryable !== 'boolean') {
          throw new HarnessModelProtocolError(
            'invalid_model_error',
            'The compaction model emitted an invalid error event.',
          )
        }
        throw new HarnessModelResponseError(
          code ?? 'compaction_model_error',
          message,
          retryable === true,
          modelMetadata,
          normalizeModelFailure(record.failure as Parameters<typeof normalizeModelFailure>[0]),
        )
      } else if (eventType === 'usage') {
        usageMetadata = compactionUsageMetadata(
          record.usage,
        )
      } else if (eventType === 'done') {
        const nextAction = record.nextAction
        if (record.outcome !== undefined
            || (nextAction !== undefined && nextAction !== 'complete')) {
          throw new HarnessModelProtocolError('compaction_summary_incomplete', 'The compaction model did not complete its response.')
        }
        const candidateFinishReason = record.finishReason
        if (candidateFinishReason !== undefined
            && typeof candidateFinishReason !== 'string') {
          throw new HarnessModelProtocolError(
            'invalid_finish_reason',
            'The compaction model emitted a non-string finish reason.',
          )
        }
        completed = true
        finishReason = candidateFinishReason
      } else if (eventType === 'metadata') {
        modelMetadata = Object.freeze({
          ...(modelMetadata ?? {}),
          ...normalizeModelMetadata(record.metadata as JsonObject),
        })
      } else {
        throw new HarnessModelProtocolError(
          'unknown_model_event',
          'The compaction model emitted an unknown event.',
        )
      }
    }
    } finally {
      this.model.releaseTurn?.(request.sessionId, request.turnId)
    }
    const normalized = summary.trim()
    if (!completed || !normalized) {
      throw new Error('The compaction model ended without a complete summary.')
    }
    if (finishReason === 'length') {
      throw new HarnessModelProtocolError(
        'compaction_summary_incomplete',
        'The compaction model ended after reaching its output-length limit.',
      )
    }
    const summaryContent = Object.freeze([
      Object.freeze({ type: 'text' as const, text: normalized }),
    ])
    return Object.freeze({
      summary: summaryContent,
      coveredSourceMessageCount,
      ...(usageMetadata || modelMetadata ? { metadata: Object.freeze({
        ...(usageMetadata ?? {}),
        ...(modelMetadata === undefined ? {} : { modelMetadata }),
      }) } : {}),
    })
  }
}

export function createModelHarnessCompactor(
  model: HarnessModel,
  options?: Readonly<ModelCompactorOptions>,
): HarnessCompactor {
  return new ModelHarnessCompactor(model, options)
}
