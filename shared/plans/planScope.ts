// SPDX-License-Identifier: MPL-2.0
import type { PlanMountSnapshot } from './planMountSnapshot'

export type PlanScopeScenario = 'single_focus' | 'parallel_related' | 'long_running'

export type PlanScopeEntry = {
  id: string
  path: string
  title: string
}

export type PlanScopeDescriptor = {
  scenario: PlanScopeScenario
  scenarioLabel: string
  tokenBudget: number
  reason: string
  visibleEntries: PlanScopeEntry[]
  visibleRangeLabel: string
  focusStepId?: string
  focusStepPath?: string
  milestoneTitle?: string
  mountSnapshot?: PlanMountSnapshot
}
