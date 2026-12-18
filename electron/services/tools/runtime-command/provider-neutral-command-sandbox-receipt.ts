// SPDX-License-Identifier: MPL-2.0
import {
  buildNativeWindowsSandboxDisplayLabels,
  buildNativeWindowsUnelevatedSandboxDisplayLabels,
  buildHostFullAccessDisplayLabels,
  type CommandExecutionSandboxDisplayLabels,
} from '@shared/commands/commandExecutionStatusProjection'

import {
  computeCommandSandboxPolicySha256,
  type CommandSandboxPolicy,
  type CommandSandboxPolicyResolution,
} from '../../sandbox/command-sandbox-policy'
import {
  validateRuntimeCommandSandboxEvidence,
  type RuntimeCommandSandboxEvidence,
} from './runtime-command-broker-protocol'

type ProviderNeutralCommandSandboxReceiptResolution =
  | Readonly<{ status: 'absent' }>
  | Readonly<{ status: 'ready'; labels: CommandExecutionSandboxDisplayLabels }>
  | Readonly<{ status: 'mismatch'; reasonCode: 'sandbox_runtime_evidence_mismatch' }>

function restrictedFilesystemProjectionMatches(
  policy: Readonly<CommandSandboxPolicy>,
): boolean {
  if (policy.profileKind === 'permission-profile') {
    return policy.filesystem.projection === 'permission_profile_fail_closed'
      && policy.filesystem.readAccess === 'profile'
      && policy.filesystem.writeAccess === 'none'
      && policy.filesystem.writableRoots.length === 0
  }
  return policy.filesystem.projection === 'built_in_exact'
    && policy.filesystem.readAccess === 'full'
    && policy.filesystem.writeAccess === (policy.mode === 'read-only' ? 'none' : 'roots')
}

