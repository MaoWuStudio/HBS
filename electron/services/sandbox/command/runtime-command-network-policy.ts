// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'

import type { RuntimeCommandEffectiveSandboxProfile } from '@shared/commands/runtimeCommandInvocation'
import type {
  RuntimeCommandNetworkPolicy,
  RuntimeCommandNetworkPolicyHash,
} from '@shared/commands/runtimeCommandResolvedInvocation'

export const RUNTIME_COMMAND_NETWORK_POLICY_SCHEMA_VERSION =
  '2026-07-15.runtime-command-network-policy.v1' as const

export type RuntimeCommandNetworkPolicyBinding = Readonly<{
  networkPolicy: RuntimeCommandNetworkPolicy
  networkPolicyHash: RuntimeCommandNetworkPolicyHash
}>

type RuntimeCommandCanonicalNetworkPolicy = Readonly<{
  schemaVersion: typeof RUNTIME_COMMAND_NETWORK_POLICY_SCHEMA_VERSION
  policy: RuntimeCommandNetworkPolicy
  enforcementRequirement: 'none'
  localhost: 'not_enforced'
  lan: 'not_enforced'
  publicInternet: 'not_enforced'
  childProcesses: 'not_enforced'
  unavailableDisposition: 'not_applicable'
}>

const CANONICAL_NETWORK_POLICIES = Object.freeze({
  not_enforced: Object.freeze({
    schemaVersion: RUNTIME_COMMAND_NETWORK_POLICY_SCHEMA_VERSION,
    policy: 'not_enforced',
    enforcementRequirement: 'none',
    localhost: 'not_enforced',
    lan: 'not_enforced',
    publicInternet: 'not_enforced',
    childProcesses: 'not_enforced',
    unavailableDisposition: 'not_applicable',
  }),
} as const satisfies Readonly<Record<RuntimeCommandNetworkPolicy, RuntimeCommandCanonicalNetworkPolicy>>)

const NETWORK_POLICY_BINDINGS = Object.freeze(Object.fromEntries(
  Object.entries(CANONICAL_NETWORK_POLICIES).map(([policy, descriptor]) => [
    policy,
    Object.freeze({
      networkPolicy: policy,
      networkPolicyHash: hashCanonicalPolicy(descriptor),
    }),
  ]),
) as Readonly<Record<RuntimeCommandNetworkPolicy, RuntimeCommandNetworkPolicyBinding>>)

/**
 * Resolves a fixed Host policy from the effective permission profile. The
 * canonical object contains no argv, paths, environment names, or secret data.
 */
export function resolveRuntimeCommandNetworkPolicy(
  _profile: RuntimeCommandEffectiveSandboxProfile,
): RuntimeCommandNetworkPolicyBinding {
  // This is an invocation/network binding fact, not evidence that the
  // current SandboxPolicy was enforced. Restricted Provider-neutral dispatch
  // fails closed until the native broker supplies its own policy-bound receipt.
  // Full Access intentionally has no network restriction.
  return NETWORK_POLICY_BINDINGS.not_enforced
}

export function isRuntimeCommandNetworkPolicyBinding(value: unknown): value is RuntimeCommandNetworkPolicyBinding {
  if (!isRecord(value)) return false
  if (value.networkPolicy !== 'not_enforced') return false
  const expected = NETWORK_POLICY_BINDINGS[value.networkPolicy]
  return value.networkPolicyHash === expected.networkPolicyHash
}

export function getRuntimeCommandCanonicalNetworkPolicyForTest(
  policy: RuntimeCommandNetworkPolicy,
): RuntimeCommandCanonicalNetworkPolicy {
  return CANONICAL_NETWORK_POLICIES[policy]
}

function hashCanonicalPolicy(value: RuntimeCommandCanonicalNetworkPolicy): RuntimeCommandNetworkPolicyHash {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`
}

function canonicalJson(value: unknown): string {
  const normalize = (entry: unknown): unknown => {
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return entry
    if (typeof entry === 'number' && Number.isFinite(entry)) return entry
    if (Array.isArray(entry)) return entry.map(normalize)
    if (isRecord(entry)) {
      return Object.fromEntries(Object.entries(entry)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, normalize(nested)]))
    }
    throw new TypeError('runtime_command_network_policy_invalid')
  }
  return JSON.stringify(normalize(value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
