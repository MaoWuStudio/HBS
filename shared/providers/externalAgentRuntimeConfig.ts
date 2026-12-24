// SPDX-License-Identifier: MPL-2.0
export interface ClaudeCodeRuntimeConfig {
  readonly runtimeId: 'claude_code'
  readonly model?: string
  readonly extendedThinking?: boolean
  readonly thinkingBudget?: number
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  readonly timeoutMs?: number
}

export interface CodexRuntimeConfig {
  readonly runtimeId: 'codex'
  readonly model?: string
  readonly reasoningLevel?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  readonly timeoutMs?: number
}

export interface GrokBuildRuntimeConfig {
  readonly runtimeId: 'grok_build'
  readonly model?: string
  readonly timeoutMs?: number
}

export type ExternalAgentRuntimeConfig =
  | ClaudeCodeRuntimeConfig
  | CodexRuntimeConfig
  | GrokBuildRuntimeConfig

export function readClaudeCodeRuntimeConfig(
  config: ExternalAgentRuntimeConfig | undefined,
): ClaudeCodeRuntimeConfig | undefined {
  return config?.runtimeId === 'claude_code' ? config : undefined
}

export function readCodexRuntimeConfig(
  config: ExternalAgentRuntimeConfig | undefined,
): CodexRuntimeConfig | undefined {
  return config?.runtimeId === 'codex' ? config : undefined
}

export function readGrokBuildRuntimeConfig(
  config: ExternalAgentRuntimeConfig | undefined,
): GrokBuildRuntimeConfig | undefined {
  return config?.runtimeId === 'grok_build' ? config : undefined
}
