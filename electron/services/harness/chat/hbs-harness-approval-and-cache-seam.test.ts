// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const approvalTestState = vi.hoisted(() => ({
  environments: new WeakSet<object>(),
  stubExternalReviewEvidence: false,
}))

vi.mock(
  '../../tools/permissions/approval-reviewer-read-only-environment',
  async (importOriginal) => {
    const actual = await importOriginal<typeof import(
      '../../tools/permissions/approval-reviewer-read-only-environment'
    )>()
    return {
      ...actual,
      isIssuedApprovalReviewerReadOnlyEnvironment(value: unknown) {
        return actual.isIssuedApprovalReviewerReadOnlyEnvironment(value)
          || (Boolean(value)
            && typeof value === 'object'
            && approvalTestState.environments.has(value as object))
      },
    }
  },
)

vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

vi.mock('../../tools/permissions/approval-review-turn-binding', async (original) => {
  const actual = await original<typeof import('../../tools/permissions/approval-review-turn-binding')>()
  return {
    ...actual,
    captureHbsApprovalReviewEvidence: (
      binding: import('../../tools/permissions/approval-review-turn-binding').ResolvedHbsApprovalReviewTurnBinding,
    ) => (
      approvalTestState.stubExternalReviewEvidence
        ? actual.issueHbsApprovalReviewEvidenceFromMainSnapshot(
            binding,
            binding.reviewBoundarySource.boundUserContextRows.map((row) => ({
              id: row.messageId,
              sessionId: binding.sessionId,
              role: 'user' as const,
              content: row.content,
              timestamp: row.timestamp,
              isComplete: true,
            })),
          )
        : actual.captureHbsApprovalReviewEvidence(binding)
    ),
    revalidateHbsApprovalReviewEvidence: (
      ...args: Parameters<typeof actual.revalidateHbsApprovalReviewEvidence>
    ) => (
      approvalTestState.stubExternalReviewEvidence
        ? true
        : actual.revalidateHbsApprovalReviewEvidence(...args)
    ),
  }
})

