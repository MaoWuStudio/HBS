// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'

export type AgentConfigTipStage = 'idle' | 'pending' | 'done'
export type PredictionTipStage = 'idle' | 'armed' | 'ready' | 'done'

export interface OnboardingCoachmarkState {
  readonly agentConfigTip: AgentConfigTipStage
  readonly predictionTip: PredictionTipStage
}

const STORAGE_KEY = 'hbs.onboarding.coachmarks.v1'

const IDLE_STATE: OnboardingCoachmarkState = Object.freeze({
  agentConfigTip: 'idle',
  predictionTip: 'idle',
})

const listeners = new Set<() => void>()
let cachedRaw: string | null | undefined
let cachedState: OnboardingCoachmarkState = IDLE_STATE

function isAgentStage(value: unknown): value is AgentConfigTipStage {
  return value === 'idle' || value === 'pending' || value === 'done'
}

function isPredictionStage(value: unknown): value is PredictionTipStage {
  return value === 'idle' || value === 'armed' || value === 'ready' || value === 'done'
}

function readRawStorage(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

function parseState(raw: string | null): OnboardingCoachmarkState {
  if (!raw) return IDLE_STATE
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return IDLE_STATE
    const record = parsed as Record<string, unknown>
    return Object.freeze({
      agentConfigTip: isAgentStage(record.agentConfigTip) ? record.agentConfigTip : 'idle',
      predictionTip: isPredictionStage(record.predictionTip) ? record.predictionTip : 'idle',
    })
  } catch {
    return IDLE_STATE
  }
}

function getSnapshot(): OnboardingCoachmarkState {
  const raw = readRawStorage()
  if (raw !== cachedRaw) {
    cachedRaw = raw
    cachedState = parseState(raw)
  }
  return cachedState
}

function writeState(next: OnboardingCoachmarkState): void {
  const frozen = Object.freeze({
    agentConfigTip: next.agentConfigTip,
    predictionTip: next.predictionTip,
  })
  const serialized = JSON.stringify(frozen)
  cachedRaw = serialized
  cachedState = frozen
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, serialized)
    } catch {
      // Ignore storage write failures (private mode / quota).
    }
  }
  for (const listener of listeners) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useOnboardingCoachmarks(): OnboardingCoachmarkState {
  return useSyncExternalStore(subscribe, getSnapshot, () => IDLE_STATE)
}

export function armOnboardingCoachmarks(options?: { reset?: boolean }): void {
  const current = getSnapshot()
  const shouldArm = Boolean(options?.reset)
    || (current.agentConfigTip === 'idle' && current.predictionTip === 'idle')
  if (!shouldArm) return
  writeState({
    agentConfigTip: 'pending',
    predictionTip: 'armed',
  })
}

export function dismissAgentConfigOnboardingTip(): void {
  const current = getSnapshot()
  if (current.agentConfigTip !== 'pending') return
  writeState({
    ...current,
    agentConfigTip: 'done',
  })
}

export function markOnboardingFirstMessageSent(): void {
  const current = getSnapshot()
  const nextAgent = current.agentConfigTip === 'pending' ? 'done' : current.agentConfigTip
  const nextPrediction = current.predictionTip === 'armed' ? 'ready' : current.predictionTip
  if (nextAgent === current.agentConfigTip && nextPrediction === current.predictionTip) return
  writeState({
    agentConfigTip: nextAgent,
    predictionTip: nextPrediction,
  })
}

export function dismissPredictionOnboardingTip(): void {
  const current = getSnapshot()
  if (current.predictionTip !== 'armed' && current.predictionTip !== 'ready') return
  writeState({
    ...current,
    predictionTip: 'done',
  })
}
