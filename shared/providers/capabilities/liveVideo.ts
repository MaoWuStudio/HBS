// SPDX-License-Identifier: MPL-2.0

/** Uplink policy only. Permission, model admission and local HD taps stay independent. */
export interface LiveVideoProfile {
  readonly maxFps: number
  readonly longEdge: number
  /** Allow the RTC camera to keep its negotiated settings when limits apply to screen sharing only. */
  readonly nativeCamera?: boolean
  readonly motion?: { readonly idle: number; readonly small: number; readonly local: number }
  readonly jpeg?: {
    readonly quality: number
    readonly retry?: {
      readonly base64Target: number
      readonly qualities: readonly number[]
      /** Without a resize quality the target is soft, not a rejection threshold. */
      readonly resizeQuality?: number
    }
  }
}

const jpeg = { maxFps: 1, longEdge: 1024, jpeg: { quality: 0.84 } } as const

// Independent background observation samples less often than interactive sharing.
export const LIVE_WATCH_FPS = 1

export const liveVideoProfiles = {
  // Screen sharing on WebRTC. These encoder ceilings are not model sampling rates.
  openai: { maxFps: 8, longEdge: 1056, nativeCamera: true, motion: { idle: 1, small: 3, local: 5 } },
  geminiRtc: { maxFps: 1, longEdge: 1056 },
  gemini: jpeg,
  local: jpeg,
  qwenOmni: {
    ...jpeg,
    jpeg: { quality: 0.84, retry: { base64Target: 256 * 1024, qualities: [0.65, 0.45, 0.28], resizeQuality: 0.65 } },
  },
  seedRealtime: {
    maxFps: 2, longEdge: 1280,
    jpeg: { quality: 0.75, retry: { base64Target: 130 * 1024, qualities: [0.65] } },
  },
} as const satisfies Record<string, LiveVideoProfile>
