// SPDX-License-Identifier: MPL-2.0
const WINDOWS_COMMAND_SANDBOX_SETUP_DIAGNOSTIC_CODES = new Set([
  'invalid_request',
  'elevation_required',
  'setup_busy',
  'control_directory_unsafe',
  'ownership_marker_invalid',
  'unowned_object_collision',
  'account_provision_failed',
  'account_validation_failed',
  'secret_protection_failed',
  'secret_state_invalid',
  'firewall_policy_ineffective',
  'firewall_provision_failed',
  'firewall_validation_failed',
  'acl_provision_failed',
  'acl_validation_failed',
  'io_failed',
  'win32_failed',
  'owner_sid_unavailable',
  'marker_missing',
  'marker_invalid',
  'marker_ownership_mismatch',
  'setup_incomplete',
  'setup_request_changed',
  'control_acl_invalid',
  'secrets_acl_invalid',
  'accounts_invalid',
  'account_sid_changed',
  'secrets_invalid',
  'firewall_invalid',
  'root_acl_invalid',
  'root_acl_principal_invalid',
  // Native runtime ACL refresh phases. These are stable codes only; paths and
  // SetupError messages are deliberately excluded from the broker protocol.
  'runtime_acl_validation_failed',
  'runtime_acl_lock_failed',
  'runtime_acl_readiness_failed',
  'runtime_acl_principal_resolution_failed',
  'runtime_acl_inspection_failed',
  'runtime_acl_composition_failed',
  'runtime_acl_application_failed',
  'runtime_acl_verification_failed',
  'runtime_acl_reconciliation_failed',
])

/** Shared allowlist used whenever native setup diagnostics cross a process/model boundary. */
export function isWindowsCommandSandboxSetupDiagnosticCode(value: unknown): value is string {
  return typeof value === 'string'
    && WINDOWS_COMMAND_SANDBOX_SETUP_DIAGNOSTIC_CODES.has(value)
}

export interface WindowsCommandSandboxSetupDiagnostics {
  readonly windowsErrorCode?: number
  readonly setupIssueCodes?: readonly string[]
}

export function projectWindowsCommandSandboxSetupDiagnostics(
  value: unknown,
): Readonly<WindowsCommandSandboxSetupDiagnostics> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const windowsErrorCode = Number.isSafeInteger(record.windowsErrorCode)
    && Number(record.windowsErrorCode) > 0
    && Number(record.windowsErrorCode) <= 0xffff_ffff
    ? Number(record.windowsErrorCode)
    : undefined
  const rawIssueCodes = record.setupIssueCodes
  const setupIssueCodes = Array.isArray(rawIssueCodes)
    && rawIssueCodes.length > 0
    && rawIssueCodes.length <= 32
    && rawIssueCodes.every(isWindowsCommandSandboxSetupDiagnosticCode)
    && new Set(rawIssueCodes).size === rawIssueCodes.length
    ? Object.freeze([...rawIssueCodes].sort())
    : undefined
  if (windowsErrorCode === undefined && setupIssueCodes === undefined) return undefined
  return Object.freeze({
    ...(windowsErrorCode === undefined ? {} : { windowsErrorCode }),
    ...(setupIssueCodes === undefined ? {} : { setupIssueCodes }),
  })
}
