// SPDX-License-Identifier: MPL-2.0
/** Process-neutral recovery policy contracts and constructors. */
export const RUNTIME_RECOVERY_POLICY_VERSION = 1

export type RuntimeRecoveryPolicyScope =
  | 'filesystem'
  | 'command'
  | 'context'
  | 'model'
  | 'tool'
  | 'vcr'
  | 'runtime'

export type RuntimeRecoveryPolicyKind =
  | 'file_not_found'
  | 'file_window_required'
  | 'workspace_file_observation_required'
  | 'text_match_not_found'
  | 'text_multiple_matches'
  | 'text_no_change'
  | 'workspace_save_conflict'
  | 'stale_write_state'
  | 'command_interactive_stall'
  | 'command_timeout'
  | 'command_output_limit'
  | 'command_failed'
  | 'encoding_corruption'
  | 'context_overflow'
  | 'checkpoint_stale'
  | 'checkpoint_conflict'
  | 'model_unavailable'
  | 'model_configuration_invalid'
  | 'provider_auth_required'
  | 'provider_rate_limited'
  | 'provider_quota_exceeded'
  | 'provider_content_blocked'
  | 'provider_network_unstable'
  | 'provider_error'
  | 'tool_precondition_failed'
  | 'vcr_replay_mismatch'
  | 'workbench_projection_unavailable'
  | 'unknown'

export type RuntimeRecoveryPolicySeverity =
  | 'info'
  | 'warning'
  | 'error'
  | 'blocked'

export interface RuntimeRecoveryPolicySuggestedTool {
  toolName: string
  args: Record<string, unknown>
}

export interface RuntimeRecoveryPolicyUi {
  tone: 'info' | 'warning' | 'error'
  title: string
  summary: string
  nextStep?: string
}

export interface RuntimeRecoveryPolicy {
  version: typeof RUNTIME_RECOVERY_POLICY_VERSION
  code: string
  kind: RuntimeRecoveryPolicyKind
  scope: RuntimeRecoveryPolicyScope
  severity: RuntimeRecoveryPolicySeverity
  retryable: boolean
  action: string
  title: string
  summary: string
  modelInstruction: string
  userMessage: string
  ui: RuntimeRecoveryPolicyUi
  suggestedTools?: RuntimeRecoveryPolicySuggestedTool[]
  suggestedArgs?: Record<string, unknown>
  suggestions?: string[]
  destructive?: boolean
  details?: Record<string, unknown>
}

export interface CreateRuntimeRecoveryPolicyInput {
  code: string
  kind: RuntimeRecoveryPolicyKind
  scope: RuntimeRecoveryPolicyScope
  severity?: RuntimeRecoveryPolicySeverity
  retryable?: boolean
  action: string
  title: string
  summary: string
  modelInstruction: string
  userMessage?: string
  ui?: Partial<RuntimeRecoveryPolicyUi>
  suggestedTools?: RuntimeRecoveryPolicySuggestedTool[]
  suggestedArgs?: Record<string, unknown>
  suggestions?: string[]
  destructive?: boolean
  details?: Record<string, unknown>
}

function normalizeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const items = value
    .map(normalizeString)
    .filter((item): item is string => Boolean(item))
  return items.length > 0 ? items : undefined
}

function normalizeRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function normalizeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeSuggestedTools(value: unknown): RuntimeRecoveryPolicySuggestedTool[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const tools = value
    .map((item) => {
      const record = normalizeRecord(item)
      const toolName = normalizeString(record?.toolName)
      const args = normalizeRecord(record?.args)
      return toolName && args ? { toolName, args } : null
    })
    .filter((item): item is RuntimeRecoveryPolicySuggestedTool => Boolean(item))
  return tools.length > 0 ? tools : undefined
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) {
      delete value[key]
    }
  }
  return value
}

export function createRuntimeRecoveryPolicy(input: CreateRuntimeRecoveryPolicyInput): RuntimeRecoveryPolicy {
  const severity = input.severity ?? 'warning'
  const uiTone = input.ui?.tone ?? (severity === 'error' || severity === 'blocked' ? 'error' : severity)
  return withoutUndefined({
    version: RUNTIME_RECOVERY_POLICY_VERSION,
    code: input.code,
    kind: input.kind,
    scope: input.scope,
    severity,
    retryable: input.retryable ?? true,
    action: input.action,
    title: input.title,
    summary: input.summary,
    modelInstruction: input.modelInstruction,
    userMessage: input.userMessage ?? input.summary,
    ui: {
      tone: uiTone,
      title: input.ui?.title ?? input.title,
      summary: input.ui?.summary ?? input.summary,
      ...(input.ui?.nextStep ? { nextStep: input.ui.nextStep } : {}),
    },
    suggestedTools: input.suggestedTools,
    suggestedArgs: input.suggestedArgs,
    suggestions: input.suggestions,
    destructive: input.destructive,
    details: input.details,
  }) as RuntimeRecoveryPolicy
}

