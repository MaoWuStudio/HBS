// SPDX-License-Identifier: MPL-2.0

export const MIN_HOST_TIMER_DELAY_MS = 1
/** Largest delay the Host timer can schedule without overflow. */
export const MAX_HOST_TIMER_DELAY_MS = 2_147_483_647 as const

export function isValidHostTimerDelayMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= MIN_HOST_TIMER_DELAY_MS && value <= MAX_HOST_TIMER_DELAY_MS
}
