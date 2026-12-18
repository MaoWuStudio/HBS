// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS, type PermissionApprovalSettings } from '@shared/permissions/permissionApprovalSettings'
import * as approvalHosts from '../../config/settings-approval-host'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  issueMainOwnedWorkspaceContext,
} from '../../workspace/files/workspace-filesystem-authority-composition'
import { issueHbsBaselineToolExecutionGrant } from '../../tools/permissions/baseline-tool-execution-grant'
import { resolveMainHbsWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../../tools/permissions/test-support/create-turn-permission-state'
import {
  installWorkspaceFilesystemAuthorityPort,
  type WorkspaceFilesystemAuthorityPort,
} from '../../workspace/files/workspace-filesystem-authority-port'
import {
  executeCapability,
  type RuntimeCapabilityExecutionOptions,
} from './runtime-capability-executor'
import { projectWorkspaceFileOutputForModel } from '../../providers/direct-api/runtime-tool-loop/runtime-capability-provider-projection'
import type { StructuredWorkspaceToolName } from '../../tools/workspace-files/structured-workspace-file-contracts'

const SESSION_ID = 'runtime-workspace-file-mutation-effect-session'
const WORKSPACE_ID = 'runtime-workspace-file-mutation-effect-workspace'

let workspaceRoot = ''
let releasePort: (() => void) | undefined
let authorityPort: WorkspaceFilesystemAuthorityPort
let callSequence = 0
let approvalSettings: PermissionApprovalSettings | undefined
const issuedContexts: ToolExecutionContext[] = []

function createWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-runtime-workspace-mutation-effect-'))
  for (const name of ['.git', '.agents', '.codex']) fs.mkdirSync(path.join(root, name))
  return fs.realpathSync.native(root)
}

function workspaceEntries() {
  return [{
    id: WORKSPACE_ID,
    name: WORKSPACE_ID,
    path: workspaceRoot,
    branch: '',
    sessionId: SESSION_ID,
  }]
}

