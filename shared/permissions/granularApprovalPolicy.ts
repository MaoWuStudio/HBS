// SPDX-License-Identifier: MPL-2.0
export const HBS_GRANULAR_APPROVAL_FLOWS = Object.freeze([
  'sandbox_approval',
  'rules',
  'skill_approval',
  'request_permissions',
  'mcp_elicitations',
] as const)

export type HbsGranularApprovalFlow =
  typeof HBS_GRANULAR_APPROVAL_FLOWS[number]

/** Stable AskForApproval::Granular payload, kept independent from the legacy scalar policy. */
export interface HbsGranularApprovalPolicy {
  readonly granular: Readonly<Record<HbsGranularApprovalFlow, boolean>>
}

export function projectHbsGranularApprovalPolicy(
  value: unknown,
): Readonly<HbsGranularApprovalPolicy> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const policy = value as Readonly<Record<string, unknown>>
  const granular = policy.granular
  if (!granular || typeof granular !== 'object' || Array.isArray(granular)) return undefined
  const record = granular as Readonly<Record<string, unknown>>
  if (
    typeof record.sandbox_approval !== 'boolean'
    || typeof record.rules !== 'boolean'
    || typeof record.mcp_elicitations !== 'boolean'
    || (record.skill_approval !== undefined && typeof record.skill_approval !== 'boolean')
    || (record.request_permissions !== undefined
      && typeof record.request_permissions !== 'boolean')
  ) return undefined
  return Object.freeze({
    granular: Object.freeze({
      sandbox_approval: record.sandbox_approval,
      rules: record.rules,
      skill_approval: record.skill_approval ?? false,
      request_permissions: record.request_permissions ?? false,
      mcp_elicitations: record.mcp_elicitations,
    }),
  })
}

/** Undefined means the active approval policy is not granular. */
export function hbsGranularApprovalFlowEnabled(
  policy: unknown,
  flow: HbsGranularApprovalFlow,
): boolean | undefined {
  return projectHbsGranularApprovalPolicy(policy)?.granular[flow]
}