export function buildProviderNeutralCommandSandboxReceipt(input: {
  readonly sandbox: Extract<CommandSandboxPolicyResolution, { status: 'ready' }>
  readonly evidence?: RuntimeCommandSandboxEvidence
}): ProviderNeutralCommandSandboxReceiptResolution {
  const { sandbox } = input
  if (
    sandbox.canFallbackToUnsandboxed !== false
    || sandbox.policy.schemaVersion !== 3
    || sandbox.policy.source !== 'codex_compatible_command_sandbox_policy'
    || sandbox.policy.policySha256 !== computeCommandSandboxPolicySha256(sandbox.policy)
  ) {
    return Object.freeze({ status: 'mismatch', reasonCode: 'sandbox_runtime_evidence_mismatch' })
  }
  if (!input.evidence) return Object.freeze({ status: 'absent' })
  let evidence: RuntimeCommandSandboxEvidence
  try {
    evidence = validateRuntimeCommandSandboxEvidence(input.evidence)
  } catch {
    return Object.freeze({ status: 'mismatch', reasonCode: 'sandbox_runtime_evidence_mismatch' })
  }
  if (evidence.policySha256 !== sandbox.policy.policySha256) {
    return Object.freeze({ status: 'mismatch', reasonCode: 'sandbox_runtime_evidence_mismatch' })
  }
  if (
    sandbox.policy.mode === 'danger-full-access'
    && sandbox.policy.filesystem.readAccess === 'full'
    && sandbox.policy.filesystem.writeAccess === 'full'
    && sandbox.policy.network.access === 'enabled'
    && sandbox.backend.kind === 'explicit-host-full-access'
    && sandbox.backend.available === true
    && sandbox.backend.supportedModes.length === 1
    && sandbox.backend.supportedModes[0] === 'danger-full-access'
    && sandbox.backend.filesystemEnforcement === 'not_enforced'
    && sandbox.backend.networkEnforcement === 'not_enforced'
    && sandbox.backend.processTreeEnforcement === 'not_enforced'
    && sandbox.backend.unavailableReasons.length === 0
  ) {
    if (
      evidence.type !== 'explicit_host_full_access'
      || (evidence.schemaVersion !== 1 && evidence.schemaVersion !== 2)
      || evidence.filesystemEnforcement !== 'not_enforced'
      || evidence.networkEnforcement !== 'not_enforced'
      || evidence.processTreeEnforcement !== 'atomic_job_assignment'
      || evidence.jobLimitFlags !== 0x2000
      || evidence.atomicJobMembershipReverified !== true
    ) {
      return Object.freeze({ status: 'mismatch', reasonCode: 'sandbox_runtime_evidence_mismatch' })
    }
    return Object.freeze({
      status: 'ready',
      labels: buildHostFullAccessDisplayLabels({ nativeJobContained: true }),
    })
  }
  if (
    evidence.type !== 'codex_native_windows_elevated'
    && evidence.type !== 'codex_native_windows_unelevated'
  ) {
    return Object.freeze({ status: 'mismatch', reasonCode: 'sandbox_runtime_evidence_mismatch' })
  }
  if (
    (sandbox.policy.mode !== 'read-only' && sandbox.policy.mode !== 'workspace-write')
    || !restrictedFilesystemProjectionMatches(sandbox.policy)
    || sandbox.backend.kind !== 'codex-compatible-native'
    || sandbox.backend.available !== true
    || sandbox.backend.filesystemEnforcement !== 'enforced'
    || sandbox.backend.processTreeEnforcement !== 'enforced'
    || sandbox.backend.unavailableReasons.length !== 0
    || evidence.networkAccess !== sandbox.policy.network.access
    || evidence.processTreeEnforcement !== 'atomic_job_assignment'
    || evidence.runtimeAclPolicyApplied !== true
    || evidence.targetTokenReverified !== true
    || evidence.atomicJobMembershipReverified !== true
  ) {
    return Object.freeze({ status: 'mismatch', reasonCode: 'sandbox_runtime_evidence_mismatch' })
  }
  const childProcessContainment = evidence.schemaVersion === 1
    && evidence.jobLimitFlags === 0x2000
    && evidence.jobAllowsBreakaway === false
    ? 'contained' as const
    : (evidence.schemaVersion === 2 || evidence.schemaVersion === 3)
      && evidence.jobLimitFlags === 0x2800
      && evidence.jobAllowsBreakaway === true
      ? 'unknown' as const
      : undefined
  if (!childProcessContainment) {
    return Object.freeze({ status: 'mismatch', reasonCode: 'sandbox_runtime_evidence_mismatch' })
  }
  if (evidence.type === 'codex_native_windows_unelevated') {
    if (
      sandbox.backend.networkEnforcement !== 'environment_restricted'
      || evidence.filesystemEnforcement !== 'capability_acl_and_write_restricted_token'
      || evidence.networkEnforcement !== (evidence.networkAccess === 'restricted'
        ? 'environment_offline_controls'
        : 'enabled')
      || evidence.environmentOfflineControlsApplied !== (evidence.networkAccess === 'restricted')
    ) {
      return Object.freeze({ status: 'mismatch', reasonCode: 'sandbox_runtime_evidence_mismatch' })
    }
    return Object.freeze({
      status: 'ready',
      labels: buildNativeWindowsUnelevatedSandboxDisplayLabels({
        sharedProfile: sandbox.policy.mode,
        networkAccess: evidence.networkAccess,
        privateDesktopUsed: evidence.privateDesktopUsed,
        childProcessContainment,
        nativeSandboxVerified: true,
      }),
    })
  }
  if (
    evidence.type !== 'codex_native_windows_elevated'
    || sandbox.backend.networkEnforcement !== 'enforced'
    || evidence.filesystemEnforcement !== 'acl_and_write_restricted_token'
    || evidence.networkEnforcement !== (evidence.managedNetworkProxy
      ? 'managed_proxy_offline_account'
      : evidence.networkAccess === 'restricted'
        ? 'windows_firewall_offline_account'
        : 'online_account')
    || (evidence.managedNetworkProxy !== undefined && evidence.networkAccess !== 'enabled')
    || evidence.setupDeepReadinessVerified !== true
    || evidence.pipeClientPidVerified !== true
  ) {
    return Object.freeze({ status: 'mismatch', reasonCode: 'sandbox_runtime_evidence_mismatch' })
  }
  return Object.freeze({
    status: 'ready',
    labels: buildNativeWindowsSandboxDisplayLabels({
      sharedProfile: sandbox.policy.mode,
      networkAccess: evidence.networkAccess,
      ...(evidence.managedNetworkProxy ? { managedNetworkProxy: true as const } : {}),
      privateDesktopUsed: evidence.privateDesktopUsed,
      childProcessContainment,
      nativeSandboxVerified: true,
    }),
  })
}
