// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createHarnessCore, type HarnessEvent, type JsonObject } from '@hongbaoshu/harness-core'
import type { AppResourceResult } from '@shared/links/appResources'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { createHbsHarnessWorkspaceRuntimeToolBinding } from '../../harness/chat/hbs-harness-workspace-runtime-tools'
import { createSession, getDb } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { currentHumanToolApprovalHost, HumanToolApprovalHost, installHumanToolApprovalHost } from '../../tools/permissions/human-tool-approval-host'
import { resolveMainHbsWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { captureHbsSessionSecurityInstanceSnapshot } from '../../tools/permissions/session-security-instance'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../../tools/permissions/trusted-permission-profile-catalog'
import { createHbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { installWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import { currentAppResourceService, installAppResourceService } from '../app-resource-service'
import { installHostAppResourceService } from '../host-app-resources'

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

async function seedConversationSession(sessionId: string, workspacePath: string, assistantBody: string): Promise<void> {
  createSession({
    id: sessionId,
    title: sessionId,
    createdAt: 10,
    updatedAt: 20,
    metadata: {
      preferredWorkspacePath: workspacePath,
      preferredProjectPath: workspacePath,
    },
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'core_v1',
  })
  const core = createHarnessCore({
    storage: createHbsHarnessStorage({ resolveDatabase: getDb }),
    compactor: null,
    model: {
      async *stream() {
        yield { type: 'text_delta', delta: assistantBody }
        yield { type: 'done' }
      },
    },
  })
  for await (const event of core.runTurn({
    sessionId,
    message: [{ type: 'text', text: `Seed prompt for ${sessionId}` }],
  })) {
    assert.notEqual(event.type, 'turn_failed', JSON.stringify(event))
  }
}

export async function smokeNativeAppResourceTools(
  directory: string,
  options: { manualDirectory?: string } = {},
): Promise<{ commandsGuideSha256: string; enumeratedManualFiles: number }> {
  const activeWorkspaceRaw = path.join(directory, 'active-workspace')
  const otherWorkspaceRaw = path.join(directory, 'other-workspace')
  fs.mkdirSync(path.join(activeWorkspaceRaw, '.git'), { recursive: true })
  fs.mkdirSync(path.join(otherWorkspaceRaw, '.git'), { recursive: true })
  const activeWorkspace = fs.realpathSync.native(activeWorkspaceRaw)
  const otherWorkspace = fs.realpathSync.native(otherWorkspaceRaw)

  getDb()
  const priorResourceService = currentAppResourceService()
  const priorApprovalHost = currentHumanToolApprovalHost()
  const { manualDirectory, release: releaseResources } = installHostAppResourceService({
    verifyManualGuides: true,
    ...(options.manualDirectory ? { manualDirectory: options.manualDirectory } : {}),
  })
  const releaseApprovalHost = installHumanToolApprovalHost(
    new HumanToolApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => false }),
  )

  const suffix = randomUUID().slice(0, 8)
  const readerSessionId = `app-resource-reader-${suffix}`
  const sameWorkspaceSessionId = `app-resource-same-ws-${suffix}`
  const otherWorkspaceSessionId = `app-resource-other-ws-${suffix}`
  const workspaceId = `w-${readerSessionId}`

  await seedConversationSession(sameWorkspaceSessionId, activeWorkspace, 'SAME_WORKSPACE_HISTORY_MARKER_7391')
  await seedConversationSession(otherWorkspaceSessionId, otherWorkspace, 'OTHER_WORKSPACE_HISTORY_SECRET_9842')

  createSession({
    id: readerSessionId,
    title: readerSessionId,
    createdAt: 30,
    updatedAt: 40,
    metadata: {
      preferredWorkspaceId: workspaceId,
      preferredWorkspacePath: activeWorkspace,
      preferredProjectPath: activeWorkspace,
    },
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'core_v1',
  })

  const entries = [{ id: workspaceId, name: workspaceId, path: activeWorkspace, branch: '', sessionId: readerSessionId }]
  const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => entries })
  const releaseAuthority = installWorkspaceFilesystemAuthorityPort(authority)
  const executionContext = issueMainOwnedWorkspaceContext(
    { loadWorkspaces: () => entries },
    { workspaceId, sessionId: readerSessionId, folderPath: activeWorkspace, accessMode: 'workspace-write', actor: 'main-agent', persistence: 'runtime' },
  )
  const selected = resolveMainHbsWorkspaceBinding({
    sessionId: readerSessionId,
    selectors: [activeWorkspace],
    registeredWorkspaces: entries,
    platform: process.platform,
  })
  const instance = captureHbsSessionSecurityInstanceSnapshot(readerSessionId)
  if (selected.status !== 'ready' || instance.status !== 'ready') {
    throw new Error('app_resource_smoke_admission_unavailable')
  }

  type ToolResultEvent = Extract<HarnessEvent, { type: 'tool_result' }>

  let callCounter = 0
  const invokeNativeTool = async (
    toolName: 'read' | 'glob' | 'grep' | 'write',
    toolArgs: JsonObject,
    mode: 'request' | 'full_access' = 'request',
  ): Promise<ToolResultEvent> => {
    const callId = `resource-call-${++callCounter}`
    let step = 0
    const events: HarnessEvent[] = []
    const core = createHarnessCore({
      storage: createHbsHarnessStorage({ resolveDatabase: getDb }),
      compactor: null,
      resolveTools: (context) => {
        const permission = createHbsTurnPermissionState({
          sessionId: readerSessionId,
          turnId: context.turnId,
          workspaceBinding: selected.binding,
          sessionSecurityInstance: instance.snapshot,
          catalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
          selection: mode === 'full_access'
            ? {
                schemaVersion: 1,
                sessionId: readerSessionId,
                profileId: ':danger-full-access',
                modeId: 'full_access',
                approvalPolicy: 'never',
                approvalReviewer: 'user',
                revision: 1,
                source: 'session-metadata',
              }
            : {
                schemaVersion: 1,
                sessionId: readerSessionId,
                profileId: ':workspace',
                modeId: 'request',
                approvalPolicy: 'on-request',
                approvalReviewer: 'user',
                revision: 1,
                source: 'session-metadata',
              },
          platform: process.platform,
          sourceEnvironment: process.env,
        })
        if (permission.status !== 'ready') throw new Error(JSON.stringify(permission))
        return createHbsHarnessWorkspaceRuntimeToolBinding({
          sessionId: readerSessionId,
          turnId: context.turnId,
          runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(readerSessionId),
          permissionState: permission.state,
          executionContext,
          workspacePath: activeWorkspace,
          capabilityEntries: ['file_read', 'glob_files', 'search_files', 'file_write'].map(name => createBuiltinCapability(name)),
          executableToolNames: ['file_read', 'glob_files', 'search_files', 'file_write'],
          requestCommandApproval: async () => { throw new Error('unexpected_command_approval') },
          recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' } }),
        }).resolveTools(context)
      },
      model: {
        async *stream() {
          if (++step === 1) {
            yield {
              type: 'tool_call',
              call: { id: callId, name: toolName, arguments: toolArgs, argumentsJson: JSON.stringify(toolArgs) },
            }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'ok' }
            yield { type: 'done' }
          }
        },
      },
    })
    for await (const event of core.runTurn({
      sessionId: readerSessionId,
      message: [{ type: 'text', text: `Execute ${toolName}` }],
    })) {
      events.push(event)
    }
    assert.equal(events.at(-1)?.type, 'turn_completed', JSON.stringify(events.at(-1)))
    const toolEvent = events.find((item): item is ToolResultEvent => item.type === 'tool_result' && item.call.id === callId)
    assert.ok(toolEvent, `Missing tool_result for ${callId}`)
    return toolEvent
  }

  const parseCompletedResource = (event: ToolResultEvent): AppResourceResult => {
    assert.equal(event.result.status, 'completed', JSON.stringify(event.result))
    const textPart = event.result.content.find(part => part.type === 'text')
    assert.ok(textPart && textPart.type === 'text')
    return JSON.parse(textPart.text) as AppResourceResult
  }

  try {
    // 1. Exact benchmark call (`read` on commands.md with limit: 120) + full pagination + SHA-256 verification.
    const directRead = parseCompletedResource(
      await invokeNativeTool('read', { path: 'hongbaoshu://help/tool-guides/commands.md', limit: 120 }),
    )
    assert.equal(directRead.resource, 'help')
    assert.equal(directRead.action, 'read')
    assert.equal(directRead.path, 'hongbaoshu://help/tool-guides/commands.md')
    assert.equal(directRead.startLine, 1)

    const reassembledLines: string[] = []
    let pageCount = 0
    let offset: number | null = 1
    while (offset !== null) {
      const page = parseCompletedResource(
        await invokeNativeTool('read', { path: 'hongbaoshu://help/tool-guides/commands.md', offset, limit: 25 }),
      )
      pageCount += 1
      const pageLines = (page.content ?? '').split('\n').map(line => line.replace(/^\d+\t/u, ''))
      reassembledLines.push(...pageLines)
      offset = page.nextOffset ?? null
    }
    assert.ok(pageCount >= 2, `Expected multi-page manual read, got ${pageCount} page(s)`)
    const expectedCommandsMd = fs.readFileSync(path.join(manualDirectory, 'tool-guides/commands.md'), 'utf8').replace(/\r\n/g, '\n')
    const expectedDigest = sha256Text(expectedCommandsMd)
    const actualDigest = sha256Text(reassembledLines.join('\n'))
    assert.equal(actualDigest, expectedDigest, 'Paginated commands.md SHA-256 mismatch against packaged manual file')

    for (const guide of ['hongbaoshu://help/tool-guides/reading.md', 'hongbaoshu://help/tool-guides/web.md']) {
      const guideRead = parseCompletedResource(await invokeNativeTool('read', { path: guide, limit: 20 }))
      assert.equal(guideRead.path, guide)
      assert.match(guideRead.content ?? '', /^1\t# .+/u)
    }

    // 2. Directory enumeration (`glob`) + cursor pagination across the full manual tree.
    const enumeratedAddresses: string[] = []
    let globPages = 0
    let globCursor: string | null | undefined
    do {
      const globPage = parseCompletedResource(
        await invokeNativeTool('glob', {
          path: 'hongbaoshu://help/',
          pattern: '**/*.md',
          max_results: 5,
          ...(globCursor ? { cursor: globCursor } : {}),
        }),
      )
      globPages += 1
      enumeratedAddresses.push(...(globPage.entries ?? []).map(item => item.address))
      globCursor = globPage.nextCursor
      if (globCursor === null) {
        assert.equal(globPage.complete, true)
      }
    } while (globCursor)
    assert.ok(globPages >= 3, `Expected paginated manual glob, got ${globPages} page(s)`)
    for (const requiredAddress of [
      'hongbaoshu://help/tool-guides/commands.md',
      'hongbaoshu://help/tool-guides/reading.md',
      'hongbaoshu://help/tool-guides/web.md',
      'hongbaoshu://help/zh-CN/index.md',
    ]) {
      assert.ok(enumeratedAddresses.includes(requiredAddress), `Missing ${requiredAddress} in manual glob`)
    }

    // 3. Content search (`grep`) over virtual manual resources.
    const grepHelp = parseCompletedResource(
      await invokeNativeTool('grep', { path: 'hongbaoshu://help/tool-guides', pattern: 'exec_command|control_command' }),
    )
    assert.equal(grepHelp.action, 'search')
    assert.ok(
      (grepHelp.matches ?? []).some(match => match.path === 'hongbaoshu://help/tool-guides/commands.md'),
      'Expected commands.md match in virtual resource grep',
    )

    // 4. Session resource scope & cross-workspace authorization boundary under headless (no-window) host.
    const sessionGlob = parseCompletedResource(
      await invokeNativeTool('glob', { path: 'hongbaoshu://session/', pattern: '*' }),
    )
    const listedSessionAddresses = (sessionGlob.entries ?? []).map(item => item.address)
    assert.ok(listedSessionAddresses.includes(`hongbaoshu://session/${sameWorkspaceSessionId}`))
    assert.ok(!listedSessionAddresses.includes(`hongbaoshu://session/${readerSessionId}`))
    assert.ok(!listedSessionAddresses.includes(`hongbaoshu://session/${otherWorkspaceSessionId}`))
    assert.ok((sessionGlob.otherWorkspaceCount ?? 0) >= 1)

    const sameSessionRead = parseCompletedResource(
      await invokeNativeTool('read', { path: `hongbaoshu://session/${sameWorkspaceSessionId}`, limit: 100 }),
    )
    assert.match(sameSessionRead.content ?? '', /SAME_WORKSPACE_HISTORY_MARKER_7391/u)

    const crossSessionRead = await invokeNativeTool('read', { path: `hongbaoshu://session/${otherWorkspaceSessionId}`, limit: 100 })
    assert.equal(crossSessionRead.result.status, 'failed')
    assert.equal(crossSessionRead.result.metadata?.reasonCode, 'app_resource_read_failed')
    assert.doesNotMatch(JSON.stringify(crossSessionRead.result), /OTHER_WORKSPACE_HISTORY_SECRET_9842/u)
    assert.match(JSON.stringify(crossSessionRead.result.content), /resource_history_scope_not_approved/u)

    const crossSessionGrep = await invokeNativeTool('grep', {
      path: 'hongbaoshu://session/',
      pattern: 'OTHER_WORKSPACE_HISTORY_SECRET_9842',
      include_other_workspaces: true,
    })
    assert.equal(crossSessionGrep.result.status, 'failed')
    assert.equal(crossSessionGrep.result.metadata?.reasonCode, 'app_resource_read_failed')
    assert.match(JSON.stringify(crossSessionGrep.result.content), /resource_history_scope_not_approved/u)

    const fullAccessCrossSessionRead = parseCompletedResource(
      await invokeNativeTool(
        'read',
        { path: `hongbaoshu://session/${otherWorkspaceSessionId}`, limit: 100 },
        'full_access',
      ),
    )
    assert.match(fullAccessCrossSessionRead.content ?? '', /OTHER_WORKSPACE_HISTORY_SECRET_9842/u)

    // 5. Virtual resources remain strictly read-only.
    const writeAttempt = await invokeNativeTool('write', {
      path: 'hongbaoshu://help/tool-guides/commands.md',
      content: 'mutated',
    })
    assert.equal(writeAttempt.result.status, 'failed')
    assert.equal(writeAttempt.result.metadata?.reasonCode, 'app_resource_read_only')

    return {
      commandsGuideSha256: actualDigest,
      enumeratedManualFiles: enumeratedAddresses.length,
    }
  } finally {
    authority.releaseContext(executionContext)
    releaseAuthority()
    releaseApprovalHost()
    if (priorApprovalHost) installHumanToolApprovalHost(priorApprovalHost)
    releaseResources()
    if (priorResourceService) installAppResourceService(priorResourceService)
  }
}