export function parseRuntimeRecoveryPolicy(raw: unknown): RuntimeRecoveryPolicy | null {
  const record = normalizeRecord(raw)
  if (!record || record.version !== RUNTIME_RECOVERY_POLICY_VERSION) {
    return null
  }
  const code = normalizeString(record.code)
  const kind = normalizeString(record.kind) as RuntimeRecoveryPolicyKind | undefined
  const scope = normalizeString(record.scope) as RuntimeRecoveryPolicyScope | undefined
  const action = normalizeString(record.action)
  const title = normalizeString(record.title)
  const summary = normalizeString(record.summary)
  const modelInstruction = normalizeString(record.modelInstruction)
  const ui = normalizeRecord(record.ui)
  const uiTone = normalizeString(ui?.tone) as RuntimeRecoveryPolicyUi['tone'] | undefined
  const uiTitle = normalizeString(ui?.title)
  const uiSummary = normalizeString(ui?.summary)
  if (!code || !kind || !scope || !action || !title || !summary || !modelInstruction || !uiTone || !uiTitle || !uiSummary) {
    return null
  }
  return withoutUndefined({
    version: RUNTIME_RECOVERY_POLICY_VERSION,
    code,
    kind,
    scope,
    severity: (normalizeString(record.severity) as RuntimeRecoveryPolicySeverity | undefined) ?? 'warning',
    retryable: typeof record.retryable === 'boolean' ? record.retryable : true,
    action,
    title,
    summary,
    modelInstruction,
    userMessage: normalizeString(record.userMessage) ?? summary,
    ui: {
      tone: uiTone,
      title: uiTitle,
      summary: uiSummary,
      ...(normalizeString(ui?.nextStep) ? { nextStep: normalizeString(ui?.nextStep) } : {}),
    },
    suggestedTools: normalizeSuggestedTools(record.suggestedTools),
    suggestedArgs: normalizeRecord(record.suggestedArgs),
    suggestions: normalizeStringList(record.suggestions),
    destructive: typeof record.destructive === 'boolean' ? record.destructive : undefined,
    details: normalizeRecord(record.details),
  }) as RuntimeRecoveryPolicy
}

export function formatRuntimeRecoveryPolicyForModel(policy: RuntimeRecoveryPolicy): string {
  const lines = [
    '[HongBaoShu RecoveryPolicy]',
    `code=${policy.code}`,
    `kind=${policy.kind}`,
    `scope=${policy.scope}`,
    `severity=${policy.severity}`,
    `action=${policy.action}`,
    `retryable=${policy.retryable}`,
    `instruction=${policy.modelInstruction}`,
  ]
  if (policy.suggestedArgs) {
    lines.push(`suggested_args=${JSON.stringify(policy.suggestedArgs)}`)
  }
  if (policy.suggestions?.length) {
    lines.push(`suggestions=${policy.suggestions.join(', ')}`)
  }
  if (policy.suggestedTools?.length) {
    lines.push(`suggested_tools=${JSON.stringify(policy.suggestedTools)}`)
  }
  return lines.join('\n')
}

export function legacyRecoveryFromPolicy(policy: RuntimeRecoveryPolicy): Record<string, unknown> {
  return withoutUndefined({
    action: policy.action,
    suggestedArgs: policy.suggestedArgs,
    suggestions: policy.suggestions,
    alternatives: policy.suggestedTools,
    note: policy.modelInstruction,
  })
}

export class RecoveryPolicyError extends Error {
  readonly code: string
  readonly policy: RuntimeRecoveryPolicy
  readonly recovery: Record<string, unknown>
  readonly details?: Record<string, unknown>

  constructor(
    policy: RuntimeRecoveryPolicy,
    options: {
      message?: string
      legacyRecovery?: Record<string, unknown>
      details?: Record<string, unknown>
    } = {},
  ) {
    super(options.message ?? policy.summary)
    this.name = 'RecoveryPolicyError'
    this.code = policy.code
    this.policy = policy
    this.recovery = options.legacyRecovery ?? legacyRecoveryFromPolicy(policy)
    this.details = options.details ?? policy.details
  }
}

export function createFileWindowRequiredRecoveryPolicy(input: {
  toolName: string
  path: string
  sizeBytes: number
  maxFullReadBytes: number
  maxEditIntentFullReadBytes?: number
  maxWindowLines: number
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'read_output_limit',
    kind: 'file_window_required',
    scope: 'filesystem',
    action: 'retry_with_line_window',
    title: 'File is too large for a full read',
    summary: `File is too large for a full read: ${input.path} (${input.sizeBytes} bytes).`,
    modelInstruction: 'Retry read with bounded line-window arguments. Continue using nextOffset from each successful window instead of requesting the whole file.',
    suggestedArgs: {
      path: input.path,
      offset: 1,
      limit: input.maxWindowLines,
    },
    suggestedTools: [{
      toolName: 'grep',
      args: {
        path: input.path,
        pattern: '<chapter title, heading, or keyword>',
        max_results: 20,
      },
    }],
    details: withoutUndefined({
      path: input.path,
      toolName: input.toolName,
      sizeBytes: input.sizeBytes,
      maxFullReadBytes: input.maxFullReadBytes,
      maxEditIntentFullReadBytes: input.maxEditIntentFullReadBytes,
      maxWindowLines: input.maxWindowLines,
    }),
    ui: {
      nextStep: 'Read the file in bounded line windows or search inside it first.',
    },
  })
}

