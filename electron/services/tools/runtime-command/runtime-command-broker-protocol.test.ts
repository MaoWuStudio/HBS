// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

import { createRuntimeCommandBrokerChildAdapterFromAttachment } from './runtime-command-broker-child-adapter'
import { normalizeSandboxPolicyRootAuthorities } from './runtime-command-broker-client-validation'
import type { RuntimeCommandExecutionAttachment } from './runtime-command-execution-supervisor'

import {
  RuntimeCommandBrokerProtocolError,
  runtimeCommandSandboxEvidenceTerminalSession,
  validateRuntimeCommandBrokerEnvelope,
  validateRuntimeCommandBrokerTerminalReceipt,
  validateRuntimeCommandSandboxEvidence,
  type RuntimeCommandBrokerTerminalPayload,
  type RuntimeCommandSandboxEvidence,
} from './runtime-command-broker-protocol'
import {
  DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
  type RuntimeCommandTerminalSession,
} from './runtime-command-terminal-session'

const POLICY_SHA256 = `sha256:${'a'.repeat(64)}`
const MANAGED_PROXY_SID_SHA256 = `sha256:${'f'.repeat(64)}` as `sha256:${string}`
const MANAGED_PROXY_CONFIG_SHA256 = `sha256:${'9'.repeat(64)}` as `sha256:${string}`
const LEASE_TOKEN = Buffer.alloc(32, 7).toString('base64')
const LEASE_TOKEN_HASH = createHash('sha256')
  .update(Buffer.from(LEASE_TOKEN, 'base64'))
  .digest('hex')

function explicitFullAccessEvidence(
  policySha256 = POLICY_SHA256,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'explicit_host_full_access'
  schemaVersion: 1
}> {
  return {
    type: 'explicit_host_full_access',
    schemaVersion: 1,
    policySha256,
    filesystemEnforcement: 'not_enforced',
    networkEnforcement: 'not_enforced',
    processTreeEnforcement: 'atomic_job_assignment',
    jobLimitFlags: 0x2000,
    atomicJobMembershipReverified: true,
  }
}

function liveFullAccessEvidence(
  terminalSession: RuntimeCommandTerminalSession = DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'explicit_host_full_access'
  schemaVersion: 2
}> {
  return {
    ...explicitFullAccessEvidence(),
    schemaVersion: 2,
    terminalSession,
  }
}

function nativeEvidence(
  networkAccess: 'restricted' | 'enabled' = 'restricted',
  privateDesktopUsed = true,
): Extract<RuntimeCommandSandboxEvidence, { type: 'codex_native_windows_elevated' }> {
  return {
    type: 'codex_native_windows_elevated',
    schemaVersion: 1,
    policySha256: POLICY_SHA256,
    networkAccess,
    filesystemEnforcement: 'acl_and_write_restricted_token',
    networkEnforcement: networkAccess === 'restricted'
      ? 'windows_firewall_offline_account'
      : 'online_account',
    processTreeEnforcement: 'atomic_job_assignment',
    setupDeepReadinessVerified: true,
    runtimeAclPolicyApplied: true,
    nullDeviceAclApplied: true,
    setupWasLaunched: false,
    runnerProcessId: 101,
    targetProcessId: 202,
    runnerAccountSid: 'S-1-5-21-1000',
    restrictedTokenFlags: 0x0d,
    restrictingSidsSha256: `sha256:${'b'.repeat(64)}`,
    privateDesktopUsed,
    privateDesktopName: privateDesktopUsed ? `HBSSandboxDesktop-${'c'.repeat(32)}` : null,
    jobLimitFlags: 0x2000,
    pipeClientPidVerified: true,
    targetTokenReverified: true,
    atomicJobMembershipReverified: true,
    jobAllowsBreakaway: false,
  }
}

