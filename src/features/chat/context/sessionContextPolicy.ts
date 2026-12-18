// SPDX-License-Identifier: MPL-2.0
import {
  createDefaultRuntimeContextPolicy,
  normalizeRuntimeContextPolicy,
  type RuntimeContextPolicy,
  type RuntimeContextCompactionPolicy,
  type RuntimeContextSourceId,
  type RuntimeContextSourcePolicy,
} from '@shared/runtime/runtimeContextPolicy'

interface RuntimeContextLedgerPolicySource {
  contextPolicy: {
    globalTokenBudget: number
    compaction?: RuntimeContextCompactionPolicy
    sources: RuntimeContextSourcePolicy[]
    updatedAt?: string | null
  }
}

export function buildRuntimePolicyFromLedger(
  ledger: RuntimeContextLedgerPolicySource | null,
): RuntimeContextPolicy {
  if (!ledger) {
    return createDefaultRuntimeContextPolicy()
  }
  return normalizeRuntimeContextPolicy({
    globalTokenBudget: ledger.contextPolicy.globalTokenBudget,
    ...(ledger.contextPolicy.compaction ? { compaction: ledger.contextPolicy.compaction } : {}),
    sources: ledger.contextPolicy.sources,
    updatedAt: ledger.contextPolicy.updatedAt ?? undefined,
  })
}

export function withRuntimePolicySource(
  policy: RuntimeContextPolicy,
  sourceId: RuntimeContextSourceId,
  updater: (source: RuntimeContextSourcePolicy) => RuntimeContextSourcePolicy,
): RuntimeContextPolicy {
  return normalizeRuntimeContextPolicy({
    ...policy,
    sources: policy.sources.map((source) =>
      source.id === sourceId ? updater(source) : source,
    ),
  })
}
