// SPDX-License-Identifier: MPL-2.0

export const APP_UPDATE_CHANNELS = Object.freeze({
  getState: 'app:update:get-state',
  check: 'app:update:check',
  download: 'app:update:download',
  restartAndInstall: 'app:update:restart-and-install',
  notifyOnline: 'app:update:notify-online',
  setAllowPrerelease: 'app:update:set-allow-prerelease',
  stateChanged: 'app:update:state-changed',
} as const)

export type AppUpdateStatus =
  | 'unsupported'
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'

export type AppUpdateUnsupportedReason = 'unpackaged' | 'platform_not_supported'

export interface AppUpdateProgressDto {
  readonly percent: number
  readonly transferredBytes: number
  readonly totalBytes: number
  readonly bytesPerSecond: number
}

export interface AppUpdateSnapshotDto {
  readonly currentVersion: string
  readonly status: AppUpdateStatus
  readonly allowPrerelease?: boolean
  readonly availableVersion?: string
  readonly releaseDate?: string
  readonly progress?: AppUpdateProgressDto
  readonly transfer?: 'differential' | 'full' | 'fallback' | 'cached'
  /** The payload is local, but extraction and verification have not completed. */
  readonly preparing?: boolean
  readonly checkedAt?: number
  readonly errorMessage?: string
  readonly unsupportedReason?: AppUpdateUnsupportedReason
}

export function clampUpdatePercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

/** Computes SVG circle strokeDasharray (`"<arc> <circumference>"`) matching ActivityBarTemplate (`r = 9`). */
export function computeUpdateRingStrokeDasharray(percent: number, radius = 9): string {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0))
  const circumference = 2 * Math.PI * radius
  const arc = (clamped / 100) * circumference
  return `${arc.toFixed(2)} ${circumference.toFixed(2)}`
}
