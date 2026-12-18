// SPDX-License-Identifier: MPL-2.0
import { app, BrowserWindow, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { createHarnessCore } from '@hongbaoshu/harness-core'
import type { ChatTurnControlRequest, ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import type { ComposerDraftRequest } from '@shared/chat/chatComposerDraft'
import type { CreateSessionCommandRequest, FinalizeSessionDraftCommandRequest } from '@shared/chat/sessionHostCommands'
import { createMainOwnedSession } from '../main-owned-session-service'
import { finalizeMainOwnedSessionDraft } from '../main-owned-session-state-service'
import { projectRendererSessionHistoryCommit } from '../session-history-commit-read-model'
import { normalizeQueuedChatSendRequest } from '../../chat/dispatch/chat-user-turn-admission'
import { ChatTurnControlService } from '../../harness/chat/chat-turn-control-service'
import { ChatTurnControlStore } from './chat-turn-control-store'
import { ChatComposerDraftStore } from './chat-composer-draft-store'
import { getDb, getSessionById, getMessagesByIds, closeDatabase } from './app-database'
import { HbsHarnessStorage } from './hbs-harness-storage'
import { createHbsHarnessCorePlanningInputTokenEstimator, HBS_HARNESS_CORE_INPUT_TOKEN_ESTIMATOR } from '../../harness/chat/provider-manager-harness-model-adapter'
import { readHbsHarnessCoreTurnHistoryCommit } from './hbs-harness-core-session-history-read'
import { getConfigPath, updateConfig } from '../../config/config-store'
import { drainSessionRuntimeAssetInventory, prepareSessionRuntimeAssetInventory } from '../../harness/agents/runtime-asset-inventory'
import { disposePromptModuleWorkerForTest } from '../../assets/selected-prompt-modules'
import { listChatSkillManifests } from '../../workspace/capability-catalog'

const directory = process.env.HBS_FIRST_SEND_DIRECTORY!
if (!directory || !path.isAbsolute(directory)) throw new Error('Missing isolated first-send directory')
app.setPath('userData', path.join(directory, 'profile'))
const workspace = path.join(directory, 'workspace')
const skillCount = 6
process.env.HBS_PROFILE_ASSET_ROOT = path.join(directory, 'assets')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
let window: BrowserWindow | undefined
let spans: { name: string; start: number; duration: number }[] = []
let pendingAdmission: Promise<void> | undefined
let releaseAdmission: (() => void) | undefined
const active = new Map<string, Promise<{ ok: boolean }>>()
const emit = (kind: string, value: unknown) => {
  if (window && !window.isDestroyed()) window.webContents.send('first-send:event', { kind, value })
}
const drafts = new ChatComposerDraftStore(getDb)
const queueStore = new ChatTurnControlStore(getDb)
const queue: ChatTurnControlService = new ChatTurnControlService({
  store: queueStore, isBusy: sessionId => active.has(sessionId), assertSession: sessionId => { if (!getSessionById(sessionId)) throw new Error('Fixture session missing') },
  normalizeSend: normalizeQueuedChatSendRequest, normalizeDraft: () => { throw new Error('Fixture draft edit is not exercised') },
  hasMessage: (sessionId, messageId) => getMessagesByIds(sessionId, [messageId]).length > 0,
  prepareSteering: async () => { throw new Error('Fixture steering is not exercised') }, inputAccepted: () => undefined,
  changed: (snapshot: ChatTurnControlSnapshot) => emit('queue', snapshot), onError: error => emit('error', String(error)),
  dispatch(send) {
    let admit: (value: { ok: boolean }) => void = () => undefined
    const admission = new Promise<{ ok: boolean }>(resolve => { admit = resolve })
    const completion = (async () => {
      try {
        if (pendingAdmission) await pendingAdmission
        const preparing = performance.now()
        const { inventory } = await prepareSessionRuntimeAssetInventory(workspace, send.sessionId)
        spans.push({ name: 'workspaceAssets', start: preparing, duration: performance.now() - preparing })
        if (inventory.assets.filter(entry => entry.scope === 'workspace' && entry.kind === 'skill').length !== skillCount) {
          throw new Error('Missing synthetic workspace skills')
        }
        const turnId = randomUUID(), assistantMessageId = randomUUID()
        const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
        const core = createHarnessCore({
          storage, compactor: null, inputTokenEstimator: HBS_HARNESS_CORE_INPUT_TOKEN_ESTIMATOR,
          planningInputTokenEstimator: createHbsHarnessCorePlanningInputTokenEstimator({ provider: 'openai', model: 'gpt-6-luna' }),
          model: { async *stream() {
            spans.push({ name: 'firstModel', start: performance.now(), duration: 0 })
            yield { type: 'text_delta', delta: '本地合成响应，完整保留。' }
            yield { type: 'done', finishReason: 'stop' }
          } },
        })
        await storage.loadForTurn(send.sessionId)
        for await (const event of core.runTurn({ sessionId: send.sessionId, turnId, inputMessageId: send.userTurn.messageId, assistantMessageId, message: [{ type: 'text', text: send.content }] })) {
          if (event.type !== 'turn_started' && event.type !== 'turn_completed') continue
          const start = performance.now(), expectedStatus = event.type === 'turn_started' ? 'running' : 'completed'
          const mutation = readHbsHarnessCoreTurnHistoryCommit({ sessionId: send.sessionId, turnId, inputMessageId: send.userTurn.messageId, assistantMessageId, expectedStatus })
          emit('protocol', projectRendererSessionHistoryCommit(event.type === 'turn_started' ? 'chat_user_admission' : 'chat_assistant_terminal', { ...mutation, sessionId: send.sessionId }))
          spans.push({ name: event.type, start, duration: performance.now() - start })
          if (event.type === 'turn_started') admit({ ok: true })
        }
        return { ok: true }
      } catch (error) { admit({ ok: false }); emit('error', String(error)); return { ok: false } }
    })().finally(() => { active.delete(send.sessionId); queue.activityChanged(send.sessionId) })
    active.set(send.sessionId, completion)
    return { admission, completion }
  },
})

ipcMain.handle('first-send:invoke', async (_event, method: string, input: unknown) => {
  const start = performance.now()
  const operation = input && typeof input === 'object' && 'type' in input && typeof input.type === 'string' ? `${method}:${input.type}` : method
  try {
    if (method === 'reset') {
      if (active.size) throw new Error('Previous turn still active')
      spans = []
      pendingAdmission = input === true ? new Promise<void>(resolve => { releaseAdmission = resolve }) : undefined
      return null
    }
    if (method === 'release') { releaseAdmission?.(); return null }
    if (method === 'snapshot') return { spans, active: active.size, timeOrigin: performance.timeOrigin }
    if (method === 'composerDraft') return drafts.request(input as ComposerDraftRequest)
    if (method === 'listChatSkillManifests') {
      const sessionId = input && typeof input === 'object' && 'sessionId' in input ? input.sessionId : null
      return await listChatSkillManifests({ sessionId, workspacePath: workspace })
    }
    if (method === 'createSession') {
      const request = input as CreateSessionCommandRequest
      return createMainOwnedSession({ ...request, initialMetadata: { ...request.initialMetadata, preferredWorkspacePath: workspace } })
    }
    if (method === 'finalizeSessionDraft') return finalizeMainOwnedSessionDraft(input as FinalizeSessionDraftCommandRequest)
    if (method === 'terminalWorkbenchPromoteDraft') return undefined // No terminal is open in this workload.
    if (method === 'chatTurnControl') {
      const request = input as ChatTurnControlRequest
      if (request.type === 'preferences') return { ok: true, defaultMode: queue.preferences() }
      if (request.type === 'read') return { ok: true, snapshot: queue.read(request.sessionId) }
      if (request.type === 'enqueue') return { ok: true, snapshot: queue.enqueue(request) }
      throw new Error(`Fixture control ${request.type} is not exercised`)
    }
    throw new Error(`Unknown fixture method ${method}`)
  } finally { if (method !== 'snapshot') spans.push({ name: operation, start, duration: performance.now() - start }) }
})
app.whenReady().then(async () => {
  if (getConfigPath() !== path.join(directory, 'database', '.config', 'settings.json')) throw new Error('Unisolated settings')
  const skills = path.join(workspace, '.hongbaoshu', 'skills')
  await mkdir(skills, { recursive: true })
  for (let index = 0; index < skillCount; index++) {
    await writeFile(path.join(skills, `local-${index}.md`), `# Local skill ${index}\nSynthetic instruction.`)
  }
  updateConfig({ workspaces: [{ id: 'synthetic', name: 'Synthetic', path: workspace, branch: '' }] })
  await prepareSessionRuntimeAssetInventory(null)
  window = new BrowserWindow({ show: false, width: 1280, height: 900, useContentSize: true, webPreferences: { preload: path.join(directory, 'preload.cjs'), offscreen: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  window.webContents.setFrameRate(60)
  window.webContents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !['file:', 'data:', 'devtools:'].some(prefix => details.url.startsWith(prefix)) }))
  await window.loadFile(process.env.HBS_PERF_PAGE!)
}).catch(error => { console.error(error); void finishFixture(1) })

let shuttingDown = false
async function finishFixture(exitCode: number) {
  if (shuttingDown) return
  shuttingDown = true
  releaseAdmission?.()
  try {
    queue.shutdown()
    await Promise.allSettled(active.values())
    await drainSessionRuntimeAssetInventory()
    await disposePromptModuleWorkerForTest()
  } catch (error) {
    console.error(error)
    exitCode = 1
  }
  try { await closeDatabase() } catch (error) {
    console.error(error)
    exitCode = 1
  }
  app.exit(exitCode)
}
app.on('before-quit', event => {
  event.preventDefault()
  void finishFixture(0)
})
