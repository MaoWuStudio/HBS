// SPDX-License-Identifier: MPL-2.0
import type {
  CacheAffinity,
  PromptSegmentAccessPolicy,
  PromptSegmentMutability,
  PromptSegmentPlacement,
} from './types'

export const PROMPT_SEGMENT_PLACEMENT_ORDER: Record<PromptSegmentPlacement, number> = {
  'static-system': 10,
  'policy-system': 20,
  'policy-turn-overlay': 25,
  'persona-system': 30,
  'capability-contract': 40,
  'runtime-context': 50,
  'compaction-ledger': 60,
  'synthetic-protocol': 70,
  'recent-transcript': 80,
  'user-turn-tail': 90,
  'assistant-prefill': 100,
  'meta-only': 110,
}

const PLACEMENT_MUTABILITY: Record<PromptSegmentPlacement, PromptSegmentMutability> = {
  'static-system': 'static',
  'policy-system': 'static',
  'policy-turn-overlay': 'turn',
  'persona-system': 'profile',
  'capability-contract': 'turn',
  'runtime-context': 'turn',
  'compaction-ledger': 'session',
  'synthetic-protocol': 'session',
  'recent-transcript': 'turn',
  'user-turn-tail': 'turn',
  'assistant-prefill': 'turn',
  'meta-only': 'turn',
}

const PLACEMENT_CACHE_AFFINITY: Record<PromptSegmentPlacement, CacheAffinity> = {
  'static-system': 'kernel',
  'policy-system': 'policy',
  'policy-turn-overlay': 'tail',
  'persona-system': 'persona',
  'capability-contract': 'capability',
  'runtime-context': 'runtime',
  'compaction-ledger': 'ledger',
  'synthetic-protocol': 'history',
  'recent-transcript': 'history',
  'user-turn-tail': 'tail',
  'assistant-prefill': 'tail',
  'meta-only': 'tail',
}

const PLACEMENT_ACCESS_POLICY: Record<PromptSegmentPlacement, PromptSegmentAccessPolicy> = {
  'static-system': {
    defaultVisibility: 'collapsed',
    editableBy: 'none',
    overrideBy: 'source-development',
    runtimeTruthOnly: true,
    auditedSynthetic: false,
  },
  'policy-system': {
    defaultVisibility: 'collapsed',
    editableBy: 'none',
    overrideBy: 'extension-development',
    runtimeTruthOnly: false,
    auditedSynthetic: false,
  },
  'policy-turn-overlay': {
    defaultVisibility: 'collapsed',
    editableBy: 'none',
    overrideBy: 'runtime',
    runtimeTruthOnly: false,
    auditedSynthetic: false,
  },
  'persona-system': {
    defaultVisibility: 'visible',
    editableBy: 'standard',
    overrideBy: 'standard',
    runtimeTruthOnly: false,
    auditedSynthetic: false,
  },
  'capability-contract': {
    defaultVisibility: 'collapsed',
    editableBy: 'none',
    overrideBy: 'runtime',
    runtimeTruthOnly: true,
    auditedSynthetic: false,
  },
  'runtime-context': {
    defaultVisibility: 'collapsed',
    editableBy: 'none',
    overrideBy: 'runtime',
    runtimeTruthOnly: true,
    auditedSynthetic: false,
  },
  'compaction-ledger': {
    defaultVisibility: 'collapsed',
    editableBy: 'none',
    overrideBy: 'runtime',
    runtimeTruthOnly: true,
    auditedSynthetic: false,
  },
  'synthetic-protocol': {
    defaultVisibility: 'hidden',
    editableBy: 'none',
    overrideBy: 'extension-development',
    runtimeTruthOnly: false,
    auditedSynthetic: true,
  },
  'recent-transcript': {
    defaultVisibility: 'collapsed',
    editableBy: 'none',
    overrideBy: 'runtime',
    runtimeTruthOnly: true,
    auditedSynthetic: false,
  },
  'user-turn-tail': {
    defaultVisibility: 'visible',
    editableBy: 'none',
    overrideBy: 'runtime',
    runtimeTruthOnly: true,
    auditedSynthetic: false,
  },
  'assistant-prefill': {
    defaultVisibility: 'hidden',
    editableBy: 'none',
    overrideBy: 'extension-development',
    runtimeTruthOnly: false,
    auditedSynthetic: true,
  },
  'meta-only': {
    defaultVisibility: 'hidden',
    editableBy: 'none',
    overrideBy: 'extension-development',
    runtimeTruthOnly: false,
    auditedSynthetic: false,
  },
}

export function derivePromptSegmentMutability(placement: PromptSegmentPlacement) {
  return PLACEMENT_MUTABILITY[placement]
}

export function derivePromptSegmentCacheAffinity(placement: PromptSegmentPlacement) {
  return PLACEMENT_CACHE_AFFINITY[placement]
}

export function defaultPromptSegmentPriority(placement: PromptSegmentPlacement) {
  return PROMPT_SEGMENT_PLACEMENT_ORDER[placement] * 100
}

export function derivePromptSegmentAccessPolicy(
  placement: PromptSegmentPlacement,
  override?: Partial<PromptSegmentAccessPolicy>,
): PromptSegmentAccessPolicy {
  return {
    ...PLACEMENT_ACCESS_POLICY[placement],
    ...override,
  }
}