export function createWorkspaceFileObservationRequiredRecoveryPolicy(input: {
  toolName: string
  path: string
  operation?: string
  reason?: 'missing_session' | 'missing_observation' | 'partial_observation' | 'snapshot_limit_exceeded' | 'snapshot_unavailable'
  observedReadMode?: string
  currentRevision?: string
  sizeBytes?: number
  details?: Record<string, unknown>
}): RuntimeRecoveryPolicy {
  const isFileEdit = input.toolName === 'file_edit'
  const summary = `A read-tool observation is required before ${isFileEdit ? 'editing' : 'writing'} ${input.path}. A bounded or truncated read is sufficient.`
  const modelInstruction = isFileEdit
    ? 'Call read for this exact path and inspect the range containing old_string, then recompute and retry the edit. A bounded or truncated read is valid; shell command output does not establish the file-tool observation.'
    : 'Call read for this exact path, review the relevant current content, then recompute and retry the write. A bounded or truncated read is valid; shell command output does not establish the file-tool observation.'
  return createRuntimeRecoveryPolicy({
    code: 'workspace_file_observation_required',
    kind: 'workspace_file_observation_required',
    scope: 'filesystem',
    severity: 'blocked',
    retryable: true,
    action: 'read_file_then_retry_write',
    title: 'File observation required',
    summary,
    modelInstruction,
    suggestedTools: [{
      toolName: 'read',
      args: { path: input.path },
    }],
    details: withoutUndefined({
      path: input.path,
      toolName: input.toolName,
      operation: input.operation,
      reason: input.reason,
      observedReadMode: input.observedReadMode,
      currentRevision: input.currentRevision,
      sizeBytes: input.sizeBytes,
      ...input.details,
    }),
    ui: {
      nextStep: `Use the file read tool on the target range, then retry the ${isFileEdit ? 'edit' : 'write'} against that observation.`,
    },
  })
}

export function createInteractiveCommandStallRecoveryPolicy(input: {
  command: string
  taskId?: string
  outputTail?: string
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'command_waiting_for_interactive_input',
    kind: 'command_interactive_stall',
    scope: 'command',
    severity: 'warning',
    action: 'rerun_non_interactive_or_abort',
    title: 'Command is waiting for interactive input',
    summary: 'Command appears to be waiting for interactive keyboard input.',
    modelInstruction: 'Abort or kill the task if needed, then rerun with piped input or non-interactive flags. Do not wait indefinitely for keyboard input.',
    suggestedTools: [
      { toolName: 'run_command', args: { command: 'echo y | <command>' } },
      { toolName: 'run_command', args: { command: '<command> --yes' } },
      { toolName: 'run_command', args: { command: '<command> --non-interactive' } },
    ],
    details: withoutUndefined({
      command: input.command,
      taskId: input.taskId,
      outputTail: input.outputTail,
    }),
    ui: {
      nextStep: 'Abort it or provide input, then rerun in non-interactive mode.',
    },
  })
}

export function createCommandTimeoutRecoveryPolicy(input: {
  command: string
  timeoutMs: number
  taskId?: string
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'command_timeout',
    kind: 'command_timeout',
    scope: 'command',
    severity: 'error',
    action: 'inspect_log_then_rerun_with_bound_or_background',
    title: 'Command reached timeout protection',
    summary: `Command reached timeout protection after ${input.timeoutMs}ms.`,
    modelInstruction: 'Inspect the task log or captured output before retrying. If retrying, use a bounded timeout, a narrower command, or an intentional background task.',
    details: withoutUndefined({
      command: input.command,
      timeoutMs: input.timeoutMs,
      taskId: input.taskId,
    }),
    ui: {
      nextStep: 'Inspect the log, then rerun with a narrower scope or longer intentional background budget.',
    },
  })
}

export function createCommandOutputLimitRecoveryPolicy(input: {
  command: string
  outputBytes: number
  maxOutputBytes: number
  taskId?: string
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'command_output_limit_exceeded',
    kind: 'command_output_limit',
    scope: 'command',
    severity: 'error',
    action: 'rerun_with_output_filter_or_limit',
    title: 'Command produced too much output',
    summary: `Command output exceeded the maximum task output limit (${input.outputBytes}/${input.maxOutputBytes} bytes).`,
    modelInstruction: 'Do not rerun the same noisy command unchanged. Add filters, pagination, grep/head/tail, or write bounded output to an intentional artifact.',
    details: withoutUndefined({
      command: input.command,
      outputBytes: input.outputBytes,
      maxOutputBytes: input.maxOutputBytes,
      taskId: input.taskId,
    }),
    ui: {
      nextStep: 'Add output filters or limits before retrying.',
    },
  })
}