vi.mock('../../tools/programmatic/programmatic-runtime', () => ({ runProgrammaticCode: vi.fn() }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
  type HarnessTool,
  type HarnessToolExecutionContext,
  type HarnessToolResolverContext,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import {
  HBS_TOOL_APPROVAL_REQUESTED_CHANNEL,
  type HbsToolApprovalRequestedEvent,
} from '@shared/permissions/toolApprovals'
import { mergeProviderMessageMetadata } from '@shared/providers/messageMetadataMerge'
import { OpenAICompatibleProviderTurnAssembler } from '@shared/providers/openai-compatible/openai-compatible-provider-turn'
import type { RuntimePromptImageMediaType } from '@shared/runtime/context/runtimePromptImage'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { projectChatDispatchPermissionPrompt } from '../../chat/dispatch/chat-dispatch-prompt-runtime'
import { SettingsApprovalHost, installSettingsApprovalHost } from '../../config/settings-approval-host'
import { FileBatchStore } from '../../persistence/database/file-batch-store'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import * as providerImages from '../../providers/assets/provider-image-sidecar'
import { invalidViewImageFixtures } from '../../providers/assets/test-support/view-image-fixtures'
import { codexTokenUsageChunk } from '../../providers/cli/codex-usage'
import { installDirectApiHostToolRuntimePort } from '../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { createHbsModelApprovalReviewer } from '../../tools/permissions/approval-reviewer'
import type { ApprovalReviewerReadOnlyEnvironment } from '../../tools/permissions/approval-reviewer-read-only-environment'
import { buildApprovalReviewerReadOnlyToolDefinitions } from '../../tools/permissions/approval-reviewer-read-only-tool-definitions'
import { HumanToolApprovalHost, installHumanToolApprovalHost } from '../../tools/permissions/human-tool-approval-host'
import { resolveMainHbsWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { clearSessionOutOfBoundsGrants } from '../../tools/permissions/session-out-of-bounds-grants'
import {
  createHbsTurnPermissionState,
  issueTestHbsSessionSecurityInstanceSnapshot,
  resetTestHbsSessionSecurityInstances,
} from '../../tools/permissions/test-support/create-turn-permission-state'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../../tools/permissions/trusted-permission-profile-catalog'
import {
  isIssuedHbsTurnPermissionState,
  projectHbsDeferredTurnPermissionDescriptor,
} from '../../tools/permissions/turn-permission-state'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { FileBatchService, installFileBatchService } from '../../tools/workspace-files/file-batch-service'
import {
  createMainOwnedWorkspaceFilesystemAuthorityPort,
  issueMainOwnedWorkspaceContext,
} from '../../workspace/files/workspace-filesystem-authority-composition'
import { installWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { createDirectApiHostToolRuntimeHost } from '../runtime-control/direct-api-host-tool-runtime-host'
import { createMainHostDurableExecutionObserver } from '../runtime-control/main-host-durable-execution-observer'
import { createRuntimeDurableExecutionStore } from '../runtime-control/runtime-durable-execution-store'
import { createHbsHarnessApprovalReviewerToolResolver } from './hbs-harness-approval-reviewer-tools'
import {
  createHbsHarnessProgrammaticToolBinding,
  createHbsHarnessWorkspaceRuntimeToolBinding,
  orderHbsToolDeclarations,
} from './hbs-harness-workspace-runtime-tools'

const SESSION_ID = 'review-session'
const TURN_ID = 'review-turn'
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

type ExecuteEnvironment = ApprovalReviewerReadOnlyEnvironment['execute']

function issuedEnvironment(
  execute: ExecuteEnvironment,
): Readonly<ApprovalReviewerReadOnlyEnvironment> {
  const environment: Readonly<ApprovalReviewerReadOnlyEnvironment> = Object.freeze({
    owner: 'main-approval-reviewer' as const,
    sessionId: 'parent-session',
    parentTurnId: 'parent-turn',
    workspaceRoot: 'D:\\workspace',
    deadlineAt: '2099-01-01T00:00:00.000Z',
    network: 'parent-restricted-or-offline' as const,
    execute,
    close: vi.fn(async () => undefined),
  })
  approvalTestState.environments.add(environment)
  return environment
}

function sessionSnapshot(): HarnessSessionSnapshot {
  return Object.freeze({
    schemaVersion: 1 as const,
    id: SESSION_ID,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    messages: Object.freeze([]),
    turns: Object.freeze([Object.freeze({
      id: TURN_ID,
      status: 'running' as const,
      startedAt: 1,
      inputMessageId: 'user-1',
      outputMessageIds: Object.freeze([]),
      runtimeId: 'runtime-1',
    })]),
    contextCheckpoints: Object.freeze([]),
  })
}

function resolverContext(): HarnessToolResolverContext {
  return {
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    session: sessionSnapshot(),
    signal: new AbortController().signal,
  }
}

function executionContext(
  toolName: string,
  overrides: Partial<HarnessToolExecutionContext> = {},
): HarnessToolExecutionContext {
  return {
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    modelTurn: 1,
    callId: `call-${toolName}`,
    arguments: toolName === 'view_image'
      ? { path: 'map.png' }
      : { cmd: 'git status' },
    signal: new AbortController().signal,
    ...overrides,
  }
}

async function resolveTools(
  environment: Readonly<ApprovalReviewerReadOnlyEnvironment>,
  allowedTools: readonly string[],
  providerImageMediaTypes: readonly RuntimePromptImageMediaType[] = (
    allowedTools.includes('view_image') ? ['image/png'] : []
  ),
): Promise<readonly Readonly<HarnessTool>[]> {
  const resolver = createHbsHarnessApprovalReviewerToolResolver({
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    allowedTools,
    ...(providerImageMediaTypes.length === 0 ? {} : { providerImageMediaTypes }),
    environment,
  })
  return await resolver(resolverContext())
}

describe('HBS Harness approval-reviewer tools', () => {
  it('shares the exact reviewer definitions with the Core resolver', async () => {
    const environment = issuedEnvironment(vi.fn<ExecuteEnvironment>())
    const allowedTools = ['view_image', 'exec_command', 'unrelated']

    const shared = buildApprovalReviewerReadOnlyToolDefinitions({
      allowedTools,
      environment,
    })
    const core = await resolveTools(environment, allowedTools)

    expect(shared.map((definition) => definition.name)).toEqual([
      'exec_command',
      'view_image',
    ])
    expect(core.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }))).toEqual(shared)
    expect(core.every((tool) => tool.concurrency === 'serial')).toBe(true)
  })

  it('requires an issued environment even when no tools are requested', () => {
    const forged = {
      owner: 'main-approval-reviewer',
      execute: vi.fn(),
      close: vi.fn(),
    } as unknown as Readonly<ApprovalReviewerReadOnlyEnvironment>

    expect(() => createHbsHarnessApprovalReviewerToolResolver({
      sessionId: SESSION_ID,
      turnId: TURN_ID,
      allowedTools: [],
      environment: forged,
    })).toThrow('issued approval-reviewer')
  })

  it('requires an exact Provider media subset whenever view_image is exposed', () => {
    const environment = issuedEnvironment(vi.fn<ExecuteEnvironment>())

    expect(() => createHbsHarnessApprovalReviewerToolResolver({
      sessionId: SESSION_ID,
      turnId: TURN_ID,
      allowedTools: ['view_image'],
      environment,
    })).toThrow('exact Provider media subset')
  })

  it('exposes only the exact serial allowlist and safely projects one memoized execution', async () => {
    const cyclic: Record<string, unknown> = {
      output: 'clean',
      authorization: 'Bearer secret',
      nested: {
        api_key: 'secret',
        receipt: 'host receipt',
        retained: 'yes',
      },
    }
    cyclic.self = cyclic
    const execute = vi.fn<ExecuteEnvironment>(async () => Object.freeze({
      result: Object.freeze({
        status: 'completed' as const,
        providerData: cyclic,
      }),
    }))
    const environment = issuedEnvironment(execute)
    const tools = await resolveTools(environment, [
      'control_command',
      'exec_command',
      'unknown_tool',
    ])

    expect(tools.map((tool) => ({ name: tool.name, concurrency: tool.concurrency }))).toEqual([
      { name: 'exec_command', concurrency: 'serial' },
      { name: 'control_command', concurrency: 'serial' },
    ])
    const tool = tools[0]!
    const context = executionContext(tool.name)
    const [first, replay] = await Promise.all([
      tool.execute(context),
      tool.execute(context),
    ])

    expect(first).toBe(replay)
    expect(execute).toHaveBeenCalledOnce()
    expect(execute).toHaveBeenCalledWith({
      toolName: 'exec_command',
      callId: 'call-exec_command',
      args: { cmd: 'git status' },
      signal: context.signal,
    })
    expect(environment.close).not.toHaveBeenCalled()
    const projected = JSON.parse(first.content[0]?.type === 'text'
      ? first.content[0].text
      : '{}') as Record<string, unknown>
    expect(projected).toMatchObject({
      ok: true,
      status: 'completed',
      toolName: 'exec_command',
      data: {
        output: 'clean',
        nested: { retained: 'yes' },
      },
    })
    expect(JSON.stringify(projected)).not.toContain('secret')
    expect(JSON.stringify(projected)).not.toContain('receipt')
    expect(JSON.stringify(projected)).not.toContain('authorization')
  })

  it('returns complete evidence indexes and full text through the issued reviewer resolver', async () => {
    const providerData = {
      complete: true,
      content: '界'.repeat(2 * 1024 * 1024 + 1) + '😀 ending',
      entries: Array.from({ length: 300 }, (_, index) => ({ index, label: 'entry-' + index })),
      fields: Object.fromEntries(Array.from({ length: 300 }, (_, index) => [
        'k'.repeat(512) + index, index,
      ])),
    }
    const execute = vi.fn<ExecuteEnvironment>(async () => Object.freeze({
      result: Object.freeze({
        status: 'completed' as const,
        providerData,
      }),
    }))
    const [tool] = await resolveTools(issuedEnvironment(execute), ['read_review_evidence'])
    const result = await tool!.execute(executionContext('read_review_evidence', { arguments: { index: 0 } }))
    const text = result.content[0]?.type === 'text' ? result.content[0].text : ''

    expect(() => JSON.parse(text)).not.toThrow()
    expect(JSON.parse(text)).toMatchObject({ ok: true, status: 'completed', data: providerData })
  })

  it('preserves independent tool results without the removed per-batch text budget', async () => {
    const execute = vi.fn<ExecuteEnvironment>(async () => Object.freeze({
      result: Object.freeze({
        status: 'completed' as const,
        providerData: Object.freeze({ output: '界'.repeat(20_000) }),
      }),
    }))
    const [tool] = await resolveTools(issuedEnvironment(execute), ['exec_command'])
    const firstTurnResults = []
    for (let index = 0; index < 8; index += 1) {
      firstTurnResults.push(await tool!.execute(executionContext('exec_command', {
        callId: `turn-one-call-${index}`,
        arguments: { cmd: `Get-Item item-${index}` },
      })))
    }
    const resultTextBytes = (result: Awaited<ReturnType<HarnessTool['execute']>>) => (
      result.content.reduce((total, part) => (
        part.type === 'text' ? total + Buffer.byteLength(part.text, 'utf8') : total
      ), 0)
    )
    const firstTurnBytes = firstTurnResults.map(resultTextBytes)

    expect(firstTurnBytes).toHaveLength(8)
    expect(firstTurnBytes.every((bytes) => bytes > 8 * 1024)).toBe(true)
    expect(firstTurnBytes.reduce((total, bytes) => total + bytes, 0)).toBeGreaterThan(
      64 * 1024,
    )
    expect(firstTurnResults.every((result) => result.content.some((part) => (
      part.type === 'text' && part.text.length > 0
    )))).toBe(true)

    const nextTurnResult = await tool!.execute(executionContext('exec_command', {
      modelTurn: 2,
      callId: 'turn-two-call-0',
      arguments: { cmd: 'Get-Item next-turn' },
    }))
    expect(resultTextBytes(nextTurnResult)).toBe(firstTurnBytes[0])
    expect(nextTurnResult.content.some((part) => (
      part.type === 'text' && part.text.length > 0
    ))).toBe(true)
    expect(execute).toHaveBeenCalledTimes(9)
  })

  it('projects a validated image to portable Core content and clears Host bytes', async () => {
    const imageBytes = Buffer.from(PNG_BASE64, 'base64')
    const execute = vi.fn<ExecuteEnvironment>(async () => Object.freeze({
      result: Object.freeze({
        status: 'completed' as const,
        providerData: Object.freeze({ path: 'map.png', imageAvailable: true }),
      }),
      imageBytes,
    }))
    const [tool] = await resolveTools(issuedEnvironment(execute), ['view_image'])
    const result = await tool!.execute(executionContext('view_image'))

    expect(result.status).toBe('completed')
    expect(result.content).toHaveLength(2)
    expect(result.content[1]).toEqual({
      type: 'image',
      source: {
        type: 'base64',
        mediaType: 'image/png',
        data: PNG_BASE64,
      },
      detail: 'auto',
      width: 1,
      height: 1,
    })
    const modelData = JSON.parse(result.content[0]?.type === 'text'
      ? result.content[0].text
      : '{}') as { data?: Record<string, unknown> }
    expect(modelData.data).toMatchObject({
      path: 'map.png',
      imageAvailable: true,
      mediaType: 'image/png',
      width: 1,
      height: 1,
    })
    expect([...imageBytes]).toEqual(new Array(imageBytes.byteLength).fill(0))
  })

  it('fails closed and clears bytes when Reviewer media is invalid', async () => {
    const imageBytes = Buffer.from('not-an-image')
    const execute = vi.fn<ExecuteEnvironment>(async () => Object.freeze({
      result: Object.freeze({ status: 'completed' as const }),
      imageBytes,
    }))
    const [tool] = await resolveTools(issuedEnvironment(execute), ['view_image'])
    const result = await tool!.execute(executionContext('view_image'))

    expect(result).toMatchObject({
      status: 'failed',
      retryable: false,
      metadata: { reasonCode: 'approval_reviewer_view_image_invalid_media' },
    })
    expect([...imageBytes]).toEqual(new Array(imageBytes.byteLength).fill(0))
  })

  it.each(invalidViewImageFixtures)('rejects undecodable Reviewer media and clears private bytes: $name', async fixture => {
    const imageBytes = Buffer.from(fixture.base64, 'base64')
    const execute = vi.fn<ExecuteEnvironment>(async () => Object.freeze({
      result: Object.freeze({ status: 'completed' as const }), imageBytes,
    }))
    const [tool] = await resolveTools(issuedEnvironment(execute), ['view_image'], [fixture.mediaType])
    const result = await tool!.execute(executionContext('view_image'))
    expect(result).toMatchObject({ status: 'failed', metadata: { reasonCode: 'approval_reviewer_view_image_invalid_media' } })
    expect(result.content.every(part => part.type === 'text')).toBe(true)
    expect(imageBytes.every(byte => byte === 0)).toBe(true)
  })

  it('fails closed and clears bytes outside the captured Provider media subset', async () => {
    const imageBytes = Buffer.from(PNG_BASE64, 'base64')
    const execute = vi.fn<ExecuteEnvironment>(async () => Object.freeze({
      result: Object.freeze({ status: 'completed' as const }),
      imageBytes,
    }))
    const [tool] = await resolveTools(
      issuedEnvironment(execute),
      ['view_image'],
      ['image/jpeg'],
    )
    const result = await tool!.execute(executionContext('view_image'))

    expect(result).toMatchObject({
      status: 'failed',
      retryable: false,
      metadata: { reasonCode: 'approval_reviewer_view_image_media_type_unsupported' },
    })
    expect([...imageBytes]).toEqual(new Array(imageBytes.byteLength).fill(0))
  })

  it('forwards cancellation and never closes the caller-owned environment', async () => {
    const execute = vi.fn<ExecuteEnvironment>(async (request) => {
      await new Promise<void>((resolve) => {
        if (request.signal?.aborted) resolve()
        else request.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      return Object.freeze({
        result: Object.freeze({
          status: 'unavailable' as const,
          reasonCode: 'approval_reviewer_environment_closed',
        }),
      })
    })
    const environment = issuedEnvironment(execute)
    const [tool] = await resolveTools(environment, ['exec_command'])
    const controller = new AbortController()
    const pending = tool!.execute(executionContext('exec_command', {
      signal: controller.signal,
    }))
    await Promise.resolve()
    controller.abort()

    await expect(pending).resolves.toMatchObject({
      status: 'cancelled',
      retryable: false,
      metadata: { reasonCode: 'approval_reviewer_tool_cancelled' },
    })
    expect(execute.mock.calls[0]?.[0].signal).toBe(controller.signal)
    expect(environment.close).not.toHaveBeenCalled()
  })

  it('discards decoded Reviewer media when cancelled before handoff', async () => {
    const imageBytes = Buffer.from(PNG_BASE64, 'base64')
    const execute = vi.fn<ExecuteEnvironment>(async () => ({ result: { status: 'completed' }, imageBytes }))
    const [tool] = await resolveTools(issuedEnvironment(execute), ['view_image'])
    let signalStarted!: () => void, resume!: () => void
    const started = new Promise<void>(resolve => { signalStarted = resolve })
    const resumed = new Promise<void>(resolve => { resume = resolve })
    const controller = new AbortController()
    const decode = providerImages.createDecodedProviderImageSidecar
    const spy = vi.spyOn(providerImages, 'createDecodedProviderImageSidecar').mockImplementationOnce(async bytes => {
      signalStarted()
      const sidecar = await decode(bytes)
      await resumed
      return sidecar
    })
    try {
      const pending = tool!.execute(executionContext('view_image', { signal: controller.signal }))
      await started
      controller.abort()
      resume()
      const result = await pending
      expect(result).toMatchObject({ status: 'cancelled', metadata: { reasonCode: 'approval_reviewer_tool_cancelled' } })
      expect(result.content.every(part => part.type === 'text')).toBe(true)
      expect(imageBytes.every(byte => byte === 0)).toBe(true)
    } finally { resume(); spy.mockRestore() }
  })

  it('passes an image above the former universal 5 MiB cutoff and clears its private bytes', async () => {
    const original = Buffer.from(PNG_BASE64, 'base64')
    const padding = Buffer.alloc(6 * 1024 * 1024 + 12, 97)
    padding.writeUInt32BE(padding.length - 12, 0)
    padding.write('tEXt', 4)
    padding.write('note\0', 8)
    let crc = 0xffffffff
    for (const byte of padding.subarray(4, -4)) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    padding.writeUInt32BE((crc ^ 0xffffffff) >>> 0, padding.length - 4)
    const imageBytes = Buffer.concat([original.subarray(0, -12), padding, original.subarray(-12)])
    const byteLength = imageBytes.length
    const execute = vi.fn<ExecuteEnvironment>(async () => ({ result: { status: 'completed', providerData: { path: 'large.png' } }, imageBytes }))
    const [tool] = await resolveTools(issuedEnvironment(execute), ['view_image'])
    const result = await tool!.execute(executionContext('view_image'))
    expect(result.status).toBe('completed')
    const image = result.content.find((part) => part.type === 'image')
    expect(image?.source.type).toBe('base64')
    if (image?.source.type === 'base64') expect(Buffer.from(image.source.data, 'base64')).toHaveLength(byteLength)
    expect(imageBytes.every((byte) => byte === 0)).toBe(true)
  })
})

describe('external file reads and edits through Core and current permissions', () => {
  beforeEach(() => {
    approvalTestState.stubExternalReviewEvidence = true
  })

  afterEach(() => {
    approvalTestState.stubExternalReviewEvidence = false
    clearSessionOutOfBoundsGrants()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each(['allow_once', 'reject', 'stop', 'reviewer_allow', 'reviewer_deny', 'never', 'granular_denied'] as const)('applies %s to external read/edit and returns its real outcome', async (decision) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const parent = path.resolve('.tmp/test-artifacts/external-file-approval')
    fs.mkdirSync(parent, { recursive: true })
    const directory = fs.mkdtempSync(path.join(parent, `${decision}-`))
    const root = path.join(directory, 'project'), externalDir = path.join(directory, 'outside'), target = path.join(externalDir, 'external.txt')
    fs.mkdirSync(root); fs.mkdirSync(externalDir); fs.writeFileSync(target, 'alpha')
    const sessionId = `external-${decision}`, turnId = 'turn'
    const automatic = decision === 'reviewer_allow' || decision === 'reviewer_deny'
    const succeeds = decision === 'allow_once' || decision === 'reviewer_allow'
    const workspaces = [{ id: 'project', name: 'Fixture', branch: '', path: root, sessionId }]
    const bound = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [root], registeredWorkspaces: workspaces })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const state = createHbsTurnPermissionState({
      sessionId, turnId, workspaceBinding: bound.binding, sourceEnvironment: {},
      selection: {
        schemaVersion: 1, sessionId, profileId: ':workspace', modeId: automatic ? 'approve_for_me' : 'request',
        ...(decision === 'granular_denied' ? { granularApprovalPolicy: { granular: { sandbox_approval: false, rules: true, mcp_elicitations: true, skill_approval: false, request_permissions: false } } } : {}),
        approvalPolicy: decision === 'never' ? 'never' : 'on-request', approvalReviewer: automatic ? 'reviewer' : 'user', revision: 1, source: 'session-metadata',
      },
    })
    if (state.status !== 'ready') throw new Error(state.reasonCode)
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => workspaces })
    const release = installWorkspaceFilesystemAuthorityPort(authority)
    installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
    const context = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => workspaces }, { workspaceId: 'project', folderPath: root, accessMode: 'workspace-write', sessionId })
    const database = new Database(':memory:')
    const store = createRuntimeDurableExecutionStore(database); store.ensureSchema()
    const observer = createMainHostDurableExecutionObserver({ store })
    const cardQueue: HbsToolApprovalRequestedEvent[] = []
    let notifyCard: ((event: HbsToolApprovalRequestedEvent) => void) | null = null
    const nextCard = () => cardQueue.length > 0
      ? Promise.resolve(cardQueue.shift()!)
      : new Promise<HbsToolApprovalRequestedEvent>((resolve) => { notifyCard = resolve })
    const window = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), {
        send: (channel: string, event: HbsToolApprovalRequestedEvent) => {
          if (channel !== HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) return
          if (notifyCard) { const resolve = notifyCard; notifyCard = null; resolve(event) } else cardQueue.push(event)
        },
      }),
      isDestroyed: () => false,
    }) as unknown as BrowserWindow
    const human = new HumanToolApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true })
    installHumanToolApprovalHost(human)
    const complete = vi.fn<Parameters<typeof createHbsModelApprovalReviewer>[0]['complete']>(async () => decision === 'reviewer_deny'
      ? '{"risk_level":"high","user_authorization":"low","outcome":"deny","rationale":"Not authorized."}' : '{"outcome":"allow"}')
    const approval = new SettingsApprovalHost({
      getMainWindow: () => window, isWindowTrusted: () => true,
      reviewer: createHbsModelApprovalReviewer({ complete }),
    })
    installSettingsApprovalHost(approval)
    const controller = new AbortController(), requests: HarnessModelRequest[] = []
    const tools = ['file_read', 'file_edit'] as const
    const binding = createHbsHarnessWorkspaceRuntimeToolBinding({
      sessionId, turnId,
      runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId), permissionState: state.state,
      executionContext: context, workspacePath: root, capabilityEntries: tools.map((name) => createBuiltinCapability(name)), executableToolNames: tools,
      resolveDurableExecutionObserver: () => observer, recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' } }),
    })
    const core = createHarnessCore({
      resolveTools: binding.resolveTools, config: { timeout: { toolMs: 1_000 } },
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            const args: JsonObject = { path: target }
            yield { type: 'tool_call', call: { id: 'read', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
          } else if (requests.length === 2 && succeeds) {
            const args: JsonObject = { path: target, edits: [{ old_string: 'alpha', new_string: 'beta' }] }
            yield { type: 'tool_call', call: { id: 'edit', name: 'edit', arguments: args, argumentsJson: JSON.stringify(args) } }
          } else { yield { type: 'text_delta', delta: 'Continue after the actual result.' } }
          yield { type: 'done' }
        },
      },
    })
    const done = (async () => { for await (const _event of core.runTurn({ sessionId, turnId, signal: controller.signal, message: [{ type: 'text', text: `Change ${target} from alpha to beta.` }] })) { /* consume */ } })()
    try {
      if (decision === 'allow_once' || decision === 'reject' || decision === 'stop') {
        const readCard = await Promise.race([nextCard(), done.then(() => { throw new Error('Turn completed before external read approval') })])
        expect(readCard).toMatchObject({
          toolName: 'file_read', requestKind: 'builtin_tool', allowSessionRemember: true,
          sessionRememberKind: 'directory', sessionRememberTarget: fs.realpathSync.native(externalDir),
          arguments: { path: fs.realpathSync.native(target) },
        })
        await vi.advanceTimersByTimeAsync(60_000)
        expect(requests).toHaveLength(1)
        if (decision === 'stop') controller.abort()
        else human.respond({ requestId: readCard.requestId, decision })
        if (decision === 'allow_once') {
          const editCard = await Promise.race([nextCard(), done.then(() => { throw new Error('Turn completed before external edit approval') })])
          expect(editCard).toMatchObject({
            toolName: 'file_edit', requestKind: 'builtin_tool', allowSessionRemember: true,
            sessionRememberKind: 'directory', sessionRememberTarget: fs.realpathSync.native(externalDir),
            arguments: { path: fs.realpathSync.native(target) },
          })
          human.respond({ requestId: editCard.requestId, decision: 'allow_once' })
        }
      }
      await done
      expect(fs.readFileSync(target, 'utf8')).toBe(succeeds ? 'beta' : 'alpha')
      const snapshot = (await core.getSession(sessionId))!
      const readResult = snapshot.messages.find((message) => message.toolResult?.callId === 'read')!
      expect(readResult.toolResult?.status).toBe(succeeds ? 'completed' : decision === 'stop' ? 'cancelled' : 'failed')
      if (succeeds) {
        const editResult = snapshot.messages.find((message) => message.toolResult?.callId === 'edit')!
        expect(editResult.toolResult?.status).toBe('completed')
      }
      expect(requests).toHaveLength(succeeds ? 3 : decision === 'stop' ? 1 : 2)
      if (automatic) {
        expect(complete).toHaveBeenCalledTimes(decision === 'reviewer_allow' ? 2 : 1)
        expect(complete.mock.calls[0]![0].userPrompt).toContain('file_read')
      } else expect(complete).not.toHaveBeenCalled()
    } finally {
      controller.abort(); human.cancelAll(); approval.cancelAll(); await done
      authority.releaseContext(context); release(); database.close()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('remembers external folder read and write grants for the rest of the conversation', async () => {
    const parent = path.resolve('.tmp/test-artifacts/external-file-approval')
    fs.mkdirSync(parent, { recursive: true })
    const directory = fs.mkdtempSync(path.join(parent, 'session-grant-'))
    const root = path.join(directory, 'project'), externalDir = path.join(directory, 'shared-docs')
    const firstFile = path.join(externalDir, 'one.txt'), secondFile = path.join(externalDir, 'two.txt')
    fs.mkdirSync(root); fs.mkdirSync(externalDir)
    fs.writeFileSync(firstFile, 'one'); fs.writeFileSync(secondFile, 'two')
    const sessionId = 'external-session-grant', turnId = 'turn-grant'
    const workspaces = [{ id: 'project', name: 'Fixture', branch: '', path: root, sessionId }]
    const bound = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [root], registeredWorkspaces: workspaces })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const state = createHbsTurnPermissionState({
      sessionId, turnId, workspaceBinding: bound.binding, sourceEnvironment: {},
      selection: { schemaVersion: 1, sessionId, profileId: ':workspace', modeId: 'request', approvalPolicy: 'on-request', approvalReviewer: 'user', revision: 1, source: 'session-metadata' },
    })
    if (state.status !== 'ready') throw new Error(state.reasonCode)
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => workspaces })
    const release = installWorkspaceFilesystemAuthorityPort(authority)
    installDirectApiHostToolRuntimePort(createDirectApiHostToolRuntimeHost())
    const context = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => workspaces }, { workspaceId: 'project', folderPath: root, accessMode: 'workspace-write', sessionId })
    const database = new Database(':memory:')
    const store = createRuntimeDurableExecutionStore(database); store.ensureSchema()
    const observer = createMainHostDurableExecutionObserver({ store })
    const cardQueue: HbsToolApprovalRequestedEvent[] = []
    let notifyCard: ((event: HbsToolApprovalRequestedEvent) => void) | null = null
    const nextCard = () => cardQueue.length > 0
      ? Promise.resolve(cardQueue.shift()!)
      : new Promise<HbsToolApprovalRequestedEvent>((resolve) => { notifyCard = resolve })
    const window = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), {
        send: (channel: string, event: HbsToolApprovalRequestedEvent) => {
          if (channel !== HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) return
          if (notifyCard) { const resolve = notifyCard; notifyCard = null; resolve(event) } else cardQueue.push(event)
        },
      }),
      isDestroyed: () => false,
    }) as unknown as BrowserWindow
    const human = new HumanToolApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true })
    installHumanToolApprovalHost(human)
    const approval = new SettingsApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true, reviewer: createHbsModelApprovalReviewer({ complete: vi.fn() }) })
    installSettingsApprovalHost(approval)
    const controller = new AbortController()
    const tools = ['file_read', 'file_edit'] as const
    const binding = createHbsHarnessWorkspaceRuntimeToolBinding({
      sessionId, turnId,
      runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId), permissionState: state.state,
      executionContext: context, workspacePath: root, capabilityEntries: tools.map((name) => createBuiltinCapability(name)), executableToolNames: tools,
      resolveDurableExecutionObserver: () => observer, recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' } }),
    })
    let step = 0
    const core = createHarnessCore({
      resolveTools: binding.resolveTools, config: { timeout: { toolMs: 5_000 } },
      model: {
        async *stream() {
          step += 1
          if (step === 1) {
            const args: JsonObject = { path: firstFile }
            yield { type: 'tool_call', call: { id: 'read-1', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
          } else if (step === 2) {
            const args: JsonObject = { path: secondFile }
            yield { type: 'tool_call', call: { id: 'read-2', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
          } else if (step === 3) {
            const args: JsonObject = { path: firstFile, edits: [{ old_string: 'one', new_string: 'ONE' }] }
            yield { type: 'tool_call', call: { id: 'edit-1', name: 'edit', arguments: args, argumentsJson: JSON.stringify(args) } }
          } else if (step === 4) {
            const args: JsonObject = { path: secondFile, edits: [{ old_string: 'two', new_string: 'TWO' }] }
            yield { type: 'tool_call', call: { id: 'edit-2', name: 'edit', arguments: args, argumentsJson: JSON.stringify(args) } }
          } else {
            yield { type: 'text_delta', delta: 'Done.' }
          }
          yield { type: 'done' }
        },
      },
    })
    const done = (async () => { for await (const _event of core.runTurn({ sessionId, turnId, signal: controller.signal, message: [{ type: 'text', text: 'Read and update shared docs.' }] })) { /* consume */ } })()
    try {
      const firstReadCard = await nextCard()
      expect(firstReadCard).toMatchObject({ toolName: 'file_read', allowSessionRemember: true, sessionRememberKind: 'directory' })
      human.respond({ requestId: firstReadCard.requestId, decision: 'grant_for_session' })

      const firstEditCard = await nextCard()
      expect(firstEditCard).toMatchObject({ toolName: 'file_edit', allowSessionRemember: true, sessionRememberKind: 'directory' })
      human.respond({ requestId: firstEditCard.requestId, decision: 'grant_for_session' })

      await done
      expect(cardQueue).toHaveLength(0)
      expect(fs.readFileSync(firstFile, 'utf8')).toBe('ONE')
      expect(fs.readFileSync(secondFile, 'utf8')).toBe('TWO')
    } finally {
      controller.abort(); human.cancelAll(); approval.cancelAll(); await done
      authority.releaseContext(context); release(); database.close()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('file approval through Core, Host admission, real batch authority and SQLite', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const cases = (['direct', 'program'] as const).flatMap((mode) => (['allow_once', 'reject', 'stop', 'unknown', 'move_conflict', 'delete_conflict'] as const).map((decision) => ({ mode, decision })))

  it.each(cases)('$mode: retains human waiting, execution facts and cancellation for $decision', async ({ mode, decision }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const parent = path.resolve('.tmp/test-artifacts/grok-tool-fixes-20261017/approval')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, `${mode}-${decision}-`)))
    fs.writeFileSync(path.join(root, 'probe.txt'), 'keep until approved')
    const sessionId = `s-${mode}-${decision}`, turnId = 't', workspaceId = 'w'
    const workspaces = [{ id: workspaceId, name: 'Fixture', branch: '', path: root, sessionId }]
    const bound = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [root], registeredWorkspaces: workspaces, platform: 'win32' })
    if (bound.status !== 'ready') throw new Error(bound.reasonCode)
    const admitted = createHbsTurnPermissionState({
      sessionId, turnId, workspaceBinding: bound.binding, platform: 'win32', sourceEnvironment: {},
      selection: { schemaVersion: 1, sessionId, profileId: ':workspace', modeId: decision === 'move_conflict' ? 'request' : 'approve_for_me', approvalPolicy: 'on-request', approvalReviewer: decision === 'move_conflict' ? 'user' : 'reviewer', revision: 1, selectedAt: new Date().toISOString(), source: 'session-metadata' },
    })
    if (admitted.status !== 'ready') throw new Error(admitted.reasonCode)
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => workspaces })
    const release = installWorkspaceFilesystemAuthorityPort(authority)
    const context = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => workspaces }, { workspaceId, folderPath: root, accessMode: 'workspace-write', sessionId, actor: 'main-agent', persistence: 'runtime' })
    const db = new Database(':memory:')
    db.exec('PRAGMA foreign_keys = ON; CREATE TABLE sessions (id TEXT PRIMARY KEY)')
    db.prepare('INSERT INTO sessions VALUES (?)').run(sessionId)
    let failTarget!: () => void
    let markStarted!: () => void
    const targetStarted = new Promise<void>((resolve) => { markStarted = resolve })
    const trash = vi.fn(async (file: string) => {
      if (decision === 'unknown') await new Promise<void>((_resolve, reject) => {
        failTarget = () => reject(new Error('target terminal unavailable'))
        markStarted()
      })
      else fs.renameSync(file, path.join(root, 'trashed-probe.txt'))
    })
    const conflict = decision === 'move_conflict' || decision === 'delete_conflict'
    const capability = decision === 'move_conflict' ? 'file_move' : 'file_delete'
    const wireName = capability === 'file_move' ? 'move' : 'trash_files'
    const toolArgs: JsonObject = capability === 'file_move' ? { items: [{ path: 'probe.txt', destination_path: 'moved-probe.txt' }] } : { paths: ['probe.txt'] }
    const store = new FileBatchStore(() => db)
    const save = store.save.bind(store)
    let changed = false
    vi.spyOn(store, 'save').mockImplementation((record) => {
      save(record)
      if (conflict && !changed && record.items.some((item) => item.state === 'unknown')) {
        changed = true
        if (decision === 'move_conflict') fs.writeFileSync(path.join(root, 'moved-probe.txt'), 'concurrent destination')
        else {
          fs.renameSync(path.join(root, 'probe.txt'), path.join(root, 'retained-probe.txt'))
          fs.writeFileSync(path.join(root, 'probe.txt'), 'concurrent replacement')
        }
      }
    })
    const batch = new FileBatchService({ store, authority: () => authority, trash })
    installFileBatchService(batch)
    let requested!: (event: HbsToolApprovalRequestedEvent) => void
    const approvalShown = new Promise<HbsToolApprovalRequestedEvent>((resolve) => { requested = resolve })
    const send = vi.fn((channel: string, event: HbsToolApprovalRequestedEvent) => { if (channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) requested(event) })
    const window = Object.assign(new EventEmitter(), { webContents: Object.assign(new EventEmitter(), { send }), isDestroyed: () => false }) as unknown as BrowserWindow
    const human = new HumanToolApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true })
    installHumanToolApprovalHost(human)
    const reviewer = vi.fn()
    installSettingsApprovalHost(new SettingsApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true, reviewer: createHbsModelApprovalReviewer({ complete: reviewer }) }))
    vi.mocked(runProgrammaticCode).mockImplementation(async (input) => {
      try { return { status: 'completed', value: await input.executeTool(wireName, toolArgs, input.signal, 'hbs'), logs: [], pendingCalls: 0 } }
      catch (error) { return { status: 'completed', value: (error as { details: { [key: string]: import('@hongbaoshu/harness-core').JsonValue } }).details, logs: [], pendingCalls: 0 } }
    })
    const requests: HarnessModelRequest[] = [], events: HarnessEvent[] = [], controller = new AbortController()
    const binding = createHbsHarnessWorkspaceRuntimeToolBinding({
      sessionId, turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId), permissionState: admitted.state,
      executionContext: context, workspacePath: root, capabilityEntries: [createBuiltinCapability(capability)], executableToolNames: [capability], recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' } }),
    })
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          const name = mode === 'program' ? 'run_tool_script' : wireName
          const args: JsonObject = mode === 'program' ? { code: `try { return await tools.hbs.${wireName}(${JSON.stringify(toolArgs)}) } catch(e) { return e }` } : toolArgs
          yield { type: 'tool_call', call: { id: 'delete-call', name, arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else { yield { type: 'text_delta', delta: 'Observed the result; continue independent work.' }; yield { type: 'done' } }
      },
    }
    const storage = createInMemoryHarnessStorage()
    const core = createHarnessCore({ storage, model, config: { timeout: { toolMs: 120_000 } }, resolveTools: mode === 'program' ? createHbsHarnessProgrammaticToolBinding(binding).resolveTools : binding.resolveTools })
    const done = (async () => { for await (const event of core.runTurn({ sessionId, turnId, assistantMessageId: 'terminal-assistant', signal: controller.signal, message: [{ type: 'text', text: 'Delete only after the human decision.' }] })) events.push(event) })()
    try {
      const card = await Promise.race([approvalShown, done.then(() => { throw new Error(`Turn settled before approval: ${JSON.stringify(events)}`) })])
      await vi.advanceTimersByTimeAsync(180_000)
      expect(requests).toHaveLength(1)
      expect(trash).not.toHaveBeenCalled()
      expect(fs.readFileSync(path.join(root, 'probe.txt'), 'utf8')).toBe('keep until approved')
      expect(events.some((event) => event.type === 'tool_result')).toBe(false)
      if (decision === 'stop') controller.abort()
      else human.respond({ requestId: card.requestId, decision: decision === 'unknown' || conflict ? 'allow_once' : decision })
      if (decision === 'unknown') {
        await Promise.race([targetStarted, done.then(() => { throw new Error('Turn settled before trash started') })])
        await vi.advanceTimersByTimeAsync(120_001)
      }
      await done
      const session = (await core.getSession(sessionId))!
      const leaf = session.messages.find((message) => message.toolResult?.toolName === wireName)!
      expect(leaf.metadata).toMatchObject({ handlerStarted: true })
      if (decision === 'stop') {
        expect(leaf.toolResult?.status).toBe('cancelled')
        expect(leaf.metadata).toMatchObject({ targetStarted: false, executed: false })
        expect(events.at(-1)?.type).toBe('turn_cancelled')
        expect(requests).toHaveLength(1)
        const resumed = createHarnessCore({ storage, model })
        const continuation: HarnessEvent[] = []
        for await (const event of resumed.runTurn({ sessionId, message: [{ type: 'text', text: 'Continue with independent observation after stopping.' }], automaticTokenCompaction: false })) continuation.push(event)
        expect(continuation.at(-1)?.type).toBe('turn_completed')
        expect(requests).toHaveLength(2)
        expect(requests[1]?.messages.some((message) => message.role === 'assistant' && !message.content.length && !message.toolCalls?.length && !message.providerContinuation)).toBe(false)
        const continued = (await resumed.getSession(sessionId))!
        const compacted = await resumed.compactSession({ sessionId })
        expect(compacted.status).toBe('compacted')
        expect(compacted.session.messages).toEqual(continued.messages)
        expect(compacted.checkpoint?.sourceMessageIds).toEqual(continued.messages.map((message) => message.id))
      } else {
        expect(events.at(-1)?.type).toBe('turn_completed')
        expect(requests).toHaveLength(2)
        expect(leaf.toolResult?.status).toBe(decision === 'unknown' ? 'indeterminate' : decision === 'reject' || conflict ? 'failed' : 'completed')
        expect(leaf.metadata).toMatchObject({ targetStarted: decision !== 'reject' && !conflict, ...(decision === 'reject' || conflict ? { executed: false } : {}) })
      }
      expect(trash).toHaveBeenCalledTimes(decision === 'allow_once' || decision === 'unknown' ? 1 : 0)
      expect(reviewer).not.toHaveBeenCalled()
      if (decision === 'unknown') {
        failTarget()
        await vi.advanceTimersByTimeAsync(0)
        const replay = await batch.execute('file_delete', { paths: ['probe.txt'] }, {
          context, permissionState: admitted.state,
          invocationId: `hbs-harness-tool-invocation:v1:${JSON.stringify([sessionId, turnId, 1, leaf.toolResult!.callId, 'builtin:profile-tools:file_delete'])}`,
          assertCurrent: () => {}, approve: async () => { throw new Error('must not ask or replay') },
        })
        expect(replay.items[0].state).toBe('unknown')
        expect(trash).toHaveBeenCalledOnce()
      }
      if (decision === 'allow_once') expect(fs.readFileSync(path.join(root, 'trashed-probe.txt'), 'utf8')).toBe('keep until approved')
      else expect(fs.existsSync(path.join(root, 'probe.txt'))).toBe(true)
      if (conflict) {
        const retained = store.find(sessionId, `hbs-harness-tool-invocation:v1:${JSON.stringify([sessionId, turnId, 1, leaf.toolResult!.callId, `builtin:profile-tools:${capability}`])}`)!
        expect(retained.items[0].state).toBe('failed')
        expect(fs.readFileSync(path.join(root, decision === 'move_conflict' ? 'probe.txt' : 'retained-probe.txt'), 'utf8')).toBe('keep until approved')
        expect(fs.readFileSync(path.join(root, decision === 'move_conflict' ? 'moved-probe.txt' : 'probe.txt'), 'utf8')).toBe(decision === 'move_conflict' ? 'concurrent destination' : 'concurrent replacement')
      }
    } finally {
      human.cancelAll(); failTarget?.(); authority.releaseContext(context); release(); db.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('Prompt cache seam stability & cache token accounting', () => {
  const createdDirs: string[] = []

  function makeTempWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-cache-seam-'))
    createdDirs.push(dir)
    for (const name of ['.git', '.agents', '.codex']) {
      fs.mkdirSync(path.join(dir, name))
    }
    return dir
  }

  afterEach(() => {
    resetTestHbsSessionSecurityInstances()
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps approve_for_me (reviewer) <permissions_instructions> and sandboxMode byte-identical between deferred new turns and bound continuations without issuing authority', () => {
    const root = makeTempWorkspace()
    const sessionId = 'session-reviewer-parity'
    const turnId = 'turn-reviewer-1'
    const bindingRes = resolveMainHbsWorkspaceBinding({
      sessionId, selectors: [root], registeredWorkspaces: [{ id: 'ws-1', path: root, sessionId }], platform: 'win32',
    })
    if (bindingRes.status !== 'ready') throw new Error(bindingRes.reasonCode)

    const sessionSecurityInstance = issueTestHbsSessionSecurityInstanceSnapshot(sessionId)
    const selection = Object.freeze({
      schemaVersion: 1 as const, sessionId, profileId: ':workspace' as const, modeId: 'approve_for_me' as const,
      approvalPolicy: 'on-request' as const, approvalReviewer: 'reviewer' as const, revision: 1,
      selectedAt: '2026-08-10T10:00:00.000Z', source: 'session-metadata' as const,
    })
    const sourceEnvironment = { TEMP: os.tmpdir(), TMP: os.tmpdir() }

    const deferredDescriptor = projectHbsDeferredTurnPermissionDescriptor({
      sessionId, turnId, workspaceBinding: bindingRes.binding, selection, sessionSecurityInstance,
      catalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT, platform: 'win32', sourceEnvironment,
    })
    expect(deferredDescriptor).toBeDefined()
    expect(isIssuedHbsTurnPermissionState(deferredDescriptor)).toBe(false)

    const boundRes = createHbsTurnPermissionState({
      sessionId, turnId, workspaceBinding: bindingRes.binding, selection, sessionSecurityInstance,
      catalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT, platform: 'win32', sourceEnvironment,
    })
    expect(boundRes.status).toBe('ready')
    if (boundRes.status !== 'ready') return

    expect(deferredDescriptor?.sandboxMode).toBe(boundRes.state.sandboxMode)
    expect(deferredDescriptor?.sandboxMode).toBe('workspace-write')
    expect(projectChatDispatchPermissionPrompt(deferredDescriptor)).toBe(projectChatDispatchPermissionPrompt(boundRes.state))
  })

  it('keeps shared declarations together without changing tool objects, lifecycle gates or membership', () => {
    const read = { name: 'read' }
    const gated = { name: 'optional', isAvailable: () => false }
    const catalog = { name: 'access_tool_catalog' }
    const mcp = { name: 'mcp_test_lookup', inputSchema: { type: 'object' } }
    const parent = Object.freeze([read, catalog, mcp, gated])
    const child = [read, mcp, gated]
    const ordered = orderHbsToolDeclarations(parent)
    expect(ordered).toEqual([read, gated, catalog, mcp])
    expect(ordered[1]).toBe(gated)
    expect(ordered[3]).toBe(mcp)
    expect(orderHbsToolDeclarations(child)).toEqual([read, gated, mcp])
    expect(parent).toEqual([read, catalog, mcp, gated])
  })

  it('ingests DeepSeek top-level prompt_cache_hit_tokens (0 and >0) while honoring prompt_tokens_details.cached_tokens precedence', () => {
    const missAssembler = new OpenAICompatibleProviderTurnAssembler()
    missAssembler.ingestCompletion({
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 500, completion_tokens: 20, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 500 },
    })
    expect(missAssembler.finalize().usage).toMatchObject({ inputTokens: 500, outputTokens: 20, cachedInputTokens: 0 })

    const hitAssembler = new OpenAICompatibleProviderTurnAssembler()
    hitAssembler.ingestCompletion({
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 500, completion_tokens: 20, prompt_cache_hit_tokens: 448, prompt_cache_miss_tokens: 52 },
    })
    expect(hitAssembler.finalize().usage).toMatchObject({ inputTokens: 500, outputTokens: 20, cachedInputTokens: 448 })

    const detailsPrecedenceAssembler = new OpenAICompatibleProviderTurnAssembler()
    detailsPrecedenceAssembler.ingestCompletion({
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 500, completion_tokens: 20, prompt_cache_hit_tokens: 128, prompt_tokens_details: { cached_tokens: 256 } },
    })
    expect(detailsPrecedenceAssembler.finalize().usage?.cachedInputTokens).toBe(256)
  })

  it('propagates cumulative turn token & cache counts into providerStats across multi-step merges while keeping Codex CLI per-turn stats isolated from thread total', () => {
    const step1 = {
      providerStats: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050, cachedInputTokens: 800, cacheMissInputTokens: 200 },
      providerUsage: {
        source: 'openai_responses', scope: 'request',
        rawInputTokenSemantics: 'includes_cache_read_and_creation', rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'input_plus_output', providerRequestId: 'req-1', requestSequence: 1,
        usageEventSemantics: 'final_snapshot', inputTokens: 1000, outputTokens: 50, cacheReadInputTokens: 800, totalTokens: 1050,
      },
    }
    const step2 = {
      providerStats: { inputTokens: 1200, outputTokens: 60, totalTokens: 1260, cachedInputTokens: 1024, cacheMissInputTokens: 176 },
      providerUsage: {
        source: 'openai_responses', scope: 'request',
        rawInputTokenSemantics: 'includes_cache_read_and_creation', rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'input_plus_output', providerRequestId: 'req-2', requestSequence: 2,
        usageEventSemantics: 'final_snapshot', inputTokens: 1200, outputTokens: 60, cacheReadInputTokens: 1024, totalTokens: 1260,
      },
    }
    const merged = mergeProviderMessageMetadata(step1, step2)
    expect(merged?.providerStats).toMatchObject({
      inputTokens: 2200, outputTokens: 110, totalTokens: 2310, cachedInputTokens: 1824, cacheMissInputTokens: 376,
    })

    const codexChunk = codexTokenUsageChunk({
      last: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 10, totalTokens: 110 },
      total: { inputTokens: 400, cachedInputTokens: 300, outputTokens: 45, totalTokens: 445 },
    })
    expect(codexChunk?.type).toBe('metadata')
    if (codexChunk?.type === 'metadata') {
      expect(codexChunk.meta?.providerStats).toMatchObject({ inputTokens: 100, outputTokens: 10, totalTokens: 110, cachedInputTokens: 80 })
      expect(codexChunk.meta?.providerUsage).toMatchObject({
        inputTokens: 100, liveContextTokens: 100,
        cumulative: expect.objectContaining({ inputTokens: 400, outputTokens: 45, totalTokens: 445, cacheReadInputTokens: 300 }),
      })
    }
  })
})
