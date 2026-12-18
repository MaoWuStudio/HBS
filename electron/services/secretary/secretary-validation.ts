// SPDX-License-Identifier: MPL-2.0
export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export function required(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请输入有效的文本。')
  return value.trim()
}

/** A system preference must be resolved on every read. A saved IANA name alone
 * always means fixed, including when it happens to match this computer today. */
export function scheduleZone(input: { timeZone?: unknown; timeZoneMode?: unknown }, previous?: {
  timeZone: string; timeZoneMode?: 'system' | 'fixed'
}) {
  const mode = input.timeZoneMode === undefined
    ? input.timeZone !== undefined ? 'fixed' : previous?.timeZoneMode ?? 'fixed'
    : input.timeZoneMode
  if (mode === 'system') {
    return { timeZoneMode: 'system' as const, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  }
  if (mode !== 'fixed') throw new Error('时区模式无效。')
  const timeZone = required(input.timeZone ?? previous?.timeZone)
  new Intl.DateTimeFormat('en', { timeZone })
  return { timeZoneMode: 'fixed' as const, timeZone }
}