export function createEncodingCorruptionRecoveryPolicy(input: {
  command?: string
  taskId?: string
  stream?: 'stdout' | 'stderr' | 'combined'
  encoding?: string
  fallbackEncoding?: string
}): RuntimeRecoveryPolicy {
  const stream = input.stream ?? 'combined'
  const fallback = input.fallbackEncoding ? ` Fallback decode used ${input.fallbackEncoding}.` : ''
  return createRuntimeRecoveryPolicy({
    code: 'encoding_corruption_detected',
    kind: 'encoding_corruption',
    scope: 'runtime',
    severity: 'warning',
    action: 'preserve_raw_output_and_continue_with_fallback_decode',
    title: 'Command output encoding needed fallback decoding',
    summary: `Runtime detected replacement characters while decoding ${stream} command output.${fallback}`,
    modelInstruction: [
      'Treat this command output as recovered through Runtime locale/encoding guard.',
      'If text still appears corrupted, rerun with an explicit UTF-8 locale or ask the Runtime for raw-byte evidence.',
    ].join(' '),
    userMessage: 'Command output appears to use a different encoding. Runtime continued with fallback decoding.',
    details: withoutUndefined({
      command: input.command,
      taskId: input.taskId,
      stream,
      encoding: input.encoding,
      fallbackEncoding: input.fallbackEncoding,
    }),
    ui: {
      tone: 'warning',
      title: 'Output encoding fallback used',
      summary: `Runtime detected possible ${stream} output encoding corruption and tried fallback decoding.`,
      nextStep: 'If text still looks corrupted, rerun the command with an explicit UTF-8 locale.',
    },
  })
}

/**
 * A command that actually ran and returned a failing result. This is ordinary
 * evidence, not a statement about the tool: the exit code and captured output
 * are the answer. It must never be projected as an unavailable/unsupported
 * tool, or the model abandons a working capability and starts guessing at other
 * tool names.
 */
export function createCommandFailedRecoveryPolicy(input: {
  toolName: string
  reason: string
  code?: string
  details?: Record<string, unknown>
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: input.code ?? 'command_failed',
    kind: 'command_failed',
    scope: 'command',
    severity: 'error',
    retryable: false,
    action: 'read_command_output_then_decide',
    title: 'Command returned a failing result',
    summary: input.reason,
    modelInstruction: 'The command tool is available and it ran. Read the captured exit code and output, then decide the next step. Do not rerun the same command unchanged and do not treat the tool as unavailable or switch to a different tool name.',
    details: withoutUndefined({
      toolName: input.toolName,
      ...input.details,
    }),
    ui: {
      nextStep: 'Read the command output, then adjust the command or continue.',
    },
  })
}

/**
 * A web capability has its own provider/transport lifecycle. Projecting its
 * failures through the command recovery policy falsely tells the model and UI
 * that a local process ran and returned a failing exit code.
 */
export function createWebToolFailedRecoveryPolicy(input: {
  toolName: string
  reason: string
  code?: string
  details?: Record<string, unknown>
}): RuntimeRecoveryPolicy {
  const code = input.code ?? 'web_tool_failed'
  const label = input.toolName === 'web_search'
    ? 'Web search'
    : input.toolName === 'web_fetch'
      ? 'Web fetch'
      : 'Web request'
  const rateLimited = code.includes('rate_limited')
  const quotaExceeded = code.includes('quota_exceeded')
  const authenticationRequired = code.includes('auth_failed')
    || code.includes('secret_not_found')
  const networkUnstable = code.includes('network_failed')
    || code.includes('unavailable')
  const retryable = rateLimited || networkUnstable
  const kind: RuntimeRecoveryPolicyKind = rateLimited
    ? 'provider_rate_limited'
    : quotaExceeded
      ? 'provider_quota_exceeded'
      : authenticationRequired
        ? 'provider_auth_required'
        : networkUnstable
          ? 'provider_network_unstable'
          : 'provider_error'

  return createRuntimeRecoveryPolicy({
    code,
    kind,
    scope: 'tool',
    severity: authenticationRequired || quotaExceeded
      ? 'blocked'
      : retryable
        ? 'warning'
        : 'error',
    retryable,
    action: authenticationRequired
      ? 'configure_web_provider_credentials_then_retry'
      : quotaExceeded
        ? 'restore_web_provider_quota_or_choose_another_source'
        : retryable
          ? 'retry_web_request_with_backoff_or_use_another_source'
          : 'inspect_web_tool_failure_then_adjust_request',
    title: authenticationRequired
      ? `${label} provider needs configuration`
      : quotaExceeded
        ? `${label} provider quota is exhausted`
        : rateLimited
          ? `${label} provider rate limited the request`
          : networkUnstable
            ? `${label} transport did not complete`
            : `${label} did not complete`,
    summary: input.reason,
    modelInstruction: retryable
      ? `The ${input.toolName} capability was invoked, but its provider or transport did not complete. This is not a command execution failure. Retry with backoff or use another web source; do not switch to a command tool solely because of this result.`
      : `The ${input.toolName} capability was invoked, but its web request did not complete. This is not a command execution failure. Read the typed reason, adjust the web request or provider state, and do not retry unchanged.`,
    details: withoutUndefined({
      toolName: input.toolName,
      ...input.details,
    }),
    ui: {
      nextStep: authenticationRequired
        ? 'Configure the web provider credentials, then retry.'
        : quotaExceeded
          ? 'Restore provider quota or use another web source.'
          : retryable
            ? 'Retry after a short delay or use another web source.'
            : 'Inspect the web failure reason, adjust the request, then retry.',
    },
  })
}

