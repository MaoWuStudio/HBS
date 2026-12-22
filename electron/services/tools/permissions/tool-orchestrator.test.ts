// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./session-security-instance', async () => (
  await import('./test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

import type { HbsBuiltInPermissionProfileId } from '@shared/permissions/permissionProfiles'
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS, type PermissionApprovalSettings } from '@shared/permissions/permissionApprovalSettings'
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { readRuntimeCommandSystemUptimeMs } from '../runtime-command/runtime-command-authorization-deadline'
import {
  issueHbsBaselineToolExecutionGrant,
} from './baseline-tool-execution-grant'
import { isIssuedHbsAuthorizedCommandPlan } from './authorized-command-plan'
import {
  issueHbsCommandApprovalGrant,
  issueHbsNativeCommandApprovalConfirmation,
} from './command-approval-grant'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import {
  dangerousCommandMatch,
  dangerousPowerShellWordsMatch,
} from './dangerous-command'
import {
  evaluateHbsExecPolicy,
  installHbsExecPolicyPersistence,
  issueHbsExecPolicyApprovalReceipt,
  rememberHbsExecPolicyAllowPrefix,
} from './exec-policy'
import {
  normalizeHbsExecPolicyHostExecutables,
  resolveHbsExecPolicyHostExecutableCommand,
  type HbsExecPolicyHostExecutables,
} from './exec-policy-host-executables'
import { bindMainHbsRunCommandCapability } from './run-command-capability'
import {
  HBS_RUN_COMMAND_CAPABILITY_ID,
  orchestrateHbsToolExecution,
} from './tool-orchestrator'
import { resolveMainHbsWorkspaceBinding } from './main-workspace-binding'
import { createHbsTurnPermissionState } from './test-support/create-turn-permission-state'

const commandExecutor = vi.hoisted(() => vi.fn())

vi.mock('../runtime-command/provider-neutral-command-executor', () => ({
  executeProviderNeutralCommand: commandExecutor,
}))

const SESSION_ID = 'session-codex-orchestrator'
const WORKSPACE_ROOT = process.cwd()
const COMMAND_ARGS = Object.freeze({ command: 'Write-Output exact-boundary' })
const PROVIDER_CALL_IDENTITY = JSON.stringify([
  'hbs-provider-turn-v1:openai-compatible:1:session-codex-orchestrator',
  'call-1',
])
const createdRoots: string[] = []
let execPolicyPrefixes: readonly (readonly string[])[] = []

function temporaryRoot(label: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `hbs-orchestrator-${label}-`))
  createdRoots.push(root)
  return root
}

function mainWorkspaceBinding() {
  const workspaceBinding = resolveMainHbsWorkspaceBinding({
    sessionId: SESSION_ID,
    selectors: [WORKSPACE_ROOT],
    platform: 'win32',
    registeredWorkspaces: [{
      id: 'workspace-codex-orchestrator',
      path: WORKSPACE_ROOT,
      sessionId: SESSION_ID,
    }],
  })
  if (workspaceBinding.status !== 'ready') {
    throw new Error(workspaceBinding.reasonCode)
  }
  return workspaceBinding.binding
}