function unelevatedEvidence(
  networkAccess: 'restricted' | 'enabled' = 'restricted',
  privateDesktopUsed = true,
): Extract<RuntimeCommandSandboxEvidence, { type: 'codex_native_windows_unelevated' }> {
  return {
    type: 'codex_native_windows_unelevated',
    schemaVersion: 1,
    policySha256: POLICY_SHA256,
    networkAccess,
    filesystemEnforcement: 'capability_acl_and_write_restricted_token',
    networkEnforcement: networkAccess === 'restricted'
      ? 'environment_offline_controls'
      : 'enabled',
    processTreeEnforcement: 'atomic_job_assignment',
    runtimeAclPolicyApplied: true,
    nullDeviceAclApplied: true,
    targetProcessId: 202,
    currentUserSid: 'S-1-5-21-1000',
    restrictedTokenFlags: 0x0d,
    restrictingSidsSha256: `sha256:${'d'.repeat(64)}`,
    privateDesktopUsed,
    privateDesktopName: privateDesktopUsed ? `HBSSandboxDesktop-${'e'.repeat(32)}` : null,
    jobLimitFlags: 0x2000,
    targetTokenReverified: true,
    atomicJobMembershipReverified: true,
    jobAllowsBreakaway: false,
    environmentOfflineControlsApplied: networkAccess === 'restricted',
  }
}

function currentNativeEvidence(
  networkAccess: 'restricted' | 'enabled' = 'restricted',
  privateDesktopUsed = true,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'codex_native_windows_elevated'
  schemaVersion: 2
}> {
  return {
    ...nativeEvidence(networkAccess, privateDesktopUsed),
    schemaVersion: 2,
    jobLimitFlags: 0x2800,
    jobAllowsBreakaway: true,
  }
}

function currentUnelevatedEvidence(
  networkAccess: 'restricted' | 'enabled' = 'restricted',
  privateDesktopUsed = true,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'codex_native_windows_unelevated'
  schemaVersion: 2
}> {
  return {
    ...unelevatedEvidence(networkAccess, privateDesktopUsed),
    schemaVersion: 2,
    jobLimitFlags: 0x2800,
    jobAllowsBreakaway: true,
  }
}

function liveNativeEvidence(
  terminalSession: RuntimeCommandTerminalSession = DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'codex_native_windows_elevated'
  schemaVersion: 3
}> {
  return {
    ...currentNativeEvidence(),
    schemaVersion: 3,
    terminalSession,
  }
}

function liveUnelevatedEvidence(
  terminalSession: RuntimeCommandTerminalSession = DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
): Extract<RuntimeCommandSandboxEvidence, {
  type: 'codex_native_windows_unelevated'
  schemaVersion: 3
}> {
  return {
    ...currentUnelevatedEvidence(),
    schemaVersion: 3,
    terminalSession,
  }
}

function managedProxyEvidence(): Extract<RuntimeCommandSandboxEvidence, {
  type: 'codex_native_windows_elevated'
}> {
  return {
    ...nativeEvidence('enabled'),
    networkEnforcement: 'managed_proxy_offline_account',
    managedNetworkProxy: {
      proxyPorts: [3128, 8081],
      restrictingSidSha256: MANAGED_PROXY_SID_SHA256,
      allowLocalBinding: false,
      configSha256: MANAGED_PROXY_CONFIG_SHA256,
      restrictingSidInToken: true,
    },
  }
}

function expectProtocolCode(action: () => unknown, code: RuntimeCommandBrokerProtocolError['code']) {
  try {
    action()
    throw new Error('expected protocol rejection')
  } catch (error) {
    expect(error).toBeInstanceOf(RuntimeCommandBrokerProtocolError)
    expect((error as RuntimeCommandBrokerProtocolError).code).toBe(code)
  }
}

