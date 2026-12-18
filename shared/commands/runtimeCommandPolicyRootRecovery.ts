// SPDX-License-Identifier: MPL-2.0
import {
  createRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '../runtime/recoveryPolicy'

export const RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON_CODE =
  'runtime_sandbox_policy_root_authority_changed' as const

export const RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_TITLE =
  'Sandbox policy root changed before command start' as const

export const RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_SUMMARY =
  'A Host-pinned sandbox policy root identity or capture changed before launch, so the target process did not start.' as const

export const RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_USER_MESSAGE =
  'The command did not start because a Host-pinned sandbox policy root identity or capture changed before launch. This was not an approval denial and does not indicate that Runtime is disabled.' as const

export const RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_MODEL_INSTRUCTION = [
  RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_SUMMARY,
  'This is not an approval denial.',
  'Do not retry the same call unchanged, and do not claim that Runtime, the sandbox, or run_command is disabled.',
  'Refresh the current workspace and sandbox policy root state before preparing a distinct new command call.',
].join(' ')

/**
 * Fixed recovery truth for a Host-pinned policy-root identity race. This
 * constructor intentionally accepts no path or evidence input, so neither the
 * Provider nor the UI can receive raw root material through recovery metadata.
 */
export function createRuntimeSandboxPolicyRootAuthorityChangedRecoveryPolicy(): RuntimeRecoveryPolicy {
  return createRuntimeRecoveryPolicy({
    code: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON_CODE,
    kind: 'tool_precondition_failed',
    scope: 'command',
    severity: 'warning',
    retryable: false,
    action: 'refresh_sandbox_policy_root_before_new_command',
    title: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_TITLE,
    summary: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_SUMMARY,
    modelInstruction: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_MODEL_INSTRUCTION,
    userMessage: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_USER_MESSAGE,
    ui: {
      title: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_TITLE,
      summary: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_SUMMARY,
      nextStep: 'Refresh the current workspace and sandbox policy root state before preparing a new command.',
    },
  })
}