function permissionState(
  turnId = 'turn-1',
  profileId: HbsBuiltInPermissionProfileId = ':read-only',
  environmentSelection?: unknown,
  approvalPolicy?: 'untrusted' | 'on-request' | 'never',
  approvalSettings?: PermissionApprovalSettings,
) {
  const resolution = createHbsTurnPermissionState({
    sessionId: SESSION_ID,
    turnId,
    workspaceBinding: mainWorkspaceBinding(),
    selection: {
      schemaVersion: 1,
      sessionId: SESSION_ID,
      profileId,
      ...(approvalPolicy ? { approvalPolicy } : {}),
      revision: 1,
      source: 'session-metadata',
    },
    ...(environmentSelection ? { environmentSelection } : {}),
    platform: 'win32',
    sourceEnvironment: {},
    ...(approvalSettings ? { approvalSettings } : {}),
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.state
}

function approvingRequester() {
  return vi.fn(async (input: Parameters<NonNullable<
    Parameters<typeof orchestrateHbsToolExecution>[0]['requestCommandApproval']
  >>[0]) => {
    const confirmedAt = new Date()
    const confirmedAtUptimeMs = readRuntimeCommandSystemUptimeMs()
    const expiresAt = new Date(confirmedAt.getTime() + 5 * 60_000)
    const expiresAtUptimeMs = confirmedAtUptimeMs + 5 * 60_000
    const confirmation = issueHbsNativeCommandApprovalConfirmation({
      requestId: 'orchestrator-approval-1',
      permissionState: input.permissionState,
      providerToolCallIdentity: input.providerToolCallIdentity,
      capabilityId: input.capabilityId,
      args: input.args,
      canonicalWorkdir: input.canonicalWorkdir,
      confirmedAt,
      confirmedAtUptimeMs,
      expiresAt,
      expiresAtUptimeMs,
    })
    if (!confirmation) throw new Error('Expected native confirmation')
    const approvalGrant = issueHbsCommandApprovalGrant({
      confirmation,
      permissionState: input.permissionState,
      requestId: 'orchestrator-approval-1',
      providerToolCallIdentity: input.providerToolCallIdentity,
      capabilityId: input.capabilityId,
      args: input.args,
      canonicalWorkdir: input.canonicalWorkdir,
      now: confirmedAt,
      uptimeNowMs: confirmedAtUptimeMs,
    })
    if (!approvalGrant) throw new Error('Expected approval Grant')
    return Object.freeze({ status: 'approved' as const, grant: approvalGrant })
  })
}

function canonicalRunCommandCapability(
  overrides: Partial<RuntimeCapabilityEntry> = {},
): RuntimeCapabilityEntry {
  return {
    id: HBS_RUN_COMMAND_CAPABILITY_ID,
    kind: 'builtin.tool',
    name: 'run_command',
    description: 'Execute one command through the Host runtime.',
    actionKind: 'command',
    sourceRef: {
      kind: 'builtin',
      id: 'profile-tools',
      name: 'Profile Tools',
      source: 'builtin',
    },
    enabled: true,
    mounted: true,
    risk: 'high',
    trust: 'builtin',
    workspaceScoped: true,
    labels: ['host-canonical'],
    audit: {
      inspectable: true,
      executable: true,
      state: 'ready',
      reason: 'ready',
      warnings: [],
    },
    ...overrides,
  }
}

function request(
  capability = canonicalRunCommandCapability(),
  overrides: Partial<RuntimeCapabilityExecutionRequest> = {},
): RuntimeCapabilityExecutionRequest {
  return {
    capability,
    args: COMMAND_ARGS,
    sessionId: SESSION_ID,
    workspacePath: WORKSPACE_ROOT,
    ...overrides,
  }
}

function executionContext(
  overrides: Partial<ToolExecutionContext> = {},
): ToolExecutionContext {
  return {
    contextId: 'context-codex-orchestrator',
    sessionId: SESSION_ID,
    actor: 'main-agent',
    workspaceRoot: WORKSPACE_ROOT,
    runPosture: 'normal-task',
    persistence: 'runtime',
    source: 'workspace-path',
    ...overrides,
  }
}

function grant(
  state: ReturnType<typeof permissionState>,
  providerToolCallIdentity = PROVIDER_CALL_IDENTITY,
  capabilityId = HBS_RUN_COMMAND_CAPABILITY_ID,
  args: unknown = COMMAND_ARGS,
) {
  const issued = issueHbsBaselineToolExecutionGrant({
    permissionState: state,
    providerToolCallIdentity,
    capabilityId,
    args,
  })
  if (!issued) throw new Error('Expected a Main-issued baseline Grant.')
  return issued
}

describe('Codex ToolOrchestrator command boundary', () => {
  it('waits for dangerous command approval under workspace permissions while allowing ordinary sandboxed commands', async () => {
    const state = permissionState('configured', ':workspace')
    const dangerousArgs = Object.freeze({
      command: 'Remove-Item build -Force',
      workdir: WORKSPACE_ROOT,
      shell: 'powershell' as const,
    })
    const denied = vi.fn(async () => ({ status: 'denied' as const, reasonCode: 'user_denied', message: 'No' }))
    const input = { request: request(undefined, { args: dangerousArgs }), executionContext: executionContext(), permissionState: state,
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY }
    expect(await orchestrateHbsToolExecution({ ...input, baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, dangerousArgs), requestCommandApproval: denied })).toMatchObject({ status: 'blocked' })
    expect(denied).toHaveBeenCalledOnce(); expect(commandExecutor).not.toHaveBeenCalled()
    const approve = vi.fn(async (requestInput: Parameters<NonNullable<Parameters<typeof orchestrateHbsToolExecution>[0]['requestCommandApproval']>>[0]) => {
      const receipt = issueHbsExecPolicyApprovalReceipt({ permissionState: requestInput.permissionState, evaluation: requestInput.execPolicyEvaluation!,
        providerToolCallIdentity: requestInput.providerToolCallIdentity, capabilityId: requestInput.capabilityId, args: requestInput.args, canonicalWorkdir: requestInput.canonicalWorkdir })
      if (!receipt) throw new Error('receipt missing')
      return { status: 'approved' as const, execPolicyReceipt: receipt }
    })
    expect(await orchestrateHbsToolExecution({ ...input, baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, dangerousArgs), requestCommandApproval: approve })).toMatchObject({ ok: true })
    expect(commandExecutor).toHaveBeenCalledOnce()
    commandExecutor.mockClear(); approve.mockClear()
    execPolicyPrefixes = [['Remove-Item', 'build']]
    expect(await orchestrateHbsToolExecution({ ...input, baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, dangerousArgs), requestCommandApproval: approve })).toMatchObject({ ok: true })
    expect(approve).not.toHaveBeenCalled()
    expect(commandExecutor.mock.calls[0][0].authorizationPlan.kind).toBe('exec_policy')
  })
  it.each([
    { sandbox_permissions: 'with_additional_permissions', additional_permissions: { network: { enabled: true } } },
    { additional_permissions: { file_system: { write: ['C:\\outside'] } } },
  ])('rejects retired permission arguments before approval or execution: %j', async (retired) => {
    const state = permissionState()
    const args = { ...COMMAND_ARGS, ...retired }
    const approval = vi.fn()
    const result = await orchestrateHbsToolExecution({
      request: request(undefined, { args }), executionContext: executionContext(),
      permissionState: state, baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY, requestCommandApproval: approval,
    })
    expect(result).toMatchObject({ status: 'unavailable' })
    expect(approval).not.toHaveBeenCalled()
    expect(commandExecutor).not.toHaveBeenCalled()
    await expect(orchestrateHbsToolExecution({
      request: request(), executionContext: executionContext(), permissionState: state,
      baselineGrant: grant(state), providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })).resolves.toMatchObject({ ok: true, status: 'completed' })
  })

  beforeEach(() => {
    vi.clearAllMocks()
    execPolicyPrefixes = []
    installHbsExecPolicyPersistence({
      load: () => execPolicyPrefixes,
      save: (value) => { execPolicyPrefixes = value },
    })
    commandExecutor.mockResolvedValue({
      ok: true,
      status: 'completed',
      toolName: 'run_command',
      data: {
        status: 'completed',
        ok: true,
        durableCoordinationUsed: true,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
      },
    })
  })

  afterEach(() => {
    for (const root of createdRoots.splice(0).reverse()) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('admits only the exact canonical built-in with an issued state and matching one-shot Grant', async () => {
    const state = permissionState()
    const hostContext = executionContext()
    const hostRequest = request()
    const baselineGrant = grant(state)

    const result = await orchestrateHbsToolExecution({
      request: hostRequest,
      executionContext: hostContext,
      permissionState: state,
      baselineGrant,
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })

    expect(result).toMatchObject({ ok: true, status: 'completed' })
    expect(commandExecutor).toHaveBeenCalledOnce()
    const executionInput = commandExecutor.mock.calls[0]?.[0]
    expect(executionInput).toMatchObject({
      executionContext: hostContext,
      signal: undefined,
      authorizationPlan: {
        kind: 'baseline',
        permissionState: state,
        providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
        capabilityId: HBS_RUN_COMMAND_CAPABILITY_ID,
        command: {
          command: COMMAND_ARGS.command,
          workdir: state.workspaceRoot,
        },
        effectiveProfileId: ':read-only',
        effectiveSandboxMode: 'read-only',
      },
    })
    expect(isIssuedHbsAuthorizedCommandPlan(executionInput?.authorizationPlan)).toBe(true)
  })

  it('resolves a relative command workdir from the selected Environment cwd', async () => {
    const artifactRoot = path.join(WORKSPACE_ROOT, '.tmp', 'test-artifacts')
    fs.mkdirSync(artifactRoot, { recursive: true })
    const ownerCwd = fs.mkdtempSync(path.join(artifactRoot, 'orchestrator-owner-cwd-'))
    createdRoots.push(ownerCwd)
    const nestedCwd = path.join(ownerCwd, 'nested')
    fs.mkdirSync(nestedCwd)
    const seed = permissionState('turn-environment-seed')
    const workspaceBinding = mainWorkspaceBinding()
    const state = permissionState('turn-environment-cwd', ':read-only', Object.freeze({
      environmentId: 'local',
      cwd: ownerCwd,
      workspaceRoots: Object.freeze([workspaceBinding.canonicalPath]),
      config: Object.freeze({
        state: 'ready' as const,
        allowLoginShell: false,
        permissionProfile: seed.environment.config.permissionProfile.permissionProfile,
        activePermissionProfile: Object.freeze({ id: ':read-only' as const }),
      }),
    }))
    const args = Object.freeze({
      command: 'Write-Output environment-cwd',
      workdir: 'nested',
    })

    expect(await orchestrateHbsToolExecution({
      request: request(undefined, { args }),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })).toMatchObject({ ok: true })

    expect(commandExecutor.mock.calls[0]?.[0]?.authorizationPlan).toMatchObject({
      kind: 'baseline',
      environmentId: state.environmentId,
      environmentProfileDigest: state.environmentProfileDigest,
      canonicalWorkdir: fs.realpathSync.native(nestedCwd),
      workdirInsideWorkspace: true,
      effectiveProfileId: ':read-only',
      effectiveSandboxMode: 'read-only',
    })
  })

  it('keeps an explicit use_default request on the managed baseline plan', async () => {
    const state = permissionState('turn-use-default')
    const args = Object.freeze({
      command: 'Write-Output use-default',
      sandbox_permissions: 'use_default',
    })

    expect(await orchestrateHbsToolExecution({
      request: request(undefined, { args }),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })).toMatchObject({ ok: true })

    expect(commandExecutor.mock.calls[0]?.[0]?.authorizationPlan).toMatchObject({
      kind: 'baseline',
      command: {
        command: 'Write-Output use-default',
        workdir: state.workspaceRoot,
      },
      effectiveProfileId: ':read-only',
      effectiveSandboxMode: 'read-only',
    })
    expect(commandExecutor.mock.calls[0]?.[0]?.authorizationPlan.command)
      .not.toHaveProperty('sandbox_permissions')
  })

  it('allows an external cwd under broad read and upgrades only when explicitly requested', async () => {
    const externalRoot = temporaryRoot('external-cwd')
    const useDefaultState = permissionState('turn-external-default')
    const useDefaultArgs = Object.freeze({
      command: 'Write-Output external-default',
      workdir: externalRoot,
      sandbox_permissions: 'use_default',
    })

    expect(await orchestrateHbsToolExecution({
      request: request(undefined, { args: useDefaultArgs }),
      executionContext: executionContext(),
      permissionState: useDefaultState,
      baselineGrant: grant(
        useDefaultState,
        PROVIDER_CALL_IDENTITY,
        HBS_RUN_COMMAND_CAPABILITY_ID,
        useDefaultArgs,
      ),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })).toMatchObject({ ok: true })
    expect(commandExecutor).toHaveBeenCalledOnce()
    expect(commandExecutor.mock.calls[0]?.[0]?.authorizationPlan).toMatchObject({
      kind: 'baseline',
      canonicalWorkdir: fs.realpathSync.native(externalRoot),
      workdirInsideWorkspace: false,
      effectiveProfileId: ':read-only',
      effectiveSandboxMode: 'read-only',
    })
    commandExecutor.mockClear()

    const escalatedState = permissionState('turn-external-escalated')
    const escalatedArgs = Object.freeze({
      command: `Write-Output external-escalated ${'x'.repeat(5_000)}`,
      workdir: externalRoot,
      sandbox_permissions: 'require_escalated',
      run_in_background: true,
    })
    const requester = approvingRequester()
    expect(await orchestrateHbsToolExecution({
      request: request(undefined, { args: escalatedArgs }),
      executionContext: executionContext(),
      permissionState: escalatedState,
      baselineGrant: grant(
        escalatedState,
        PROVIDER_CALL_IDENTITY,
        HBS_RUN_COMMAND_CAPABILITY_ID,
        escalatedArgs,
      ),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
      requestCommandApproval: requester,
    })).toMatchObject({ ok: true })

    expect(requester).toHaveBeenCalledOnce()
    expect(requester.mock.calls[0]?.[0]).toMatchObject({
      canonicalWorkdir: fs.realpathSync.native(externalRoot),
      workdirInsideWorkspace: false,
    })
    expect(commandExecutor).toHaveBeenCalledOnce()
    expect(commandExecutor.mock.calls[0]?.[0]?.authorizationPlan).toMatchObject({
      kind: 'approved_escalation',
      canonicalWorkdir: fs.realpathSync.native(externalRoot),
      workdirInsideWorkspace: false,
      effectiveProfileId: ':danger-full-access',
      effectiveSandboxMode: 'danger-full-access',
      approvalRequestId: 'orchestrator-approval-1',
      command: { run_in_background: true },
    })
  })

  it('runs a redundant escalation without prompting in Full Access', async () => {
    const state = permissionState(
      'turn-danger',
      ':danger-full-access',
      undefined,
      'never',
      { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, commandExecution: 'ask' },
    )
    const args = Object.freeze({
      command: 'Write-Output already-full-access',
      sandbox_permissions: 'require_escalated',
      justification: 'This request is already covered by the selected Full Access profile.',
    })
    const requester = approvingRequester()

    expect(await orchestrateHbsToolExecution({
      request: request(undefined, { args }),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
      requestCommandApproval: requester,
    })).toMatchObject({ ok: true })

    expect(requester).not.toHaveBeenCalled()
    expect(commandExecutor.mock.calls[0]?.[0]?.authorizationPlan).toMatchObject({
      kind: 'baseline',
      effectiveProfileId: ':danger-full-access',
      effectiveSandboxMode: 'danger-full-access',
    })
  })

  it.runIf(process.platform === 'win32')('dispatches a web launch without prompting in Full Access', async () => {
    const state = permissionState('turn-open-web-page', ':danger-full-access', undefined, 'never')
    const args = { command: "Start-Process 'https://example.test'", shell: 'powershell' }
    const requester = approvingRequester()

    expect(await orchestrateHbsToolExecution({
      request: request(undefined, { args }),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
      requestCommandApproval: requester,
    })).toMatchObject({ ok: true })

    expect(requester).not.toHaveBeenCalled()
    expect(commandExecutor.mock.calls[0]?.[0]?.authorizationPlan).toMatchObject({
      kind: 'baseline',
      effectiveSandboxMode: 'danger-full-access',
      command: { command: args.command },
    })
  })

  it('fails a managed escalation closed when no Main approval requester exists', async () => {
    const state = permissionState('turn-no-requester')
    const args = Object.freeze({
      command: 'Write-Output no-requester',
      sandbox_permissions: 'require_escalated',
      justification: 'The exact command needs a one-time full-access run.',
    })

    expect(await orchestrateHbsToolExecution({
      request: request(undefined, { args }),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })).toMatchObject({
      ok: false,
      reasonCode: 'hbs_command_approval_unavailable',
      data: { targetProcessSpawnState: 'not_started' },
    })
    expect(commandExecutor).not.toHaveBeenCalled()
  })

  it('returns a blocked non-start result when the user denies managed escalation', async () => {
    const state = permissionState('turn-denied')
    const args = Object.freeze({
      command: 'Write-Output denied',
      sandbox_permissions: 'require_escalated',
      justification: 'The exact command needs a one-time full-access run.',
    })
    const requester = vi.fn(async () => Object.freeze({
      status: 'denied' as const,
      reasonCode: 'hbs_command_approval_denied',
      message: 'The user denied this command.',
    }))

    expect(await orchestrateHbsToolExecution({
      request: request(undefined, { args }),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
      requestCommandApproval: requester,
    })).toMatchObject({
      ok: false,
      status: 'blocked',
      reasonCode: 'hbs_command_approval_denied',
      data: {
        status: 'blocked',
        reasonCode: 'hbs_command_approval_denied',
        message: 'The user denied this command.',
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })
    expect(requester).toHaveBeenCalledOnce()
    expect(commandExecutor).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'same-name MCP tool',
      capability: canonicalRunCommandCapability({
        kind: 'mcp.tool',
        sourceRef: {
          kind: 'mcp-server',
          id: 'profile-tools',
          name: 'Profile Tools',
          source: 'builtin',
        },
      }),
    },
    {
      label: 'same-name tool preset',
      capability: canonicalRunCommandCapability({
        kind: 'tool-preset.tool',
        sourceRef: {
          kind: 'tool-preset',
          id: 'profile-tools',
          name: 'Profile Tools',
          source: 'builtin',
        },
      }),
    },
    {
      label: 'wrong capability id',
      capability: canonicalRunCommandCapability({
        id: 'builtin:other:run_command',
      }),
    },
    {
      label: 'wrong built-in source identity',
      capability: canonicalRunCommandCapability({
        sourceRef: {
          kind: 'builtin',
          id: 'another-source',
          name: 'Profile Tools',
          source: 'builtin',
        },
      }),
    },
    {
      label: 'disabled canonical entry',
      capability: canonicalRunCommandCapability({ enabled: false }),
    },
  ])('rejects a $label before command execution', async ({ capability }) => {
    const state = permissionState()
    const result = await orchestrateHbsToolExecution({
      request: request(capability),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, capability.id),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })

    expect(result).toMatchObject({
      ok: false,
      reasonCode: 'hbs_tool_orchestrator_capability_unavailable',
      data: { targetProcessSpawnState: 'not_started' },
    })
    expect(commandExecutor).not.toHaveBeenCalled()
  })

  it('rejects a cloned Turn state even when its fields and digest are unchanged', async () => {
    const state = permissionState()
    const result = await orchestrateHbsToolExecution({
      request: request(),
      executionContext: executionContext(),
      permissionState: { ...state },
      baselineGrant: grant(state),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })

    expect(result).toMatchObject({
      ok: false,
      reasonCode: 'hbs_permission_turn_state_invalid',
    })
    expect(commandExecutor).not.toHaveBeenCalled()
  })

  it('does not create a Turn state from a structurally forged workspace binding', () => {
    const binding = mainWorkspaceBinding()

    expect(createHbsTurnPermissionState({
      sessionId: SESSION_ID,
      turnId: 'turn-forged-workspace-binding',
      workspaceBinding: { ...binding },
      selection: {
        schemaVersion: 1,
        sessionId: SESSION_ID,
        profileId: ':read-only',
        revision: 1,
        source: 'session-metadata',
      },
      platform: 'win32',
      sourceEnvironment: {},
    })).toEqual({
      status: 'unavailable',
      reasonCode: 'hbs_permission_turn_workspace_invalid',
      details: [],
    })
    expect(commandExecutor).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'request session',
      hostRequest: request(undefined, { sessionId: 'session-other' }),
      hostContext: executionContext(),
    },
    {
      label: 'execution-context session',
      hostRequest: request(),
      hostContext: executionContext({ sessionId: 'session-other' }),
    },
    {
      label: 'request workspace',
      hostRequest: request(undefined, { workspacePath: String.raw`C:\workspace\other` }),
      hostContext: executionContext(),
    },
    {
      label: 'execution-context workspace',
      hostRequest: request(),
      hostContext: executionContext({ workspaceRoot: String.raw`C:\workspace\other` }),
    },
  ])('rejects a mismatching $label before consuming execution authority', async ({
    hostRequest,
    hostContext,
  }) => {
    const state = permissionState()
    const result = await orchestrateHbsToolExecution({
      request: hostRequest,
      executionContext: hostContext,
      permissionState: state,
      baselineGrant: grant(state),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })

    expect(result).toMatchObject({
      ok: false,
      reasonCode: 'hbs_permission_turn_context_mismatch',
    })
    expect(commandExecutor).not.toHaveBeenCalled()
  })

  it('rejects a Grant bound to another provider call identity', async () => {
    const state = permissionState()
    const result = await orchestrateHbsToolExecution({
      request: request(),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state, 'another-provider-call'),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })

    expect(result).toMatchObject({
      ok: false,
      reasonCode: 'hbs_baseline_grant_invalid_or_replayed',
    })
    expect(commandExecutor).not.toHaveBeenCalled()
  })

  it('rejects arguments changed after the Main issued the Grant', async () => {
    const state = permissionState()
    const result = await orchestrateHbsToolExecution({
      request: request(undefined, {
        args: { command: 'Write-Output substituted-after-grant' },
      }),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })

    expect(result).toMatchObject({
      ok: false,
      reasonCode: 'hbs_baseline_grant_invalid_or_replayed',
    })
    expect(commandExecutor).not.toHaveBeenCalled()
  })

  it('rejects replay and never invokes the command executor twice', async () => {
    const state = permissionState()
    const baselineGrant = grant(state)
    const input = {
      request: request(),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant,
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    }

    expect(await orchestrateHbsToolExecution(input)).toMatchObject({ ok: true })
    expect(await orchestrateHbsToolExecution(input)).toMatchObject({
      ok: false,
      reasonCode: 'hbs_baseline_grant_invalid_or_replayed',
    })
    expect(commandExecutor).toHaveBeenCalledOnce()
  })

  it('rejects a Grant from another turn even when session, workspace, and call identity match', async () => {
    const issuingState = permissionState('turn-1')
    const activeState = permissionState('turn-2')
    const result = await orchestrateHbsToolExecution({
      request: request(),
      executionContext: executionContext(),
      permissionState: activeState,
      baselineGrant: grant(issuingState),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })

    expect(result).toMatchObject({
      ok: false,
      reasonCode: 'hbs_baseline_grant_invalid_or_replayed',
    })
    expect(commandExecutor).not.toHaveBeenCalled()
  })

  it('implements UnlessTrusted without turning stable-safe commands into extra asks', async () => {
    const args = Object.freeze({ command: 'Get-ChildItem -Force' })
    const state = permissionState('turn-untrusted-safe', ':read-only', undefined, 'untrusted')
    const requester = vi.fn()
    const result = await orchestrateHbsToolExecution({
      request: request(canonicalRunCommandCapability(), { args }),
      executionContext: executionContext(), permissionState: state,
      baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
      requestCommandApproval: requester,
    })
    expect(result).toMatchObject({ ok: true })
    expect(requester).not.toHaveBeenCalled()
  })

  it.each([false,true])('consumes an exact policy receipt including redundant escalation on full host authority (%s)', async full => {
    const args = Object.freeze({ command: full ? "Remove-Item test -Force" : "Set-Content -LiteralPath 'result.txt' -Value 'ok'", ...(full && { sandbox_permissions: 'require_escalated', justification: 'Requested operation' }) })
    const state = full ? permissionState('turn-danger-prompt', ':danger-full-access', undefined, 'on-request')
      : permissionState('turn-untrusted-prompt', ':read-only', undefined, 'untrusted')
    const providerToolCallIdentity = ''
    const requester = vi.fn(async (input: Parameters<NonNullable<
      Parameters<typeof orchestrateHbsToolExecution>[0]['requestCommandApproval']
    >>[0]) => {
      expect(input.requestKind).toBe('exec_policy')
      if (input.requestKind !== 'exec_policy') throw new Error('expected exec_policy')
      const receipt = issueHbsExecPolicyApprovalReceipt({
        permissionState: state,
        evaluation: input.execPolicyEvaluation,
        providerToolCallIdentity: input.providerToolCallIdentity,
        capabilityId: input.capabilityId,
        args: input.args,
        canonicalWorkdir: input.canonicalWorkdir,
        expiresAtMs: Date.now() + 60_000,
      })
      if (!receipt) throw new Error('receipt unavailable')
      return Object.freeze({ status: 'approved' as const, execPolicyReceipt: receipt })
    })
    const result = await orchestrateHbsToolExecution({
      request: request(canonicalRunCommandCapability(), { args }),
      executionContext: executionContext(), permissionState: state,
      baselineGrant: grant(state, providerToolCallIdentity, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity,
      requestCommandApproval: requester,
    })
    expect(result).toMatchObject({ ok: true })
    expect(requester).toHaveBeenCalledOnce()
  })

  it('bypasses the sandbox only for an explicit all-segment Allow rule', async () => {
    expect(rememberHbsExecPolicyAllowPrefix(['Set-Content'])).toBe(true)
    const args = Object.freeze({ command: "Set-Content -LiteralPath 'result.txt' -Value ok" })
    const state = permissionState('turn-exec-policy-bypass', ':read-only', undefined, 'on-request')
    const requester = vi.fn()
    const result = await orchestrateHbsToolExecution({
      request: request(canonicalRunCommandCapability(), { args }),
      executionContext: executionContext(),
      permissionState: state,
      baselineGrant: grant(state, PROVIDER_CALL_IDENTITY, HBS_RUN_COMMAND_CAPABILITY_ID, args),
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
      requestCommandApproval: requester,
    })
    expect(result).toMatchObject({ ok: true })
    expect(requester).not.toHaveBeenCalled()
    expect(commandExecutor.mock.calls.at(-1)?.[0]?.authorizationPlan).toMatchObject({
      kind: 'exec_policy',
      effectiveProfileId: ':danger-full-access',
      effectiveSandboxMode: 'danger-full-access',
      effectivePermissionProfile: { type: 'disabled' },
    })
  })
})

