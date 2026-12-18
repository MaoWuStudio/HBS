// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_PLAN_MUTATION_CAPABILITY_NAMES = [
  'plan_apply_patch',
  'modify_plan',
  'update_plan_step',
  'add_annotation',
  'move_plan_step',
  'respond_plan_approval',
] as const

const RUNTIME_PLAN_MUTATION_CAPABILITY_NAME_SET = new Set<string>(
  RUNTIME_PLAN_MUTATION_CAPABILITY_NAMES,
)

export function isRuntimePlanMutationCapabilityName(name: string): boolean {
  return RUNTIME_PLAN_MUTATION_CAPABILITY_NAME_SET.has(name.trim())
}
