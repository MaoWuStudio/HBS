// SPDX-License-Identifier: MPL-2.0
export type RuntimeTaintSource =
  | 'browser'
  | 'mcp'
  | 'clipboard'
  | 'document'
  | 'download'
  | 'extension'
  | 'external'
  | 'unknown'

export type RuntimeTaintTrust = 'trusted' | 'workspace' | 'user' | 'external' | 'untrusted'

export type RuntimeTaintFlow =
  | 'summary'
  | 'evidence'
  | 'artifact'
  | 'tool_args'
  | 'path'
  | 'plugin_enable'
  | 'control'

export interface RuntimeTaintRef {
  id: string
  source: RuntimeTaintSource
  trust: RuntimeTaintTrust
  allowedFlows?: RuntimeTaintFlow[]
  deniedFlows?: RuntimeTaintFlow[]
}

export interface RuntimeTaintFlowDecision {
  decision: 'allow' | 'deny'
  deniedRefs: string[]
  reasons: string[]
}

export type RuntimeTaintedControlPlaneAction =
  | 'enable_extension'
  | 'write_file'
  | 'set_path'
  | 'execute_control'

export type RuntimeTaintedControlPlaneDecision =
  | {
      decision: 'allow'
      reason: 'untainted' | 'taint_allows_flow'
      flow: RuntimeTaintFlow
    }
  | {
      decision: 'deny'
      reason: 'tainted_control_flow'
      flow: RuntimeTaintFlow
      deniedRefs: string[]
      reasons: string[]
    }

const CONTROL_PLANE_FLOWS = new Set<RuntimeTaintFlow>([
  'tool_args',
  'path',
  'plugin_enable',
  'control',
])

export function checkRuntimeTaintedControlPlaneAction(
  taintRefs: RuntimeTaintRef[],
  action: RuntimeTaintedControlPlaneAction,
): RuntimeTaintedControlPlaneDecision {
  const flow = runtimeTaintedControlPlaneActionToFlow(action)
  const decision = checkRuntimeTaintFlow(taintRefs, flow)
  if (decision.decision === 'allow') {
    return {
      decision: 'allow',
      reason: taintRefs.length > 0 ? 'taint_allows_flow' : 'untainted',
      flow,
    }
  }
  return {
    decision: 'deny',
    reason: 'tainted_control_flow',
    flow,
    deniedRefs: decision.deniedRefs,
    reasons: decision.reasons,
  }
}

export function checkRuntimeTaintFlow(
  taintRefs: RuntimeTaintRef[],
  targetFlow: RuntimeTaintFlow,
): RuntimeTaintFlowDecision {
  const deniedRefs: string[] = []
  const reasons: string[] = []

  for (const ref of taintRefs) {
    const explicitlyAllowed = ref.allowedFlows?.includes(targetFlow) === true
    if (ref.deniedFlows?.includes(targetFlow)) {
      deniedRefs.push(ref.id)
      reasons.push(`${ref.id}:explicit_denied_flow`)
      continue
    }
    if (ref.allowedFlows && !ref.allowedFlows.includes(targetFlow)) {
      deniedRefs.push(ref.id)
      reasons.push(`${ref.id}:not_in_allowed_flows`)
      continue
    }
    if (CONTROL_PLANE_FLOWS.has(targetFlow)) {
      if (ref.trust === 'external' || ref.trust === 'untrusted') {
        deniedRefs.push(ref.id)
        reasons.push(`${ref.id}:external_taint_control_flow`)
        continue
      }
      if (ref.trust === 'user' && !explicitlyAllowed) {
        deniedRefs.push(ref.id)
        reasons.push(`${ref.id}:user_taint_control_flow_requires_explicit_allow`)
      }
    }
  }

  return {
    decision: deniedRefs.length > 0 ? 'deny' : 'allow',
    deniedRefs,
    reasons,
  }
}

function runtimeTaintedControlPlaneActionToFlow(
  action: RuntimeTaintedControlPlaneAction,
): RuntimeTaintFlow {
  switch (action) {
    case 'enable_extension':
      return 'plugin_enable'
    case 'write_file':
      return 'tool_args'
    case 'set_path':
      return 'path'
    case 'execute_control':
      return 'control'
  }
}