export function createToolPreconditionFailedRecoveryPolicy(input: {
  toolName: string
  reason: string
  code?: string
  suggestedArgs?: Record<string, unknown>
  suggestions?: string[]
  details?: Record<string, unknown>
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: input.code ?? 'tool_precondition_failed',
    kind: 'tool_precondition_failed',
    scope: 'tool',
    severity: 'warning',
    action: 'fix_tool_precondition_then_retry',
    title: 'Tool precondition failed',
    summary: input.reason,
    modelInstruction: 'Do not retry the same tool call unchanged. Fix the missing precondition, refresh the needed context, or choose another tool.',
    suggestedArgs: input.suggestedArgs,
    suggestions: input.suggestions,
    details: withoutUndefined({
      toolName: input.toolName,
      ...input.details,
    }),
    ui: {
      nextStep: 'Fix the required input or tool state, then retry.',
    },
  })
}

export function createProviderNotConfiguredRecoveryPolicy(input: {
  provider?: string
  model?: string
  reason?: string
  requestScope?: string
}): RuntimeRecoveryPolicy {
  const providerLabel = input.provider?.trim() || 'selected provider'
  return createRuntimeRecoveryPolicy({
    code: 'provider_not_configured',
    kind: 'provider_auth_required',
    scope: 'model',
    severity: 'blocked',
    retryable: false,
    action: 'configure_provider_credentials_or_select_an_available_model',
    title: 'Provider is not configured',
    summary: `${providerLabel} is not configured or is missing credentials.`,
    modelInstruction: 'Do not retry this provider call until credentials/configuration are fixed. Ask the user to configure the provider or select another available model.',
    userMessage: input.reason ?? `${providerLabel} is not configured.`,
    details: withoutUndefined({
      provider: input.provider,
      model: input.model,
      requestScope: input.requestScope,
    }),
    ui: {
      nextStep: 'Configure credentials or switch to an available model.',
    },
  })
}

type ProviderFailureCategory =
  | 'auth_required'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'context_overflow'
  | 'model_unavailable'
  | 'content_blocked'
  | 'network_unstable'
  | 'provider_error'

function lowerProviderErrorText(input: {
  message?: string
  code?: string
  providerCode?: string
  providerErrorType?: string
}) {
  return [
    input.message,
    input.code,
    input.providerCode,
    input.providerErrorType,
  ]
    .filter((value): value is string => Boolean(value))
    .join(' ')
    .toLowerCase()
}

function classifyProviderFailure(input: {
  message: string
  status?: number
  code?: string
  providerCode?: string
  providerErrorType?: string
}): ProviderFailureCategory {
  const text = lowerProviderErrorText(input)
  const status = input.status
  if (
    text.includes('content policy')
    || text.includes('safety policy')
    || text.includes('policy violation')
    || text.includes('moderation')
    || text.includes('unsafe')
    || text.includes('disallowed')
    || (text.includes('content') && text.includes('blocked'))
  ) {
    return 'content_blocked'
  }
  if (
    status === 401
    || text.includes('invalid api key')
    || text.includes('api key')
    || text.includes('unauthorized')
    || text.includes('authentication')
    || text.includes('auth_required')
  ) {
    return 'auth_required'
  }
  if (
    text.includes('insufficient_quota')
    || text.includes('quota')
    || text.includes('billing')
    || text.includes('credit')
    || text.includes('balance')
  ) {
    return 'quota_exceeded'
  }
  if (
    status === 429
    || text.includes('rate limit')
    || text.includes('rate_limit')
    || text.includes('too many requests')
    || text.includes('throttl')
  ) {
    return 'rate_limited'
  }
  if (
    status === 413
    || text.includes('context length')
    || text.includes('context window')
    || text.includes('maximum context')
    || text.includes('too many tokens')
    || (text.includes('context') && text.includes('exceeded'))
  ) {
    return 'context_overflow'
  }
  if (
    status === 404
    || text.includes('model_not_found')
    || text.includes('invalid_model')
    || text.includes('model not found')
    || text.includes('model does not exist')
    || text.includes('model is unavailable')
    || text.includes('model unavailable')
  ) {
    return 'model_unavailable'
  }
  if (
    status === 408
    || (typeof status === 'number' && status >= 500 && status <= 599)
    || text.includes('fetch failed')
    || text.includes('network')
    || text.includes('timeout')
    || text.includes('timed out')
    || text.includes('econnreset')
    || text.includes('enotfound')
    || text.includes('socket')
  ) {
    return 'network_unstable'
  }
  if (status === 403) {
    return 'auth_required'
  }
  return 'provider_error'
}

