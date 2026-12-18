// SPDX-License-Identifier: MPL-2.0
/** Process-neutral locale normalization and streaming output decoding. */
export const RUNTIME_LOCALE_GUARD_SCHEMA_VERSION = 1

export type RuntimeShellKind = 'cmd' | 'powershell' | 'pwsh' | 'posix' | 'unknown'

export type RuntimeEnvironment = Record<string, string | undefined>

export interface RuntimeLocaleGuardSnapshot {
  schemaVersion: typeof RUNTIME_LOCALE_GUARD_SCHEMA_VERSION
  platform: string
  shellKind: RuntimeShellKind
  shell?: string
  codePage?: number
  locale?: string
  preferredEncoding: string
  fallbackEncodings: string[]
  fallbackEncodingHint?: string
  utf8ShimApplied: boolean
  shim?: 'cmd_chcp_65001'
  envOverrides: Record<string, string>
}

export interface RuntimeCommandLocaleGuardInput {
  command: string
  platform?: string
  env?: RuntimeEnvironment
  codePage?: number
  /** False at Host-bound spawn sites so ambient process.env cannot widen authority. */
  inheritProcessEnv?: boolean
}

export interface RuntimeCommandLocaleGuardResult {
  command: string
  env: RuntimeEnvironment
  snapshot: RuntimeLocaleGuardSnapshot
}

export interface RuntimeProcessLocaleGuardInput {
  platform?: string
  env?: RuntimeEnvironment
  codePage?: number
  inheritProcessEnv?: boolean
  /** Exact resolved process image, when the caller owns an argv spawn plan. */
  shell?: string
  /** Explicit execution kind prevents a direct argv spawn being mislabeled as cmd. */
  shellKind?: RuntimeShellKind
  /** False when UTF-8 environment constants are not bound to the spawn policy. */
  applyUtf8EnvironmentOverrides?: boolean
}

export interface RuntimeProcessLocaleGuardResult {
  env: RuntimeEnvironment
  snapshot: RuntimeLocaleGuardSnapshot
}

export interface RuntimeOutputDecodingSummary {
  primaryEncoding: string
  currentEncoding: string
  fallbackEncoding?: string
  fallbackDecodeCount: number
  replacementCount: number
  corruptionDetected: boolean
}

export interface RuntimeOutputDecoder {
  decode(chunk: Uint8Array): string
  flush(): string
  summary(): RuntimeOutputDecodingSummary
}

export interface RuntimeLocaleGuardHost {
  createRuntimeCommandLocaleGuard(input: RuntimeCommandLocaleGuardInput): RuntimeCommandLocaleGuardResult
  createRuntimeProcessLocaleGuard(input?: RuntimeProcessLocaleGuardInput): RuntimeProcessLocaleGuardResult
  createRuntimeOutputDecoder(
    guard: RuntimeLocaleGuardSnapshot,
    options?: { primaryEncoding?: string },
  ): RuntimeOutputDecoder
  mergeRuntimeOutputDecodingSummaries(
    stdout: RuntimeOutputDecodingSummary,
    stderr: RuntimeOutputDecodingSummary,
  ): RuntimeOutputDecodingSummary
}