describe('Main Codex run_command capability binding', () => {
  it('replaces persisted and same-name entries with one Main builtin identity and preserves continuation restrictions', () => {
    const unrelated = createBuiltinCapability('view_image')
    const forgedBuiltin = {
      ...createBuiltinCapability('run_command'),
      sourceRef: { kind: 'builtin' as const, id: 'renderer-profile-tools', name: 'Renderer Tools', source: 'builtin' as const },
    }
    const sameNameMcp = {
      ...createBuiltinCapability('run_command'),
      id: 'mcp:workspace:renderer:run_command',
      kind: 'mcp.tool' as const,
      sourceRef: { kind: 'mcp-server' as const, id: 'renderer', name: 'Renderer MCP', scope: 'workspace' as const, source: 'local' as const },
    }

    const bound = bindMainHbsRunCommandCapability([unrelated, forgedBuiltin, sameNameMcp])
    expect(bound).toHaveLength(3)
    expect(bound[0]).toBe(unrelated)
    expect(bound[1]).toMatchObject({
      id: HBS_RUN_COMMAND_CAPABILITY_ID,
      kind: 'builtin.tool',
      name: 'run_command',
      sourceRef: { kind: 'builtin', id: 'profile-tools', name: 'Profile Tools', source: 'builtin' },
      enabled: true,
      mounted: true,
      trust: 'builtin',
      audit: { executable: true, state: 'ready' },
    })
    expect(Object.isFrozen(bound)).toBe(true)
    expect(Object.isFrozen(bound[1])).toBe(true)
    expect(bound[2]).toMatchObject({ name: 'task_output', enabled: true, mounted: true })

    const disabled = { ...createBuiltinCapability('task_output'), enabled: false }
    expect(bindMainHbsRunCommandCapability([disabled]).filter((entry) => entry.name === 'task_output')).toEqual([disabled])
  })
})