function genericProviderEventCode(code?: string) {
  return code === undefined
    || code === 'ai_error'
    || code === 'provider_error'
}

export function createProviderErrorRecoveryPolicy(input: {
  provider?: string
  model?: string
  message: string
  code?: string
  status?: number
  providerCode?: string
  providerErrorType?: string
  retryable?: boolean
  requestScope?: string
}): RuntimeRecoveryPolicy {
  if (input.code === 'anthropic_reasoning_configuration_invalid') {
    return createRuntimeRecoveryPolicy({
      code: input.code,
      kind: 'model_configuration_invalid',
      scope: 'model',
      severity: 'warning',
      retryable: false,
      action: 'choose_reasoning_effort_or_another_model',
      title: 'Thinking settings require a choice',
      summary: input.message,
      modelInstruction: 'This request stopped locally before contacting the endpoint. The selected model cannot honor thinking off. Ask the user to choose an effort such as low or another model; do not silently enable thinking or retry unchanged. Hiding thinking only changes its display.',
      details: { source: 'local_configuration', requestSent: false },
      ui: { nextStep: 'Choose a thinking effort or a model that supports off.' },
    })
  }
  const category = classifyProviderFailure(input)
  const commonDetails = withoutUndefined({
    provider: input.provider,
    model: input.model,
    eventCode: input.code,
    providerCode: input.providerCode,
    providerErrorType: input.providerErrorType,
    status: input.status,
    requestScope: input.requestScope,
    category,
  })
  const code = genericProviderEventCode(input.code)
    ? `provider_${category}`
    : input.code

  if (category === 'model_unavailable') {
    return createModelUnavailableRecoveryPolicy({
      provider: input.provider,
      model: input.model,
      reason: input.message,
      status: input.status,
      providerCode: input.providerCode ?? input.code,
      providerErrorType: input.providerErrorType,
      requestScope: input.requestScope,
    })
  }

  if (category === 'auth_required') {
    return createRuntimeRecoveryPolicy({
      code: genericProviderEventCode(input.code) ? 'provider_auth_required' : input.code,
      kind: 'provider_auth_required',
      scope: 'model',
      severity: 'blocked',
      retryable: false,
      action: 'configure_provider_credentials_or_select_an_available_model',
      title: 'Provider authentication required',
      summary: input.message,
      modelInstruction: 'Do not retry this provider call unchanged. Ask the user to fix credentials, endpoint access, or select another configured provider/model.',
      details: commonDetails,
      ui: {
        nextStep: 'Configure credentials or switch to an available provider/model.',
      },
    })
  }

  if (category === 'quota_exceeded') {
    return createRuntimeRecoveryPolicy({
      code,
      kind: 'provider_quota_exceeded',
      scope: 'model',
      severity: 'blocked',
      retryable: false,
      action: 'switch_provider_or_restore_quota_before_retry',
      title: 'Provider quota exceeded',
      summary: input.message,
      modelInstruction: 'Do not loop retries against the exhausted provider. Switch to another available provider/model, reduce scope if appropriate, or ask the user to restore quota.',
      details: commonDetails,
      ui: {
        nextStep: 'Switch provider/model or restore quota before retrying.',
      },
    })
  }

  if (category === 'rate_limited') {
    return createRuntimeRecoveryPolicy({
      code,
      kind: 'provider_rate_limited',
      scope: 'model',
      severity: 'warning',
      retryable: input.retryable ?? true,
      action: 'wait_or_switch_model_then_retry',
      title: 'Provider rate limited the request',
      summary: input.message,
      modelInstruction: 'Do not immediately retry in a tight loop. Wait with backoff, reduce request pressure, or switch to another available model/provider.',
      details: commonDetails,
      ui: {
        nextStep: 'Wait briefly, reduce request pressure, or switch model/provider.',
      },
    })
  }

  if (category === 'context_overflow') {
    return createRuntimeRecoveryPolicy({
      code,
      kind: 'context_overflow',
      scope: 'context',
      severity: 'warning',
      retryable: input.retryable ?? true,
      action: 'compact_context_or_request_narrower_window_then_retry',
      title: 'Context is too large',
      summary: input.message,
      modelInstruction: 'Do not retry with the same oversized context. Compact older history, use bounded file windows, or resume from the latest checkpoint before retrying.',
      details: commonDetails,
      ui: {
        nextStep: 'Compact context or use narrower file windows before retrying.',
      },
    })
  }

  if (category === 'content_blocked') {
    return createRuntimeRecoveryPolicy({
      code,
      kind: 'provider_content_blocked',
      scope: 'model',
      severity: 'blocked',
      retryable: false,
      action: 'revise_request_or_ask_user_for_safe_alternative',
      title: 'Provider blocked the content',
      summary: input.message,
      modelInstruction: 'Do not retry the same blocked content unchanged. Explain the block at a high level and ask for a safe alternative or narrower request.',
      details: commonDetails,
      ui: {
        nextStep: 'Revise the request or ask for a safe alternative.',
      },
    })
  }

  if (category === 'network_unstable') {
    return createRuntimeRecoveryPolicy({
      code,
      kind: 'provider_network_unstable',
      scope: 'model',
      severity: 'warning',
      retryable: input.retryable ?? true,
      action: 'retry_after_network_recovers_or_switch_provider',
      title: 'Provider network request failed',
      summary: input.message,
      modelInstruction: 'Treat this as a transient transport failure. Retry with backoff, or switch provider/model if the route keeps failing.',
      details: commonDetails,
      ui: {
        nextStep: 'Retry after the network recovers or switch provider/model.',
      },
    })
  }

  return createRuntimeRecoveryPolicy({
    code: input.code ?? 'provider_error',
    kind: 'provider_error',
    scope: 'model',
    severity: 'error',
    retryable: input.retryable ?? false,
    action: 'inspect_provider_error_then_retry_or_switch_model',
    title: 'Provider request failed',
    summary: input.message,
    modelInstruction: 'Treat this as a terminal provider/protocol failure for the current request. Do not retry it unchanged; surface the typed reason and wait for changed input, state, or an explicit user retry.',
    details: commonDetails,
    ui: {
      nextStep: 'Inspect the typed reason, change the failing state or request, then retry explicitly.',
    },
  })
}

