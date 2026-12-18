// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./session-security-instance', async () => (
  await import('./test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

import type { HbsBuiltInPermissionProfileId } from '@shared/permissions/permissionProfiles'
import {
  DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
  compileHbsPermissionProfileCatalog,
} from '../../sandbox/command-sandbox-profile-catalog'
import { entry, pathEntry, type HbsPermissionProfile } from '../../sandbox/permission-profile'
import {
  consumeHbsAuthorizedCommandPlan,
  isIssuedHbsAuthorizedCommandPlan,
  issueHbsBaselineAuthorizedCommandPlan,
  issueHbsEscalatedAuthorizedCommandPlan,
  issueHbsExecPolicyAuthorizedCommandPlan,
} from './authorized-command-plan'
import {
  consumeHbsBaselineToolExecutionGrant,
  createHbsToolInvocationDigest,
  isIssuedHbsBaselineToolExecutionGrant,
  issueHbsBaselineToolExecutionGrant,
} from './baseline-tool-execution-grant'
import {
  isIssuedHbsCommandApprovalEvidence,
  issueHbsCommandUserApprovalEvidence,
} from './command-approval-evidence'
import {
  consumeHbsCommandApprovalGrant,
  isIssuedHbsCommandApprovalGrant,
  issueHbsCommandApprovalGrant,
  issueHbsNativeCommandApprovalConfirmation,
} from './command-approval-grant'
import { hbsProfileHasDeniedReadRestrictions } from './denied-read-escalation'
import {
  evaluateHbsExecPolicy,
  installHbsExecPolicyPersistence,
  rememberHbsExecPolicyAllowPrefix,
} from './exec-policy'
import { resolveMainHbsWorkspaceBinding } from './main-workspace-binding'
import { createHbsTurnPermissionState } from './test-support/create-turn-permission-state'
import type { HbsTurnPermissionState } from './turn-permission-state'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')
const CAPABILITY_ID = 'builtin:profile-tools:run_command'
const CALL_ID = 'provider-turn-1/call-1'
const CONFIRMED_AT = new Date('2026-08-11T02:00:00.000Z')
const EXPIRES_AT = new Date('2026-08-11T02:05:00.000Z')
const CONFIRMED_AT_UPTIME_MS = 10_000
const EXPIRES_AT_UPTIME_MS = 310_000

const BASELINE_ARGS = Object.freeze({
  command: 'Write-Output baseline-plan',
  timeout: 1_000,
  description: '  Baseline   command  ',
  sandbox_permissions: 'use_default',
})
const ESCALATION_ARGS = Object.freeze({
  command: 'Write-Output escalation-plan',
  timeout: 2_000,
  sandbox_permissions: 'require_escalated',
  justification: 'The exact command requires one unsandboxed execution.',
})

function createGrantFixtureHarness(prefix: string) {
  const createdRoots: string[] = []

  function temporaryRoot(label: string): string {
    fs.mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const root = fs.mkdtempSync(path.join(ARTIFACT_ROOT, `${prefix}-${label}-`))
    createdRoots.push(root)
    return root
  }

  function permissionState(input: Readonly<{
    profileId?: HbsBuiltInPermissionProfileId
    sessionId?: string
    turnId?: string
    revision?: number
    root?: string
    environmentSelection?: unknown
  }> = {}): Readonly<HbsTurnPermissionState> {
    const sessionId = input.sessionId ?? `session-${prefix}`
    const turnId = input.turnId ?? `turn-${prefix}`
    const root = input.root ?? temporaryRoot('workspace')
    const binding = resolveMainHbsWorkspaceBinding({
      sessionId,
      selectors: [root],
      registeredWorkspaces: [{ id: `workspace-${sessionId}`, path: root, sessionId }],
      platform: 'win32',
    })
    if (binding.status !== 'ready') throw new Error(binding.reasonCode)
    const state = createHbsTurnPermissionState({
      sessionId,
      turnId,
      workspaceBinding: binding.binding,
      selection: {
        schemaVersion: 1,
        sessionId,
        profileId: input.profileId ?? ':read-only',
        revision: input.revision ?? 1,
        source: 'session-metadata',
      },
      platform: 'win32',
      sourceEnvironment: {},
      ...(input.environmentSelection ? { environmentSelection: input.environmentSelection } : {}),
    })
    if (state.status !== 'ready') throw new Error(state.reasonCode)
    return state.state
  }

  function confirmation(
    state: Readonly<HbsTurnPermissionState>,
    input: Readonly<{
      args?: unknown
      canonicalWorkdir?: string
      requestId?: string
      confirmedAt?: Date
      confirmedAtUptimeMs?: number
      expiresAt?: Date
      expiresAtUptimeMs?: number
    }> = {},
  ) {
    const issued = issueHbsNativeCommandApprovalConfirmation({
      requestId: input.requestId ?? 'approval-request-1',
      permissionState: state,
      providerToolCallIdentity: CALL_ID,
      capabilityId: CAPABILITY_ID,
      args: input.args ?? ESCALATION_ARGS,
      canonicalWorkdir: input.canonicalWorkdir ?? state.workspaceRoot,
      confirmedAt: input.confirmedAt ?? CONFIRMED_AT,
      confirmedAtUptimeMs: input.confirmedAtUptimeMs ?? CONFIRMED_AT_UPTIME_MS,
      expiresAt: input.expiresAt ?? EXPIRES_AT,
      expiresAtUptimeMs: input.expiresAtUptimeMs ?? EXPIRES_AT_UPTIME_MS,
    })
    if (!issued) throw new Error('Expected native approval confirmation issuance')
    return issued
  }

  function approvalGrant(
    state: Readonly<HbsTurnPermissionState>,
    input: Readonly<{
      args?: unknown
      canonicalWorkdir?: string
      now?: Date
      uptimeNowMs?: number
      expiresAt?: Date
    }> = {},
  ) {
    const args = input.args ?? ESCALATION_ARGS
    const canonicalWorkdir = input.canonicalWorkdir ?? state.workspaceRoot
    const issued = issueHbsCommandApprovalGrant({
      confirmation: confirmation(state, { args, canonicalWorkdir, expiresAt: input.expiresAt }),
      permissionState: state,
      requestId: 'approval-request-1',
      providerToolCallIdentity: CALL_ID,
      capabilityId: CAPABILITY_ID,
      args,
      canonicalWorkdir,
      now: input.now ?? new Date('2026-08-11T02:01:00.000Z'),
      uptimeNowMs: input.uptimeNowMs ?? 70_000,
    })
    if (!issued) throw new Error('Expected approval Grant issuance')
    return issued
  }

  async function cleanup() {
    for (const root of createdRoots.splice(0).reverse()) {
      const target = path.resolve(root)
      if (path.dirname(target) !== ARTIFACT_ROOT) throw new Error('Unexpected grant fixture cleanup target')
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  }

  return { createdRoots, temporaryRoot, permissionState, confirmation, approvalGrant, cleanup }
}

describe('Codex command approval evidence and denied-read escalation rules', () => {
  it('treats a persisted JSON copy of command approval evidence as observation rather than live authority', () => {
    const issued = issueHbsCommandUserApprovalEvidence({ requestId: 'approval-request-history-observation' })
    const persistedCopy = JSON.parse(JSON.stringify(issued)) as unknown
    expect(isIssuedHbsCommandApprovalEvidence(issued)).toBe(true)
    expect(persistedCopy).toEqual(issued)
    expect(isIssuedHbsCommandApprovalEvidence(persistedCopy)).toBe(false)
  })

  it('matches platform handling for special slash_tmp deny-read and skips unrestricted or disabled profiles', () => {
    const slashTmp: Readonly<HbsPermissionProfile> = Object.freeze({
      type: 'managed',
      file_system: Object.freeze({
        type: 'restricted',
        entries: Object.freeze([Object.freeze({
          path: Object.freeze({ type: 'special' as const, value: Object.freeze({ kind: 'slash_tmp' as const }) }),
          access: 'deny' as const,
        })]),
      }),
      network: 'restricted',
    })
    expect(hbsProfileHasDeniedReadRestrictions(slashTmp, 'win32')).toBe(false)
    expect(hbsProfileHasDeniedReadRestrictions(slashTmp, 'linux')).toBe(true)
    expect(hbsProfileHasDeniedReadRestrictions({ type: 'disabled' }, 'win32')).toBe(false)
    expect(hbsProfileHasDeniedReadRestrictions(Object.freeze({
      type: 'managed',
      file_system: Object.freeze({ type: 'unrestricted' }),
      network: 'restricted',
    }), 'win32')).toBe(false)
  })
})

describe.skipIf(process.platform !== 'win32')('Codex baseline tool execution Grant', () => {
  const harness = createGrantFixtureHarness('baseline-grant')
  const COMMAND_ARGS = Object.freeze({ command: 'Write-Output baseline-grant', cwd: '.', timeoutMs: 1_000 })

  afterEach(async () => {
    await harness.cleanup()
  })

  it('binds exactly to turn, call, capability, canonical args, and state digest, and is one-shot', () => {
    const state = harness.permissionState({ sessionId: 'session-1', turnId: 'turn-1' })
    const grant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity: 'provider-message-1/tool-call-1',
      capabilityId: 'run_command',
      args: COMMAND_ARGS,
      now: new Date('2026-08-10T10:00:00.000Z'),
    })

    expect(grant).toMatchObject({
      schemaVersion: 1,
      kind: 'baseline_profile',
      sessionId: 'session-1',
      turnId: 'turn-1',
      principalId: 'root-agent:main',
      providerToolCallIdentity: 'provider-message-1/tool-call-1',
      capabilityId: 'run_command',
      invocationDigest: createHbsToolInvocationDigest('run_command', COMMAND_ARGS),
      permissionStateDigest: state.stateDigest,
      environmentId: state.environmentId,
      environmentProfileDigest: state.environmentProfileDigest,
      issuedAt: '2026-08-10T10:00:00.000Z',
    })
    expect(grant && Object.isFrozen(grant)).toBe(true)
    expect(isIssuedHbsBaselineToolExecutionGrant(grant)).toBe(true)

    const baseConsume = { grant, permissionState: state, providerToolCallIdentity: 'provider-message-1/tool-call-1', capabilityId: 'run_command', args: COMMAND_ARGS }
    for (const mismatch of [
      { providerToolCallIdentity: 'provider-message-1/tool-call-other' },
      { capabilityId: 'read_file' },
      { args: { ...COMMAND_ARGS, command: 'Write-Output changed' } },
      { permissionState: harness.permissionState({ sessionId: 'session-1', turnId: 'turn-2' }) },
      { permissionState: harness.permissionState({ sessionId: 'session-2', turnId: 'turn-1' }) },
    ]) {
      expect(consumeHbsBaselineToolExecutionGrant({ ...baseConsume, ...mismatch })).toBe(false)
    }

    expect(consumeHbsBaselineToolExecutionGrant({
      ...baseConsume,
      args: { timeoutMs: 1_000, cwd: '.', command: 'Write-Output baseline-grant' },
    })).toBe(true)
    expect(consumeHbsBaselineToolExecutionGrant(baseConsume)).toBe(false)
  })

  it('snapshots mutable args at issuance and rejects forged Grants and forged permission states', () => {
    const state = harness.permissionState()
    const mutableArgs = { command: 'Write-Output original' }
    const grant = issueHbsBaselineToolExecutionGrant({
      permissionState: state, providerToolCallIdentity: 'call-mutable', capabilityId: 'run_command', args: mutableArgs,
    })
    mutableArgs.command = 'Write-Output mutated'
    expect(consumeHbsBaselineToolExecutionGrant({ grant, permissionState: state, providerToolCallIdentity: 'call-mutable', capabilityId: 'run_command', args: mutableArgs })).toBe(false)
    expect(consumeHbsBaselineToolExecutionGrant({ grant, permissionState: state, providerToolCallIdentity: 'call-mutable', capabilityId: 'run_command', args: { command: 'Write-Output original' } })).toBe(true)

    const liveGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state, providerToolCallIdentity: 'call-1', capabilityId: 'run_command', args: COMMAND_ARGS,
    })
    const forgedGrant = liveGrant ? { ...liveGrant } : null
    const wrongPrincipalGrant = liveGrant ? { ...liveGrant, principalId: 'subagent:forged' } : null
    const forgedState = { ...state } as unknown as Readonly<HbsTurnPermissionState>
    const wrongPrincipalState = { ...state, principalId: 'subagent:forged' } as unknown as Readonly<HbsTurnPermissionState>

    expect(isIssuedHbsBaselineToolExecutionGrant(forgedGrant)).toBe(false)
    expect(isIssuedHbsBaselineToolExecutionGrant(wrongPrincipalGrant)).toBe(false)
    expect(issueHbsBaselineToolExecutionGrant({ permissionState: forgedState, providerToolCallIdentity: 'c2', capabilityId: 'run_command', args: COMMAND_ARGS })).toBeNull()
    expect(issueHbsBaselineToolExecutionGrant({ permissionState: wrongPrincipalState, providerToolCallIdentity: 'c3', capabilityId: 'run_command', args: COMMAND_ARGS })).toBeNull()
    for (const invalid of [
      { grant: forgedGrant },
      { grant: wrongPrincipalGrant },
      { permissionState: forgedState },
      { permissionState: wrongPrincipalState },
    ]) {
      expect(consumeHbsBaselineToolExecutionGrant({
        grant: liveGrant, permissionState: state, providerToolCallIdentity: 'call-1', capabilityId: 'run_command', args: COMMAND_ARGS, ...invalid,
      })).toBe(false)
    }
    expect(consumeHbsBaselineToolExecutionGrant({
      grant: liveGrant, permissionState: state, providerToolCallIdentity: 'call-1', capabilityId: 'run_command', args: COMMAND_ARGS,
    })).toBe(true)
  })

  it('rejects non-canonical args, handles deep/large/opaque identities, and caches only deeply frozen plain digests', () => {
    const state = harness.permissionState()
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const sparse: unknown[] = []
    sparse[1] = 'missing-index-zero'
    for (const args of [undefined, { command: undefined }, { command: Number.NaN }, new Date('2026-08-10T10:00:00.000Z'), cyclic, sparse]) {
      expect(issueHbsBaselineToolExecutionGrant({ permissionState: state, providerToolCallIdentity: 'call-bad', capabilityId: 'run_command', args })).toBeNull()
    }
    const grant = issueHbsBaselineToolExecutionGrant({ permissionState: state, providerToolCallIdentity: 'call-ok', capabilityId: 'run_command', args: COMMAND_ARGS })
    expect(consumeHbsBaselineToolExecutionGrant({ grant, permissionState: state, providerToolCallIdentity: 'call-ok', capabilityId: 'run_command', args: cyclic })).toBe(false)
    expect(consumeHbsBaselineToolExecutionGrant({ grant, permissionState: state, providerToolCallIdentity: 'call-ok', capabilityId: 'run_command', args: COMMAND_ARGS })).toBe(true)

    let deep: Record<string, unknown> = { value: 'leaf' }
    for (let depth = 0; depth < 128; depth += 1) deep = { child: deep }
    const large = { deep, nodes: Array.from({ length: 12_000 }, (_, index) => ({ index })), text: 'x'.repeat(1024 * 1024 + 1) }
    const digest = createHbsToolInvocationDigest('run_command', large)
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/u)
    expect(createHbsToolInvocationDigest('run_command', { text: large.text, nodes: large.nodes, deep: large.deep })).toBe(digest)

    for (const providerToolCallIdentity of ['', '   ', 'call\0\r\n', `call-${'c'.repeat(2_048)}`]) {
      const capabilityId = providerToolCallIdentity.length > 100 ? `capability-${'p'.repeat(2_048)}` : 'run_command'
      const opaque = issueHbsBaselineToolExecutionGrant({ permissionState: state, providerToolCallIdentity, capabilityId, args: COMMAND_ARGS })
      expect(opaque).toMatchObject({ providerToolCallIdentity, capabilityId })
      expect(consumeHbsBaselineToolExecutionGrant({ grant: opaque, permissionState: state, providerToolCallIdentity, capabilityId, args: COMMAND_ARGS })).toBe(true)
    }
    expect(issueHbsBaselineToolExecutionGrant({ permissionState: state, providerToolCallIdentity: 'call-1', capabilityId: 'run\0command', args: COMMAND_ARGS })).toBeNull()

    const deeplyFrozen = Object.freeze({ path: 'src/index.ts', edits: Object.freeze([Object.freeze({ old_string: 'a', new_string: 'b' })]) })
    expect(createHbsToolInvocationDigest('file_edit', deeplyFrozen)).toBe(createHbsToolInvocationDigest('file_edit', deeplyFrozen))
    expect(createHbsToolInvocationDigest('file_write', deeplyFrozen)).not.toBe(createHbsToolInvocationDigest('file_edit', deeplyFrozen))
    const nestedMutable = { old_string: 'before' }
    const shallowFrozen = Object.freeze({ edits: [nestedMutable] })
    const beforeDigest = createHbsToolInvocationDigest('file_edit', shallowFrozen)
    nestedMutable.old_string = 'after'
    expect(createHbsToolInvocationDigest('file_edit', shallowFrozen)).not.toBe(beforeDigest)
    let reads = 0
    const frozenGetter = Object.freeze(Object.defineProperty({}, 'command', { enumerable: true, get: () => `Write-Output ${++reads}` }))
    expect(createHbsToolInvocationDigest('run_command', frozenGetter)).not.toBe(createHbsToolInvocationDigest('run_command', frozenGetter))
  })
})