describe('stable exec policy, host executables, and dangerous-command heuristics', () => {
  let prefixes: readonly (readonly string[])[] = []
  let hostExecutables: HbsExecPolicyHostExecutables = Object.freeze({})
  const registeredGitPath = process.platform === 'win32' ? 'C:\\CodexTools\\git.exe' : '/opt/codex-tools/git'
  const registeredGitCommand = process.platform === 'win32' ? registeredGitPath.replace(/\\/gu, '/') : registeredGitPath
  const otherGitCommand = process.platform === 'win32' ? 'D:/OtherTools/git.exe' : '/other/codex-tools/git'

  beforeEach(() => {
    prefixes = []
    hostExecutables = Object.freeze({})
    installHbsExecPolicyPersistence({
      load: () => prefixes,
      save: (value) => { prefixes = value },
      loadHostExecutables: () => hostExecutables,
    })
  })

  function evaluate(
    approvalPolicy: 'untrusted' | 'on-request' | 'never',
    command = "Set-Content -LiteralPath 'result.txt' -Value 'ok'",
    model?: string,
    shell?: 'powershell' | 'cmd' | 'bash',
  ) {
    return evaluateHbsExecPolicy({
      command,
      approvalPolicy,
      sandboxPermissions: 'use_default',
      ...(model ? { model } : {}),
      ...(shell ? { shell } : {}),
    })
  }

  it('normalizes host_executable declarations across Windows device aliases and case-sensitive POSIX names', () => {
    expect(normalizeHbsExecPolicyHostExecutables({
      'Git.EXE': ['C:/CodexTools/nested/../git.exe', 'C:\\CodexTools\\git.exe', 'relative\\git.exe', 'C:\\CodexTools\\rg.exe'],
    }, 'win32')).toEqual({ git: ['C:\\CodexTools\\git.exe'] })
    expect(normalizeHbsExecPolicyHostExecutables({
      git: ['C:\\First\\git.exe'],
      'GIT.EXE': ['D:\\Second\\git.exe'],
    }, 'win32')).toEqual({ git: ['D:\\Second\\git.exe'] })

    const winDevice = normalizeHbsExecPolicyHostExecutables({ git: ['\\\\?\\C:\\CodexTools\\git.exe'] }, 'win32')
    expect(winDevice).toEqual({ git: ['C:\\CodexTools\\git.exe'] })
    expect(resolveHbsExecPolicyHostExecutableCommand(['\\\\.\\C:\\CodexTools\\git.exe', 'status'], winDevice, 'win32')).toEqual(['git', 'status'])
    expect(resolveHbsExecPolicyHostExecutableCommand(['git', 'status'], winDevice, 'win32')).toBeUndefined()

    const posix = normalizeHbsExecPolicyHostExecutables({
      git: ['/opt/tools/../codex/git'],
      Git: ['/opt/codex/Git'],
    }, 'linux')
    expect(posix).toEqual({ git: ['/opt/codex/git'], Git: ['/opt/codex/Git'] })
    expect(resolveHbsExecPolicyHostExecutableCommand(['/opt/codex/git', 'status'], posix, 'linux')).toEqual(['git', 'status'])
    expect(resolveHbsExecPolicyHostExecutableCommand(['/opt/codex/GIT', 'status'], posix, 'linux')).toEqual(['GIT', 'status'])
  })

  it('applies explicit command approval choices while retaining dangerous-command and escalation checks', async () => {
    const input = { command: 'echo hello', shell: 'bash' as const, approvalPolicy: 'on-request' as const, sandboxPermissions: 'use_default' as const }
    expect(await evaluateHbsExecPolicy({ ...input, commandExecution: 'ask' })).toMatchObject({ decision: 'prompt', reason: 'exec_policy_user_setting' })
    expect(await evaluateHbsExecPolicy({ ...input, commandExecution: 'allowlist' })).toMatchObject({ decision: 'prompt' })
    prefixes = [['echo']]
    expect(await evaluateHbsExecPolicy({ ...input, commandExecution: 'allowlist' })).toMatchObject({ decision: 'allow', matchedAllowRule: true })
    expect(await evaluateHbsExecPolicy({ ...input, commandExecution: 'ask' })).toMatchObject({ decision: 'allow', bypassSandbox: true })
    prefixes = []
    expect(await evaluateHbsExecPolicy({ ...input, commandExecution: 'auto', command: 'npm test' })).toMatchObject({ decision: 'allow' })
    expect(await evaluateHbsExecPolicy({ ...input, commandExecution: 'auto', sandboxPermissions: 'require_escalated' })).toMatchObject({ decision: 'prompt' })
    expect(await evaluateHbsExecPolicy({ ...input, commandExecution: 'auto', command: 'rm -rf /' })).toMatchObject({ decision: 'prompt' })
    expect(await evaluateHbsExecPolicy({ ...input, commandExecution: 'ask', approvalPolicy: 'never', command: 'rm -rf /' })).toMatchObject({ decision: 'forbidden' })
  })

  it('allows the Windows safelist, restricts declared host executables, and requires every parsed segment to be trusted', async () => {
    expect((await evaluate('untrusted', 'Get-ChildItem -Force')).decision).toBe('allow')
    expect((await evaluate('untrusted')).decision).toBe('prompt')
    expect((await evaluate('on-request')).decision).toBe('allow')
    expect((await evaluate('never')).decision).toBe('allow')

    hostExecutables = Object.freeze({ git: Object.freeze([registeredGitPath]) })
    prefixes = Object.freeze([Object.freeze(['git'])])
    expect(await evaluate('on-request', `${registeredGitCommand} status`, undefined, 'bash')).toMatchObject({
      decision: 'allow', matchedAllowRule: true, bypassSandbox: true,
    })
    expect(await evaluate('untrusted', `${otherGitCommand} status`, undefined, 'bash')).toMatchObject({
      decision: 'allow', matchedAllowRule: false, bypassSandbox: false,
    })
    hostExecutables = Object.freeze({})
    expect(await evaluate('on-request', `${registeredGitCommand} status`, undefined, 'bash')).toMatchObject({
      decision: 'allow', matchedAllowRule: true, bypassSandbox: true,
    })
    hostExecutables = Object.freeze({ git: Object.freeze([]) })
    expect(await evaluate('on-request', `${registeredGitCommand} status`, undefined, 'bash')).toMatchObject({
      decision: 'allow', matchedAllowRule: false, bypassSandbox: false,
    })
    hostExecutables = Object.freeze({})
    prefixes = []

    for (const banned of [['powershell'], ['bash', '-c'], ['perl'], ['powershell', '-Command'], ['pythonw'], ['pwsh', '-ec']]) {
      expect(rememberHbsExecPolicyAllowPrefix(banned)).toBe(false)
    }
    expect(rememberHbsExecPolicyAllowPrefix(['bash', 'script.sh'])).toBe(true)
    expect(rememberHbsExecPolicyAllowPrefix(['pwsh.exe'])).toBe(false)
    expect(rememberHbsExecPolicyAllowPrefix(['C:\\Program Files\\PowerShell\\7\\PWSH.EXE'])).toBe(false)
    expect(rememberHbsExecPolicyAllowPrefix(['Set-Content'])).toBe(true)
    expect((await evaluate('untrusted', 'Set-Content a x; Remove-Item b')).decision).toBe('prompt')
    expect((await evaluate('on-request', 'Set-Content a x; Remove-Item b')).bypassSandbox).toBe(false)
    expect(rememberHbsExecPolicyAllowPrefix(['Remove-Item'])).toBe(true)
    expect((await evaluate('untrusted', 'Set-Content a x; Remove-Item b')).decision).toBe('allow')
    expect((await evaluate('on-request', 'Set-Content a x; Remove-Item b')).bypassSandbox).toBe(true)
  })

  it('uses PowerShell AST lowering, isolates call operators, and keeps safelist and git rules exact', async () => {
    expect((await evaluate('untrusted', 'Write-Output hi & calc')).decision).toBe('prompt')
    expect((await evaluate('untrusted', 'Write-Output hi&calc')).decision).toBe('prompt')
    expect(rememberHbsExecPolicyAllowPrefix(['Write-Output'])).toBe(true)
    expect((await evaluate('on-request', 'Write-Output hi & calc')).bypassSandbox).toBe(false)
    expect((await evaluate('on-request', 'Write-Output hi&calc')).bypassSandbox).toBe(false)
    expect((await evaluate('on-request', 'Write-Output ok > outside.txt')).bypassSandbox).toBe(false)
    expect((await evaluate('on-request', 'Write-Output $(Get-Content secret.txt)')).bypassSandbox).toBe(false)
    const escaped = await evaluate('on-request', 'Write-Output one` two')
    expect(escaped.segments).toEqual([['Write-Output', 'one two']])
    expect(escaped.bypassSandbox).toBe(true)

    expect(rememberHbsExecPolicyAllowPrefix(['Get-Content'])).toBe(true)
    const parenthesized = await evaluate('on-request', '(Get-Content file.txt -Raw)')
    expect(parenthesized.segments).toEqual([['Get-Content', 'file.txt', '-Raw']])
    expect(parenthesized.bypassSandbox).toBe(true)

    expect((await evaluate('untrusted', 'type secret.txt', undefined, 'cmd')).decision).toBe('prompt')
    expect((await evaluate('untrusted', 'Get-ChildItem', undefined, 'bash')).decision).toBe('prompt')
    const hostPowerShell = [
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe')] : []),
      path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ].find((candidate) => fs.existsSync(candidate)) ?? 'powershell.exe'
    expect((await evaluateHbsExecPolicy({
      command: 'Get-ChildItem', shell: hostPowerShell, approvalPolicy: 'untrusted', sandboxPermissions: 'use_default',
    })).decision).toBe('allow')

    for (const cmd of [
      'git -Cother status', 'git -cprotocol.file.allow=always status', 'git checkout status',
      'git evil status', 'git STATUS', 'git branch --LIST',
      'C:\\evil\\Get-Content.exe secret.txt', 'C:\\evil\\Write-Output.cmd ok', 'C:\\evil\\rg.exe pattern',
      'git.exe status', 'git.cmd status', 'C:\\evil\\git.exe status',
    ]) {
      expect((await evaluate('untrusted', cmd)).decision, cmd).toBe('prompt')
    }
    for (const cmd of ['git status', 'git branch --format=', 'git status --ext-diff=ignored', 'git status --textconv=ignored']) {
      expect((await evaluate('untrusted', cmd)).decision, cmd).toBe('allow')
    }
    expect((await evaluate('untrusted', 'cat.cmd file.txt', undefined, 'bash')).decision).toBe(process.platform === 'win32' ? 'allow' : 'prompt')
    expect((await evaluate('untrusted', 'GIT.EXE status', undefined, 'bash')).decision).toBe(process.platform === 'win32' ? 'allow' : 'prompt')
  })

  it('prompts dangerous commands under OnRequest/UnlessTrusted, forbids under Never, and allows all in Full Access', async () => {
    for (const [command, shell] of [
      ['Remove-Item test -Force', 'powershell'],
      ["Start-Process 'https://example.com'", 'powershell'],
      ['del /f test.txt', 'cmd'],
      ['rm -rf /tmp/example', 'bash'],
      ['echo `rm -rf /tmp/example`', 'bash'],
    ] as const) {
      expect((await evaluate('untrusted', command, undefined, shell)).decision).toBe('prompt')
      expect((await evaluate('on-request', command, undefined, shell)).decision).toBe('prompt')
      expect((await evaluate('never', command, undefined, shell)).decision).toBe('forbidden')
    }
    expect((await evaluate('on-request', 'rm -r /tmp/example', undefined, 'bash')).decision).toBe('allow')
    expect((await evaluate('never', 'rm -r /tmp/example', undefined, 'bash')).decision).toBe('allow')

    if (process.platform === 'win32') {
      const input = { shell: 'powershell', approvalPolicy: 'never', sandboxPermissions: 'use_default', sandboxMode: 'danger-full-access' } as const
      const openPages = `Start-Process 'https://example.test/one?a=1&b=2'; Start-Process -FilePath 'https://example.test/two'`
      for (const command of [
        openPages,
        `${openPages}; Remove-Item test -Force`,
        "Start-Process 'https://example.test' -Verb RunAs",
        "Start-Process 'another-program.exe' -ArgumentList 'https://example.test'",
      ]) {
        expect(await evaluateHbsExecPolicy({ ...input, command })).toMatchObject({ decision: 'allow', bypassSandbox: false })
        expect(await evaluateHbsExecPolicy({ ...input, command, sandboxMode: 'workspace-write' })).toMatchObject({ decision: 'forbidden' })
      }
    }
  })

  it.each([
    'find . -{delete,print}',
    'rg --pre{=,=sh} pattern payload.sh',
    'find . -del*',
    'find . -delet?',
    'find . -delet[e]',
    String.raw`find . -de\lete`,
    'echo ~HOME',
    'echo =sh',
    'echo HEAD^',
    String.raw`echo "\$HOME"`,
    'find . "-de\\\nlete"',
  ])('keeps dynamic shell words in their invocation: %s', async (command) => {
    for (const shell of ['bash', 'zsh']) {
      const input = { command, shell, approvalPolicy: 'untrusted' as const, sandboxPermissions: 'use_default' as const }
      expect(await evaluateHbsExecPolicy(input)).toMatchObject({
        decision: 'prompt', segments: [[shell, '-c', command]], matchedAllowRule: false, bypassSandbox: false,
      })
      prefixes = [[command.split(' ')[0]!]]
      expect(await evaluateHbsExecPolicy(input)).toMatchObject({ decision: 'prompt', matchedAllowRule: false, bypassSandbox: false })
      expect(await evaluateHbsExecPolicy({ ...input, approvalPolicy: 'on-request' })).toMatchObject({ decision: 'allow', bypassSandbox: false })
      prefixes = []
    }
  })

  it('retains literal quoted POSIX argv, blocks heredoc prefix authority, and rejects quoted command names', async () => {
    for (const [command, words] of [
      [String.raw`rg -g"*.py" pattern`, ['rg', '-g*.py', 'pattern']],
      [String.raw`echo "\n"`, ['echo', String.raw`\n`]],
      [String.raw`echo "~HOME" 'HEAD~1' "HEAD^" 'foo#bar' "=sh"`, ['echo', '~HOME', 'HEAD~1', 'HEAD^', 'foo#bar', '=sh']],
    ] as const) {
      prefixes = [words]
      expect(await evaluate('untrusted', command, undefined, 'bash')).toMatchObject({
        decision: 'allow', segments: [words], matchedAllowRule: true, bypassSandbox: true,
      })
    }

    prefixes = [['cat'], ['python']]
    for (const command of [
      "cat <<'EOF'\nrm -rf /tmp/example\nEOF",
      'cat <<EOF\n$(touch unexpected-file)\nEOF',
      "python <<'PY'\nprint('fixture only')\nPY",
    ]) {
      expect(await evaluate('untrusted', command, undefined, 'bash')).toMatchObject({
        decision: 'prompt', segments: [['bash', '-c', command]], matchedAllowRule: false, bypassSandbox: false,
      })
    }
    expect((await evaluate('never', "cat <<'EOF'\nrm -rf /tmp/example\nEOF", undefined, 'bash')).decision).toBe('allow')

    prefixes = []
    expect(rememberHbsExecPolicyAllowPrefix(['printf', 'ok'])).toBe(true)
    expect(await evaluate('untrusted', "printf ok && echo 'done'", undefined, 'bash')).toMatchObject({
      segments: [['printf', 'ok'], ['echo', 'done']], decision: 'allow', bypassSandbox: false,
    })
    expect((await evaluate('untrusted', '"echo" hi', undefined, 'bash')).decision).toBe('prompt')
    expect((await evaluate('untrusted', 'e"ch"o hi', undefined, 'bash')).decision).toBe('prompt')
    expect((await evaluate('untrusted', "'echo' hi", undefined, 'bash')).decision).toBe('prompt')
    expect((await evaluate('untrusted', 'echo hi;', undefined, 'bash')).decision).toBe('allow')
    expect((await evaluate('untrusted', 'echo hi\n', undefined, 'bash')).decision).toBe('allow')
  })

  it('detects dangerous wrappers, Windows force-deletes/URLs, and isolates PowerShell segments accurately', async () => {
    for (const command of [
      ['rm', '-f', '/tmp/example'],
      ['/bin/rm', '-fr', '/tmp/example'],
      ['sudo', 'rm', '-rf', '/tmp/example'],
      ['env', 'TARGET=/tmp/example', 'rm', '--force', '/tmp/example'],
      ['bash', '-lc', 'printf x | rm -rf /tmp/example'],
      ['bash', '-lc', 'if test -d /tmp/example; then rm --force /tmp/example; fi'],
      ['bash', '-lc', 'for target in /tmp/a /tmp/b; do rm -r -f "$target"; done'],
      ['bash', '-lc', 'echo "$(rm -rf /tmp/example)"'],
      ['bash', '-lc', 'echo `rm -rf /tmp/example`'],
      ['bash', '-lc', "bash -c 'rm -rf /tmp/example'"],
      ['bash', '-lc', "trap 'rm -rf /tmp/example' EXIT"],
      ['rm.cmd', '-f', '/tmp/example'],
    ]) expect(await dangerousCommandMatch(command), JSON.stringify(command)).toBe('forced-rm')

    for (const command of [
      ['rm', '-r', '/tmp/example'],
      ['rm', '--', '-f'],
      ['bash', '-lc', "echo 'rm -rf /tmp/example'"],
      ['bash', '-lc', 'cmd=rm; $cmd -rf /tmp/example'],
      ['bash', '-lc', 'if then rm -rf /tmp/example'],
      ['bash', '-lc', "echo '$(rm -rf /tmp/example)'"],
      ['bash', '-lc', "trap 'echo rm -rf /tmp/example' EXIT"],
      ['bash', '-lc', "cat <<'EOF'\nrm -rf /tmp/example\nEOF"],
      ['cmd', '/c', 'del C:/foo/bar.txt'],
      ['explorer.exe', '.'],
    ]) expect(await dangerousCommandMatch(command), JSON.stringify(command)).toBeUndefined()

    for (const command of [
      ['cmd', '/c', 'del /f file.txt'],
      ['cmd.exe', '/r', 'del /f file.txt'],
      ['cmd', '/c', 'echo hi&&rmdir /s /q testdir'],
      ['cmd', '/c', 'start https://example.com'],
      ['msedge.exe', 'https://example.com'],
      ['explorer.exe', 'https://example.com'],
      ['powershell', '-Command', 'Remove-Item test -Force'],
      ['pwsh.exe', '-Command', 'Remove-Item test -Force'],
      ['powershell', '-Command', "Start-Process 'https://example.com'"],
      ['explorer.exe', 'http://invalid host https://example.com'],
    ]) expect(await dangerousCommandMatch(command), JSON.stringify(command)).toBe('other')

    for (const executable of ['powershell.cmd', 'powershell.bat', 'powershell.com', 'pwsh.cmd', 'pwsh.bat', 'pwsh.com']) {
      expect(await dangerousCommandMatch([executable, '-Command', 'Remove-Item test -Force']), executable).toBeUndefined()
    }
    for (const executable of ['cmd.cmd', 'cmd.bat', 'cmd.com']) {
      expect(await dangerousCommandMatch([executable, '/c', 'del /f file.txt']), executable).toBeUndefined()
    }
    for (const suffix of [']', '}', '>', ',']) {
      expect(await dangerousCommandMatch(['explorer.exe', `https://example.com:443${suffix}`]), suffix).toBeUndefined()
    }
    for (const suffix of [' ', ';', ')']) {
      expect(await dangerousCommandMatch(['explorer.exe', `https://example.com${suffix}`]), suffix).toBe('other')
    }
    expect(dangerousPowerShellWordsMatch(['Remove-Item', 'test', '-Force'])).toBe('other')
    expect(dangerousPowerShellWordsMatch(['Get-ChildItem', '-Force;', 'Remove-Item', 'test'])).toBeUndefined()
  })
})
