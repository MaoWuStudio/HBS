// SPDX-License-Identifier: MPL-2.0
import {
  normalizeContextCompactionTelemetryMetadata,
  normalizeProviderMessageMetadata,
  type ContextCompactionSummaryUsageMetadata,
  type ContextCompactionTelemetryMetadata,
  type ContextCompactionTelemetryTrigger,
} from '@shared/providers/messageMetadata'
import { resolveProviderUsageAnchorTokens } from '@shared/runtime/context/providerVisibleContextAnchor'
import {
  completeContextCompactionTelemetry,
  createContextCompactionSummaryUsageAccumulator,
  failContextCompactionTelemetry,
  startContextCompactionTelemetry,
} from '../../harness/compaction/context-compaction-telemetry'

type CompletionInput = Parameters<typeof completeContextCompactionTelemetry>[1]
type FailureInput = Parameters<typeof failContextCompactionTelemetry>[1]

export interface ChatContextCompactionTelemetryAttempt {
  captureSummaryUsage(usage: ContextCompactionSummaryUsageMetadata): void
  complete(input: Omit<CompletionInput, 'summaryUsage'>): void
  fail(input: Omit<FailureInput, 'summaryUsage'>): void
}

export interface ChatContextCompactionTelemetryPublisher {
  start(trigger: ContextCompactionTelemetryTrigger): ChatContextCompactionTelemetryAttempt
  publish(telemetry: ContextCompactionTelemetryMetadata): void
  observeProviderMetadata(meta: unknown): void
}

export function createChatContextCompactionTelemetryPublisher(
  emit: (telemetry: ContextCompactionTelemetryMetadata) => void,
): ChatContextCompactionTelemetryPublisher {
  let activeSuccessful: ContextCompactionTelemetryMetadata | undefined

  const publish = (value: ContextCompactionTelemetryMetadata) => {
    const telemetry = normalizeContextCompactionTelemetryMetadata(value)
    if (!telemetry) return
    activeSuccessful = telemetry.outcome === 'succeeded'
      && telemetry.checkpointStatus === 'persisted'
      ? telemetry
      : undefined
    emit(telemetry)
  }

  return {
    publish,
    start(trigger) {
      const attempt = startContextCompactionTelemetry(trigger)
      const summaryUsage = createContextCompactionSummaryUsageAccumulator()
      let finished = false
      return {
        captureSummaryUsage(usage) {
          if (!finished) summaryUsage.capture(usage)
        },
        complete(input) {
          if (finished) return
          finished = true
          publish(completeContextCompactionTelemetry(attempt, {
            ...input,
            summaryUsage: summaryUsage.snapshot(),
          }))
        },
        fail(input) {
          if (finished) return
          finished = true
          publish(failContextCompactionTelemetry(attempt, {
            ...input,
            summaryUsage: summaryUsage.snapshot(),
          }))
        },
      }
    },
    observeProviderMetadata(meta) {
      if (!activeSuccessful || activeSuccessful.firstPostInputTokens !== undefined) return
      const usage = normalizeProviderMessageMetadata(meta)?.providerUsage
      const firstPostInputTokens = resolveProviderUsageAnchorTokens(usage)
      if (firstPostInputTokens === undefined) return
      publish({ ...activeSuccessful, firstPostInputTokens })
    },
  }
}
