// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { createHarnessCore, decodeHarnessSessionSnapshot, type HarnessEvent, type JsonObject } from '@hongbaoshu/harness-core'
import { HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, type HbsToolApprovalRequestedEvent } from '@shared/permissions/toolApprovals'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createMainOwnedWorkspaceFilesystemAuthorityPort, issueMainOwnedWorkspaceContext } from '../../workspace/files/workspace-filesystem-authority-composition'
import { createSession, getDb } from '../../persistence/database/app-database'
import { FileBatchStore } from '../../persistence/database/file-batch-store'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { createHbsHarnessProgrammaticToolBinding, createHbsHarnessWorkspaceRuntimeToolBinding } from '../../harness/chat/hbs-harness-workspace-runtime-tools'
import { SettingsApprovalHost, installSettingsApprovalHost } from '../../config/settings-approval-host'
import { FileBatchService, installFileBatchService } from '../workspace-files/file-batch-service'
import { HumanToolApprovalHost, installHumanToolApprovalHost } from '../permissions/human-tool-approval-host'
import { createHbsModelApprovalReviewer } from '../permissions/approval-reviewer'
import { issueHbsApprovalReviewTurnBindingFromMainSnapshot } from '../permissions/approval-review-turn-binding'
import { createHbsTurnPermissionState } from '../permissions/turn-permission-state'
import { captureHbsSessionSecurityInstanceSnapshot } from '../permissions/session-security-instance'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../permissions/trusted-permission-profile-catalog'
import { resolveMainHbsWorkspaceBinding } from '../permissions/main-workspace-binding'
import { installWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'

/** Real utilityProcess/Wasm, Core, approval owner, file authority and SQLite.
 * The trusted view answers test cards; its trash port retains all probe bytes. */
export async function smokeProgrammaticApproval(directory: string) {
  const measurements = []
  for (const mode of ['direct', 'program']) for (const decision of ['allow_once', 'reject', 'stop', 'move_conflict', 'delete_conflict']) {
    const sessionId = `approval-${mode}-${decision}`, workspaceId = `w-${sessionId}`, workspace = path.join(directory, sessionId)
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true })
    fs.writeFileSync(path.join(workspace, 'probe.txt'), 'retained approval probe')
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const entries = [{ id: workspaceId, name: workspaceId, path: workspace, branch: '', sessionId }]
    const authority = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: () => entries })
    const release = installWorkspaceFilesystemAuthorityPort(authority)
    const executionContext = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => entries }, { workspaceId, sessionId, folderPath: workspace, accessMode: 'workspace-write', actor: 'main-agent', persistence: 'runtime' })
    const selected = resolveMainHbsWorkspaceBinding({ sessionId, selectors: [workspace], registeredWorkspaces: entries, platform: 'win32' })
    const instance = captureHbsSessionSecurityInstanceSnapshot(sessionId)
    if (selected.status !== 'ready' || instance.status !== 'ready') throw new Error('Approval fixture admission unavailable')
    let targets = 0, requests = 0, reviewerCalls = 0
    const conflict = decision === 'move_conflict' || decision === 'delete_conflict'
    const capability = decision === 'move_conflict' ? 'file_move' : 'file_delete'
    const wireName = capability === 'file_move' ? 'move' : 'trash_files'
    const toolArgs: JsonObject = capability === 'file_move' ? { items: [{ path: 'probe.txt', destination_path: 'moved-probe.txt' }] } : { paths: ['probe.txt'] }
    const store = new FileBatchStore(getDb), save = store.save.bind(store)
    let changed = false
    store.save = (record, change) => {
      save(record, change)
      if (conflict && !changed && record.items.some(item => item.state === 'unknown')) {
        changed = true
        if (decision === 'move_conflict') fs.writeFileSync(path.join(workspace, 'moved-probe.txt'), 'concurrent destination')
        else {
          fs.renameSync(path.join(workspace, 'probe.txt'), path.join(workspace, 'retained-probe.txt'))
          fs.writeFileSync(path.join(workspace, 'probe.txt'), 'concurrent replacement')
        }
      }
    }
    installFileBatchService(new FileBatchService({ store, authority: () => authority, trash: async file => { targets++; fs.renameSync(file, path.join(workspace, 'trashed-probe.txt')) } }))
    let showCard!: (event: HbsToolApprovalRequestedEvent) => void
    const cardShown = new Promise<HbsToolApprovalRequestedEvent>(resolve => { showCard = resolve })
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: Object.assign(new EventEmitter(), {
      send: (channel: string, event: HbsToolApprovalRequestedEvent) => { if (channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) showCard(event) },
    }) }) as unknown as BrowserWindow
    const human = new HumanToolApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true })
    installHumanToolApprovalHost(human)
    installSettingsApprovalHost(new SettingsApprovalHost({ getMainWindow: () => window, isWindowTrusted: () => true, reviewer: createHbsModelApprovalReviewer({ complete: async () => { reviewerCalls++; throw new Error('Delete must ask the user') } }) }))
    const controller = new AbortController(), events: HarnessEvent[] = [], storage = createHbsHarnessStorage({ resolveDatabase: getDb })
    const core = createHarnessCore({ storage, config: { timeout: { toolMs: 1_000 } }, resolveTools: context => {
      const user = context.session.messages.find(message => message.role === 'user')!
      const userText = user.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      const approvalReviewBinding = issueHbsApprovalReviewTurnBindingFromMainSnapshot({ sessionId, turnId: context.turnId,
        messages: [{ id: user.id, sessionId, role: 'user', content: userText, timestamp: user.createdAt, isComplete: true }],
        source: { kind: 'persisted_user_message', messageId: user.id, expectedContent: userText },
        executionRoute: { kind: 'direct_model', backendType: 'native_agent', providerId: 'local-fixture', modelId: 'local-fixture', authOwner: 'host' },
        providerConfig: { provider: 'local-fixture', model: 'local-fixture', apiKey: 'local-fixture' },
      })
      const permission = createHbsTurnPermissionState({ sessionId, turnId: context.turnId, workspaceBinding: selected.binding, sessionSecurityInstance: instance.snapshot, catalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
        approvalReviewBinding,
        selection: { schemaVersion: 1, sessionId, profileId: ':workspace', modeId: decision === 'move_conflict' ? 'request' : 'approve_for_me', approvalPolicy: 'on-request', approvalReviewer: decision === 'move_conflict' ? 'user' : 'reviewer', revision: 1, source: 'session-metadata' }, platform: 'win32', sourceEnvironment: {} })
      if (permission.status !== 'ready') throw new Error(permission.reasonCode)
      const binding = createHbsHarnessWorkspaceRuntimeToolBinding({ sessionId, turnId: context.turnId, runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId), permissionState: permission.state, executionContext, workspacePath: workspace,
        capabilityEntries: [createBuiltinCapability(capability)], executableToolNames: [capability], recordRuntimeCapabilityExecution: () => ({ append: { state: 'accepted' } }) })
      return (mode === 'program' ? createHbsHarnessProgrammaticToolBinding(binding) : binding).resolveTools(context)
    }, model: { async *stream() {
      if (++requests === 1) {
        const name = mode === 'program' ? 'run_tool_script' : wireName
        const args: JsonObject = mode === 'program' ? { code: `try { const r = await tools.hbs.${wireName}(${JSON.stringify(toolArgs)}); return {status:r.status,items:r.data.items}; } catch(e) { return {status:e.status,resultRef:e.resultRef}; }` } : toolArgs
        yield { type: 'tool_call', call: { id: 'approval-outer', name, arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else { yield { type: 'text_delta', delta: 'Observed approval outcome.' }; yield { type: 'done' } }
    } } })
    const done = (async () => { for await (const event of core.runTurn({ sessionId, signal: controller.signal, message: [{ type: 'text', text: 'Await the human decision.' }] })) events.push(event) })()
    try {
      const card = await Promise.race([cardShown, done.then(() => { throw new Error(`Turn settled before the approval card: ${JSON.stringify(events)}`) })])
      await new Promise(resolve => setTimeout(resolve, 1_500))
      assert.equal(requests, 1); assert.equal(targets, 0)
      assert.ok(!events.some(event => event.type === 'tool_result'))
      if (decision === 'stop') controller.abort('user stop')
      else assert.equal(human.respond({ requestId: card.requestId, decision: conflict ? 'allow_once' : decision }).status, 'accepted')
      await done
      assert.equal(events.at(-1)?.type, decision === 'stop' ? 'turn_cancelled' : 'turn_completed')
      assert.equal(requests, decision === 'stop' ? 1 : 2)
      const saved = (await storage.load(sessionId))!, leaf = saved.messages.find(message => message.toolResult?.toolName === wireName)!
      assert.equal(leaf.toolResult!.status, decision === 'stop' ? 'cancelled' : decision === 'reject' || conflict ? 'failed' : 'completed')
      assert.equal(leaf.metadata!.targetStarted, decision === 'allow_once')
      assert.equal(targets, decision === 'allow_once' ? 1 : 0); assert.equal(reviewerCalls, 0)
      assert.equal(fs.existsSync(path.join(workspace, 'probe.txt')), decision !== 'allow_once')
      if (conflict) {
        assert.equal(changed, true)
        assert.equal(leaf.metadata!.executed, false)
        assert.equal((leaf.metadata!.hbsProgramData as { items: Array<{ state: string }> }).items[0]!.state, 'failed')
        assert.equal(fs.readFileSync(path.join(workspace, decision === 'move_conflict' ? 'probe.txt' : 'retained-probe.txt'), 'utf8'), 'retained approval probe')
        assert.equal(fs.readFileSync(path.join(workspace, decision === 'move_conflict' ? 'moved-probe.txt' : 'probe.txt'), 'utf8'), decision === 'move_conflict' ? 'concurrent destination' : 'concurrent replacement')
      }
      assert.deepEqual(decodeHarnessSessionSnapshot(await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)), saved)
      measurements.push({ mode, decision, requests, targets, childStatus: leaf.toolResult!.status, waitedBeyondExecutionBudget: true, reloaded: true })
    } finally { controller.abort(); human.cancelAll(); await done; authority.releaseContext(executionContext); release() }
  }
  console.log(JSON.stringify({ programmaticApproval: measurements }))
}
