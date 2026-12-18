// SPDX-License-Identifier: MPL-2.0
export function bridgeNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

export function logSlowBridgeStep(
  label: string,
  startedAt: number,
  extra?: Record<string, unknown>,
): void {
  const durationMs = Math.round(bridgeNowMs() - startedAt)
  if (durationMs < 700) return
  console.warn('[IPC] slow bridge step', {
    label,
    durationMs,
    ...(extra ?? {}),
  })
}
