// SPDX-License-Identifier: MPL-2.0
export const PROVIDER_TOOL_INTERRUPTED_REASON_CODE =
  'provider_tool_result_interrupted' as const

/**
 * Provider-visible terminal result used only when durable `running` state is
 * recovered without a terminal result. It records uncertainty and explicitly
 * forbids automatic replay; it is not execution authority or an idempotency
 * reservation.
 */
export function createProviderToolInterruptedResultContent(toolName: string) {
  return JSON.stringify({
    ok: false,
    status: 'interrupted',
    toolName,
    sourceStatus: 'provider_turn_interrupted',
    reasonCode: PROVIDER_TOOL_INTERRUPTED_REASON_CODE,
    sideEffectStatus: 'unknown',
    automaticReplayAllowed: false,
    guidance: 'This tool call was running when its owning process ended. Its side-effect result is unknown; do not replay it automatically. Verify the current state before any deliberate retry.',
  })
}