function createPermissionState() {
  const binding = resolveMainHbsWorkspaceBinding({
    sessionId: SESSION_ID,
    selectors: [workspaceRoot],
    platform: process.platform,
    registeredWorkspaces: workspaceEntries(),
  })
  if (binding.status !== 'ready') throw new Error(binding.reasonCode)
  const resolution = createHbsTurnPermissionState({
    sessionId: SESSION_ID,
    turnId: 'runtime-workspace-file-mutation-effect-turn',
    workspaceBinding: binding.binding,
    selection: {
      schemaVersion: 1,
      sessionId: SESSION_ID,
      profileId: ':workspace',
      revision: 1,
      source: 'session-metadata',
    },
    platform: process.platform,
    sourceEnvironment: {},
    ...(approvalSettings ? { approvalSettings } : {}),
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.state
}

function createExecutionContext(): ToolExecutionContext {
  const context = issueMainOwnedWorkspaceContext(
    { loadWorkspaces: workspaceEntries },
    {
      workspaceId: WORKSPACE_ID,
      folderPath: workspaceRoot,
      accessMode: 'workspace-write',
      sessionId: SESSION_ID,
      actor: 'main-agent',
      persistence: 'runtime',
    },
  )
  issuedContexts.push(context)
  return context
}

type FileMutationEffectCommittedCallback = NonNullable<
  RuntimeCapabilityExecutionOptions['onFileMutationEffectCommitted']
>

async function executeFileTool(
  capabilityName: StructuredWorkspaceToolName,
  args: Record<string, unknown>,
  onFileMutationEffectCommitted?: FileMutationEffectCommittedCallback,
) {
  const capability = createBuiltinCapability(capabilityName)
  const permissionState = createPermissionState()
  const providerToolCallIdentity = `workspace-mutation-effect-call-${++callSequence}`
  const baselineGrant = issueHbsBaselineToolExecutionGrant({
    permissionState,
    providerToolCallIdentity,
    capabilityId: capability.id,
    args,
  })
  if (!baselineGrant) throw new Error('Expected a workspace file tool baseline grant')
  return await executeCapability({
    capability,
    args,
    sessionId: SESSION_ID,
    backendType: 'native_agent',
    workspacePath: workspaceRoot,
  }, {
    permissionState,
    baselineGrant,
    executionContext: createExecutionContext(),
    providerToolCallIdentity,
    ...(onFileMutationEffectCommitted ? { onFileMutationEffectCommitted } : {}),
  })
}

async function executeFileWrite(
  relativePath: string,
  content: string,
  onFileMutationEffectCommitted?: FileMutationEffectCommittedCallback,
) {
  return await executeFileTool(
    'file_write',
    { path: relativePath, content },
    onFileMutationEffectCommitted,
  )
}

async function executeFileEdit(
  relativePath: string,
  oldString: string,
  newString: string,
  onFileMutationEffectCommitted?: FileMutationEffectCommittedCallback,
) {
  return await executeFileTool(
    'file_edit',
    { path: relativePath, edits: [{ old_string: oldString, new_string: newString }] },
    onFileMutationEffectCommitted,
  )
}

function failedAuditEvent(outcome: Awaited<ReturnType<typeof executeFileWrite>>) {
  return outcome.auditEvents.find((event) => event.phase === 'tool.failed')
}

function interceptStagedFilePublication(targetPath: string, publish: (commit: () => void) => void) {
  for (const operation of ['renameSync', 'linkSync'] as const) {
    const original = fs[operation]
    vi.spyOn(fs, operation).mockImplementation((source, destination) => {
      if (path.resolve(String(destination)) === path.resolve(targetPath)
          && path.basename(String(source)).startsWith('.hbs-write-')) {
        return publish(() => original(source, destination))
      }
      return original(source, destination)
    })
  }
}

beforeEach(() => {
  workspaceRoot = createWorkspace()
  authorityPort = createMainOwnedWorkspaceFilesystemAuthorityPort({
    loadWorkspaces: workspaceEntries,
  })
  releasePort = installWorkspaceFilesystemAuthorityPort(authorityPort)
  callSequence = 0
  approvalSettings = undefined
})

afterEach(() => {
  for (const context of issuedContexts.splice(0)) {
    authorityPort.releaseContext(context)
  }
  releasePort?.()
  releasePort = undefined
  vi.restoreAllMocks()
  fs.rmSync(workspaceRoot, { recursive: true, force: true })
})

describe('runtime workspace file mutation effect settlement', () => {
  it('preserves GB18030 bytes outside an ASCII edit through the production capability route', async () => {
    const relativePath = 'gb18030.txt'
    const targetPath = path.join(workspaceRoot, relativePath)
    const suffix = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0d, 0x0a])
    const original = Buffer.concat([Buffer.from('flag=old\r\n'), suffix])
    fs.writeFileSync(targetPath, original)

    const read = await executeFileTool('file_read', { path: relativePath })
    const edit = await executeFileEdit(relativePath, 'old', 'new')

    expect(edit).toMatchObject({ ok: true, status: 'completed', output: { data: { verified: true } } })
    expect(fs.readFileSync(targetPath)).toEqual(Buffer.concat([Buffer.from('flag=new\r\n'), suffix]))
    expect(read).toMatchObject({ ok: true, output: { data: { content: 'flag=old\r\n中文\r\n' } } })
  })

  it('reports a committed GB18030 edit accurately if its effect callback fails', async () => {
    const relativePath = 'encoded-effect-failure.txt'
    const target = path.join(workspaceRoot, relativePath)
    const suffix = Buffer.from([0xd6, 0xd0, 0xce, 0xc4])
    fs.writeFileSync(target, Buffer.concat([Buffer.from('flag=old\r\n'), suffix]))
    await executeFileTool('file_read', { path: relativePath })
    const callback = vi.fn(() => { throw new Error('encoded_effect_callback_failed') })
    const result = await executeFileEdit(relativePath, 'old', 'new', callback)
    expect(callback).toHaveBeenCalledOnce()
    expect(fs.readFileSync(target)).toEqual(Buffer.concat([Buffer.from('flag=new\r\n'), suffix]))
    expect(result).toMatchObject({ ok: false, status: 'failed',
      output: { data: { effectState: 'effect_may_have_occurred', effectEvidenceCode: 'host_authorized_file_replace_committed' } },
      recoveryPolicy: { retryable: false, kind: 'workspace_file_observation_required' } })
    expect(await executeFileEdit(relativePath, 'new', 'later')).toMatchObject({ ok: true })
    expect(fs.readFileSync(target)).toEqual(Buffer.concat([Buffer.from('flag=later\r\n'), suffix]))
  })

  it('auto-approves workspace file reads without prompting even when legacy per-tool switches are false', async () => {
    fs.writeFileSync(path.join(workspaceRoot, 'read.txt'), 'private test contents')
    const host = new approvalHosts.SettingsApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false, reviewer: { review: vi.fn() } })
    const approve = vi.spyOn(host, 'requestBuiltinTool').mockResolvedValue({ approved: false, status: 'cancelled', message: 'cancelled' })
    vi.spyOn(approvalHosts, 'currentSettingsApprovalHost').mockReturnValue(host)
    const executeRead = async () => {
      const state = createPermissionState(), capability = createBuiltinCapability('file_read'), args = { path: 'read.txt' }, id = `read-${++callSequence}`
      const baselineGrant = issueHbsBaselineToolExecutionGrant({ permissionState: state, capabilityId: capability.id, args, providerToolCallIdentity: id })!
      return executeCapability({ capability, args, sessionId: SESSION_ID, workspacePath: workspaceRoot }, { permissionState: state, baselineGrant, providerToolCallIdentity: id, executionContext: createExecutionContext() })
    }
    expect(await executeRead()).toMatchObject({ ok: true }); expect(approve).not.toHaveBeenCalled()
    approvalSettings = { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, autoApproveReads: false }
    const allowed = await executeRead()
    expect(allowed.ok).toBe(true); expect(JSON.stringify(allowed)).toContain('private test contents')
    expect(approve).not.toHaveBeenCalled()
  })
  it('does not write outside the workspace while approval is pending or denied, then executes after a one-shot approval', async () => {
    const externalTarget = path.join(path.dirname(workspaceRoot), `approved-external-${Date.now()}.txt`)
    try {
      let respond!: (value: approvalHosts.SettingsApprovalResult) => void
      const host = new approvalHosts.SettingsApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false, reviewer: { review: vi.fn() } })
      const approve = vi.spyOn(host, 'requestBuiltinTool').mockImplementation(() => new Promise(resolve => { respond = resolve }))
      vi.spyOn(approvalHosts, 'currentSettingsApprovalHost').mockReturnValue(host)
      const pending = executeFileWrite(externalTarget, 'requested contents')
      await vi.waitFor(() => expect(approve).toHaveBeenCalledOnce())
      expect(fs.existsSync(externalTarget)).toBe(false)
      expect(approve.mock.calls[0][0]).toMatchObject({ tool: 'file_write', arguments: { path: externalTarget, content: 'requested contents' } })
      respond({ approved: false, status: 'denied', message: 'Do not write.' })
      expect(await pending).toMatchObject({ ok: false, status: 'blocked' })
      expect(fs.existsSync(externalTarget)).toBe(false)
      approve.mockResolvedValue({ approved: true })
      expect(await executeFileWrite(externalTarget, 'requested contents')).toMatchObject({ ok: true })
      expect(fs.readFileSync(externalTarget, 'utf8')).toBe('requested contents')
    } finally {
      fs.rmSync(externalTarget, { force: true })
    }
  })
  it('emits frozen path-free commit evidence before file_write readback', async () => {
    const relativePath = 'effect-evidence.txt'
    const targetPath = path.join(workspaceRoot, relativePath)
    const content = 'committed before evidence readback'
    const sequence: string[] = []
    const originalReadFile = fs.readFile.bind(fs)
    let replaceCommitted = false
    interceptStagedFilePublication(targetPath, (commit) => {
      commit()
      replaceCommitted = true
    })
    vi.spyOn(fs, 'readFile').mockImplementation(((...args: Parameters<typeof fs.readFile>) => {
      const [file] = args
      if (replaceCommitted && typeof file === 'number') sequence.push('readback')
      return (originalReadFile as (...inner: unknown[]) => unknown)(...args)
    }) as typeof fs.readFile)
    let receivedEvidence: Parameters<FileMutationEffectCommittedCallback>[0] | undefined

    const outcome = await executeFileWrite(relativePath, content, (evidence) => {
      sequence.push('callback')
      receivedEvidence = evidence
    })

    const contentDigest = `sha1:${createHash('sha1').update(content).digest('hex')}`
    expect(outcome.ok).toBe(true)
    expect(sequence.slice(0, 2)).toEqual(['callback', 'readback'])
    expect(receivedEvidence).toEqual({
      contentDigest,
      evidenceCode: 'host_authorized_file_replace_committed',
      capability: 'file_write',
      created: true,
      byteLength: Buffer.byteLength(content),
    })
    expect(Object.keys(receivedEvidence ?? {}).sort()).toEqual([
      'byteLength',
      'capability',
      'contentDigest',
      'created',
      'evidenceCode',
    ])
    expect(Object.isFrozen(receivedEvidence)).toBe(true)
  })

  it.each([
    { capability: 'file_write' as const, initialContent: null, expectedContent: 'written once' },
    { capability: 'file_edit' as const, initialContent: 'before value', expectedContent: 'after value' },
  ])('does not retry $capability when its effect callback fails', async ({
    capability,
    initialContent,
    expectedContent,
  }) => {
    const relativePath = `effect-callback-failed-${capability}.txt`
    const targetPath = path.join(workspaceRoot, relativePath)
    if (initialContent !== null) {
      const preparation = await executeFileWrite(relativePath, initialContent)
      expect(preparation.ok).toBe(true)
    }
    const originalReadFile = fs.readFile.bind(fs)
    let replaceAttempts = 0
    let postCommitReadbacks = 0
    interceptStagedFilePublication(targetPath, (commit) => {
      replaceAttempts += 1
      commit()
    })
    vi.spyOn(fs, 'readFile').mockImplementation(((...args: Parameters<typeof fs.readFile>) => {
      const [file] = args
      if (replaceAttempts > 0 && typeof file === 'number') postCommitReadbacks += 1
      return (originalReadFile as (...inner: unknown[]) => unknown)(...args)
    }) as typeof fs.readFile)
    const callbackFailure = new Error('fault_injected_file_mutation_effect_callback_failure')
    const onFileMutationEffectCommitted = vi.fn<FileMutationEffectCommittedCallback>(() => {
      if (capability === 'file_edit') return Promise.reject(callbackFailure)
      throw callbackFailure
    })

    const outcome = capability === 'file_write'
      ? await executeFileWrite(relativePath, expectedContent, onFileMutationEffectCommitted)
      : await executeFileEdit(
          relativePath,
          initialContent as string,
          expectedContent,
          onFileMutationEffectCommitted,
        )

    expect(replaceAttempts).toBe(1)
    expect(postCommitReadbacks).toBe(0)
    expect(onFileMutationEffectCommitted).toHaveBeenCalledTimes(1)
    expect(onFileMutationEffectCommitted.mock.calls[0]?.[0]).toMatchObject({
      capability,
      evidenceCode: 'host_authorized_file_replace_committed',
      created: initialContent === null,
      byteLength: Buffer.byteLength(expectedContent),
    })
    expect(fs.readFileSync(targetPath, 'utf8')).toBe(expectedContent)
    expect(outcome).toMatchObject({
      ok: false,
      status: 'failed',
      error: 'fault_injected_file_mutation_effect_callback_failure',
      output: {
        data: {
          reasonCode: 'fault_injected_file_mutation_effect_callback_failure',
          effectState: 'effect_may_have_occurred',
          effectEvidenceCode: 'host_authorized_file_replace_committed',
        },
      },
      recoveryPolicy: {
        retryable: false,
        kind: 'workspace_file_observation_required',
      },
    })
    expect(failedAuditEvent(outcome)?.data).toMatchObject({
      targetStarted: true,
      effectState: 'effect_may_have_occurred',
      effectEvidenceCode: 'host_authorized_file_replace_committed',
    })
  })

  // The Windows case starts a real PowerShell process for file publication.
  it.each(
    process.platform === 'win32' ? ['link', 'windows-move'] : ['link'],
  )('does not retry when %s commits but its acknowledgement is lost', async (publication) => {
    const targetPath = path.join(workspaceRoot, 'replace-ack-lost.txt')
    let replaceAttempts = 0
    if (publication === 'windows-move') {
      const originalLink = fs.linkSync
      vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
        if (path.resolve(String(destination)) === targetPath) {
          throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
        }
        return originalLink(source, destination)
      })
      const originalSpawn = childProcess.spawnSync
      vi.spyOn(childProcess, 'spawnSync').mockImplementation(((command, args, options) => {
        replaceAttempts += 1
        const result = originalSpawn(command, args, options)
        expect(result.status).toBe(0)
        return { ...result, status: 1, stdout: '', stderr: 'fault_injected_replace_acknowledgement_lost' }
      }) as typeof childProcess.spawnSync)
    } else {
      interceptStagedFilePublication(targetPath, (commit) => {
        replaceAttempts += 1
        commit()
        throw new Error('fault_injected_replace_acknowledgement_lost')
      })
    }

    const outcome = await executeFileWrite('replace-ack-lost.txt', 'committed once')

    expect(replaceAttempts).toBe(1)
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('committed once')
    expect(fs.statSync(targetPath).nlink).toBe(1)
    expect(fs.readdirSync(workspaceRoot).filter((name) => name.startsWith('.hbs-write-')))
      .toEqual([])
    expect(outcome).toMatchObject({
      ok: false,
      status: 'failed',
      error: 'fault_injected_replace_acknowledgement_lost',
      output: {
        data: {
          reasonCode: 'fault_injected_replace_acknowledgement_lost',
          effectState: 'effect_may_have_occurred',
          effectEvidenceCode: 'host_authorized_file_replace_attempted',
        },
      },
      recoveryPolicy: {
        retryable: false,
        kind: 'workspace_file_observation_required',
      },
    })
    expect(failedAuditEvent(outcome)?.data).toMatchObject({
      targetStarted: true,
      effectState: 'effect_may_have_occurred',
      effectEvidenceCode: 'host_authorized_file_replace_attempted',
    })
  }, 30_000)

  it('settles a post-commit readback failure as non-retryable with commit evidence', async () => {
    const targetPath = path.join(workspaceRoot, 'readback-failed.txt')
    const originalReadFile = fs.readFile.bind(fs)
    let injected = false
    vi.spyOn(fs, 'readFile').mockImplementation(((...args: Parameters<typeof fs.readFile>) => {
      const [file] = args
      const callback = args.at(-1)
      if (!injected && typeof file === 'number' && typeof callback === 'function') {
        injected = true
        ;(callback as (error: Error | null) => void)(new Error('fault_injected_post_commit_readback_failure'))
        return
      }
      return (originalReadFile as (...inner: unknown[]) => unknown)(...args)
    }) as typeof fs.readFile)

    const outcome = await executeFileWrite('readback-failed.txt', 'committed before readback')

    expect(injected).toBe(true)
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('committed before readback')
    expect(outcome).toMatchObject({
      ok: false,
      status: 'failed',
      error: 'fault_injected_post_commit_readback_failure',
      output: {
        data: {
          effectState: 'effect_may_have_occurred',
          effectEvidenceCode: 'host_authorized_file_replace_committed',
        },
      },
      recoveryPolicy: { retryable: false },
    })
    expect(failedAuditEvent(outcome)?.data).toMatchObject({
      targetStarted: true,
      effectEvidenceCode: 'host_authorized_file_replace_committed',
    })
  })

  it('keeps a pre-commit staging failure retryable and marks the target not started', async () => {
    const targetPath = path.join(workspaceRoot, 'pre-commit-failed.txt')
    let fsyncAttempts = 0
    vi.spyOn(fs, 'fsync').mockImplementation(((_fd: number, callback: fs.NoParamCallback) => {
      fsyncAttempts += 1
      callback(new Error('fault_injected_pre_commit_staging_failure'))
    }) as typeof fs.fsync)
    const renameSpy = vi.spyOn(fs, 'renameSync')
    const linkSpy = vi.spyOn(fs, 'linkSync')

    const outcome = await executeFileWrite('pre-commit-failed.txt', 'never committed')

    expect(fsyncAttempts).toBe(1)
    expect(renameSpy).not.toHaveBeenCalled()
    expect(linkSpy).not.toHaveBeenCalled()
    expect(fs.existsSync(targetPath)).toBe(false)
    expect(outcome).toMatchObject({
      ok: false,
      status: 'failed',
      error: 'fault_injected_pre_commit_staging_failure',
      output: {
        data: {
          reasonCode: 'fault_injected_pre_commit_staging_failure',
          effectState: 'not_started',
          effectEvidenceCode: 'host_authorized_file_replace_not_started',
        },
      },
      recoveryPolicy: { retryable: true },
    })
    expect(failedAuditEvent(outcome)?.data).toMatchObject({
      targetStarted: false,
      effectState: 'not_started',
      effectEvidenceCode: 'host_authorized_file_replace_not_started',
    })
  })

  it('preserves sanitized errno, syscall, and causeCode in the tool envelope without leaking host paths', async () => {
    const realOpenSync = fs.openSync
    vi.spyOn(fs, 'openSync').mockImplementation(((targetPath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
      if (typeof targetPath === 'string' && path.basename(targetPath).startsWith('.hbs-write-')) {
        const erofs = Object.assign(
          new Error(`EROFS: read-only file system, open '${targetPath}'`),
          {
            code: 'EROFS',
            syscall: 'open',
            path: targetPath,
          },
        )
        throw erofs
      }
      return mode !== undefined && mode !== null
        ? realOpenSync(targetPath, flags, mode)
        : realOpenSync(targetPath, flags)
    }) as typeof fs.openSync)

    const outcome = await executeFileWrite('readonly-failure.txt', 'blocked by erofs')
    expect(outcome).toMatchObject({
      ok: false,
      status: 'failed',
      output: {
        data: {
          status: 'failed',
          reasonCode: 'host_authorized_file_mutation_not_started',
          causeCode: 'erofs',
          errno: 'EROFS',
          syscall: 'open',
          message: 'Filesystem operation (open) failed with EROFS.',
          targetStarted: false,
          effectState: 'not_started',
          effectEvidenceCode: 'host_authorized_file_replace_not_started',
        },
      },
      recoveryPolicy: {
        retryable: true,
        summary: 'Filesystem operation (open) failed with EROFS.',
      },
    })

    const projected = projectWorkspaceFileOutputForModel(outcome.output)
    expect(projected).toMatchObject({
      ok: false,
      data: {
        reasonCode: 'host_authorized_file_mutation_not_started',
        causeCode: 'erofs',
        errno: 'EROFS',
        syscall: 'open',
        message: 'Filesystem operation (open) failed with EROFS.',
        targetStarted: false,
      },
    })
    expect(JSON.stringify(projected)).not.toContain(workspaceRoot)
  })
})
