// SPDX-License-Identifier: MPL-2.0
import type { CliRuntimeHealth } from '@shared/providers/cliRuntimeHealth'

export interface CliRuntimeHealthProjection {
  runtimeHealth: CliRuntimeHealth
  healthMessage?: string
}

const CODEX_CONFIG_ERROR_PATTERNS = [
  /failed\s+to\s+(?:load|parse)\s+(?:the\s+)?config(?:uration)?/i,
  /error\s+(?:loading|parsing)\s+(?:the\s+)?config(?:uration)?/i,
  /config\.toml/i,
  /unknown\s+variant/i,
  /invalid\s+(?:value|type).*(?:reasoning|config)/i,
]

const CODEX_PROTOCOL_ERROR_PATTERNS = [
  /unrecognized\s+(?:subcommand|command).*(?:login|status)/i,
  /unknown\s+(?:subcommand|command).*(?:login|status)/i,
  /unexpected\s+argument.*(?:login|status)/i,
  /usage:\s*codex/i,
]

const CLAUDE_PROTOCOL_ERROR_PATTERNS = [
  /unrecognized\s+(?:subcommand|command).*(?:auth|status)/i,
  /unknown\s+(?:subcommand|command).*(?:auth|status)/i,
  /unexpected\s+argument.*(?:auth|status|json)/i,
  /usage:\s*claude/i,
]

const GROK_PROTOCOL_ERROR_PATTERNS = [
  /unrecognized\s+(?:subcommand|command).*models/i,
  /unknown\s+(?:subcommand|command).*models/i,
  /unexpected\s+argument.*models/i,
  /usage:\s*grok/i,
]

function boundedDiagnostic(value: string): string | undefined {
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) return undefined
  return normalized.slice(0, 500)
}

export function classifyCodexStatusFailure(output: string): CliRuntimeHealthProjection {
  const healthMessage = boundedDiagnostic(output)
  if (CODEX_CONFIG_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return {
      runtimeHealth: 'config_invalid',
      ...(healthMessage ? { healthMessage } : {}),
    }
  }
  if (CODEX_PROTOCOL_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return {
      runtimeHealth: 'protocol_incompatible',
      ...(healthMessage ? { healthMessage } : {}),
    }
  }
  return {
    runtimeHealth: 'runtime_unavailable',
    ...(healthMessage ? { healthMessage } : {}),
  }
}

export function classifyClaudeStatusFailure(output: string): CliRuntimeHealthProjection {
  const healthMessage = boundedDiagnostic(output)
  if (CODEX_CONFIG_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return {
      runtimeHealth: 'config_invalid',
      ...(healthMessage ? { healthMessage } : {}),
    }
  }
  if (CLAUDE_PROTOCOL_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return {
      runtimeHealth: 'protocol_incompatible',
      ...(healthMessage ? { healthMessage } : {}),
    }
  }
  return {
    runtimeHealth: 'runtime_unavailable',
    ...(healthMessage ? { healthMessage } : {}),
  }
}

export function classifyGrokModelsFailure(output: string): CliRuntimeHealthProjection {
  const healthMessage = boundedDiagnostic(output)
  if (CODEX_CONFIG_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return {
      runtimeHealth: 'config_invalid',
      ...(healthMessage ? { healthMessage } : {}),
    }
  }
  if (GROK_PROTOCOL_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return {
      runtimeHealth: 'protocol_incompatible',
      ...(healthMessage ? { healthMessage } : {}),
    }
  }
  return {
    runtimeHealth: 'runtime_unavailable',
    ...(healthMessage ? { healthMessage } : {}),
  }
}
