// SPDX-License-Identifier: MPL-2.0
import type { AgentUsageDay } from '@shared/agents/agentUsage'

/** Calendar alignment is shared by all three views; padding is never activity. */
export function buildAgentUsageWeeks(days: readonly AgentUsageDay[]) {
  const offset = days.length ? (new Date(`${days[0].date}T00:00:00`).getDay() + 6) % 7 : 0
  const padded: Array<AgentUsageDay | null> = [...Array<null>(offset).fill(null), ...days]
  const weeks = []
  for (let index = 0; index < padded.length; index += 7) {
    const cells = padded.slice(index, index + 7)
    while (cells.length < 7) cells.push(null)
    const included = cells.filter((day): day is AgentUsageDay => day !== null)
    weeks.push({ cells, start: included[0].date, end: included.at(-1)!.date, ...sumAgentUsageDays(included) })
  }
  return { offset, weeks }
}

export function sumAgentUsageDays(days: readonly AgentUsageDay[]) {
  const measured = days.reduce((sum, day) => sum + day.measuredRequests, 0)
  const unmeasured = days.reduce((sum, day) => sum + day.unmeasuredRequests, 0)
  return { tokens: !measured && unmeasured ? null : days.reduce((sum, day) => sum + (day.totalTokens ?? 0), 0), measured, unmeasured }
}
