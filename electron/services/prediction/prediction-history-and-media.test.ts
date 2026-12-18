// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessContentPart, HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { DEFAULT_INSTRUCTION_PREDICTION_SETTINGS } from '@shared/agents/instructionPrediction'
import { decodeReviewMedia } from '@shared/agents/predictionFacts'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'

const harness = vi.hoisted(() => ({
  root: '',
  historyEnabled: true,
  overrideConfig: undefined as Record<string, unknown> | undefined,
  leaseMock: undefined as ((...args: unknown[]) => unknown) | undefined,
  resolveSceneMock: undefined as ((...args: unknown[]) => unknown) | undefined,
}))

vi.mock('../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => harness.root }))
vi.mock('../config/config-store', async original => {
  const actual = await original<typeof import('../config/config-store')>()
  return {
    ...actual,
    loadConfig: () => harness.overrideConfig ?? actual.loadConfig(),
    loadInstructionPredictionSettings: () => ({
      ...DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
      policy: { historyEnabled: harness.historyEnabled },
    }),
  }
})
vi.mock('../harness/agents/runtime-asset-inventory', async original => {
  const actual = await original<typeof import('../harness/agents/runtime-asset-inventory')>()
  return {
    ...actual,
    createRuntimeWorkspaceAssetLease: (...args: unknown[]) =>
      harness.leaseMock ? harness.leaseMock(...args) : actual.createRuntimeWorkspaceAssetLease(...(args as Parameters<typeof actual.createRuntimeWorkspaceAssetLease>)),
  }
})
vi.mock('../harness/agents/workspace-session-profile', async original => {
  const actual = await original<typeof import('../harness/agents/workspace-session-profile')>()
  return {
    ...actual,
    resolveWorkspaceScene: (...args: unknown[]) =>
      harness.resolveSceneMock ? harness.resolveSceneMock(...args) : actual.resolveWorkspaceScene(...(args as Parameters<typeof actual.resolveWorkspaceScene>)),
  }
})

import { loadConfig, type AppConfig } from '../config/config-store'
import { retainChatStoredBytes } from '../persistence/chat-stored-file'
import {
  clearMessages,
  closeDatabase,
  createSession,
  createSessionBranchThrough,
  deleteSession,
  getDb,
  getMessages,
  getSessionById,
  patchMainSessionMetadataFields,
  restoreSessionFromTrash,
  trashSession,
  truncateSessionMessagesFrom,
} from '../persistence/database/app-database'
import { createHbsHarnessCoreUserMetadata } from '../persistence/database/hbs-harness-core-presentation'
import { HbsHarnessStorage } from '../persistence/database/hbs-harness-storage'
import { appendLegacySessionHistoryForTest } from '../persistence/database/test-support/legacy-session-history-test-fixtures'
import { encodeFixture } from '../providers/assets/test-support/image-fixtures.mts'
import { commitDream } from '../harness/memory/dream-learning'
import { SecretaryStore } from '../secretary/secretary-store'
import { assertPredictionBranch, chatPredictionHistory, rememberChatPrediction } from './chat-prediction-history'
import { readPredictionHistory, savePredictionBatch } from './prediction-history-store'
import { predictionLocation, readPredictionWorkspaceSummary } from './prediction-location'
import { predictionAttachments, readReviewMedia } from './prediction-media'
import { sceneHistory, sceneOwner } from './scene-history'
import { requestExtensionPrediction } from './extension-prediction'
import type { InstructionPredictionDependencies } from './instruction-prediction-service'

const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

describe('chat prediction history persistence and isolation', () => {
  const sessionId = 'main'

  function seed(id: string, metadata?: Record<string, unknown>) {
    createSession({ id, title: id, createdAt: 1, updatedAt: 1, metadata })
    appendLegacySessionHistoryForTest(id, [
      { id: 'question', sessionId: id, role: 'user', content: '准备交接', timestamp: 1, isComplete: true },
      { id: 'reply', sessionId: id, role: 'assistant', content: '可以整理了', timestamp: 2, isComplete: true },
    ])
  }

  function predict(requestId: string, targetSessionId = sessionId, draftText = '') {
    return rememberChatPrediction({ requestId, sessionId: targetSessionId, trigger: 'manual', draftText }, {
      status: 'ok', requestId, mode: draftText ? 'completion' : 'next_turn',
      candidates: ['建议' + requestId, '新方向'], modelUsed: { provider: 'test', model: 'local' },
    })
  }

  beforeEach(() => {
    harness.historyEnabled = true
    harness.overrideConfig = undefined
    harness.leaseMock = undefined
    harness.resolveSceneMock = undefined
    harness.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-prediction-history-'))
    seed(sessionId)
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(harness.root, { recursive: true, force: true })
  })

  it('keeps batches at their immutable reply, pages without losing duplicates, and restores a favorite after restart', async () => {
    predict('one')
    const selected = predict('two')!.candidateIds[0]!
    predict('two')
    const third = predict('three')!
    for (const id of third.candidateIds) {
      chatPredictionHistory({ sessionId, change: { action: 'observe', id, event: 'switched' } })
    }
    chatPredictionHistory({ sessionId, change: { action: 'favorite', id: selected, value: true } })
    await closeDatabase()
    const first = chatPredictionHistory({ sessionId, query: { limit: 2 } })
    expect(first.batches.map(row => row.requestId)).toEqual(['three', 'two'])
    expect(first.batches[0]?.restorable).toBe(true)
    expect(first.batches[0]?.candidates.map(row => row.event)).toEqual(['shown', 'switched'])
    expect(first.batches[1]?.candidates[0]).toMatchObject({ favorite: true, id: selected })
    expect(chatPredictionHistory({ sessionId, query: { before: first.before } }).batches.map(row => row.requestId)).toEqual(['one'])
    expect(getSessionById(sessionId)?.messageCount).toBe(2)
    expect(JSON.stringify(getMessages(sessionId))).not.toContain('建议')
    chatPredictionHistory({ sessionId, change: { action: 'observe', id: first.batches[0]!.candidates[0]!.id, event: 'dismissed' } })
    expect(chatPredictionHistory({ sessionId }).batches[0]?.restorable).toBe(false)
    chatPredictionHistory({ sessionId, change: { action: 'delete_batch', id: first.batches[0]!.id } })
    expect(chatPredictionHistory({ sessionId }).batches).toHaveLength(2)
    expect(() => assertPredictionBranch(sessionId, 'reply', selected)).not.toThrow()
    chatPredictionHistory({ sessionId, change: { action: 'delete', id: selected } })
    expect(() => assertPredictionBranch(sessionId, 'reply', selected)).toThrow(/stale/)
    expect(() => chatPredictionHistory({ sessionId, change: { action: 'observe', id: selected, event: 'accepted' } })).toThrow(/stale/)
  })

  it('isolates sessions and scenes, keeps completions ephemeral with signed bookmarks, and allows scope-local erasure', () => {
    const id = predict('one')!.candidateIds[0]!
    seed('side')
    predict('one', 'side')
    chatPredictionHistory({ sessionId: 'side', change: { action: 'delete', id } })
    expect(chatPredictionHistory({ sessionId }).batches[0]?.candidates[0]?.id).toBe(id)
    expect(() => assertPredictionBranch('side', 'reply', id)).toThrow(/stale/)
    const owner = { ownerKey: 'plugin:project', anchorId: 'slot', version: '1' }
    savePredictionBatch(owner, { mode: 'next_turn', model: 'local', candidates: ['对话'], source: 'manual', requestId: 'r' })
    expect(readPredictionHistory({ ...owner, version: '2' }).batches).toHaveLength(0)
    expect(readPredictionHistory({ ...owner, ownerKey: 'plugin:project2' }).batches).toHaveLength(0)
    expect(readPredictionHistory({ ...owner, checkpoint: 'later' }).batches[0]?.restorable).toBe(false)

    // Ephemeral completions & signed bookmarks
    const history = predict('complete', sessionId, '私人草稿')!
    expect(chatPredictionHistory({ sessionId }).batches).toHaveLength(1)
    const bookmark = { requestId: 'complete', model: history.model, text: '建议complete', proof: history.proofs![0] }
    expect(() => chatPredictionHistory({ sessionId, bookmark: { ...bookmark, text: '私人草稿' } })).toThrow(/stale/)
    const saved = chatPredictionHistory({ sessionId, bookmark }).batches[0]!
    expect(saved.candidates).toEqual([expect.objectContaining({ text: '建议complete', favorite: true })])
    expect(saved.restorable).toBe(false)
    expect(JSON.stringify(saved)).not.toContain('私人草稿')

    // Scope-local erasure after disabling history
    seed('other')
    predict('stay', 'other')
    const cancelled = vi.fn()
    harness.historyEnabled = false
    chatPredictionHistory({ sessionId, change: { action: 'clear' } }, cancelled)
    expect(cancelled).toHaveBeenCalledWith(sessionId)
    harness.historyEnabled = true
    expect(chatPredictionHistory({ sessionId }).batches).toHaveLength(0)
    expect(chatPredictionHistory({ sessionId: 'other' }).batches).toHaveLength(1)
  })

  it('keeps past recommendations on their floor, blocks private scopes, preserves trash, and purges on delete/clear', () => {
    const id = predict('old')!.candidateIds[0]!
    appendLegacySessionHistoryForTest(sessionId, [{ id: 'later', sessionId, role: 'user', content: '下一轮', timestamp: 3, isComplete: true }])
    expect(chatPredictionHistory({ sessionId }).batches).toEqual([])
    expect(chatPredictionHistory({ sessionId, messageId: 'reply' }).batches[0]?.restorable).toBe(false)
    createSessionBranchThrough({
      sourceSessionId: sessionId, throughMessageId: 'reply',
      targetSession: { id: 'fork', title: '新分支', createdAt: 4, updatedAt: 4 },
    })
    expect(getMessages('fork')).toHaveLength(2)
    expect(chatPredictionHistory({ sessionId: 'fork' }).batches).toEqual([])
    truncateSessionMessagesFrom({ sessionId, messageId: 'reply', timestamp: 5 })
    appendLegacySessionHistoryForTest(sessionId, [{ id: 'reply', sessionId, role: 'assistant', content: '已重写', timestamp: 6, isComplete: true }])
    expect(chatPredictionHistory({ sessionId }).batches).toEqual([])
    expect(() => assertPredictionBranch(sessionId, 'reply', id)).toThrow(/stale/)

    for (const flag of ['private', 'temporary', 'privacyMode', 'historyDisabled']) {
      seed(flag, { [flag]: true })
      expect(predict('blocked', flag)).toBeUndefined()
    }
    harness.historyEnabled = false
    expect(predict('disabled')).toBeUndefined()
    harness.historyEnabled = true
    predict('one')
    trashSession(sessionId)
    expect(chatPredictionHistory({ sessionId }).batches).toHaveLength(0)
    restoreSessionFromTrash(sessionId)
    expect(chatPredictionHistory({ sessionId }).batches).toHaveLength(1)
    deleteSession(sessionId)
    expect(getDb().prepare('SELECT * FROM prediction_candidates').all()).toEqual([])
    seed(sessionId)
    predict('two')
    clearMessages(sessionId)
    expect(getDb().prepare('SELECT * FROM prediction_batches').all()).toEqual([])
  })
})

describe('secretary scene prediction history', () => {
  const scope = { installationId: 'bundled', installedAt: 'one', secretary: true }
  const scene = { objectId: 'contact', instanceId: 'thread', inputTarget: 'reply', stateVersion: '1', anchorId: 'answer' }
  const owner = () => sceneOwner(scope, 'app-space', scene)

  beforeEach(async () => {
    harness.overrideConfig = undefined
    harness.leaseMock = undefined
    harness.resolveSceneMock = undefined
    await mkdir(ARTIFACT_ROOT, { recursive: true })
    harness.root = await mkdtemp(path.join(ARTIFACT_ROOT, 'secretary-scene-'))
    const db = getDb()
    new SecretaryStore(db, harness.root)
    createSession({ id: 'thread', title: 'test', createdAt: 1, updatedAt: 2 })
    patchMainSessionMetadataFields('thread', { set: { workspaceContext: 'disabled', secretaryBackground: false, sessionProfile: 'secretary-specialist' } })
    db.prepare('INSERT INTO secretary_sessions VALUES(?,?,?,?)').run('thread', 'specialist:contact', 'secretary-specialist', 'specialist:contact')
    appendLegacySessionHistoryForTest('thread', [
      { id: 'question', sessionId: 'thread', role: 'user', content: '开始', timestamp: 1, isComplete: true },
      { id: 'answer', sessionId: 'thread', role: 'assistant', content: '已整理', timestamp: 2, isComplete: true },
    ])
  })

  afterEach(async () => {
    await closeDatabase()
    if (path.dirname(harness.root) === ARTIFACT_ROOT) await rm(harness.root, { recursive: true, force: true, maxRetries: 3 })
  })

  it('uses only the verified Secretary contact model for prediction and completion, preserving explicit routes', async () => {
    const document = new AbortController()
    const grant = { ...scope, root: harness.root, appId: 'secretary', access: 'read-write' as const,
      signal: document.signal, pending: new Map<string, AbortController>(), assertCurrent() {} }
    const config = loadConfig()
    const baseUrl = 'http://127.0.0.1:11434/v1'
    const selected: string[] = []
    let inherit = false
    let dedicated = false
    let sample = '', learn = false
    let useScopes = false
    let onSample: (() => void) | undefined
    const deps: Partial<InstructionPredictionDependencies> = {
      loadConfig: () => ({
        ...config,
        instructionPrediction: { ...DEFAULT_INSTRUCTION_PREDICTION_SETTINGS, enabled: true,
          modelSelection: dedicated ? { provider: 'api_local', model: 'dedicated' } : null, policy: { profileEnabled:learn, learningEnabled:learn } },
        providers: { api_local: { apiKey: 'fixture', defaultModel: 'primary', baseUrl } },
        auxiliaryRouting: { default: { mode: 'model', target: { provider: 'api_local', modelId: 'primary' } },
          tasks: { prediction: { mode: inherit ? 'inherit' : 'original' } }, groups: [],
          ...(useScopes && { scopes: {
            secretary: { prediction: { mode: 'model', target: { provider: 'api_local', modelId: 'primary' } } },
            'secretary:topic:topic': { prediction: { mode: 'session' } },
          } }) },
      }),
      getRecentPredictionMessages: () => { throw new Error('Plugin input cannot read private history') },
      resolveApiProviderConfig: (provider, model) => {
        if (!model || provider !== 'api_local') return null
        selected.push(model)
        return { provider, model, baseUrl }
      },
      createProviderManager: () => ({
        configureForExecutionRoute: () => true, destroyAll() {},
        acquireHarnessCoreSessionModelLease: () => ({
          release() {},
          model: { async *stream(request) {
            sample = JSON.stringify(request.messages)
            expect(sample).not.toContain('已整理')
            onSample?.()
            yield { type: 'text_delta', delta: '{"candidates":["继续核对清单"]}' }
            yield { type: 'done' }
          } },
        }),
      }),
    }
    const reply = (id: string, objectId = id, draftText = '', secretary = true) => requestExtensionPrediction(
      { ...grant, secretary }, { type: 'prediction:suggest', request: {
        mode: draftText ? 'completion' : 'next_turn', draftText, scene: { ...scene, instanceId: id, objectId },
      } }, deps)
    const setModel = (id: string, model: string) => patchMainSessionMetadataFields(id, { set: {
      preferredBackendType: 'native_agent', preferredApiProvider: 'api_local', preferredModelId: 'api_api_local::' + model,
      lastExecutionBackendType: 'native_agent', lastExecutionApiProvider: 'api_local', lastExecutionModel: 'old',
    } })
    setModel('thread', 'member')
    try {
      await expect(reply('thread', 'other')).rejects.toThrow('Prediction unavailable')
      await expect(reply('thread', 'contact', '', false)).rejects.toThrow('Prediction unavailable')
      expect(selected).toEqual([])
      const result = { candidates: ['继续核对清单'] }
      await expect(reply('thread', 'contact')).resolves.toMatchObject(result)
      await expect(reply('thread', 'contact', '麻烦你')).resolves.toMatchObject(result)
      for (const id of ['chief', 'topic']) {
        const slot = id === 'chief' ? id : 'topic:item'
        createSession({ id, title: 'test', createdAt: 1, updatedAt: 2 })
        getDb().prepare('INSERT INTO secretary_sessions VALUES(?,?,?,?)').run(id, slot, 'secretary-' + id, slot)
        patchMainSessionMetadataFields(id, { set: { sessionProfile: 'secretary-' + id } })
        setModel(id, id)
        await expect(reply(id)).resolves.toMatchObject(result)
      }
      dedicated = true
      await expect(reply('thread', 'contact')).resolves.toMatchObject(result)
      inherit = true
      await expect(reply('thread', 'contact')).resolves.toMatchObject(result)
      expect(selected).toEqual(['member', 'member', 'chief', 'topic', 'dedicated', 'primary'])
      useScopes = true
      await expect(reply('chief')).resolves.toMatchObject(result)
      await expect(reply('topic')).resolves.toMatchObject(result)
      expect(selected.slice(-2)).toEqual(['primary', 'topic'])
      useScopes = false
      dedicated = inherit = false
      learn = true
      const store = new SecretaryStore(getDb(),harness.root,{ id:scope.installationId,installedAt:scope.installedAt })
      const subject = store.subject('specialist:contact')
      const { dreams } = store
      dreams.configure(subject,0,{...dreams.policy(subject).policy,prediction:true})
      const suggest = (rolePlay = false) => requestExtensionPrediction(grant,{ type:'prediction:suggest',request:{
        mode:'next_turn',draftText:'',scene:{...scene,rolePlay},profileScopeKey:'im',
      } },deps)
      const { receiptId } = await suggest() as { receiptId:string }
      const adoptedText = '麻烦你继续核对清单'
      dreams.markPrediction(subject,'thread','sent',adoptedText)
      await requestExtensionPrediction(grant,{type:'prediction:record-feedback',request:{
        sentRequestId:'sent',receiptId,mode:'next_turn',scene,draftText:'',wasEdited:true,profileScopeKey:'im',
        candidates:['继续核对清单'],adoptedText,
      }},deps)
      dreams.record(subject,'thread','turn','answer2',adoptedText,'reply',Date.now(),'sent')
      const job = dreams.freeze(dreams.pending(subject,true),'manual')
      expect(job.turns).toMatchObject([{signal:'edited'}])
      commitDream(dreams,job,{save:[{kind:'phrasing',id:'tone',title:'用语',text:'使用礼貌请求句',refs:[job.turns[0].seq]}],prune:[]},true)
      await suggest()
      expect(sample).toContain('使用礼貌请求句')
      await suggest(true)
      expect(sample).not.toContain('使用礼貌请求句')
      await requestExtensionPrediction(grant,{type:'prediction:reset-profile',profileScopeKey:'im',scene},deps)
      await suggest()
      expect(sample).not.toContain('使用礼貌请求句')
      store.library.suppressSource({sessionId:'thread',turnId:'retired',messageId:'old-answer'})
      await requestExtensionPrediction(grant,{ type:'prediction:suggest',request:{
        mode:'next_turn',draftText:'',scene:{...scene,anchorId:'report-id'},profileScopeKey:'im',
        recentTurns:[
          { role:'user',text:'unverified-history' },
          { messageId:'old-answer',role:'assistant',text:'withdrawn-history' },
          { messageId:'report-id',role:'assistant',text:'visible-report' },
        ],
      } },deps)
      expect(sample).toContain('visible-report')
      expect(sample).not.toMatch(/withdrawn-history|unverified-history|report-id/u)
      onSample = () => setModel('thread', 'changed')
      await expect(reply('thread', 'contact')).rejects.toThrow('prediction_stale')
    } finally { document.abort() }
  })

  it('isolates live Secretary replies by verified thread and revokes closed, stale and unbound scenes', async () => {
    const document = new AbortController()
    const grant = { ...scope, root: harness.root, appId: 'im', access: 'read' as const, signal: document.signal,
      pending: new Map<string, AbortController>(), assertCurrent() {} }
    const config = loadConfig()
    const deps: Partial<InstructionPredictionDependencies> = {
      loadConfig: () => ({
        ...config,
        instructionPrediction: { ...DEFAULT_INSTRUCTION_PREDICTION_SETTINGS, enabled: true,
          modelSelection: { provider: 'local', model: 'fixture' }, policy: { profileEnabled: false } },
        providers: { local: { apiKey: '', defaultModel: 'fixture', baseUrl: '' } },
      }),
      resolveApiProviderConfig: () => ({ provider: 'local', model: 'fixture', baseUrl: 'http://127.0.0.1:3999/v1' }),
      createProviderManager: () => ({
        configureForExecutionRoute: () => true, destroyAll() {},
        acquireHarnessCoreSessionModelLease: () => ({
          release() {},
          model: { async *stream() { yield { type: 'text_delta', delta: '{"candidates":["请帮我整理一下"]}' }; yield { type: 'done' } } },
        }),
      }),
    }
    const reply = async (id: string, objectId: string) => {
      const result = await requestExtensionPrediction(grant, {
        type: 'prediction:suggest', request: { draftText: '', mode: 'next_turn', scene: { ...scene, instanceId: id, objectId } },
      }, deps)
      if (!result || !('receiptId' in result) || !result.receiptId) throw new Error('Missing prediction receipt')
      return result.receiptId
    }
    const observe = (receiptId: string) => requestExtensionPrediction(grant, { type: 'prediction:observe', receiptId, event: 'shown' }, deps)
    createSession({ id: 'second', title: 'second', createdAt: 1, updatedAt: 2 })
    patchMainSessionMetadataFields('second', { set: { secretaryBackground: false, sessionProfile: 'secretary-chief' } })
    getDb().prepare('INSERT INTO secretary_sessions VALUES(?,?,?,?)').run('second', 'chief', 'secretary-chief', 'chief')
    try {
      const first = await reply('thread', 'contact')
      const second = await reply('second', 'second')
      const other = await reply('spoof', 'unknown')
      await reply('spoof2', 'unknown')
      await expect(observe(other)).rejects.toThrow('expired')
      await expect(observe(first)).resolves.toBeNull()
      await expect(observe(second)).resolves.toBeNull()
      getDb().prepare('UPDATE secretary_sessions SET slot=NULL WHERE id=?').run('thread')
      await expect(observe(first)).rejects.toThrow('expired')
      await expect(observe(second)).resolves.toBeNull()
      document.abort()
      await expect(observe(second)).rejects.toThrow()
    } finally { document.abort() }
  })

  it('requires a visible secretary reply and current specialist, and recovers only authorized text across restarts', async () => {
    expect(owner()).toMatchObject({ sessionId: 'thread', anchorId: 'answer' })
    for (const patch of [{ anchorId: 'question' }, { objectId: 'other' }, { instanceId: 'unknown' }, { inputTarget: 'another' }]) {
      expect(sceneOwner(scope, 'app-space', { ...scene, ...patch })).toBeUndefined()
    }

    const batch = savePredictionBatch(owner()!, { requestId: 'operation', mode: 'next_turn', model: 'test', candidates: ['先看看'], source: 'secretary' })
    const id = batch.candidates[0]!.id
    sceneHistory(owner()!, {}, { action: 'favorite', id, value: true }, () => undefined)
    await closeDatabase()
    getDb()
    const page = sceneHistory(owner()!, {}, undefined, () => undefined)
    expect(page.batches[0]).toMatchObject({ restorable: true, candidates: [{ id, favorite: true, text: '先看看' }] })
    expect(page.batches[0]).not.toHaveProperty('requestId')
    const next = sceneOwner({ ...scope, installedAt: 'two' }, 'app-space', scene)!
    expect(sceneHistory(next, {}, undefined, () => undefined).batches).toEqual([])
    sceneHistory(owner()!, {}, { action: 'delete', id }, () => undefined)
    expect(() => sceneHistory(owner()!, {}, { action: 'observe', event: 'accepted', id }, () => undefined)).toThrow()

    getDb().prepare('INSERT INTO secretary_message_flags(session,id,hidden) VALUES(?,?,?)').run('thread', 'answer', 1)
    expect(owner()).toBeUndefined()
    getDb().prepare('INSERT INTO secretary_rich VALUES(?,?,?,?,?,?)').run('card', 'thread', 'assistant', 3, 'text', '{"text":"消息"}')
    expect(sceneOwner(scope, 'app-space', { ...scene, anchorId: 'card' })).toMatchObject({ sessionId: 'thread', anchorId: 'card' })
    savePredictionBatch(sceneOwner(scope, 'app-space', { ...scene, anchorId: 'card' })!, { requestId: 'second', mode: 'next_turn', model: 'test', candidates: ['还有吗'], source: 'secretary' })
    getDb().prepare('UPDATE secretary_sessions SET slot=NULL WHERE id=?').run('thread')
    expect(sceneOwner(scope, 'app-space', { ...scene, anchorId: 'card' })).toBeUndefined()

    deleteSession('thread')
    expect(getDb().prepare('SELECT count(*) FROM prediction_candidates').pluck().get()).toBe(0)
  })
})

describe('prediction review media boundaries', () => {
  const signal = new AbortController().signal
  const provider = { provider: 'google', model: 'gemini-3-pro-preview' }
  const config = { activeMode: 'api', providers: { google: { apiKey: 'fixture', selectedModel: provider.model } } } as AppConfig
  const messages = [{ id: 'visible', role: 'user' }]
  const sessionId = 'review'
  const context = { sessionId, messages, config, provider, signal, assertCurrent() {} }
  const codecs = ['ffmpeg', 'ffprobe'].every(program => spawnSync(program, ['-version'], { windowsHide: true }).status === 0)

  beforeEach(async () => {
    harness.overrideConfig = undefined
    harness.leaseMock = undefined
    harness.resolveSceneMock = undefined
    await mkdir(ARTIFACT_ROOT, { recursive: true })
    harness.root = await mkdtemp(path.join(ARTIFACT_ROOT, 'prediction-media-'))
  })

  afterEach(async () => {
    await closeDatabase()
    if (path.dirname(harness.root) === ARTIFACT_ROOT) await rm(harness.root, { recursive: true, force: true, maxRetries: 3 })
  })

  async function seed(id: string, image?: HarnessContentPart, attachment?: ChatUserTurnDraftAttachment) {
    createSession({
      id, title: 'Review', createdAt: 1, updatedAt: 2,
      hbsHarnessCoreSessionProfileSeed: 'core_v1', harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const snapshot: HarnessSessionSnapshot = {
      schemaVersion: 1, id, revision: 0, createdAt: 1, updatedAt: 2, contextCheckpoints: [],
      messages: [
        {
          id: 'visible', role: 'user', createdAt: 1,
          content: [{ type: 'text', text: 'review' }, ...(image ? [image] : [])],
          metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'review', userMessageId: 'visible', ...(attachment && { attachments: [attachment] }) }),
        },
        { id: 'answer', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: 'checked' }] },
      ],
      turns: [{ id: 'turn', status: 'completed', inputMessageId: 'visible', assistantMessageId: 'answer', outputMessageIds: ['answer'], startedAt: 1, completedAt: 2 }],
    }
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot, null)
    return predictionAttachments(id, messages)
  }

  it('reads one assistant-visible user image and rechecks visibility, version, ownership, routing and cancellation', async () => {
    const png = await encodeFixture({ create: { width: 32, height: 24, channels: 4, background: { r: 160, g: 25, b: 110, alpha: 1 } } })
    const image = { type: 'image', name: 'narrow.png', width: 32, height: 24, source: { type: 'base64', mediaType: 'image/png', data: png.toString('base64') } } as const
    const [entry] = await seed(sessionId, image)
    expect(entry).toMatchObject({ kind: 'image', name: image.name })
    const media = decodeReviewMedia({ ...entry, whole: true })
    const request = { ...context, media }
    const { part, transfer } = await readReviewMedia(request)
    expect(transfer).toBe('原图')
    expect(part).toMatchObject({ type: 'image', source: image.source })
    await expect(readReviewMedia({ ...request, messages: [] })).rejects.toThrow('可见')
    await expect(readReviewMedia({ ...request, messages: [{ id: 'visible', role: 'assistant' }] })).rejects.toThrow('可见')
    await seed('other')
    await expect(readReviewMedia({ ...request, sessionId: 'other' })).rejects.toThrow('可见')
    await expect(readReviewMedia({ ...request, media: { ...media, version: 'old' } })).rejects.toThrow('变更')
    await expect(readReviewMedia({ ...request, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
    await expect(readReviewMedia({ ...request, provider: { ...provider, visionCapabilityOverride: 'unsupported' } })).rejects.toThrow()
    let count = 0
    await expect(readReviewMedia({ ...request, assertCurrent() { if (++count > 1) throw new Error('revoked') } })).rejects.toThrow('revoked')
    patchMainSessionMetadataFields(sessionId, { set: { workspaceSlot: { slotId: 'hidden' } } })
    expect(predictionAttachments(sessionId, messages)).toEqual([])
  })

  it.skipIf(!codecs).each(['audio', 'video'] as const)('physically isolates an authorized Google %s clip from the original', async kind => {
    const video = kind === 'video'
    const name = video ? 'source.webm' : 'source.wav'
    const mimeType = video ? 'video/webm' : 'audio/wav'
    const src = path.join(harness.root, name)
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      ...(video ? ['testsrc=size=64x48:r=10:d=2', '-c:v', 'libvpx-vp9'] : ['sine=frequency=800:sample_rate=16000:duration=2']),
      '-metadata', 'title=private-source-tag', src], { windowsHide: true })
    const bytes = await readFile(src)
    const storedFile = await retainChatStoredBytes(bytes, signal)
    const [entry] = await seed(sessionId, undefined, { type: 'file', name, mimeType, content: '', storedFile })
    expect(entry?.kind).toBe(kind)
    const media = decodeReviewMedia({ ...entry, whole: false, start: 0.5, end: 1 })
    const request = { ...context, media }
    const { part, transfer } = await readReviewMedia(request)
    expect(transfer).toBe('本机截取片段')
    if (part.type !== 'file' || part.source.type !== 'base64') throw new Error('A local clip must not reference the original.')
    expect(part.source.mediaType).toBe(mimeType)
    const clip = Buffer.from(part.source.data, 'base64')
    expect(clip.equals(bytes)).toBe(false)
    expect(clip.includes('private-source-tag')).toBe(false)
    const decode = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', ...args, 'pipe:1'], { windowsHide: true, input: clip })
    if (video) expect(decode('-map', '0:v:0', '-pix_fmt', 'rgb24', '-f', 'rawvideo').length).toBe(5 * 64 * 48 * 3)
    else expect(decode('-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le').length).toBe(16000)
    await expect(readReviewMedia({ ...request, provider: { ...provider, protocolAdapterId: 'unverified' } })).rejects.toThrow('不支持')
    await expect(readReviewMedia({ ...request, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
    await writeFile(path.join(harness.root, 'chat-original-files', storedFile.id), 'replaced')
    await expect(readReviewMedia(request)).rejects.toThrow()
  })
})

describe('prediction location and workspace lease gating', () => {
  const leaseFn = vi.fn()
  const resolveFn = vi.fn()
  const row = (metadata: Record<string, unknown>) => ({
    id: 'chat', title: 'title', createdAt: 1, updatedAt: 1, messageCount: 2, metadata,
  })

  beforeEach(() => {
    leaseFn.mockReset()
    resolveFn.mockReset()
    harness.overrideConfig = {}
    harness.leaseMock = (...args) => leaseFn(...args)
    harness.resolveSceneMock = (...args) => resolveFn(...args)
  })

  afterEach(() => {
    harness.overrideConfig = undefined
    harness.leaseMock = undefined
    harness.resolveSceneMock = undefined
  })

  it('uses only the host session workspace and blocks private, ephemeral, trash, background and delegated sessions', () => {
    const workspace = { preferredWorkspacePath: 'E:/chosen' }
    expect(predictionLocation(row(workspace), 'E:/elsewhere')).toEqual({ allowed: true, workspacePath: 'E:/chosen' })
    expect(predictionLocation(row({ ...workspace, workspaceContext: 'disabled' }), 'E:/elsewhere')).toEqual({ allowed: true, workspacePath: null })
    expect(predictionLocation(row({}), 'E:/elsewhere')).toEqual({ allowed: true, workspacePath: null })
    expect(predictionLocation(row({ preferredWorkspacePath: 'E:/hbs-workspace-files-transient' })).workspacePath).toBeNull()
    expect(predictionLocation(null, 'E:/settings')).toEqual({ allowed: true, workspacePath: 'E:/settings' })

    for (const source of [
      { workspaceContext: 'disabled', sessionProfile: 'secretary-chief' },
      { workspaceContext: 'disabled', sessionProfile: 'extension-agent', extensionInstallationId: 'plugin' },
      { sessionProfile: 'extension-agent' }, { sessionProfile: 'secretary-topic' },
      { secretaryBackground: true }, { extensionBackground: true },
      { archivedAt: 1000 }, { trashKind: 'trash' }, { trashedAt: 'now' },
      { [AGENT_TASK_METADATA_KEY]: {} }, { selectionAiRun: {} }, { localToolSession: true },
      { conversationContext: { lifecycle: { kind: 'ephemeral' } } }, { conversationContext: { channel: 'document.selection' } },
    ]) {
      expect(predictionLocation(row({ preferredWorkspacePath: 'E:/private', ...source }), 'E:/fallback'))
        .toEqual({ allowed: false, workspacePath: null })
    }
  })

  it('rechecks installed scenes for native Chat pages/slots and keeps the host read-only lease for workspace summaries', async () => {
    const app = row({ extensionAssistantApp: { extensionId: 'old', packageId: 'sample', appId: 'chat' } })
    const slot = row({ preferredWorkspacePath: 'E:/project', workspaceSlot: { extensionId: 'old', slotId: 'one' } })
    for (const session of [app, slot]) {
      resolveFn.mockReturnValueOnce({ source: { extensionId: 'old', slotId: 'one' } })
      expect(predictionLocation(session).allowed).toBe(true)
      resolveFn.mockReturnValueOnce({ source: { extensionId: 'replacement', slotId: 'one' } })
      expect(predictionLocation(session)).toEqual({ allowed: false, workspacePath: null })
      expect(predictionLocation(session).allowed).toBe(false)
    }

    const read = vi.fn(async () => 'safe')
    const signal = new AbortController().signal
    const summary = () => readPredictionWorkspaceSummary('E:/project', 'chat', signal, read)
    leaseFn.mockImplementationOnce(() => { throw new Error('unregistered') })
    expect(await summary()).toBe('')
    expect(read).not.toHaveBeenCalled()
    const lease = { executionContext: { workspaceRoot: 'E:/canonical' }, authority: { isCurrent: vi.fn(() => true) }, release: vi.fn() }
    leaseFn.mockReturnValue(lease)
    expect(await summary()).toBe('safe')
    expect(read).toHaveBeenCalledWith('E:/canonical', signal)
    lease.authority.isCurrent.mockReturnValueOnce(true).mockReturnValueOnce(false)
    await expect(summary()).rejects.toThrow('prediction_stale')
    expect(leaseFn).toHaveBeenCalledWith('E:/project', 'chat')
    expect(lease.release).toHaveBeenCalledTimes(2)
  })
})