export function createModelUnavailableRecoveryPolicy(input: {
  provider?: string
  model?: string
  reason?: string
  status?: number
  providerCode?: string
  providerErrorType?: string
  requestScope?: string
}): RuntimeRecoveryPolicy {
  const modelLabel = input.model?.trim() || 'selected model'
  return createRuntimeRecoveryPolicy({
    code: 'model_unavailable',
    kind: 'model_unavailable',
    scope: 'model',
    severity: 'blocked',
    retryable: false,
    action: 'select_available_model_then_retry',
    title: 'Model is unavailable',
    summary: `${modelLabel} is not available for this request.`,
    modelInstruction: 'Do not retry the unavailable model unchanged. Select an available model for the same provider or ask the user to choose another route.',
    userMessage: input.reason ?? `${modelLabel} is unavailable.`,
    details: withoutUndefined({
      provider: input.provider,
      model: input.model,
      reason: input.reason,
      status: input.status,
      providerCode: input.providerCode,
      providerErrorType: input.providerErrorType,
      requestScope: input.requestScope,
    }),
    ui: {
      nextStep: 'Choose an available model and retry.',
    },
  })
}

export function createWorkspaceSaveConflictRecoveryPolicy(input: {
  path: string
  workspaceRoot?: string
  operation?: string
  expectedLastModifiedAt?: number | null
  currentLastModifiedAt?: number | null
  source?: string | null
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'workspace_save_conflict',
    kind: 'workspace_save_conflict',
    scope: 'filesystem',
    severity: 'warning',
    retryable: true,
    action: 'reload_file_reapply_edit_then_save',
    title: 'File changed before save',
    summary: `File changed on disk before saving: ${input.path}`,
    modelInstruction: 'Do not overwrite the file from the stale buffer. Reload the current file content, re-apply the intended edit against the fresh content, then save with the new modification token.',
    details: withoutUndefined({
      path: input.path,
      workspaceRoot: input.workspaceRoot,
      operation: input.operation,
      expectedLastModifiedAt: normalizeNumber(input.expectedLastModifiedAt),
      currentLastModifiedAt: normalizeNumber(input.currentLastModifiedAt),
      source: input.source,
    }),
    suggestedTools: [
      {
        toolName: 'read',
        args: { path: input.path },
      },
    ],
    ui: {
      nextStep: 'Reload the file, re-apply the edit, then save again.',
    },
  })
}

