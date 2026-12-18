// SPDX-License-Identifier: MPL-2.0
const CONSECUTIVE_DENIAL_LIMIT = 3
const RECENT_DENIAL_LIMIT = 10
const RECENT_WINDOW_SIZE = 50

interface ReviewerDenialCircuitState {
  consecutiveDenials: number
  recentDenials: boolean[]
  tripped: boolean
}

const circuitByTurn = new WeakMap<object, ReviewerDenialCircuitState>()

function circuit(turnState: object): ReviewerDenialCircuitState {
  const existing = circuitByTurn.get(turnState)
  if (existing) return existing
  const created = { consecutiveDenials: 0, recentDenials: [], tripped: false }
  circuitByTurn.set(turnState, created)
  return created
}

export function isHbsReviewerDenialCircuitTripped(turnState: object): boolean {
  return circuit(turnState).tripped
}

export function hbsReviewerDenialCircuitReason(turnState: object): 'consecutive_denials' | 'repeated_denials' | undefined {
  const state = circuit(turnState)
  return !state.tripped ? undefined : state.consecutiveDenials >= CONSECUTIVE_DENIAL_LIMIT ? 'consecutive_denials' : 'repeated_denials'
}

export function recordHbsReviewerDenialOutcome(
  turnState: object,
  explicitDenial: boolean,
): boolean {
  const state = circuit(turnState)
  if (state.tripped) return true
  state.consecutiveDenials = explicitDenial ? state.consecutiveDenials + 1 : 0
  state.recentDenials.push(explicitDenial)
  if (state.recentDenials.length > RECENT_WINDOW_SIZE) {
    state.recentDenials.splice(0, state.recentDenials.length - RECENT_WINDOW_SIZE)
  }
  state.tripped = state.consecutiveDenials >= CONSECUTIVE_DENIAL_LIMIT
    || state.recentDenials.filter(Boolean).length >= RECENT_DENIAL_LIMIT
  return state.tripped
}
