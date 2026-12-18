// SPDX-License-Identifier: MPL-2.0

import { expect, it } from 'vitest'


import * as sandboxSmokeFixtures from './test-support/runtime-command-windows-sandbox-smoke-fixtures'

type TerminalEnvelope = sandboxSmokeFixtures.TerminalEnvelope
type ElevatedEvidence = sandboxSmokeFixtures.ElevatedEvidence
type UnelevatedEvidence = sandboxSmokeFixtures.UnelevatedEvidence
type SmokeHarness = sandboxSmokeFixtures.SmokeHarness
type SmokeLaunch = sandboxSmokeFixtures.SmokeLaunch
type CompletedSmokeLaunch = sandboxSmokeFixtures.CompletedSmokeLaunch
type SmokeFirewallContext = sandboxSmokeFixtures.SmokeFirewallContext
type SmokeWfpEvidence = sandboxSmokeFixtures.SmokeWfpEvidence
type SmokeOwnedSetupMarkerContext = sandboxSmokeFixtures.SmokeOwnedSetupMarkerContext
type SmokeSetupMarkerContext = sandboxSmokeFixtures.SmokeSetupMarkerContext
type SmokeRemoteTcpTarget = sandboxSmokeFixtures.SmokeRemoteTcpTarget

const {
  SMOKE_CMD_QUOTE_ENVIRONMENT_KEY,
  SMOKE_CMD_QUOTE_EXPANSION,
  RUN_UNELEVATED_COMPATIBILITY_PROBES,
  RUN_GIT_SAFE_DIRECTORY_PROBE,
  RUN_WORKSPACE_ADS_COMPATIBILITY_PROBE,
  RUN_DIRECT_PWSH_ONLY,
  MAX_WFP_DETAIL_BYTES,
  ACTIVE_WFP_DETAIL,
  HBS_SANDBOX_OWNERSHIP_NAMESPACE,
  HBS_SANDBOX_GROUP_NAME,
  HBS_SANDBOX_OFFLINE_ACCOUNT_NAME,
  HBS_SANDBOX_ONLINE_ACCOUNT_NAME,
  HBS_SANDBOX_CURRENT_SETUP_GENERATION,
  WINDOWS_SID,
  SETUP_ATOMIC_TEMP_NAME,
  CAPABILITY_ATOMIC_TEMP_NAME,
  waitForTerminal,
  waitForSpawnObserved,
  waitForFile,
  expectMissing,
  assertNoExactAtomicWriteResidue,
  waitForTcpRefusal,
  currentOwnerAccount,
  runHostExecutable,
  errnoCode,
  resolveReachableRemoteTcpTarget,
  acquireExclusiveSmokeRunRoot,
  activeNativeSandboxProcesses,
  assertNoActiveNativeSandboxProcesses,
  waitForNoActiveNativeSandboxProcesses,
  readExistingOwnedSetupMarkerContext,
  parseOwnedSetupMarkerContext,
  finalSetupMarkerContext,
  readExistingSetupMarkerContext,
  readExistingFirewallContext,
  directFirewallContext,
  sameFirewallContext,
  assertExistingFirewallContextMatches,
  assertSmokeSetupMarkerPreflight,
  reconcileSmokeManagedFirewallToBaseline,
  quoteCmd,
  encodeSmokeCmdTransport,
  smokeSourceEnvironment,
  quotePowerShell,
  isSmokeRecord,
  extractWhoamiSid,
  compiledBuiltIn,
  compiledProfile,
  requiredDirectoryIdentity,
  createClient,
  launchSandboxCommand,
  buildSmokeEnvironment,
  windowsEnvironmentValue,
  withWindowsEnvironmentValue,
  prepareElevatedGitSmokeEnvironment,
  completeLaunch,
  expectCompleted,
  expectElevatedDirectoryRejection,
  expectRestrictedEvidenceCommon,
  expectElevatedEvidence,
  expectUnelevatedEvidence,
  reconcileBaselineElevatedSetup,
  cleanupFailure,
  collectCleanupFailure,
  settleActiveAttachments,
  reconnectInput,
  recoverUntil,
  TcpMarkerServer,
  HttpMarkerServer,
  delayedDescendantCommand,
  smokeOwnedSetupMarkerFixture,
} = sandboxSmokeFixtures


it('accepts an HBS-owned provisioning marker for repair without treating it as final', () => {
  const ownerSid = 'S-1-5-21-1-2-3-1001'
  const marker = parseOwnedSetupMarkerContext(
    smokeOwnedSetupMarkerFixture({
      phase: 'provisioning',
      ownerSid,
      firewall: { proxyPorts: [7_890], allowLocalBinding: false },
    }),
    ownerSid,
  )
  expect(marker.phase).toBe('provisioning')
  expect(directFirewallContext(marker.firewall)).toBe(false)
  expect(() => assertSmokeSetupMarkerPreflight(
    marker,
    { proxyPorts: [], allowLocalBinding: false },
  )).not.toThrow()
  expect(() => finalSetupMarkerContext(marker))
    .toThrow('runtime_command_windows_sandbox_smoke_setup_marker_incomplete')
})

it('rejects foreign provisioning markers before repair', () => {
  const ownerSid = 'S-1-5-21-1-2-3-1001'
  for (const marker of [
    smokeOwnedSetupMarkerFixture({
      phase: 'provisioning',
      ownerSid: 'S-1-5-21-1-2-3-2001',
    }),
    smokeOwnedSetupMarkerFixture({
      phase: 'provisioning',
      ownerSid,
      ownershipNamespace: 'foreign.windows-sandbox',
    }),
  ]) {
    expect(() => parseOwnedSetupMarkerContext(marker, ownerSid))
      .toThrow('runtime_command_windows_sandbox_smoke_setup_marker_ownership_invalid')
  }
})

it('requires committed principals and terminal WFP evidence for final setup state', () => {
  const ownerSid = 'S-1-5-21-1-2-3-1001'
  const principalSids = [
    'S-1-5-21-1-2-3-1100',
    'S-1-5-21-1-2-3-1101',
    'S-1-5-21-1-2-3-1102',
  ] as const
  const nonTerminal = parseOwnedSetupMarkerContext(smokeOwnedSetupMarkerFixture({
    phase: 'ready',
    ownerSid,
    principalSids,
  }), ownerSid)
  expect(() => finalSetupMarkerContext(nonTerminal))
    .toThrow('runtime_command_windows_sandbox_smoke_setup_marker_wfp_invalid')

  const terminal = parseOwnedSetupMarkerContext(smokeOwnedSetupMarkerFixture({
    phase: 'ready',
    ownerSid,
    principalSids,
    wfp: { status: 'active', detail: ACTIVE_WFP_DETAIL },
  }), ownerSid)
  expect(finalSetupMarkerContext(terminal).wfp.status).toBe('active')

  const committedManaged = parseOwnedSetupMarkerContext(smokeOwnedSetupMarkerFixture({
    phase: 'ready',
    ownerSid,
    principalSids,
    firewall: { proxyPorts: [7_890], allowLocalBinding: false },
    wfp: { status: 'active', detail: ACTIVE_WFP_DETAIL },
  }), ownerSid)
  expect(() => assertSmokeSetupMarkerPreflight(
    committedManaged,
    { proxyPorts: [7_890], allowLocalBinding: false },
  )).not.toThrow()
  expect(() => assertSmokeSetupMarkerPreflight(
    committedManaged,
    { proxyPorts: [], allowLocalBinding: false },
  )).toThrow('runtime_command_windows_sandbox_smoke_existing_unexpected_firewall_context')
})