describe.skipIf(process.platform !== 'win32')('Codex command approval Grant', () => {
  const harness = createGrantFixtureHarness('approval-grant')

  afterEach(async () => {
    await harness.cleanup()
  })

  it('issues only from the exact native confirmation, binds every identity, and burns confirmation once', () => {
    const state = harness.permissionState()
    const nativeConfirmation = harness.confirmation(state)

    expect(Object.isFrozen(nativeConfirmation)).toBe(true)
    expect(nativeConfirmation).toMatchObject({
      schemaVersion: 1,
      kind: 'native_allow_once_confirmation',
      requestId: 'approval-request-1',
      permissionState: state,
      sessionId: state.sessionId,
      turnId: state.turnId,
      principalId: state.principalId,
      providerToolCallIdentity: CALL_ID,
      capabilityId: CAPABILITY_ID,
      canonicalWorkdir: state.workspaceRoot,
      permissionStateDigest: state.stateDigest,
      environmentId: state.environmentId,
      environmentProfileDigest: state.environmentProfileDigest,
      approvalEvidence: { source: 'user', authorizationPath: 'user', outcome: 'allow', grantScope: 'once', reasonCode: 'hbs_command_approval_user_approved' },
      confirmedAt: CONFIRMED_AT.toISOString(),
      expiresAt: EXPIRES_AT.toISOString(),
      expiresAtUptimeMs: EXPIRES_AT_UPTIME_MS,
    })
    const grantInput = {
      confirmation: nativeConfirmation,
      permissionState: state,
      requestId: 'approval-request-1',
      providerToolCallIdentity: CALL_ID,
      capabilityId: CAPABILITY_ID,
      args: ESCALATION_ARGS,
      canonicalWorkdir: state.workspaceRoot,
      now: new Date('2026-08-11T02:01:00.000Z'),
      uptimeNowMs: 70_000,
    }
    expect(issueHbsCommandApprovalGrant({ ...grantInput, confirmation: { ...nativeConfirmation } })).toBeNull()

    const grant = issueHbsCommandApprovalGrant(grantInput)
    expect(grant).toMatchObject({
      schemaVersion: 1,
      kind: 'approved_escalation_once',
      requestId: 'approval-request-1',
      permissionState: state,
      effectiveProfileId: ':danger-full-access',
      approvalEvidence: { source: 'user', authorizationPath: 'user', outcome: 'allow', grantScope: 'once' },
      issuedAt: '2026-08-11T02:01:00.000Z',
    })
    expect(grant?.permissionState).toBe(state)
    expect(grant && Object.isFrozen(grant)).toBe(true)
    expect(isIssuedHbsCommandApprovalGrant(grant)).toBe(true)
    expect(isIssuedHbsCommandApprovalGrant(grant ? { ...grant } : null)).toBe(false)
    expect(issueHbsCommandApprovalGrant(grantInput)).toBeNull()
  })

  it('carries long/opaque identities, rejects binding mismatches at issue and consume, and ignores wall-clock expiry', () => {
    const root = harness.temporaryRoot('shared-workspace')
    const state = harness.permissionState({ root })
    const otherSession = harness.permissionState({ sessionId: 'session-other' })
    const otherTurn = harness.permissionState({ turnId: 'turn-other', root })
    const sameIdentityDifferentState = harness.permissionState({ revision: 2, root })
    const wrongPrincipal = { ...state, principalId: 'subagent:forged' } as unknown as Readonly<HbsTurnPermissionState>
    const otherCwd = harness.temporaryRoot('other-cwd')

    const nativeConfirmation = harness.confirmation(state)
    const issueBase = {
      confirmation: nativeConfirmation,
      permissionState: state,
      requestId: 'approval-request-1',
      providerToolCallIdentity: CALL_ID,
      capabilityId: CAPABILITY_ID,
      args: ESCALATION_ARGS,
      canonicalWorkdir: state.workspaceRoot,
      now: new Date('2026-08-11T02:01:00.000Z'),
      uptimeNowMs: 70_000,
    }
    for (const overrides of [
      { permissionState: otherSession },
      { permissionState: otherTurn },
      { permissionState: wrongPrincipal },
      { permissionState: sameIdentityDifferentState },
      { requestId: 'approval-request-other' },
      { providerToolCallIdentity: 'provider-turn-1/call-other' },
      { capabilityId: 'builtin:profile-tools:other' },
      { args: { ...ESCALATION_ARGS, command: 'Write-Output substituted' } },
      { canonicalWorkdir: otherCwd },
    ]) {
      expect(issueHbsCommandApprovalGrant({ ...issueBase, ...overrides })).toBeNull()
    }
    const issuedAtExpiry = issueHbsCommandApprovalGrant({ ...issueBase, now: EXPIRES_AT, uptimeNowMs: EXPIRES_AT_UPTIME_MS })
    expect(issuedAtExpiry).not.toBeNull()

    const consumeBase = {
      grant: issuedAtExpiry,
      permissionState: state,
      providerToolCallIdentity: CALL_ID,
      capabilityId: CAPABILITY_ID,
      args: ESCALATION_ARGS,
      canonicalWorkdir: state.workspaceRoot,
      now: new Date('2026-08-11T02:02:00.000Z'),
      uptimeNowMs: 130_000,
    }
    expect(consumeHbsCommandApprovalGrant({ ...consumeBase, grant: issuedAtExpiry ? { ...issuedAtExpiry } : null })).toBe(false)
    for (const overrides of [
      { permissionState: otherSession },
      { permissionState: otherTurn },
      { permissionState: wrongPrincipal },
      { permissionState: sameIdentityDifferentState },
      { providerToolCallIdentity: 'provider-turn-1/call-other' },
      { capabilityId: 'builtin:profile-tools:other' },
      { args: { ...ESCALATION_ARGS, command: 'Write-Output substituted' } },
      { canonicalWorkdir: otherCwd },
    ]) {
      expect(consumeHbsCommandApprovalGrant({ ...consumeBase, ...overrides })).toBe(false)
    }
    expect(consumeHbsCommandApprovalGrant({ ...consumeBase, now: EXPIRES_AT, uptimeNowMs: EXPIRES_AT_UPTIME_MS })).toBe(true)
    expect(consumeHbsCommandApprovalGrant(consumeBase)).toBe(false)

    const longRequestId = `approval-${'r'.repeat(2_048)}`
    const longCallId = ` call-${'c'.repeat(2_048)}\r\n\0 `
    const longCapabilityId = `capability-${'p'.repeat(2_048)}`
    const longConfirm = issueHbsNativeCommandApprovalConfirmation({
      requestId: longRequestId, permissionState: state, providerToolCallIdentity: longCallId, capabilityId: longCapabilityId,
      args: ESCALATION_ARGS, canonicalWorkdir: state.workspaceRoot, confirmedAt: CONFIRMED_AT,
      confirmedAtUptimeMs: CONFIRMED_AT_UPTIME_MS, expiresAt: EXPIRES_AT, expiresAtUptimeMs: EXPIRES_AT_UPTIME_MS,
    })
    const longGrant = issueHbsCommandApprovalGrant({
      confirmation: longConfirm, permissionState: state, requestId: longRequestId, providerToolCallIdentity: longCallId,
      capabilityId: longCapabilityId, args: ESCALATION_ARGS, canonicalWorkdir: state.workspaceRoot,
      now: new Date('2026-08-11T02:01:00.000Z'), uptimeNowMs: 70_000,
    })
    expect(consumeHbsCommandApprovalGrant({
      grant: longGrant, permissionState: state, providerToolCallIdentity: longCallId, capabilityId: longCapabilityId,
      args: ESCALATION_ARGS, canonicalWorkdir: state.workspaceRoot, now: new Date('2026-08-11T02:02:00.000Z'), uptimeNowMs: 130_000,
    })).toBe(true)
  })

  it('rejects cloned state and relative cwd while keeping time metadata non-authoritative and cwd path stable across replacement', () => {
    const state = harness.permissionState()
    const baseConfirm = {
      permissionState: state, providerToolCallIdentity: CALL_ID, capabilityId: CAPABILITY_ID,
      args: ESCALATION_ARGS, canonicalWorkdir: state.workspaceRoot, confirmedAt: CONFIRMED_AT,
      confirmedAtUptimeMs: CONFIRMED_AT_UPTIME_MS, expiresAt: EXPIRES_AT, expiresAtUptimeMs: EXPIRES_AT_UPTIME_MS,
    }
    expect(issueHbsNativeCommandApprovalConfirmation({ ...baseConfirm, requestId: 'non-auth-wall', expiresAt: CONFIRMED_AT })).not.toBeNull()
    expect(issueHbsNativeCommandApprovalConfirmation({ ...baseConfirm, requestId: 'non-auth-uptime', confirmedAtUptimeMs: EXPIRES_AT_UPTIME_MS })).not.toBeNull()
    expect(issueHbsNativeCommandApprovalConfirmation({ ...baseConfirm, requestId: 'cloned-state', permissionState: { ...state } })).toBeNull()
    expect(issueHbsNativeCommandApprovalConfirmation({ ...baseConfirm, requestId: 'relative-cwd', canonicalWorkdir: 'relative-workdir' })).toBeNull()

    const approvedCwd = harness.temporaryRoot('replacement-cwd')
    const nativeConfirmation = harness.confirmation(state, { canonicalWorkdir: approvedCwd })
    const displacedCwd = `${approvedCwd}-displaced`
    fs.renameSync(approvedCwd, displacedCwd)
    harness.createdRoots.push(displacedCwd)
    fs.mkdirSync(approvedCwd)

    expect(issueHbsCommandApprovalGrant({
      confirmation: nativeConfirmation, permissionState: state, requestId: 'approval-request-1',
      providerToolCallIdentity: CALL_ID, capabilityId: CAPABILITY_ID, args: ESCALATION_ARGS,
      canonicalWorkdir: approvedCwd, now: new Date('2026-08-11T02:01:00.000Z'), uptimeNowMs: 70_000,
    })).not.toBeNull()
  })
})