describe('runtime command sandbox evidence protocol', () => {
  it('exports a strict exact-key evidence validator', () => {
    const evidence = nativeEvidence()
    const validated = validateRuntimeCommandSandboxEvidence(evidence)

    expect(validated).toEqual(evidence)
    expect(Object.isFrozen(validated)).toBe(true)
    expectProtocolCode(() => validateRuntimeCommandSandboxEvidence({
      ...evidence,
      unexpectedAuthority: true,
    }), 'runtime_command_broker_protocol_rejected')
    expectProtocolCode(() => validateRuntimeCommandSandboxEvidence({
      ...evidence,
      networkEnforcement: 'online_account',
    }), 'runtime_command_broker_protocol_rejected')
    expect(validateRuntimeCommandSandboxEvidence({
      ...evidence,
      nullDeviceAclApplied: false,
    })).toEqual({
      ...evidence,
      nullDeviceAclApplied: false,
    })
    const { nullDeviceAclApplied: _missingNullDeviceProof, ...missingNullDeviceProof } = evidence
    expectProtocolCode(() => validateRuntimeCommandSandboxEvidence(
      missingNullDeviceProof,
    ), 'runtime_command_broker_protocol_rejected')
  })

  it('decodes legacy restricted evidence but requires an exact terminal session in live v3', () => {
    expect(validateRuntimeCommandSandboxEvidence(nativeEvidence())).toEqual(nativeEvidence())
    expect(validateRuntimeCommandSandboxEvidence(currentNativeEvidence())).toEqual(
      currentNativeEvidence(),
    )
    expect(validateRuntimeCommandSandboxEvidence(currentUnelevatedEvidence())).toEqual(
      currentUnelevatedEvidence(),
    )
    const conpty = Object.freeze({ type: 'conpty' as const, columns: 120, rows: 40 })
    expect(validateRuntimeCommandSandboxEvidence(liveNativeEvidence(conpty))).toEqual(
      liveNativeEvidence(conpty),
    )
    expect(validateRuntimeCommandSandboxEvidence(liveUnelevatedEvidence())).toEqual(
      liveUnelevatedEvidence(),
    )
    expect(runtimeCommandSandboxEvidenceTerminalSession(liveNativeEvidence(conpty))).toEqual(conpty)
    expect(runtimeCommandSandboxEvidenceTerminalSession(currentNativeEvidence())).toBeUndefined()

    for (const malformed of [
      { ...nativeEvidence(), jobLimitFlags: 0x2800 },
      { ...nativeEvidence(), jobAllowsBreakaway: true },
      { ...currentNativeEvidence(), jobLimitFlags: 0x2000 },
      { ...currentNativeEvidence(), jobAllowsBreakaway: false },
      { ...currentNativeEvidence(), unexpectedAuthority: true },
      { ...currentNativeEvidence(), schemaVersion: 3 },
      { ...liveNativeEvidence(), terminalSession: null },
      { ...liveNativeEvidence(), terminalSession: { type: 'conpty', columns: 32_768, rows: 24 } },
      { ...liveNativeEvidence(), terminalSession: { type: 'pipes', stdinOpen: false, rows: 24 } },
      { ...explicitFullAccessEvidence(), schemaVersion: 2 },
    ]) {
      expectProtocolCode(
        () => validateRuntimeCommandSandboxEvidence(malformed),
        'runtime_command_broker_protocol_rejected',
      )
    }
    expect(validateRuntimeCommandSandboxEvidence(liveFullAccessEvidence(conpty))).toEqual(
      liveFullAccessEvidence(conpty),
    )
  })

  it('keeps unelevated network evidence explicitly weaker than OS isolation', () => {
    expect(validateRuntimeCommandSandboxEvidence(unelevatedEvidence())).toEqual(
      unelevatedEvidence(),
    )
    expect(validateRuntimeCommandSandboxEvidence(unelevatedEvidence('enabled'))).toEqual(
      unelevatedEvidence('enabled'),
    )
    expect(validateRuntimeCommandSandboxEvidence({
      ...unelevatedEvidence(),
      nullDeviceAclApplied: false,
    })).toMatchObject({
      type: 'codex_native_windows_unelevated',
      nullDeviceAclApplied: false,
    })
    expectProtocolCode(() => validateRuntimeCommandSandboxEvidence({
      ...unelevatedEvidence(),
      networkEnforcement: 'windows_firewall_offline_account',
    }), 'runtime_command_broker_protocol_rejected')
    expectProtocolCode(() => validateRuntimeCommandSandboxEvidence({
      ...unelevatedEvidence(),
      environmentOfflineControlsApplied: false,
    }), 'runtime_command_broker_protocol_rejected')
    expectProtocolCode(() => validateRuntimeCommandSandboxEvidence({
      ...unelevatedEvidence('enabled'),
      environmentOfflineControlsApplied: true,
    }), 'runtime_command_broker_protocol_rejected')
  })

  it('requires a truthful private desktop evidence tuple', () => {
    expect(validateRuntimeCommandSandboxEvidence(nativeEvidence('restricted', false))).toEqual(
      nativeEvidence('restricted', false),
    )
    expectProtocolCode(() => validateRuntimeCommandSandboxEvidence({
      ...nativeEvidence(),
      privateDesktopUsed: false,
    }), 'runtime_command_broker_protocol_rejected')
    expectProtocolCode(() => validateRuntimeCommandSandboxEvidence({
      ...nativeEvidence('restricted', false),
      privateDesktopName: 'Default',
    }), 'runtime_command_broker_protocol_rejected')
  })

  it('accepts only the exact managed-proxy evidence tuple', () => {
    const evidence = managedProxyEvidence()
    const validated = validateRuntimeCommandSandboxEvidence(evidence)
    if (validated.type !== 'codex_native_windows_elevated') {
      throw new Error('Expected elevated managed proxy evidence')
    }
    expect(validated).toEqual(evidence)
    expect(Object.isFrozen(validated)).toBe(true)
    expect(Object.isFrozen(validated.managedNetworkProxy)).toBe(true)
    expect(Object.isFrozen(validated.managedNetworkProxy?.proxyPorts)).toBe(true)

    for (const malformed of [
      { ...evidence, managedNetworkProxy: null },
      { ...evidence, networkAccess: 'restricted' },
      { ...evidence, networkEnforcement: 'online_account' },
      {
        ...evidence,
        managedNetworkProxy: { ...evidence.managedNetworkProxy, proxyPorts: [8081, 3128] },
      },
      {
        ...evidence,
        managedNetworkProxy: { ...evidence.managedNetworkProxy, proxyPorts: [3128, 3128] },
      },
      {
        ...evidence,
        managedNetworkProxy: { ...evidence.managedNetworkProxy, restrictingSidInToken: false },
      },
      {
        ...evidence,
        managedNetworkProxy: { ...evidence.managedNetworkProxy, unexpectedAuthority: true },
      },
      {
        ...nativeEvidence('enabled'),
        networkEnforcement: 'managed_proxy_offline_account',
      },
      {
        ...unelevatedEvidence('enabled'),
        managedNetworkProxy: evidence.managedNetworkProxy,
      },
    ]) {
      expectProtocolCode(
        () => validateRuntimeCommandSandboxEvidence(malformed),
        'runtime_command_broker_protocol_rejected',
      )
    }
  })

  it('accepts optional evidence on terminal and unknown events without weakening exact keys', () => {
    const terminal = validateRuntimeCommandBrokerEnvelope({
      type: 'terminal',
      schemaVersion: 1,
      executionId: 'runtime-execution-terminal',
      commandId: 'runtime-command-terminal',
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 3,
      brokerEventSequence: 3,
      ownershipState: 'settled',
      state: 'settled',
      observation: 'terminal_observed',
      leaseEpoch: 1,
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
      outputBytes: 0,
      outputTruncated: false,
      observedAtMs: 1,
      sandboxEvidence: explicitFullAccessEvidence(),
    })
    expect(terminal).toMatchObject({
      type: 'terminal',
      sandboxEvidence: { type: 'explicit_host_full_access' },
    })
    if (terminal.type !== 'terminal') throw new Error('Expected terminal envelope')

    const unknown = validateRuntimeCommandBrokerEnvelope({
      type: 'unknown',
      schemaVersion: 1,
      executionId: 'runtime-execution-unknown',
      commandId: 'runtime-command-unknown',
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 3,
      brokerEventSequence: 3,
      ownershipState: 'unknown',
      state: 'unknown',
      observation: 'outcome_unknown',
      leaseEpoch: 1,
      targetProcessSpawnState: 'unknown',
      finalStateKnown: false,
      reasonCode: 'runtime_command_outcome_unknown',
      exitCode: null,
      signal: null,
      outputBytes: 0,
      outputTruncated: false,
      observedAtMs: 1,
      sandboxEvidence: nativeEvidence(),
    })
    expect(unknown).toMatchObject({
      type: 'unknown',
      sandboxEvidence: { type: 'codex_native_windows_elevated' },
    })

    expectProtocolCode(() => validateRuntimeCommandBrokerEnvelope({
      ...terminal,
      sandboxEvidence: {
        ...terminal.sandboxEvidence,
        unexpectedAuthority: true,
      },
    }), 'runtime_command_broker_protocol_rejected')
    expectProtocolCode(() => validateRuntimeCommandBrokerEnvelope({
      ...terminal,
      deadlineAtMs: 5_000,
    }), 'runtime_command_broker_protocol_rejected')
  })

  it('accepts status evidence only after the target has started', () => {
    const started = validateRuntimeCommandBrokerEnvelope({
      type: 'status',
      schemaVersion: 1,
      executionId: 'runtime-execution-status',
      commandId: 'runtime-command-status',
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      leaseEpoch: 1,
      deadlineAtMs: 5_000,
      foregroundDeadlineAtMs: 4_000,
      hardSafetyDeadlineAtMs: 5_000,
      sandboxEvidence: nativeEvidence(),
    })
    expect(started).toMatchObject({
      type: 'status',
      targetProcessSpawnState: 'started',
      sandboxEvidence: { type: 'codex_native_windows_elevated' },
    })

    expectProtocolCode(() => validateRuntimeCommandBrokerEnvelope({
      ...started,
      targetProcessSpawnState: 'not_started',
      observation: 'broker_only',
    }), 'runtime_command_broker_protocol_rejected')
    expectProtocolCode(() => validateRuntimeCommandBrokerEnvelope({
      ...started,
      sandboxEvidence: {
        ...nativeEvidence(),
        unexpectedAuthority: true,
      },
    }), 'runtime_command_broker_protocol_rejected')
  })

  it('requires the armed execution deadline on target_started exactly', () => {
    const targetStarted = {
      type: 'target_started',
      schemaVersion: 1,
      executionId: 'runtime-execution-started',
      commandId: 'runtime-command-started',
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 2,
      brokerEventSequence: 2,
      ownershipState: 'foreground_owned',
      state: 'foreground_owned',
      observation: 'target_spawn_observed',
      leaseEpoch: 1,
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      deadlineAtMs: 6_000,
      foregroundDeadlineAtMs: 5_000,
      hardSafetyDeadlineAtMs: 6_000,
      sandboxEvidence: nativeEvidence(),
    }
    expect(validateRuntimeCommandBrokerEnvelope(targetStarted)).toMatchObject({
      type: 'target_started',
      deadlineAtMs: 6_000,
      foregroundDeadlineAtMs: 5_000,
      hardSafetyDeadlineAtMs: 6_000,
    })

    const userTerminalStarted = { ...targetStarted, deadlineAtMs: 0, foregroundDeadlineAtMs: 0, hardSafetyDeadlineAtMs: 0 }
    expectProtocolCode(() => validateRuntimeCommandBrokerEnvelope(userTerminalStarted), 'runtime_command_broker_protocol_rejected')
    expect(validateRuntimeCommandBrokerEnvelope(userTerminalStarted, 'host_owned')).toMatchObject({ deadlineAtMs: 0 })
    expectProtocolCode(() => validateRuntimeCommandBrokerEnvelope({ ...userTerminalStarted, foregroundDeadlineAtMs: 1 }, 'host_owned'), 'runtime_command_broker_protocol_rejected')

    const missingDeadline = { ...targetStarted } as Record<string, unknown>
    delete missingDeadline.deadlineAtMs
    expectProtocolCode(
      () => validateRuntimeCommandBrokerEnvelope(missingDeadline),
      'runtime_command_broker_protocol_rejected',
    )
    expectProtocolCode(
      () => validateRuntimeCommandBrokerEnvelope({ ...targetStarted, deadlineAtMs: 0 }),
      'runtime_command_broker_protocol_rejected',
    )
    const missingForegroundDeadline = { ...targetStarted } as Record<string, unknown>
    delete missingForegroundDeadline.foregroundDeadlineAtMs
    expectProtocolCode(
      () => validateRuntimeCommandBrokerEnvelope(missingForegroundDeadline),
      'runtime_command_broker_protocol_rejected',
    )
    expectProtocolCode(
      () => validateRuntimeCommandBrokerEnvelope({
        ...targetStarted,
        deadlineAtMs: 5_999,
      }),
      'runtime_command_broker_protocol_rejected',
    )
  })

  it('requires the complete started deadline vector while keeping terminal events deadline-free', () => {
    const backgroundStatus = {
      type: 'status',
      schemaVersion: 1,
      executionId: 'runtime-execution-background-status',
      commandId: 'runtime-command-background-status',
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 4,
      brokerEventSequence: 4,
      ownershipState: 'background_owned',
      state: 'background_owned',
      observation: 'handoff_committed',
      leaseEpoch: 2,
      targetProcessSpawnState: 'started',
      finalStateKnown: false,
      deadlineAtMs: 8_000,
      foregroundDeadlineAtMs: 3_000,
      hardSafetyDeadlineAtMs: 10_000,
      backgroundLeaseDeadlineAtMs: 8_000,
    }
    expect(validateRuntimeCommandBrokerEnvelope(backgroundStatus)).toEqual(backgroundStatus)
    expectProtocolCode(() => validateRuntimeCommandBrokerEnvelope({
      ...backgroundStatus,
      backgroundLeaseDeadlineAtMs: undefined,
    }), 'runtime_command_broker_protocol_rejected')
    expectProtocolCode(() => validateRuntimeCommandBrokerEnvelope({
      ...backgroundStatus,
      deadlineAtMs: 10_000,
    }), 'runtime_command_broker_protocol_rejected')

    const accepted = {
      ...backgroundStatus,
      type: 'control_accepted',
      requestType: 'handoff_commit',
    }
    const {
      targetProcessSpawnState: _spawn,
      finalStateKnown: _final,
      ...controlAccepted
    } = accepted
    expect(validateRuntimeCommandBrokerEnvelope(controlAccepted)).toEqual(controlAccepted)
  })

  it('authenticates and restores evidence from a strict terminal receipt', () => {
    const payload: RuntimeCommandBrokerTerminalPayload = {
      schemaVersion: 1,
      executionId: 'runtime-execution-receipt',
      commandId: 'runtime-command-receipt',
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 3,
      brokerEventSequence: 3,
      leaseEpoch: 1,
      ownershipState: 'settled',
      observation: 'terminal_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
      outputBytes: 0,
      outputTruncated: false,
      observedAtMs: 1,
      sandboxEvidence: nativeEvidence(),
    }
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)

    expect(validateRuntimeCommandBrokerTerminalReceipt(receipt, LEASE_TOKEN)).toEqual(payload)
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...payload,
      sandboxEvidence: {
        ...payload.sandboxEvidence,
        unexpectedAuthority: true,
      } as unknown as RuntimeCommandSandboxEvidence,
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
  })

  it('preserves bounded native Windows failure diagnostics only for not-started sandbox receipts', () => {
    const payload: RuntimeCommandBrokerTerminalPayload = {
      schemaVersion: 1,
      executionId: 'runtime-execution-sandbox-failure',
      commandId: 'runtime-command-sandbox-failure',
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 2,
      brokerEventSequence: 2,
      leaseEpoch: 1,
      ownershipState: 'settled',
      observation: 'terminal_observed',
      targetProcessSpawnState: 'not_started',
      finalStateKnown: true,
      reasonCode: 'runtime_sandbox_runner_logon_failed',
      windowsErrorCode: 1385,
      setupIssueCodes: ['account_validation_failed'],
      exitCode: null,
      signal: null,
      outputBytes: 0,
      outputTruncated: false,
      observedAtMs: 1,
    }
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    expect(validateRuntimeCommandBrokerTerminalReceipt(receipt, LEASE_TOKEN)).toEqual(payload)

    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...payload,
      targetProcessSpawnState: 'started',
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...payload,
      windowsErrorCode: 0,
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...payload,
      setupIssueCodes: ['account_validation_failed', 'account_validation_failed'],
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...payload,
      setupIssueCodes: ['unsafe-secret-bearing-detail'],
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')

    const aclRefreshPayload: RuntimeCommandBrokerTerminalPayload = {
      ...payload,
      executionId: 'runtime-execution-acl-refresh-failure',
      commandId: 'runtime-command-acl-refresh-failure',
      reasonCode: 'runtime_sandbox_acl_refresh_failed',
      windowsErrorCode: 5,
      setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
    }
    const aclReceipt = validateRuntimeCommandBrokerTerminalReceipt.create(
      aclRefreshPayload,
      LEASE_TOKEN,
    )
    expect(validateRuntimeCommandBrokerTerminalReceipt(aclReceipt, LEASE_TOKEN)).toEqual(
      aclRefreshPayload,
    )

    const runnerPayloadBase = { ...payload }
    delete runnerPayloadBase.windowsErrorCode
    delete runnerPayloadBase.setupIssueCodes
    const runnerPayload: RuntimeCommandBrokerTerminalPayload = {
      ...runnerPayloadBase,
      executionId: 'runtime-execution-runner-failure',
      commandId: 'runtime-command-runner-failure',
      reasonCode: 'runtime_sandbox_policy_root_authority_changed',
      runnerStage: 'policy_root_commit_revalidation',
    }
    const runnerReceipt = validateRuntimeCommandBrokerTerminalReceipt.create(
      runnerPayload,
      LEASE_TOKEN,
    )
    expect(validateRuntimeCommandBrokerTerminalReceipt(runnerReceipt, LEASE_TOKEN)).toEqual(
      runnerPayload,
    )
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...runnerPayload,
      runnerStage: 'attacker_controlled_stage',
    } as unknown as RuntimeCommandBrokerTerminalPayload, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...runnerPayload,
      setupIssueCodes: ['account_validation_failed'],
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...runnerPayload,
      targetProcessSpawnState: 'started',
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
  })

  it('accepts exact unknown receipts while rejecting incompatible target truth and diagnostics', () => {
    const payload: RuntimeCommandBrokerTerminalPayload = {
      schemaVersion: 1,
      executionId: 'runtime-execution-runner-outcome-unknown',
      commandId: 'runtime-command-runner-outcome-unknown',
      leaseTokenHash: LEASE_TOKEN_HASH,
      controlVersion: 2,
      brokerEventSequence: 2,
      leaseEpoch: 1,
      ownershipState: 'unknown',
      observation: 'outcome_unknown',
      targetProcessSpawnState: 'unknown',
      finalStateKnown: false,
      reasonCode: 'runtime_sandbox_runner_rejected',
      exitCode: null,
      signal: null,
      outputBytes: 0,
      outputTruncated: false,
      observedAtMs: 1,
    }
    const receipt = validateRuntimeCommandBrokerTerminalReceipt.create(payload, LEASE_TOKEN)
    expect(validateRuntimeCommandBrokerTerminalReceipt(receipt, LEASE_TOKEN)).toEqual(payload)

    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...payload,
      targetProcessSpawnState: 'not_started',
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...payload,
      ownershipState: 'settled',
      observation: 'terminal_observed',
      finalStateKnown: true,
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...payload,
      runnerStage: 'post_start_control',
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
    expectProtocolCode(() => validateRuntimeCommandBrokerTerminalReceipt.create({
      ...payload,
      exitCode: 0,
    }, LEASE_TOKEN), 'runtime_command_broker_receipt_invalid')
  })

  it('accepts namespace reparse pins and unhashed file identities only for Additional permissions', () => {
    const identity = Object.freeze({
      volumeSerialNumber: '0000000000000001',
      fileId: '00000000000000000000000000000001',
      linkCount: 1,
    })
    expect(normalizeSandboxPolicyRootAuthorities([{
      canonicalPath: String.raw`D:\linked-root`,
      access: 'namespace',
      authorityScope: 'additional_permissions',
      expectedKind: 'reparse_point',
      expectedIdentity: identity,
    }, {
      canonicalPath: String.raw`D:\target.txt`,
      access: 'write',
      authorityScope: 'additional_permissions',
      expectedKind: 'file_identity',
      expectedIdentity: { ...identity, fileId: '00000000000000000000000000000002' },
    }])).toHaveLength(2)

    for (const expectedKind of ['reparse_point', 'file_identity'] as const) {
      expect(() => normalizeSandboxPolicyRootAuthorities([{
        canonicalPath: String.raw`D:\invalid`,
        access: expectedKind === 'reparse_point' ? 'namespace' : 'read',
        authorityScope: 'turn_snapshot',
        expectedKind,
        expectedIdentity: identity,
      }])).toThrow(/runtime_command_broker_bootstrap_invalid/u)
    }
  })

  it('turns child-adapter Writable finalization into one exact closeStdin control and forwards terminal resize', async () => {
    const write = vi.fn(async () => ({ accepted: true as const }))
    const closeStdin = vi.fn(async () => undefined)
    const resizeTerminal = vi.fn(async () => undefined)
    const attachment: RuntimeCommandExecutionAttachment = {
      commandId: 'runtime-command-child-adapter-test',
      executionId: 'runtime-execution-child-adapter-test',
      targetProcessSpawnState: 'started',
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      terminalSession: { type: 'conpty', columns: 80, rows: 24 },
      on: () => () => undefined,
      write,
      writeStdin: write,
      closeStdin,
      resizeTerminal,
      terminate: vi.fn(async () => { throw new Error('unused') }),
      extend: vi.fn(async () => { throw new Error('unused') }),
      extendBackgroundLease: vi.fn(async () => { throw new Error('unused') }),
      handoff: vi.fn(async () => { throw new Error('unused') }),
    }
    const child = createRuntimeCommandBrokerChildAdapterFromAttachment(attachment)
    await child.ready()

    child.stdin.write('hello')
    child.stdin.end()
    await once(child.stdin, 'finish')

    expect(write).toHaveBeenCalledOnce()
    expect(write).toHaveBeenCalledWith(Buffer.from('hello'))
    expect(closeStdin).toHaveBeenCalledOnce()
    await expect(child.resizeTerminal({ columns: 132, rows: 43 })).resolves.toBeUndefined()
    expect(resizeTerminal).toHaveBeenCalledWith({ columns: 132, rows: 43 })
    child.dispose()
  })
})