export function createStaleWriteStateRecoveryPolicy(input: {
  target: string
  operation?: string
  reason?: string
  expectedRevision?: string
  currentRevision?: string
  suggestedTool?: RuntimeRecoveryPolicySuggestedTool
  details?: Record<string, unknown>
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'stale_write_state',
    kind: 'stale_write_state',
    scope: 'context',
    severity: 'warning',
    action: 'refresh_state_then_retry',
    title: 'State changed before write',
    summary: input.reason ?? `The write target changed before ${input.operation ?? 'the write'} could be applied: ${input.target}.`,
    modelInstruction: 'Do not retry the stale write unchanged. Refresh the latest state or revision, re-evaluate the intended edit, then retry against the fresh snapshot.',
    suggestedTools: input.suggestedTool ? [input.suggestedTool] : undefined,
    details: withoutUndefined({
      target: input.target,
      operation: input.operation,
      expectedRevision: input.expectedRevision,
      currentRevision: input.currentRevision,
      ...input.details,
    }),
    ui: {
      nextStep: 'Refresh the target state, then retry the write against the latest revision.',
    },
  })
}

export function createCheckpointStaleRecoveryPolicy(input: {
  sessionId: string
  checkpointId: string
  status?: string
  supersededByCheckpointId?: string
  reason?: string
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'checkpoint_stale',
    kind: 'checkpoint_stale',
    scope: 'context',
    severity: 'info',
    action: 'ignore_stale_checkpoint_and_use_latest_state',
    title: 'Checkpoint is stale',
    summary: input.reason ?? `Checkpoint ${input.checkpointId} is stale for session ${input.sessionId}.`,
    modelInstruction: 'Use the latest session/checkpoint state instead of resuming this stale checkpoint. Do not repeat actions that may already have been superseded.',
    details: withoutUndefined({
      sessionId: input.sessionId,
      checkpointId: input.checkpointId,
      status: input.status,
      supersededByCheckpointId: input.supersededByCheckpointId,
    }),
    ui: {
      tone: 'info',
      nextStep: 'Continue from the latest checkpoint or current user request.',
    },
  })
}

export function createCheckpointConflictRecoveryPolicy(input: {
  sessionId: string
  checkpointId: string
  latestCheckpointId?: string
  reason?: string
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'checkpoint_conflict',
    kind: 'checkpoint_conflict',
    scope: 'context',
    severity: 'warning',
    action: 'resolve_checkpoint_conflict_before_resume',
    title: 'Checkpoint conflict',
    summary: input.reason ?? `Checkpoint ${input.checkpointId} conflicts with the latest session state.`,
    modelInstruction: 'Do not auto-resume from conflicting checkpoint state. Compare against the latest checkpoint and ask for direction if the safe continuation point is ambiguous.',
    details: withoutUndefined({
      sessionId: input.sessionId,
      checkpointId: input.checkpointId,
      latestCheckpointId: input.latestCheckpointId,
    }),
    ui: {
      nextStep: 'Compare checkpoint history and choose the latest safe continuation point.',
    },
  })
}

export function createVcrReplayMismatchRecoveryPolicy(input: {
  fixtureId?: string
  phase?: string
  expected?: string
  actual?: string
  reason?: string
}): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: 'vcr_replay_mismatch',
    kind: 'vcr_replay_mismatch',
    scope: 'vcr',
    severity: 'error',
    retryable: false,
    action: 'fix_nondeterminism_or_refresh_fixture',
    title: 'VCR replay mismatch',
    summary: input.reason ?? 'Recorded replay output did not match the current runtime output.',
    modelInstruction: 'Treat this as a deterministic replay failure. Do not update fixtures blindly; first identify whether runtime behavior changed, nondeterminism leaked, or the fixture is obsolete.',
    details: withoutUndefined({
      fixtureId: input.fixtureId,
      phase: input.phase,
      expected: input.expected,
      actual: input.actual,
    }),
    ui: {
      nextStep: 'Inspect the replay diff, fix nondeterminism, or intentionally refresh the fixture.',
    },
  })
}

export function createWorkbenchDiagnosticRecoveryPolicy(input: {
  key: string
  surface: string
  title: string
  summary: string
  tone?: 'warning' | 'error'
  fallback?: string
  nextStep?: string
}): RuntimeRecoveryPolicy {
  const severity = input.tone === 'error' ? 'error' : 'warning'
  return createRuntimeRecoveryPolicy({
    code: `workbench_${input.key.replace(/[^a-z0-9_]+/gi, '_')}`,
    kind: 'workbench_projection_unavailable',
    scope: 'runtime',
    severity,
    retryable: true,
    action: 'refresh_workbench_projection_or_continue_with_fallback',
    title: input.title,
    summary: input.summary,
    modelInstruction: 'Treat this as a workbench projection diagnostic. Continue with the available fallback state, and refresh or re-query the affected surface before relying on stale UI state.',
    details: withoutUndefined({
      key: input.key,
      surface: input.surface,
      fallback: input.fallback,
    }),
    ui: {
      tone: severity === 'error' ? 'error' : 'warning',
      title: input.title,
      summary: input.summary,
      nextStep: input.nextStep ?? 'Refresh the affected workbench surface, then retry the focused action.',
    },
  })
}