describe.skipIf(process.platform !== 'win32')('Codex authorized command plan', () => {
  const harness = createGrantFixtureHarness('authorized-plan')

  function deniedReadPermissionState(kind: 'exact' | 'glob') {
    const root = harness.temporaryRoot(`denied-${kind}`)
    const canonicalRoot = fs.realpathSync.native(root)
    const deniedPath = path.join(root, kind === 'exact' ? 'private' : 'nested', 'secret.env')
    fs.mkdirSync(path.dirname(deniedPath), { recursive: true })
    fs.writeFileSync(deniedPath, 'secret=true', 'utf8')
    const compilation = compileHbsPermissionProfileCatalog({
      catalog: DEFAULT_HBS_PERMISSION_PROFILE_CATALOG,
      policyCwd: canonicalRoot,
      selectedProfileId: ':read-only',
    })
    if (compilation.status !== 'compiled' || compilation.permissionProfile.type !== 'managed'
      || compilation.permissionProfile.file_system.type !== 'restricted') {
      throw new Error('Expected managed read-only profile')
    }
    const denyEntry = kind === 'exact'
      ? pathEntry(path.dirname(deniedPath), 'deny')
      : entry(Object.freeze({ type: 'glob_pattern' as const, pattern: path.win32.join(canonicalRoot, '**', '*.env') }), 'deny')
    const permissionProfile = Object.freeze({
      ...compilation.permissionProfile,
      file_system: Object.freeze({
        ...compilation.permissionProfile.file_system,
        entries: Object.freeze([...compilation.permissionProfile.file_system.entries, denyEntry]),
      }),
    })
    return harness.permissionState({
      root,
      turnId: `turn-denied-${kind}`,
      environmentSelection: Object.freeze({
        environmentId: 'local',
        cwd: canonicalRoot,
        workspaceRoots: Object.freeze([canonicalRoot]),
        config: Object.freeze({
          state: 'ready' as const,
          allowLoginShell: true,
          permissionProfile,
          activePermissionProfile: Object.freeze({ id: ':read-only' as const }),
        }),
      }),
    })
  }

  afterEach(async () => {
    vi.useRealTimers()
    await harness.cleanup()
  })

  it('issues exact baseline plans, strips request-only fields, rejects clones/invalid inputs, and treats danger escalation as baseline', () => {
    const state = harness.permissionState()
    const plan = issueHbsBaselineAuthorizedCommandPlan({
      permissionState: state, providerToolCallIdentity: CALL_ID, capabilityId: CAPABILITY_ID,
      args: BASELINE_ARGS, canonicalWorkdir: state.workspaceRoot, workdirInsideWorkspace: true,
      now: new Date('2026-08-11T03:00:00.000Z'),
    })
    expect(plan).toMatchObject({
      schemaVersion: 1,
      kind: 'baseline',
      permissionState: state,
      command: { command: 'Write-Output baseline-plan', workdir: state.workspaceRoot, timeout: 1_000, description: 'Baseline command' },
      canonicalWorkdir: state.workspaceRoot,
      workdirInsideWorkspace: true,
      effectiveProfileId: ':read-only',
      effectiveSandboxMode: 'read-only',
      issuedAt: '2026-08-11T03:00:00.000Z',
    })
    expect(plan).not.toHaveProperty('approvalRequestId')
    expect(plan).not.toHaveProperty('approvalEvidence')
    expect(plan?.command).not.toHaveProperty('sandbox_permissions')
    expect(plan?.command).not.toHaveProperty('justification')
    expect(plan && Object.isFrozen(plan) && Object.isFrozen(plan.command)).toBe(true)
    expect(plan?.authorizationDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(isIssuedHbsAuthorizedCommandPlan(plan)).toBe(true)
    expect(isIssuedHbsAuthorizedCommandPlan(plan ? { ...plan } : null)).toBe(false)
    expect(consumeHbsAuthorizedCommandPlan(plan ? { ...plan } : null)).toBe(false)
    expect(consumeHbsAuthorizedCommandPlan(plan)).toBe(true)
    expect(consumeHbsAuthorizedCommandPlan(plan)).toBe(false)

    const baseInput = {
      permissionState: state, providerToolCallIdentity: CALL_ID, capabilityId: CAPABILITY_ID,
      args: BASELINE_ARGS, canonicalWorkdir: state.workspaceRoot, workdirInsideWorkspace: true,
    }
    for (const overrides of [
      { permissionState: { ...state } },
      { providerToolCallIdentity: null },
      { capabilityId: ' \0 ' },
      { args: ESCALATION_ARGS },
      { canonicalWorkdir: 'relative-workdir' },
    ]) {
      expect(issueHbsBaselineAuthorizedCommandPlan({ ...baseInput, ...overrides })).toBeNull()
    }

    const dangerState = harness.permissionState({ profileId: ':danger-full-access' })
    const externalRoot = harness.temporaryRoot('danger-external')
    const dangerPlan = issueHbsBaselineAuthorizedCommandPlan({
      permissionState: dangerState, providerToolCallIdentity: CALL_ID, capabilityId: CAPABILITY_ID,
      args: ESCALATION_ARGS, canonicalWorkdir: externalRoot, workdirInsideWorkspace: false,
    })
    expect(dangerPlan).toMatchObject({
      kind: 'baseline',
      principalId: 'root-agent:main',
      command: { command: 'Write-Output escalation-plan', workdir: externalRoot, timeout: 2_000 },
      effectiveProfileId: ':danger-full-access',
      effectiveSandboxMode: 'danger-full-access',
      effectivePermissionProfile: { type: 'disabled' },
    })
    expect(dangerPlan?.command).not.toHaveProperty('sandbox_permissions')
    expect(dangerPlan).not.toHaveProperty('approvalEvidence')
  })

  it('upgrades one exact managed command using an approval Grant, rejects mismatches/replay, and consumes after queue delay', () => {
    const root = harness.temporaryRoot('escalation-shared')
    const state = harness.permissionState({ root })
    const otherSession = harness.permissionState({ sessionId: 'session-plan-other' })
    const otherTurn = harness.permissionState({ turnId: 'turn-plan-other', root })
    const sameIdentityDifferentState = harness.permissionState({ revision: 2, root })
    const wrongPrincipal = { ...state, principalId: 'subagent:forged' } as unknown as typeof state
    const otherCwd = harness.temporaryRoot('escalation-other-cwd')
    const grant = harness.approvalGrant(state)
    const baseInput = {
      permissionState: state, approvalGrant: grant, providerToolCallIdentity: CALL_ID, capabilityId: CAPABILITY_ID,
      args: ESCALATION_ARGS, canonicalWorkdir: state.workspaceRoot, workdirInsideWorkspace: true,
      now: new Date('2026-08-11T03:02:00.000Z'), uptimeNowMs: 130_000,
    }

    for (const overrides of [
      { permissionState: otherSession },
      { permissionState: otherTurn },
      { permissionState: wrongPrincipal },
      { permissionState: sameIdentityDifferentState },
      { approvalGrant: { ...grant } },
      { providerToolCallIdentity: 'provider-turn-1/call-other' },
      { capabilityId: 'builtin:profile-tools:other' },
      { args: { ...ESCALATION_ARGS, command: 'Write-Output substituted' } },
      { canonicalWorkdir: otherCwd },
    ]) {
      expect(issueHbsEscalatedAuthorizedCommandPlan({ ...baseInput, ...overrides })).toBeNull()
    }

    const plan = issueHbsEscalatedAuthorizedCommandPlan({
      ...baseInput,
      now: new Date('2026-08-11T04:00:00.000Z'),
      uptimeNowMs: 3_610_000,
    })
    expect(plan).toMatchObject({
      kind: 'approved_escalation',
      permissionState: state,
      command: { command: 'Write-Output escalation-plan', workdir: state.workspaceRoot, timeout: 2_000 },
      effectiveProfileId: ':danger-full-access',
      effectiveSandboxMode: 'danger-full-access',
      effectivePermissionProfile: { type: 'disabled' },
      approvalRequestId: 'approval-request-1',
      approvalEvidence: { source: 'user', authorizationPath: 'user', outcome: 'allow', grantScope: 'once' },
    })
    expect(plan).not.toHaveProperty('authorizationExpiresAt')
    expect(plan?.command).not.toHaveProperty('sandbox_permissions')
    expect(issueHbsEscalatedAuthorizedCommandPlan(baseInput)).toBeNull()
    expect(consumeHbsAuthorizedCommandPlan(plan, { now: new Date('2026-08-11T04:00:00.000Z'), uptimeNowMs: 3_610_000 })).toBe(true)
    expect(consumeHbsAuthorizedCommandPlan(plan)).toBe(false)
  })

  it.each(['exact', 'glob'] as const)(
    'keeps approved escalations and explicit exec-policy Allows sandboxed when %s deny-read is active',
    async (kind) => {
      const state = deniedReadPermissionState(kind)
      const grant = harness.approvalGrant(state)
      const escalatedPlan = issueHbsEscalatedAuthorizedCommandPlan({
        permissionState: state, approvalGrant: grant, providerToolCallIdentity: CALL_ID, capabilityId: CAPABILITY_ID,
        args: ESCALATION_ARGS, canonicalWorkdir: state.environment.cwd, workdirInsideWorkspace: true,
        now: new Date('2026-08-11T03:02:00.000Z'), uptimeNowMs: 130_000,
      })
      expect(escalatedPlan).toMatchObject({
        kind: 'approved_escalation',
        effectiveProfileId: ':read-only',
        effectiveSandboxMode: 'read-only',
        effectivePermissionProfile: { type: 'managed' },
      })
      expect(escalatedPlan?.effectivePermissionProfile).toBe(state.permissionProfile)
      expect(consumeHbsAuthorizedCommandPlan(escalatedPlan, { now: new Date('2026-08-11T03:02:00.000Z'), uptimeNowMs: 130_000 })).toBe(true)

      let prefixes: readonly (readonly string[])[] = []
      installHbsExecPolicyPersistence({ load: () => prefixes, save: (value) => { prefixes = value } })
      expect(rememberHbsExecPolicyAllowPrefix(['Set-Content'])).toBe(true)
      const args = Object.freeze({ command: 'Set-Content result.txt ok' })
      const evaluation = await evaluateHbsExecPolicy({
        command: args.command, approvalPolicy: state.approvalPolicy, sandboxPermissions: 'use_default', sandboxMode: state.sandboxMode,
      })
      expect(evaluation.bypassSandbox).toBe(true)
      const policyPlan = issueHbsExecPolicyAuthorizedCommandPlan({
        permissionState: state, evaluation, providerToolCallIdentity: CALL_ID, capabilityId: CAPABILITY_ID,
        args, canonicalWorkdir: state.environment.cwd, workdirInsideWorkspace: true,
      })
      expect(policyPlan).toMatchObject({
        kind: 'exec_policy',
        effectiveProfileId: ':read-only',
        effectiveSandboxMode: 'read-only',
        effectivePermissionProfile: { type: 'managed' },
      })
      expect(policyPlan?.effectivePermissionProfile).toBe(state.permissionProfile)
    },
  )

  it('invalidates the authorized plan after the Turn workspace object changes', () => {
    const root = harness.temporaryRoot('identity-drift')
    const state = harness.permissionState({ root })
    const plan = issueHbsBaselineAuthorizedCommandPlan({
      permissionState: state, providerToolCallIdentity: CALL_ID, capabilityId: CAPABILITY_ID,
      args: BASELINE_ARGS, canonicalWorkdir: state.workspaceRoot, workdirInsideWorkspace: true,
    })
    if (!plan) throw new Error('Expected baseline plan')
    const displacedRoot = `${root}-displaced`
    fs.renameSync(root, displacedRoot)
    harness.createdRoots.push(displacedRoot)

    expect(consumeHbsAuthorizedCommandPlan(plan)).toBe(false)
  })
})
