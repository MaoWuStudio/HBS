// SPDX-License-Identifier: MPL-2.0
import type { AgentUsageMetrics, AgentUsageReadInput } from './agentUsage'

export const usageGovernanceChannels = {
  manage: 'agent:usage:manage', changed: 'agent:usage:changed', open: 'agent:usage:open',
} as const
export const usageIndicators = ['requests', 'tokens', 'retries', 'failures', 'cache', 'trend', 'balance'] as const
export const budgetOperations = ['discovery', 'dream', 'research_assess', 'routine'] as const
export type UsageIndicator = typeof usageIndicators[number]
export type UsageScope = Omit<AgentUsageReadInput, 'date' | 'since' | 'until' | 'rootRunId' | 'cohort' | 'evidence' | 'summaryOnly'>

export interface UsagePolicy {
  scope: UsageScope
  indicator: UsageIndicator
  threshold: number
  minutes: number
  cooldownMinutes: number
  minSamples?: number
  minInput?: number
  delivery: 'record' | 'desktop' | 'summary' | 'secretary'
  action: 'observe' | 'limit'
  enabled: boolean
  /** Opaque account balance identity. A different account never inherits the observation. */
  balanceKey?: string
}

export interface UsageRule {
  id: string
  revision: number
  policy: UsagePolicy
  muted: boolean
  paused: boolean
  resetAt?: number
}

export interface UsageObservation {
  /** null when an in-flight request has no reliable reservation. */
  reservedTokens?: number | null
  query: AgentUsageReadInput & { since: number; until: number }
  metrics: AgentUsageMetrics
  running: number
  value: number | null
  baseline?: AgentUsageMetrics
  contributor?: { provider: string; model: string; requests: number }
  balance?: { observedAt: number; unit: string }
  triggered: boolean
}

export interface UsageIncident {
  id: string
  ruleId: string
  revision: number
  policy: UsagePolicy
  openedAt: number
  endedAt?: number
  sentAt?: number
  delivery: 'pending' | 'muted' | 'record' | 'desktop' | 'secretary' | 'quiet' | 'cooldown' | 'summary' | 'unavailable'
  observation: UsageObservation
  latest: UsageObservation
}

export type UsageCommand =
  | { action: 'read'; providers?: string[]; includeRoutines?: boolean }
  | { action: 'save'; policy: UsagePolicy; id?: string; revision?: number }
  | { action: 'remove' | 'mute' | 'unmute' | 'pause' | 'resume'; id: string; revision: number }

export interface UsageGovernance {
  routines?: Array<{ key: string; title: string }>
  rules: Array<UsageRule & { current: UsageObservation }>
  incidents: UsageIncident[]
  balances: Array<{ key: string; provider: string; label: string; amount: number; unit: string; observedAt: number }>
}
