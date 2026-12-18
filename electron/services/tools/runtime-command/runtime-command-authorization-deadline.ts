// SPDX-License-Identifier: MPL-2.0
import { uptime } from 'node:os'

export function readRuntimeCommandSystemUptimeMs(): number {
  const uptimeMs = Math.floor(uptime() * 1_000)
  return Number.isSafeInteger(uptimeMs) && uptimeMs > 0
    ? uptimeMs
    : Number.NaN
}

export function isRuntimeCommandAuthorizationDeadlineCurrent(input: Readonly<{
  wallClockExpiresAtMs: unknown
  uptimeExpiresAtMs: unknown
  wallClockNowMs?: unknown
  uptimeNowMs?: unknown
}>): boolean {
  const wallClockNowMs = input.wallClockNowMs ?? Date.now()
  const uptimeNowMs = input.uptimeNowMs ?? readRuntimeCommandSystemUptimeMs()
  return Number.isSafeInteger(input.wallClockExpiresAtMs)
    && Number(input.wallClockExpiresAtMs) > 0
    && Number.isSafeInteger(input.uptimeExpiresAtMs)
    && Number(input.uptimeExpiresAtMs) > 0
    && Number.isSafeInteger(wallClockNowMs)
    && Number(wallClockNowMs) > 0
    && Number.isSafeInteger(uptimeNowMs)
    && Number(uptimeNowMs) > 0
    && Number(input.wallClockExpiresAtMs) > Number(wallClockNowMs)
    && Number(input.uptimeExpiresAtMs) > Number(uptimeNowMs)
}
