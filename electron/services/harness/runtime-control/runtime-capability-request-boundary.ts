// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'

const RENDERER_ARG_STRIP_KEYS = new Set([
  'commandSandbox',
  'executionContext',
  'helperPath',
  'helperPathOverride',
  'isolation',
  'runCommand',
  'runtimeSandboxPolicy',
  'sandbox',
  'sandboxMode',
  'sandboxPolicy',
  'sandboxTruthLabels',
  'windowsSandbox',
])

const BUILTIN_COMMAND_CAPABILITY_NAMES = new Set([
  'run_command',
  'run_read_only_command',
  'run_verification_command',
  'run_workspace_command',
])

const COMMAND_EXECUTION_IDENTITY_STRIP_KEYS = new Set([
  'bindingKind',
  'commandFacts',
  'commandId',
  'executionBinding',
  'executionControl',
  'executionId',
  'requestId',
])

const MAX_RUNTIME_ARG_KEY_CHARS = 256

interface RuntimeArgSanitizationState {
  ancestors: WeakSet<object>
}

export function sanitizeRendererRuntimeCapabilityRequest(
  payload?: unknown,
): RuntimeCapabilityExecutionRequest {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('capability is required')
  }
  const candidate = payload as Partial<RuntimeCapabilityExecutionRequest>
  if (!candidate.capability) {
    throw new Error('capability is required')
  }

  const args = sanitizeRuntimeCapabilityArgs(candidate.args)
  return {
    capability: candidate.capability,
    ...(candidate.sessionId !== undefined ? { sessionId: candidate.sessionId } : {}),
    ...(candidate.backendType !== undefined ? { backendType: candidate.backendType } : {}),
    ...(candidate.apiProvider !== undefined ? { apiProvider: candidate.apiProvider } : {}),
    ...(candidate.timeoutMs !== undefined ? { timeoutMs: candidate.timeoutMs } : {}),
    workspacePath: typeof candidate.workspacePath === 'string' && candidate.workspacePath.trim()
      ? candidate.workspacePath.trim()
      : null,
    args: sanitizeHostOwnedCommandExecutionArgs(candidate.capability, args),
  }
}

export function sanitizeRuntimeCapabilityArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {}
  }
  return sanitizeRuntimeCapabilityArgValue(args, {
    ancestors: new WeakSet<object>(),
  }) as Record<string, unknown>
}

/**
 * Main execution boundary defense for direct-provider and renderer paths.
 * MCP tool arguments are intentionally left untouched because their schemas may
 * legitimately define commandId/requestId fields.
 */
export function sanitizeHostOwnedCommandExecutionArgs(
  capability: RuntimeCapabilityExecutionRequest['capability'],
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const normalized = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  return isBuiltinCommandCapability(capability)
    ? stripCommandExecutionIdentityFields(normalized)
    : normalized
}

function isBuiltinCommandCapability(
  capability: RuntimeCapabilityExecutionRequest['capability'],
): boolean {
  return capability.kind === 'builtin.tool'
    && capability.sourceRef.kind === 'builtin'
    && BUILTIN_COMMAND_CAPABILITY_NAMES.has(capability.name)
}

function stripCommandExecutionIdentityFields(value: Record<string, unknown>): Record<string, unknown> {
  return stripCommandExecutionIdentityValue(value) as Record<string, unknown>
}

function stripCommandExecutionIdentityValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripCommandExecutionIdentityValue)
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  const sanitized: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!COMMAND_EXECUTION_IDENTITY_STRIP_KEYS.has(key)) {
      sanitized[key] = stripCommandExecutionIdentityValue(entry)
    }
  }
  return sanitized
}

function sanitizeRuntimeCapabilityArgValue(
  value: unknown,
  state: RuntimeArgSanitizationState,
): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (!value || typeof value !== 'object') {
    throw new Error('runtime_capability_args_invalid')
  }
  if (state.ancestors.has(value)) {
    throw new Error('runtime_capability_args_cycle_rejected')
  }
  state.ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => sanitizeRuntimeCapabilityArgValue(entry, state))
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('runtime_capability_args_invalid')
    }
    return sanitizeRuntimeCapabilityArgRecord(value as Record<string, unknown>, state)
  } finally {
    state.ancestors.delete(value)
  }
}

function sanitizeRuntimeCapabilityArgRecord(
  record: Record<string, unknown>,
  state: RuntimeArgSanitizationState,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || isRendererHostAuthorityKey(key)) {
      continue
    }
    if (!key || key.length > MAX_RUNTIME_ARG_KEY_CHARS || key.includes('\0')) {
      throw new Error('runtime_capability_args_key_invalid')
    }
    const childValue = sanitizeRuntimeCapabilityArgValue(value, state)
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      Object.defineProperty(sanitized, key, {
        value: childValue,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    } else {
      sanitized[key] = childValue
    }
  }
  return sanitized
}

function isRendererHostAuthorityKey(key: string): boolean {
  return RENDERER_ARG_STRIP_KEYS.has(key)
    || /^runtime[A-Za-z0-9]*IsolationPolicy$/.test(key)
}
