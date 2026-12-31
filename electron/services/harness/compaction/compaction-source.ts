// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { DEFAULT_COMPACTION_INSTRUCTION, type HarnessCompactor, type HarnessCore } from '@hongbaoshu/harness-core'
import type { RuntimeContextCompactionPolicy } from '@shared/runtime/runtimeContextPolicy'
import { projectHistoricalToolImages } from '../../ai/provider-manager-image-preparation'
import { yieldToWorkbench } from '../../session-operations/yield-to-workbench'

/** In-process hooks only. The renderer cannot supply a callback or replacement summary. */
export interface VerifiedHandoff {
  signal: AbortSignal
  authority: { sessionId: string; generation: number }
  operationId: string
  assertCurrent(): void
  preparedText?: string
  beforeCommit: NonNullable<Parameters<HarnessCore['compactSession']>[1]>
}

export function compactionSourceId(policy: RuntimeContextCompactionPolicy | undefined, focus?: string) {
  return createHash('sha256').update(JSON.stringify([
    policy?.mode ?? 'host_summary', policy?.summaryPrompt?.trim() || DEFAULT_COMPACTION_INSTRUCTION,
    policy?.summaryModel, policy?.summaryReasoning, focus?.trim() ?? '',
  ])).digest('hex')
}

/** Record the summary's actual instructions, including focus, across automatic and manual checkpoints. */
export function withCompactionSource(compactor: HarnessCompactor, policy?: RuntimeContextCompactionPolicy, handoff?: VerifiedHandoff): HarnessCompactor {
  return {
    managesModelLifecycle: compactor.managesModelLifecycle,
    async compact(request) {
      handoff?.assertCurrent()
      let effectiveRequest = request
      if (!handoff?.preparedText) {
        const hasToolImages = request.messages.some(
          (message) => message.role === 'tool' && message.content.some((part) => part.type === 'image'),
        )
        if (hasToolImages) {
          if (request.messages.length >= 64) await yieldToWorkbench()
          const projected = projectHistoricalToolImages({
            sessionId: request.sessionId,
            turnId: request.turnId,
            messages: request.messages,
            turnStartMessageIndex: request.messages.length,
            context: request.context,
            tools: request.tools,
            signal: request.signal,
            cacheHint: { key: '', stablePrefixMessageCount: 0 },
          })
          if (projected.messages !== request.messages) {
            effectiveRequest = { ...request, messages: projected.messages }
          }
        }
        if (request.messages.length >= 64) await yieldToWorkbench()
      }
      // Only an immutable revision-one asset from exactly this source can replace sampling.
      const result = handoff?.preparedText
        ? { summary: [{ type: 'text' as const, text: handoff.preparedText }], metadata: { hbsHandoffReuse: true } }
        : await compactor.compact(effectiveRequest)
      return {
        ...result,
        metadata: { ...result.metadata, hbsCompactionSource: compactionSourceId(policy, request.focusInstruction),
          ...(handoff && { hbsHandoffOperation: handoff.operationId }) },
      }
    },
  }
}
