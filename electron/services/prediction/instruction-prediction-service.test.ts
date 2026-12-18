// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelEvent } from '@hongbaoshu/harness-core'
import {
  DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
  normalizeInstructionPredictionSettings,
  parseInstructionPredictionRequest,
} from '@shared/agents/instructionPrediction'
import { clockFacts, contextHeadroom, recommendHandoff } from '@shared/agents/predictionFacts'
import { predictionSettingsForScope, predictionWorkspaceKey } from '@shared/agents/predictionPolicy'
import { buildPredictionPrompt, predictionPrompts } from '@shared/agents/predictionPrompts'
import { commandDirectory, type CommandDefinition } from '@shared/commands/commandDirectory'
import { relatedCommands } from '@shared/commands/predictionCommands'

const configState = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
}))

vi.mock('../config/config-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/config-store')>()),
  loadConfig: () => configState.current,
  loadInstructionPredictionSettings: () => configState.current.instructionPrediction,
  loadInstructionPredictionSettingsAsync: async () => configState.current.instructionPrediction,
  saveInstructionPredictionSettings: (patch: Record<string, unknown>) => {
    configState.current.instructionPrediction = {
      ...(configState.current.instructionPrediction as Record<string, unknown>),
      ...patch,
    }
    return configState.current.instructionPrediction
  },
}))

import { bindDirectCredentialScope } from '../ai/provider-manager-credential-routing'
import {
  clearChatDispatchProviderPayloadSignature,
  observeChatDispatchProviderWirePayloadSignature,
} from '../chat/dispatch/chat-dispatch-provider-payload-signature'
import type { AppConfig } from '../config/config-store'
import { createHbsHarnessProgrammaticTools } from '../harness/chat/hbs-harness-programmatic-tools'
import { revokeMainSessionRuntimeAuthority } from '../persistence/session-runtime-authority-lifecycle'
import { routeStamp } from '../providers/auxiliary-models'
import { connectLoopbackResponsesSocket } from '../providers/openai-responses/test-support/loopback-responses-socket'
import { buildProviderRequestManifest } from '../providers/protocol/provider-request-manifest'
import { createTestHarnessModelRequest, userTextMessage } from '../providers/test-support'
import { readOnlyIssuer } from '../tools/permissions/read-only-issuance'
import {
  cancelInstructionPrediction,
  getInstructionPredictionState,
  normalizeCompletionSuffix,
  onInstructionPredictionStateChanged,
  predictNextInstructions,
  previewInstructionPrediction,
  recordInstructionPredictionSignal as recordSignal,
  reviewPredictionLearning,
  summarizeInstructionPredictionProfile,
  updateInstructionPredictionProfileContent,
  type InstructionPredictionDependencies,
} from './instruction-prediction-service'
import {
  extensionPredictionProfile,
  flushInstructionPredictionStore,
  installInstructionPredictionStorageRoot,
  predictionLearningScope,
  shouldCaptureStyleSignal,
  withPredictionStore,
} from './instruction-prediction-store'
import { parsePredictionModelOutput } from './prediction-candidates'
import { previewPredictionEnvironment, reviewBinding } from './prediction-environment'
import { permittedMediaTransfer } from './prediction-media'
import { forgetPredictionPrefixes, inspectPredictionPrefix, preparePredictionPrefix } from './prediction-prefix'

function resetDefaultConfig() {
  configState.current = {
    activeMode: 'api',
    providers: {
      google: { apiKey: 'test-google-key', selectedModel: 'gemini-2.5-flash' },
      anthropic: { apiKey: 'test-anthropic-key', selectedModel: 'claude-opus-4-6' },
    },
    instructionPrediction: {
      enabled: true,
      autoTriggerAfterTurn: false,
      showComposerButton: true,
      modelSelection: null as { provider: string; model: string } | null,
      profileAutoUpdateEnabled: false,
      profileAutoUpdateThreshold: 20,
    },
  }
}

function recordInstructionPredictionSignal(input: Parameters<typeof recordSignal>[0]) {
  return recordSignal(input, {
    getSessionById: id => ({ id, title: '测试会话', createdAt: 1, updatedAt: 1, messageCount: 1 }),
  })
}

describe('instruction-prediction-service', () => {
  let tempRoot: string

  beforeEach(() => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    tempRoot = fs.mkdtempSync(path.join(parent, 'prediction-'))
    installInstructionPredictionStorageRoot(path.join(tempRoot, 'private-prediction'))
    resetDefaultConfig()
  })

  afterEach(async () => {
    await flushInstructionPredictionStore()
    installInstructionPredictionStorageRoot(null)
    vi.restoreAllMocks()
    if (path.dirname(tempRoot) === path.resolve('.tmp/test-artifacts')) fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('orders concurrent captures, edits and duplicate delivery and broadcasts each committed snapshot once', async () => {
    const published: unknown[] = []
    const unsubscribe = onInstructionPredictionStateChanged(snapshot => published.push(snapshot))
    try {
      const command = (userMessage: string) => recordInstructionPredictionSignal({ sessionId: 's', userMessage })
      const pending = Promise.all([command('first'), updateInstructionPredictionProfileContent('edited'),
        command('second'), command('second'), command('/compact')])
      await flushInstructionPredictionStore()
      const [first, edited, second, duplicate, ignored] = await pending
      expect(published).toEqual([first, edited, second])
      expect(second.profile).toMatchObject({ content: 'edited', pendingSignalCount: 2, totalSignalCount: 2 })
      expect(duplicate).toEqual(second)
      expect(ignored).toEqual(second)
      expect(await getInstructionPredictionState()).toEqual(second)
    } finally { unsubscribe() }
  })

  it('recovers a committed signal and its count after the second rename fails, including on retry', async () => {
    const root = path.join(tempRoot, 'private-prediction')
    fs.mkdirSync(root)
    fs.writeFileSync(path.join(root, 'profile.json'), JSON.stringify({
      schemaVersion: 1, content: 'existing', updatedAt: null, pendingSignalCount: 17,
    }))
    const rename = fs.promises.rename.bind(fs.promises)
    const fault = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === 'profile.json') throw new Error('profile rename failed')
      return rename(from, to)
    })
    const signal = { sessionId: 's', userMessage: 'recover this capture' }
    try { await expect(recordInstructionPredictionSignal(signal)).rejects.toThrow('profile rename failed') }
    finally { fault.mockRestore() }
    expect((await getInstructionPredictionState()).profile).toMatchObject({
      content: 'existing', totalSignalCount: 1, pendingSignalCount: 1, discardedSignalCount: 17,
    })
    expect((await recordInstructionPredictionSignal(signal)).profile).toMatchObject({ pendingSignalCount: 1, discardedSignalCount: 17 })
    expect(JSON.parse(fs.readFileSync(path.join(root, 'profile.json'), 'utf8'))).toMatchObject({
      pendingSignalCount: 1, discardedSignalCount: 17,
    })
    expect((await recordInstructionPredictionSignal({ ...signal, userMessage: 'next' })).profile).toMatchObject({
      pendingSignalCount: 2, discardedSignalCount: 17,
    })
    expect((await updateInstructionPredictionProfileContent('')).profile.pendingSignalCount).toBe(0)
    expect((await getInstructionPredictionState()).profile.pendingSignalCount).toBe(0)
  })

  it('finishes an admitted capture before reporting or draining it on shutdown', async () => {
    let enter!: () => void
    let release!: () => void
    const started = new Promise<void>(resolve => { enter = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const rename = fs.promises.rename.bind(fs.promises)
    const fault = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
      enter()
      await gate
      return rename(from, to)
    })
    const listener = vi.fn()
    const unsubscribe = onInstructionPredictionStateChanged(listener)
    const capture = recordInstructionPredictionSignal({ sessionId: 's', userMessage: 'pending I/O' })
    let drained = false
    const drain = flushInstructionPredictionStore().then(() => { drained = true })
    try {
      await started
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(drained).toBe(false)
      expect(listener).not.toHaveBeenCalled()
      release()
      const snapshot = await capture
      await drain
      expect(listener.mock.calls).toEqual([[snapshot]])
      expect(drained).toBe(true)
    } finally { release(); fault.mockRestore(); unsubscribe(); await Promise.allSettled([capture, drain]) }
  })

  it('preserves an unreadable signal document during capture and keeps signals submitted during summary pending', async () => {
    const root = path.join(tempRoot, 'private-prediction')
    fs.mkdirSync(root)
    const file = path.join(root, 'signals.json')
    fs.writeFileSync(file, '{"futureFormat":true}')
    const result = await recordInstructionPredictionSignal({ sessionId: 's', userMessage: 'sample' })
    expect(result.profile.totalSignalCount).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toBe('{"futureFormat":true}')
    expect(fs.existsSync(path.join(root, 'profile.json'))).toBe(false)

    fs.unlinkSync(file)
    await updateInstructionPredictionProfileContent('existing')
    const empty = await withPredictionStore(store => store.readSignalsForSummarization())
    await recordInstructionPredictionSignal({ sessionId: 's', userMessage: 'arrived during summary' })
    const first = await withPredictionStore(store => store.commitSummarizedPredictionProfile('first summary', empty.watermarkSignalId))
    expect(first.pendingSignalCount).toBe(1)
    const next = await withPredictionStore(store => store.readSignalsForSummarization())
    await recordInstructionPredictionSignal({ sessionId: 's', userMessage: 'arrived later' })
    const second = await withPredictionStore(store => store.commitSummarizedPredictionProfile('next summary', next.watermarkSignalId))
    expect(second).toMatchObject({ totalSignalCount: 2, pendingSignalCount: 1 })
  })

  describe('predictNextInstructions & dedicated model routing', () => {
    function createMockDeps(options: {
      onStream: (request: {
        modelId: string
        systemPrompt: string
        userPrompt: string
        signal?: AbortSignal
      }) => AsyncGenerator<{ type: 'text_delta'; delta: string } | { type: 'done' }>
      workspaceSummary?: string
    }): InstructionPredictionDependencies {
      return {
        loadConfig: () => configState.current as never,
        resolveApiProviderConfig: (providerId, modelId) => ({
          provider: providerId as never, apiKey: `key-for-${providerId}`, model: modelId,
        }),
        createProviderManager: () => ({
          configureForExecutionRoute: vi.fn(),
          acquireHarnessCoreSessionModelLease: ({ model }) => ({
            model: {
              stream: (req: never) => {
                const typed = req as {
                  modelId: string
                  systemPrompt: string
                  messages: Array<{ content: Array<{ text: string }> }>
                  signal?: AbortSignal
                }
                return options.onStream({
                  modelId: model ?? typed.modelId,
                  systemPrompt: typed.systemPrompt,
                  userPrompt: typed.messages[0]?.content[0]?.text ?? '',
                  signal: typed.signal,
                }) as never
              },
            },
            release: vi.fn(),
          }),
          destroyAll: vi.fn(),
        }),
        getSessionById: () => ({
          id: 'session-1', title: '测试会话', workspacePath: path.join(tempRoot, 'sample-repo'),
          createdAt: '2026-11-18T00:00:00Z', updatedAt: '2026-11-18T00:00:00Z',
        } as never),
        getSessionMetadata: () => ({
          sessionExecutionRouteV1: {
            version: 1, backendType: 'native_agent', apiProvider: 'anthropic',
            model: 'claude-opus-4-6', selectionId: 'api_anthropic::claude-opus-4-6',
          },
        }),
        getRecentPredictionMessages: () => ([
          { id: 'm1', sessionId: 'session-1', role: 'user', content: '先把记忆文件迁出工作区', createdAt: '2026-11-18T00:00:00Z' },
          { id: 'm2', sessionId: 'session-1', role: 'assistant', content: '已完成迁移并通过 12 个测试文件验证。', createdAt: '2026-11-18T00:01:00Z' },
        ] as never),
        readWorkspaceContextSummary: async () => options.workspaceSummary ?? '[AGENTS.md excerpt]\n只跑定向检查\n\n[project_memory read-only excerpt]\n分支保持在 feature/sample-branch',
      }
    }

    it('resolves a fresh composer only through one eligible chat default, preserving explicit exclusions and ambiguity', async () => {
      const deps = createMockDeps({ async *onStream() { yield { type: 'text_delta', delta: '{"candidates":["继续核对"]}' } } })
      const config: AppConfig = { activeMode: 'api', providers: { deepseek: { apiKey: 'fixture',
        defaultModel: 'deepseek-flash', modelAllowlist: ['deepseek-asr', 'deepseek-flash'], modelAllowlistMode: 'explicit' } } }
      vi.spyOn(deps, 'loadConfig').mockReturnValue(config)
      const metadata = vi.spyOn(deps, 'getSessionMetadata').mockReturnValue(null)
      const run = () => predictNextInstructions({ sessionId: 'session-1', requestId: 'first-follow-up', trigger: 'manual', draftText: '' }, deps)
      await expect(run()).resolves.toMatchObject({ status: 'ok', modelUsed: { provider: 'deepseek', model: 'deepseek-flash' } })
      config.providers.google = { apiKey: 'fixture', defaultModel: 'gemini-4-neon' }
      await expect(run()).resolves.toMatchObject({ code: 'prediction_model_not_configured' })
      metadata.mockReturnValue({ preferredModelId: 'api_deepseek::deepseek-flash', preferredBackendType: 'native_agent' })
      await expect(run()).resolves.toMatchObject({ status: 'ok', modelUsed: { provider: 'deepseek', model: 'deepseek-flash' } })
      metadata.mockReturnValue({ preferredModelId: 'api_deepseek::removed', preferredBackendType: 'native_agent' })
      await expect(run()).resolves.toMatchObject({ code: 'prediction_session_model_unavailable' })
      metadata.mockReturnValue(null)
      delete config.providers.google
      config.providers.deepseek!.modelAllowlist = ['deepseek-asr']
      await expect(run()).resolves.toMatchObject({ code: 'prediction_model_not_configured' })
      config.providers.deepseek!.defaultModel = 'deepseek-asr'
      await expect(run()).resolves.toMatchObject({ code: 'prediction_model_not_configured' })
    })

    it('uses the verified workspace, lets the conversation override it, and follows the new parent after reset', async () => {
      const deps = createMockDeps({ async *onStream() { yield { type: 'text_delta', delta: '{"candidates":["继续核对"]}' } } })
      const at = '/actual'
      vi.spyOn(deps, 'getSessionById').mockReturnValue({ id: 'session-1', title: 'test', createdAt: 1,
        updatedAt: 2, messageCount: 1, metadata: { preferredWorkspacePath: at } })
      const settings = { groups: [], tasks: { prediction: { mode: 'session' } },
        scopes: { 'workspace:/actual': { prediction: { mode: 'model', target: { provider: 'api_local', modelId: 'one' } } } } as Record<string, unknown> }
      const config: AppConfig = { activeMode: 'api', auxiliaryRouting: settings,
        providers: { api_local: { baseUrl: 'http://127.0.0.1:11500/v1', defaultModel: 'one', apiKey: 'test' } } }
      vi.spyOn(deps, 'loadConfig').mockReturnValue(config)
      const run = () => predictNextInstructions({ requestId: 'owned-scope', trigger: 'manual', draftText: '',
        sessionId: 'session-1', workspacePath: '/unverified' }, deps)
      await expect(run()).resolves.toMatchObject({ status: 'ok', modelUsed: { model: 'one' } })
      settings.scopes['session:session-1'] = { prediction: { mode: 'session' } }
      await expect(run()).resolves.toMatchObject({ status: 'ok', modelUsed: { model: 'claude-opus-4-6' } })
      settings.scopes['workspace:/actual'] = { prediction: { mode: 'model', target: { provider: 'api_local', modelId: 'two' } } }
      config.providers.api_local!.defaultModel = 'two'
      delete settings.scopes['session:session-1']
      await expect(run()).resolves.toMatchObject({ status: 'ok', modelUsed: { model: 'two' } })
    })

    it('keeps the selected input scope on model changes, with independent rules and reference text', async () => {
      const deps = createMockDeps({ async *onStream() { throw new Error('unexpected call') } })
      const workspace = vi.spyOn(deps, 'readWorkspaceContextSummary')
      const input = { requestId: 'preview', sessionId: 'session-1', trigger: 'manual', draftText: '先看看' }
      const config = configState.current.instructionPrediction as Record<string, unknown>
      Object.assign(config, { policy: { guidance: 'keep boundaries', referenceText: 'optional evidence' } })
      const full = await previewInstructionPrediction(input, deps)
      expect(full).toMatchObject({ mode: 'full', breakdown: { basis: 'session', reference: 0 } })
      expect(full.systemPrompt).toContain('keep boundaries')
      expect(full.input).not.toContain('optional evidence')
      config.modelSelection = { provider: 'google', model: 'gemini-2.5-flash' }
      config.policy = { guidance: 'keep boundaries', guidanceEnabled: false, referenceText: 'optional evidence', referenceEnabled: true }
      const changed = await previewInstructionPrediction(input, deps)
      expect(changed).toMatchObject({ mode: 'full', breakdown: { basis: 'session', rules: 0 } })
      expect(changed.input).toContain('optional evidence')
      expect(changed.systemPrompt).not.toContain('keep boundaries')
      config.policy = { contextMode: 'compact' }
      expect(await previewInstructionPrediction(input, deps)).toMatchObject({ mode: 'compact', breakdown: { basis: 'compact' } })
      expect(workspace).not.toHaveBeenCalled()
    })

    it('selects a middle decision and tests the actual scoped prompt without a preview request', async () => {
      const sent: string[] = []
      const deps = createMockDeps({
        async *onStream(req) {
          sent.push(req.systemPrompt, req.userPrompt)
          yield { type: 'text_delta', delta: '{"candidates":["先核实缓存诊断。","再开工。"]}' }
        },
      })
      vi.spyOn(deps, 'getRecentPredictionMessages').mockReturnValue([
        { role: 'user', content: '说明。'.repeat(350) + '暂不开工，先核实现有机制。' + '材料。'.repeat(300) },
        { role: 'assistant', content: '选择完整前缀或精简。' },
      ])
      Object.assign(configState.current.instructionPrediction as Record<string, unknown>, {
        policy: { direction: 'thinking', count: 1, contextMode: 'compact' },
        overrides: { 'session:session-1': { guidance: '先核实缓存诊断。' } },
      })
      const input = { requestId: 'test-preview', sessionId: 'session-1', draftText: '', trigger: 'manual' }
      const preview = await previewInstructionPrediction(input, deps)
      expect(preview.mode).toBe('compact')
      expect(preview.input).toContain('暂不开工')
      expect(preview.systemPrompt).toContain('先核实缓存诊断。')
      expect(sent).toHaveLength(0)
      expect(await predictNextInstructions(input, deps)).toMatchObject({ status: 'ok', candidates: ['先核实缓存诊断。'] })
      expect(sent).toEqual([preview.systemPrompt, preview.input])
    })

    it('fails closed when an explicit route, privacy requirement, full prefix or input budget is unavailable', async () => {
      const calls = vi.fn()
      const deps = createMockDeps({ async *onStream() { calls(); yield { type: 'done' } } })
      const input = { requestId: 'blocked', sessionId: 'session-1', draftText: '', trigger: 'manual' }
      for (const policy of [{ localOnly: true }, { contextMode: 'full' }, { inputBudget: 1 }, { route: 'auxiliary' }, { route: 'dedicated' }]) {
        Object.assign(configState.current.instructionPrediction as Record<string, unknown>, { policy })
        expect(await predictNextInstructions(input, deps)).toMatchObject({ status: 'error' })
      }
      Object.assign(configState.current.instructionPrediction as Record<string, unknown>, { policy: { contextMode: 'auto', resources: 'saving' } })
      expect(await previewInstructionPrediction(input, deps)).toMatchObject({ mode: 'compact' })
      expect(calls).not.toHaveBeenCalled()
    })

    it('bounds auto_after_turn excerpts and returns empty on empty conversations without calling the model', async () => {
      ;(configState.current.instructionPrediction as Record<string, unknown>).autoTriggerAfterTurn = true
      const onStream = vi.fn(async function* () { yield { type: 'done' as const } })
      const deps = createMockDeps({ onStream })
      const read = vi.spyOn(deps, 'getRecentPredictionMessages').mockReturnValue([])
      expect((await predictNextInstructions({ sessionId: 'session-1', requestId: 'auto', trigger: 'auto_after_turn', draftText: '' }, deps)).status).toBe('empty')
      expect(read).toHaveBeenCalledExactlyOnceWith('session-1', 6, 520)
      expect(await predictNextInstructions({ sessionId: 'session-empty', requestId: 'manual-empty', trigger: 'manual', draftText: '帮我' }, deps))
        .toEqual({ status: 'empty', requestId: 'manual-empty' })
      expect(onStream).not.toHaveBeenCalled()
    })

    it('uses just the auxiliary primary when selected, restores the saved dedicated model, and never replays a failure on backup', async () => {
      const original = { provider: 'google', model: 'gemini-2.5-flash' }
      ;(configState.current.instructionPrediction as Record<string, unknown>).modelSelection = original
      const models: string[] = []
      const deps = createMockDeps({
        async *onStream(request) {
          models.push(request.modelId)
          yield { type: 'text_delta', delta: '{"candidates":["下一步"]}' }
        },
      })
      const baseUrl = 'http://127.0.0.1:11434/v1'
      const settings = {
        default: { mode: 'group', groupId: 'ordered', localOnly: true },
        groups: [{ id: 'ordered', name: 'Ordered', targets: [{ provider: 'api_local', modelId: 'primary' }, { provider: 'google', modelId: 'backup' }] }],
        tasks: { prediction: { mode: 'inherit' } },
      }
      const config: AppConfig = {
        activeMode: 'api',
        providers: { api_local: { baseUrl, apiKey: 'test', localRuntime: { engine: 'compatible', startup: 'connect' }, defaultModel: 'primary' }, google: { apiKey: 'test', defaultModel: 'backup' } },
        auxiliaryRouting: settings,
      }
      const resolve = vi.spyOn(deps, 'resolveApiProviderConfig').mockImplementation((provider, model) =>
        provider ? { provider, model, localRuntime: config.providers[provider]?.localRuntime, baseUrl: provider === 'api_local' ? baseUrl : 'https://example.org' } : null)
      vi.spyOn(deps, 'loadConfig').mockReturnValue(config)
      const predict = () => predictNextInstructions({
        requestId: 'auxiliary', sessionId: 'session-1', draftText: '', trigger: 'manual',
        fallbackModel: { provider: 'google', model: 'backup' },
      }, deps)
      await expect(predict()).resolves.toMatchObject({ status: 'ok', modelUsed: { provider: 'api_local', model: 'primary' } })
      config.auxiliaryRouting = { ...settings, groups: [] }
      await expect(predict()).resolves.toMatchObject({ status: 'error', code: 'prediction_auxiliary_unavailable' })
      expect(resolve).toHaveBeenCalledOnce()
      config.auxiliaryRouting = settings
      resolve.mockReturnValueOnce({ provider: 'api_local', model: 'primary', baseUrl: 'https://another-key.example/v1' })
      await expect(predict()).resolves.toMatchObject({ status: 'error', code: 'prediction_auxiliary_unavailable' })
      vi.spyOn(deps, 'getRecentPredictionMessages').mockImplementationOnce(() => {
        config.auxiliaryRouting = { ...settings, tasks: { prediction: { mode: 'original' } } }
        return [{ role: 'user', content: 'now private' }]
      })
      await expect(predict()).resolves.toMatchObject({ status: 'error', message: '辅助预测模型配置已变更。' })
      await expect(predict()).resolves.toMatchObject({ status: 'ok', modelUsed: original })
      expect(models).toEqual(['primary', original.model])
      expect((configState.current.instructionPrediction as Record<string, unknown>).modelSelection).toEqual(original)

      let attempts = 0
      const failDeps = createMockDeps({
        async *onStream() { attempts++; yield { type: 'text_delta', delta: 'partial' }; throw new Error('temporary failure') },
      })
      vi.spyOn(failDeps, 'loadConfig').mockReturnValue({
        activeMode: 'api', providers: { google: { apiKey: 'fixture', modelAllowlist: ['primary', 'backup'] } },
        auxiliaryRouting: {
          default: { mode: 'group', groupId: 'ordered' }, tasks: { prediction: { mode: 'inherit' } },
          groups: [{ id: 'ordered', name: 'Ordered', targets: [{ provider: 'google', modelId: 'primary' }, { provider: 'google', modelId: 'backup' }] }],
        },
      })
      expect(await predictNextInstructions({ requestId: 'failed', sessionId: 'session-1', draftText: '', trigger: 'manual' }, failDeps))
        .toMatchObject({ status: 'error', message: 'temporary failure' })
      expect(attempts).toBe(1)
    })

    it('uses dedicated modelSelection with coexisting read-only context + user edits, and falls back + cancels cleanly', async () => {
      ;(configState.current.instructionPrediction as Record<string, unknown>).modelSelection = { provider: 'google', model: 'gemini-2.5-flash' }
      await withPredictionStore(store => store.savePredictionProfileContent('## 表达与句式\n- 中文短句直给，常要求列表对照'))
      await recordInstructionPredictionSignal({
        sessionId: 'session-1', userMessage: '把还没做的列个表给我',
        feedback: { outcome: 'accepted_edited', suggestedText: '请帮我把尚未完成的事项整理成列表' },
      })

      let capturedModel = ''
      let capturedPrompt = ''
      const deps = createMockDeps({
        async *onStream(req) {
          capturedModel = req.modelId
          capturedPrompt = req.userPrompt
          yield { type: 'text_delta', delta: JSON.stringify({ candidates: ['还有什么没做？列个表给我看看', '审查一下当前 git diff 准备提交'] }) }
        },
      })

      const result = await predictNextInstructions({ requestId: 'req-1', sessionId: 'session-1', draftText: '', trigger: 'manual' }, deps)
      expect(result).toEqual({
        status: 'ok', requestId: 'req-1', mode: 'next_turn',
        candidates: ['还有什么没做？列个表给我看看', '审查一下当前 git diff 准备提交'],
        diagnostics: expect.arrayContaining(['可见会话', '渠道未报告缓存命中']),
        modelUsed: { provider: 'google', model: 'gemini-2.5-flash' },
      })
      expect(capturedModel).toBe('gemini-2.5-flash')
      expect(capturedPrompt).toContain('<global_input_style_profile>')
      expect(capturedPrompt).toContain('中文短句直给')
      expect(capturedPrompt).toContain('<recent_user_edits>')
      expect(capturedPrompt).toContain('把还没做的列个表给我')
      expect(capturedPrompt).not.toContain('[project_memory read-only excerpt]')
      expect(capturedPrompt).toContain('<session_context>')
      expect(fs.existsSync(path.join(tempRoot, 'sample-repo'))).toBe(false)

      ;(configState.current.instructionPrediction as Record<string, unknown>).modelSelection = null
      let fallbackModel = ''
      const cancelDeps = createMockDeps({
        async *onStream(req) {
          fallbackModel = req.modelId
          await new Promise<void>((resolve, reject) => {
            req.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true })
            setTimeout(resolve, 200)
          })
          yield { type: 'text_delta', delta: '{"candidates":["继续"]}' }
        },
      })
      const pending = predictNextInstructions({ requestId: 'req-cancel', sessionId: 'session-1', draftText: '帮我把', trigger: 'manual' }, cancelDeps)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(cancelInstructionPrediction('req-cancel')).toBe(true)
      expect(await pending).toEqual({ status: 'cancelled', requestId: 'req-cancel' })
      expect(fallbackModel).toBe('claude-opus-4-6')
    })

    it('distills local signals, previews batches, rejects stale versions, and protects cleared/local-only/private scopes', async () => {
      await recordInstructionPredictionSignal({ sessionId: 'session-1', previousAssistantSummary: '给出了 A/B 两个方案', userMessage: '这两个方案展开讲一下' })
      await recordInstructionPredictionSignal({ sessionId: 'session-1', userMessage: '/compact' })
      expect((await withPredictionStore(store => store.readPredictionProfileSnapshot())).pendingSignalCount).toBe(1)

      const summaryDeps = createMockDeps({
        async *onStream() { yield { type: 'text_delta', delta: '## 表达与句式\n- 偏好简短中文追问，需要决策时习惯先展开对比 AB 方案' } },
      })
      const summary = await summarizeInstructionPredictionProfile({ sessionId: 'session-1' }, summaryDeps)
      expect(summary.ok).toBe(true)
      if (summary.ok) {
        expect(summary.profile.content).toContain('展开对比 AB 方案')
        expect(summary.profile.pendingSignalCount).toBe(0)
        expect(summary.profile.totalSignalCount).toBe(1)
      }

      const samples: { systemPrompt: string; userPrompt: string }[] = []
      const reviewDeps = createMockDeps({
        async *onStream(req) { samples.push({ systemPrompt: req.systemPrompt, userPrompt: req.userPrompt }); yield { type: 'text_delta', delta: '一种新风格' } },
      })
      await recordInstructionPredictionSignal({ sessionId: 'session-1', userMessage: '先看已有实现' })
      const binding = { kind: 'global', sessionId: 'session-1' }
      const details = await reviewPredictionLearning({ ...binding, action: 'details' }, reviewDeps)
      expect(details.records?.at(-1)).toMatchObject({ userMessage: '先看已有实现', inBatch: true })
      expect(details.preview?.userPrompt).toContain('先看已有实现')
      expect(details.target).toBe('anthropic · claude-opus-4-6')
      expect(samples).toEqual([])
      await recordInstructionPredictionSignal({ sessionId: 'session-1', userMessage: '再比较两个方向' })
      await expect(reviewPredictionLearning({ ...binding, action: 'summarize', version: details.version }, reviewDeps)).rejects.toThrow('已更改')
      await expect(reviewPredictionLearning({ ...binding, action: 'clear', part: 'all', version: details.version }, reviewDeps)).rejects.toThrow('已更改')
      const current = await reviewPredictionLearning({ ...binding, action: 'details' }, reviewDeps)
      const saved = await reviewPredictionLearning({ ...binding, action: 'summarize', version: current.version }, reviewDeps)
      expect(samples).toEqual([current.preview])
      expect(saved.profile).toMatchObject({ content: '一种新风格', pendingSignalCount: 0 })
      expect(saved.records).toBeUndefined()
      expect(saved.preview).toBeUndefined()

      // Failed batch preservation + clearing cancels late summary
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let started = 0
      const raceDeps = createMockDeps({
        async *onStream() {
          started++
          if (started === 1) throw new Error('synthetic failure')
          await gate
          yield { type: 'text_delta', delta: '迟到的画像' }
        },
      })
      await recordInstructionPredictionSignal({ sessionId: 'session-1', userMessage: '先梳理一下' })
      expect((await summarizeInstructionPredictionProfile({ sessionId: 'session-1' }, raceDeps)).ok).toBe(false)
      expect((await getInstructionPredictionState()).profile.pendingSignalCount).toBe(1)
      const late = summarizeInstructionPredictionProfile({ sessionId: 'session-1' }, raceDeps)
      try {
        await vi.waitFor(() => expect(started).toBe(2))
        const { version } = await reviewPredictionLearning({ ...binding, action: 'inspect' }, raceDeps)
        await reviewPredictionLearning({ ...binding, action: 'clear', part: 'all', version }, raceDeps)
      } finally { release() }
      expect(await late).toMatchObject({ ok: false, code: 'prediction_profile_cancelled' })
      expect((await getInstructionPredictionState()).profile).toMatchObject({ pendingSignalCount: 0, totalSignalCount: 0, content: '' })

      // Local-only feedback never submits to remote summary route
      const stream = vi.fn(async function* () { yield { type: 'text_delta' as const, delta: '不应运行' } })
      const localDeps = createMockDeps({ onStream: stream })
      Object.assign(configState.current.instructionPrediction as Record<string, unknown>, { overrides: { 'session:private': { localOnly: true } } })
      await recordInstructionPredictionSignal({ sessionId: 'private', userMessage: '仅供本机' })
      const localDetails = await reviewPredictionLearning({ ...binding, action: 'details' }, localDeps)
      expect(localDetails.unavailable).toContain('本机')
      expect(localDetails.preview).toBeUndefined()
      expect((await summarizeInstructionPredictionProfile({ sessionId: 'session-1' }, localDeps)).ok).toBe(false)
      expect(stream).not.toHaveBeenCalled()

      // Session ownership and learning policy checks
      const read = vi.spyOn(localDeps, 'getSessionById')
      read.mockReturnValueOnce(null)
      await expect(recordSignal({ sessionId: 'session-1', userMessage: 'missing' }, localDeps)).rejects.toThrow('找不到当前会话')
      read.mockReturnValueOnce({ id: 'session-1', title: '私有', createdAt: 1, updatedAt: 1, messageCount: 1, metadata: { sessionProfile: 'extension-agent' } })
      await expect(recordSignal({ sessionId: 'session-1', userMessage: 'private' }, localDeps)).rejects.toThrow('不允许')
      read.mockReturnValueOnce({ id: 'session-1', title: '禁用', createdAt: 1, updatedAt: 1, messageCount: 1, metadata: { workspaceContext: 'disabled', preferredWorkspacePath: 'X:/secret' } })
      await expect(reviewPredictionLearning({ sessionId: 'session-1', action: 'details', kind: 'workspace', workspacePath: 'X:/secret' }, localDeps)).rejects.toThrow('尚未绑定')
      Object.assign(configState.current.instructionPrediction as Record<string, unknown>, { policy: { learningEnabled: false } })
      expect((await recordSignal({ sessionId: 'session-1', userMessage: 'off' }, localDeps)).profile.totalSignalCount).toBe(1)
      await expect(summarizeInstructionPredictionProfile({ sessionId: 'session-1' }, localDeps)).resolves.toMatchObject({ ok: false, code: 'prediction_learning_disabled' })
    })

    it('sends valid Codex Responses wire parameters for openai-codex GPT-6.2-Sol without max_output_tokens or effort="none"', async () => {
      const { WebSocketServer } = await import('ws')
      const { createOpenAICodexHarnessModel } = await import('../providers/openai-codex/openai-codex-harness-model')

      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
      await new Promise<void>((resolve) => server.once('listening', resolve))
      const port = (server.address() as { port: number }).port
      const baseUrl = `http://127.0.0.1:${port}/backend-api/codex`
      const wireFrames: Array<Record<string, unknown>> = []

      server.on('connection', (socket) => {
        socket.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString()) as Record<string, unknown>
          wireFrames.push(parsed)
          const textOut = JSON.stringify({ candidates: ['把这套羊皮纸配色直接应用到当前工作台'] })
          const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: textOut, annotations: [] }] }
          const response = { id: 'resp_pred_1', model: 'gpt-6.2-sol', status: 'completed', output: [item], usage: { input_tokens: 20, output_tokens: 12, total_tokens: 32 } }
          for (const evt of [
            { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
            { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
            { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
            { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: textOut },
            { type: 'response.output_text.done', output_index: 0, content_index: 0, text: textOut },
            { type: 'response.content_part.done', output_index: 0, content_index: 0, part: item.content[0] },
            { type: 'response.output_item.done', output_index: 0, item },
            { type: 'response.completed', response },
          ]) socket.send(JSON.stringify(evt))
        })
      })

      const jwt = `e30.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-pred-test' } })).toString('base64url')}.sig`
      const models: ReturnType<typeof createOpenAICodexHarnessModel>[] = []
      try {
        const codexDeps: InstructionPredictionDependencies = {
          ...createMockDeps({ async *onStream() { yield { type: 'done' } } }),
          getSessionMetadata: () => ({
            sessionExecutionRouteV1: { version: 1, backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-6.2-sol', selectionId: 'api_openai-codex::gpt-6.2-sol' },
          }),
          resolveApiProviderConfig: () => ({ provider: 'openai-codex', model: 'gpt-6.2-sol', baseUrl }),
          createProviderManager: () => ({
            configureForExecutionRoute: vi.fn(),
            acquireHarnessCoreSessionModelLease: () => {
              const model = createOpenAICodexHarnessModel({
                getConfig: () => ({ provider: 'openai-codex', model: 'gpt-6.2-sol', baseUrl }),
                resolveCredentials: async () => ({
                  provider: 'openai-codex', credentialId: 'cred-1', accountId: 'acct-pred-test',
                  access: jwt, refresh: 'refresh-1', expires: Date.now() + 60_000,
                }),
                registerAbortController: () => () => {},
                connectResponsesSocket: connectLoopbackResponsesSocket,
              })
              models.push(model)
              return { model, release: () => model.close() }
            },
            destroyAll: vi.fn(),
          }),
        }

        const result = await predictNextInstructions({
          requestId: 'req-codex-sol', sessionId: 'session-1', draftText: '', trigger: 'manual',
          fallbackModel: { provider: 'openai-codex', model: 'gpt-6.2-sol', backendType: 'native_agent' },
        }, codexDeps)
        expect(result).toEqual({
          status: 'ok', requestId: 'req-codex-sol', mode: 'next_turn',
          candidates: ['把这套羊皮纸配色直接应用到当前工作台'],
          diagnostics: expect.arrayContaining(['可见会话', expect.stringContaining('缓存')]),
          modelUsed: { provider: 'openai-codex', model: 'gpt-6.2-sol' },
        })
        expect(wireFrames).toHaveLength(1)
        expect(wireFrames[0]).toMatchObject({ type: 'response.create', model: 'gpt-6.2-sol', store: false, reasoning: { effort: 'low' } })
        expect(wireFrames[0]?.reasoning).not.toHaveProperty('summary')
        expect(wireFrames[0]).not.toHaveProperty('max_output_tokens')
      } finally {
        for (const model of models) model.close()
        for (const client of server.clients) client.terminate()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  })
})

describe('prediction candidates, prompt assembly, learning store, and scope policy', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let root: string
  const snapshot = () => withPredictionStore(store => store.readPredictionProfileSnapshot())
  const pending = () => withPredictionStore(store => store.readSignalsForSummarization())

  beforeEach(async () => {
    await fs.promises.mkdir(parent, { recursive: true })
    root = await fs.promises.mkdtemp(path.join(parent, 'prediction-learning-'))
    installInstructionPredictionStorageRoot(root)
  })

  afterEach(async () => {
    await flushInstructionPredictionStore()
    installInstructionPredictionStorageRoot(null)
    if (path.dirname(root) === parent) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 })
  })

  it('normalizes completion overlaps, keeps user agreement and role dialogue, and filters assistant voice and corrupt protocol', () => {
    expect(normalizeCompletionSuffix('帮我检查一下', '帮我检查一下刚才改的单测')).toBe('刚才改的单测')
    expect(normalizeCompletionSuffix('帮我把刚才改的文件', '刚才改的文件跑一下单测')).toBe('跑一下单测')
    expect(normalizeCompletionSuffix('run npm', 'test')).toBe(' test')
    expect(normalizeCompletionSuffix('只跑定向检查', '，不要跑全量测试')).toBe('，不要跑全量测试')

    const question = '没有足够依据时，先说明哪些部分还需要确认。'.repeat(25)
    const response = JSON.stringify({
      candidates: [
        '好的，辛苦先提交一下', '好的，我来帮你做', '当然，那我们先讨论一下实现思路吧',
        '没问题，先看看', '没问题，先看看。', question, 'Assistant: I can help.',
      ],
    })
    expect(parsePredictionModelOutput(response, 'next_turn', '', 8)).toEqual([
      '好的，辛苦先提交一下', '当然，那我们先讨论一下实现思路吧', '没问题，先看看', question,
    ])
    expect(parsePredictionModelOutput('["辛苦先提交一下","好的，那我们先讨论一下实现思路吧","好的，我会帮你看看","好的，"]',
      'completion', '好的，')).toEqual(['辛苦先提交一下', '那我们先讨论一下实现思路吧'])
    expect(parsePredictionModelOutput('["please compare them","Sure, I can help you","Sure, please compare them"]',
      'completion', 'Sure,')).toEqual(['please compare them'])

    for (const body of ['', '[]', '{}', '{"candidates":"bad"}', '[123,true]', '["partial"', '{"candidates":[', 'Result: {"candidates":[]}']) {
      expect(parsePredictionModelOutput(body, 'next_turn', '')).toEqual([])
    }
    const body = '1. 我来帮你找路\n2. 我先躲起来\n3. 让向导先走\n4. Assistant: 下一步'
    expect(parsePredictionModelOutput(body, 'next_turn', '', 4, [], true)).toEqual(['我来帮你找路', '我先躲起来', '让向导先走'])
    expect(parsePredictionModelOutput('["run npm test","build"]', 'completion', 'run npm', 3, ['run npm test'])).toEqual([' build'])
    expect(parsePredictionModelOutput('["please clarify"]', 'completion', 'plea')).toEqual(['se clarify'])
    expect(parsePredictionModelOutput('["Sure, I will review the patch","当然，我来检查当前代码","好的，先讨论一下"]',
      'next_turn', '')).toEqual(['好的，先讨论一下'])

    const custom = buildPredictionPrompt({ mode: 'next_turn', count: 1, direction: 'thinking', prompts: { next_turn: '先问缺少的证据' } })
    expect(custom).toContain('先问缺少的证据')
    expect(custom).toContain(predictionPrompts.thinking)
    expect(custom).toContain('擅自确认授权')
    expect(custom).not.toContain(predictionPrompts.multiple)
    expect(custom).not.toContain(predictionPrompts.next_turn)
    expect(buildPredictionPrompt({ mode: 'completion', count: 4 })).toContain(predictionPrompts.multiple)
    expect(buildPredictionPrompt({ mode: 'profile' })).not.toContain('candidates')
  })

  it('rebuilds from retained authorized data, restores a previous profile, and handles batch eviction across restarts', async () => {
    const input = {
      userMessage: '先别提交',
      feedback: { outcome: 'accepted_edited' as const, suggestedText: '先提交', insertedText: '先提交', insertionStart: 0, candidateId: 'candidate', partial: true },
      origins: [{ source: 'prediction' as const, start: 0, end: 1 }, { source: 'typed' as const, start: 1, end: 2 }, { source: 'prediction' as const, start: 2, end: 4 }],
    }
    await withPredictionStore(async store => {
      await store.savePredictionProfileContent('原画像')
      await store.appendPredictionSignal(input)
      const before = await store.readSignalsForSummarization(true)
      expect(before.records?.[0]).toMatchObject({ ...input, inBatch: true })
      await store.explainCorrection(before.records![0]!.id!, '必须等验收', true)
      await expect(store.commitSummarizedPredictionProfile('迟到', before.watermarkSignalId)).rejects.toThrow()
      const update = await store.readSignalsForSummarization()
      expect(update.signals[0]?.feedback?.reason).toBe('必须等验收')
      expect(update.watermarkSignalId.forceLocalOnly).toBe(true)
      await store.commitSummarizedPredictionProfile('画像二', update.watermarkSignalId)
      expect((await store.readSignalsForSummarization()).signals).toHaveLength(0)
      expect(await store.readSignalsForSummarization(false, true)).toMatchObject({ currentProfile: '', watermarkSignalId: { forceLocalOnly: true, rebuild: true } })
      expect(await store.restoreProfile()).toMatchObject({ content: '原画像', localOnly: false })
      await store.clearLearningData('profile')
      await expect(store.restoreProfile()).rejects.toThrow()
      expect((await store.readSignalsForSummarization(false, true)).signals).toHaveLength(0)
      await store.clearLearningData('all')
    })

    const append = (n: number) => withPredictionStore(store => store.appendPredictionSignal({ userMessage: '问题 ' + n }))
    await Promise.all(Array.from({ length: 123 }, (_, index) => append(index + 1)))
    expect(await snapshot()).toMatchObject({ totalSignalCount: 120, pendingSignalCount: 120, discardedSignalCount: 3, summarizedSignalCount: 0 })
    const first = await pending()
    expect(first.signals.map(row => row.userMessage)).toEqual(Array.from({ length: 60 }, (_, index) => '问题 ' + (index + 4)))
    expect(first.records).toBeUndefined()
    const details = await withPredictionStore(store => store.readSignalsForSummarization(true))
    expect(details.records).toHaveLength(120)
    expect(await pending()).toEqual(first)
    await append(124)
    expect(await withPredictionStore(store => store.commitSummarizedPredictionProfile('一期', first.watermarkSignalId)))
      .toMatchObject({ pendingSignalCount: 61, discardedSignalCount: 3, summarizedSignalCount: 60 })
    installInstructionPredictionStorageRoot(null)
    installInstructionPredictionStorageRoot(root)
    const next = await pending()
    expect(next.signals[0]?.userMessage).toBe('问题 64')
    expect(next.signals.at(-1)?.userMessage).toBe('问题 123')
    await withPredictionStore(store => store.commitSummarizedPredictionProfile('二期', next.watermarkSignalId))
    expect((await pending()).signals.map(row => row.userMessage)).toEqual(['问题 124'])
    await expect(withPredictionStore(store => store.commitSummarizedPredictionProfile('迟到', first.watermarkSignalId))).rejects.toThrow()
    expect(await snapshot()).toMatchObject({ content: '二期', pendingSignalCount: 1, discardedSignalCount: 3, summarizedSignalCount: 120 })
  })

  it('isolates sessions, workspaces, legacy migrations, style-signal filters, and plugin namespaces', async () => {
    const edit = { sessionId: 'same', userMessage: '换成这个', feedback: { outcome: 'accepted_edited' as const, suggestedText: '原来' } }
    const edits = (session?: string) => withPredictionStore(store => store.readPredictionContext(3, session))
    await withPredictionStore(store => store.appendPredictionSignal(edit))
    expect((await edits('same')).recentEdits).toHaveLength(1)
    expect((await withPredictionStore(store => store.readPredictionContext(3, 'same', false, 'E:/another-project'))).recentEdits).toEqual([])
    expect((await edits('other')).recentEdits).toEqual([])
    expect((await edits()).recentEdits).toEqual([])
    const batch = await pending()
    await withPredictionStore(store => store.savePredictionProfileContent('手改'))
    await expect(withPredictionStore(store => store.commitSummarizedPredictionProfile('过期', batch.watermarkSignalId))).rejects.toThrow()
    await withPredictionStore(store => store.clearLearningData('profile'))
    expect((await edits('same')).recentEdits).toEqual([])
    expect((await pending()).signals).toEqual([])
    await withPredictionStore(store => store.savePredictionProfileContent('保留画像'))
    await fs.promises.writeFile(path.join(root, 'signals.json.corrupt-12345678'), 'backup')
    await withPredictionStore(store => store.clearLearningData('records'))
    expect(await snapshot()).toMatchObject({ content: '保留画像', totalSignalCount: 0, pendingSignalCount: 0 })
    expect(await fs.promises.readdir(root)).not.toContain('signals.json.corrupt-12345678')
    await withPredictionStore(store => store.clearLearningData('all'))

    // Legacy migration & scope isolation
    const blind = { id: 'old', userMessage: '旧记录', createdAt: 'legacy', feedback: { outcome: 'accepted_edited', suggestedText: '旧建议' } }
    await fs.promises.writeFile(path.join(root, 'signals.json'), JSON.stringify({ schemaVersion: 1, items: [blind] }))
    await fs.promises.writeFile(path.join(root, 'profile.json'), JSON.stringify({ schemaVersion: 1, content: '旧画像', pendingSignalCount: 123 }))
    expect(await snapshot()).toMatchObject({ content: '旧画像', discardedSignalCount: 122, pendingSignalCount: 1 })
    expect((await withPredictionStore(store => store.readPredictionContext(3, 'new'))).recentEdits).toEqual([])
    const work = predictionLearningScope('workspace', root)
    const session = predictionLearningScope('session', root, 'one')
    await withPredictionStore(store => store.savePredictionProfileContent('工作区'), work)
    await withPredictionStore(store => store.savePredictionProfileContent('会话'), session)
    expect((await withPredictionStore(store => store.readPredictionProfileSnapshot(), work)).content).toBe('工作区')
    expect((await withPredictionStore(store => store.readPredictionProfileSnapshot(), session)).content).toBe('会话')
    expect(() => predictionLearningScope('workspace')).toThrow()
    expect(() => predictionLearningScope('session')).toThrow()

    // Style-signal filters
    expect(shouldCaptureStyleSignal({ userMessage: '完整预测', origins: [{ source: 'prediction', start: 0, end: 4 }] })).toBe(false)
    expect(shouldCaptureStyleSignal({ userMessage: '外部片段', origins: [{ source: 'paste', start: 0, end: 4 }] })).toBe(false)
    expect(shouldCaptureStyleSignal({ userMessage: '照做', feedback: { outcome: 'accepted_exact', suggestedText: '照做' } })).toBe(false)
    expect(shouldCaptureStyleSignal({ userMessage: '[ERROR] details\n'.repeat(15) })).toBe(false)
    expect(shouldCaptureStyleSignal({ userMessage: 'const id = true;\n'.repeat(8) })).toBe(false)
    expect(shouldCaptureStyleSignal({ userMessage: JSON.stringify({ log: 'line' }) })).toBe(false)

    // Plugin namespaces
    const model = { profileScopeKey: 'hero', mode: 'next_turn' as const, draftText: '', candidates: ['保留'], wasEdited: true }
    const append = (n: number) => extensionPredictionProfile(root, 'demo', 'hero', { ...model, adoptedText: '修改 ' + n }, undefined, 'shop')
    await Promise.all(Array.from({ length: 5 }, (_, index) => append(index)))
    await extensionPredictionProfile(root, 'demo', 'hero', { ...model, adoptedText: '保留', wasEdited: false }, undefined, 'shop')
    const read = (app?: string) => extensionPredictionProfile(root, 'demo', 'hero', undefined, undefined, app)
    expect((await read('shop')).corrections.map(row => row.adoptedText)).toEqual(['修改 2', '修改 3', '修改 4'])
    const privateOnly = await extensionPredictionProfile(root, 'demo', 'hero', { ...model, adoptedText: '仅限本机' }, undefined, 'shop', true)
    expect(privateOnly.corrections.at(-1)?.adoptedText).toBe('仅限本机')
    expect((await read('shop')).corrections.map(row => row.adoptedText)).not.toContain('仅限本机')
    expect((await read()).corrections).toEqual([])
    expect((await read('play')).corrections).toEqual([])
    await Promise.all([append(5), extensionPredictionProfile(root, 'demo', 'hero', 'reset', undefined, 'shop')])
    expect((await read('shop')).corrections).toEqual([])
  })

  it('composes authorized profiles with one write target, isolates plugins, and intersects permission and budget constraints', () => {
    const settings = normalizeInstructionPredictionSettings({
      ...DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
      overrides: {
        [predictionWorkspaceKey('E:/one')]: { includePersonalStyle: true, profileScope: 'workspace', environmentMode: 'local' },
        'session:chat': { profileScope: 'session', historyEnabled: false, localOnly: true, environmentMode: 'prediction' },
        'plugin:installed': { historyEnabled: true, includePersonalStyle: true },
      },
    })
    expect(predictionSettingsForScope(settings, 'E:/one', 'chat')).toMatchObject({
      profileScope: 'session', historyEnabled: false, localOnly: true, readScopes: ['global', 'workspace', 'session'], environmentMode: 'local',
    })
    expect(predictionSettingsForScope(settings, 'E:/other/one')).toMatchObject({ readScopes: ['global'] })
    expect(predictionSettingsForScope(settings, null, null, 'new')).toMatchObject({ historyEnabled: false, includePersonalStyle: false })
    expect(predictionSettingsForScope(settings, null, null, 'new', true)).toMatchObject({ historyEnabled: true })
    expect(predictionSettingsForScope(settings, null, null, 'installed')).toMatchObject({ historyEnabled: true, includePersonalStyle: true })
    expect(predictionSettingsForScope({ ...settings, policy: { learningEnabled: false } }, 'E:/one', 'chat')).toMatchObject({ readScopes: [], learningEnabled: false })
    expect(predictionSettingsForScope({ ...settings, policy: { learningEnabled: false, profileEnabled: true } }, 'E:/one')).toMatchObject({ readScopes: ['global', 'workspace'], learningEnabled: false })

    const key = predictionWorkspaceKey('E:/repo/')
    const strict = {
      ...DEFAULT_INSTRUCTION_PREDICTION_SETTINGS,
      policy: { inputBudget: 23, localOnly: true, learningEnabled: false },
      overrides: { [key]: { guidance: 'check', inputBudget: 17 }, 'session:one': { inputBudget: 111, learningEnabled: true, localOnly: false } },
    }
    expect(predictionSettingsForScope(strict, 'e:/REPO', 'one')).toMatchObject({
      guidance: 'check', inputBudget: 17, localOnly: true, learningEnabled: false,
    })
    expect(predictionSettingsForScope(strict, 'E:/repo', 'one', 'ext').guidance).toBe('')
    expect(predictionSettingsForScope({ ...strict, enabled: false }).pluginEnabled).toBe(false)
  })
})

describe('prediction prefix snapshots', () => {
  const provider = 'api_prediction'
  const model = 'fixture'
  const sessionId = 'prefix-proof'
  const routeIdentity = { provider, model, backendType: 'native_agent', productRoute: provider, endpointFingerprint: 'ep_0123456789abcdef', modelVersion: model }
  const providerConfig = { provider, model, baseUrl: 'http://127.0.0.1:9999', keyless: true as const }
  const prefixConfig = {
    providers: { [provider]: { baseUrl: providerConfig.baseUrl } },
    instructionPrediction: { ...DEFAULT_INSTRUCTION_PREDICTION_SETTINGS, policy: { contextMode: 'full' as const } },
  }

  beforeEach(() => {
    configState.current = prefixConfig
  })

  afterEach(() => {
    clearChatDispatchProviderPayloadSignature(sessionId)
    forgetPredictionPrefixes()
  })

  const stamp = () => routeStamp(prefixConfig, provider, model)
  const inspect = () => inspectPredictionPrefix(sessionId, providerConfig, stamp(), 'answer')
  const manifest = (messages = ['question'], tools = ['read', 'search']) => buildProviderRequestManifest({
    protocol: 'openai-compatible', operation: 'chat_stream', messages, tools, system: 'rules', wireRequest: { messages, tools },
  })

  async function capture(last: HarnessModelEvent = { type: 'done' }, first = manifest()) {
    const request = createTestHarnessModelRequest({
      sessionId,
      modelId: model,
      turnId: 't',
      systemPrompt: 'rules',
      messages: [userTextMessage('question')],
      cacheHint: { key: 'stable', stablePrefixMessageCount: 0 },
    })
    const collector = preparePredictionPrefix(request, routeIdentity)
    const owner = bindDirectCredentialScope({
      release() {}, model: { async *stream() { yield { type: 'text_delta', delta: 'answer' } as const; yield last } },
    }, providerConfig)
    observeChatDispatchProviderWirePayloadSignature({ sessionId, routeIdentity, manifest: first })
    collector?.manifest(first)
    for await (const event of owner.model!.stream(request)) collector?.observe(event)
    return request
  }

  it.each(['openai-responses', 'openai-codex-responses', 'anthropic-messages', 'google-generate-content', 'google-interactions'] as const)(
    'inspects ordered declarations and wire options without claiming a provider hit · %s', async protocol => {
      const render = (tools = ['search', 'read'], extra = {}, messages = ['question']) => buildProviderRequestManifest({
        protocol, operation: 'fixture', messages, tools, system: 'rules', wireRequest: { tools, messages, ...extra },
      })
      await capture(undefined, render())
      const saved = inspect().snapshot!
      expect(saved.compare(render(['read', 'search']))).toContain('tools')
      const result = saved.compare(render(undefined, {
        reasoning: 'low', text: { format: 'json' }, parallel_tool_calls: false, private_extension_name: 'secret',
      }, ['question', 'review']))
      expect(result).toContain('reasoning')
      expect(result).toContain('parallel_tool_calls')
      expect(result).toContain('text')
      expect(result).not.toMatch(/private_extension_name|secret/u)
      expect(saved.compare(render(undefined, {}, ['question', 'review']))).toContain('命中以回执为准')
      await capture(undefined, { ...render(), declaredHostedToolCount: 1 })
      expect(inspect().snapshot).toBeUndefined()
    },
  )

  it('checks credential, route, completion, checkpoint and wire hashes, and withholds incomplete snapshots', async () => {
    const parent = await capture()
    const snapshot = inspect().snapshot!
    expect(snapshot.prefix.cacheHint).not.toBe(parent.cacheHint)
    expect(snapshot.prefix.cacheHint.key).toBe(parent.cacheHint.key)
    expect(snapshot.prefix).not.toHaveProperty('steering')
    expect(snapshot.prefix).not.toHaveProperty('sessionId')
    expect(snapshot.prefix.messages).toEqual([...parent.messages, { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }])
    expect(parent.messages).toHaveLength(1)
    expect(snapshot.compare(manifest(['question', 'predict']))).toContain('一致')
    expect(snapshot.compare(manifest(undefined, ['search', 'read']))).toContain('tools')
    for (const different of [{ model: 'different' }, { baseUrl: 'https://elsewhere.invalid' }, { apiKey: 'alternative' }]) {
      expect(inspectPredictionPrefix(sessionId, { ...providerConfig, ...different }, stamp(), 'answer').snapshot).toBeUndefined()
    }
    expect(inspectPredictionPrefix(sessionId, providerConfig, stamp(), 'answer', 'changed').snapshot).toBeUndefined()
    expect(inspectPredictionPrefix(sessionId, providerConfig, stamp(), 'new answer').snapshot).toBeUndefined()
    const next = observeChatDispatchProviderWirePayloadSignature({ sessionId, routeIdentity, manifest: manifest(['question', 'real next']) })
    expect(next.firstDiff?.messagePrefixStatus).toBe('append_only')
    expect(inspect().snapshot).toBeUndefined()
    revokeMainSessionRuntimeAuthority(sessionId, 'messages_cleared')
    expect(snapshot.current()).toBe(false)

    await capture({ type: 'done', finishReason: 'cancelled' })
    expect(inspect().snapshot).toBeUndefined()
    await capture({ type: 'done', nextAction: 'host_tools' })
    expect(inspect().snapshot).toBeUndefined()
    await capture()
    clearChatDispatchProviderPayloadSignature(sessionId)
    expect(inspect().snapshot).toBeUndefined()
  })
})

describe('prediction environment, media grants, and read-only catalog observation', () => {
  const scope = { scope: 'this-turn', revision: '1', observedAt: 4_200 }
  const input = { estimated: 92_000, trigger: 100_000, capacity: 128_000, automatic: true, source: 'fixture' }
  const draft = { requestId: 'preview', trigger: 'manual', draftText: '', sessionId: null }

  it('binds inspected media destinations, computes headroom/clock facts, and enforces media transfer grants', () => {
    const target = { provider: 'fixture', model: 'review' }
    const sign = (session = 'S', revision = '1', apiKey = 'original', baseUrl = 'http://127.0.0.1:1111') =>
      reviewBinding(session, revision, target, { loadConfig: () => ({ activeMode: 'api', providers: { fixture: { apiKey, baseUrl, defaultModel: 'review' } } } as AppConfig) })
    const signed = sign()
    expect(sign()).toBe(signed)
    for (const change of [sign('B'), sign('S', '2'), sign('S', '1', 'other'), sign('S', '1', 'original', 'http://127.0.0.1:2222')]) {
      expect(change).not.toBe(signed)
    }
    expect(signed).not.toContain('original')

    const facts = contextHeadroom(scope, input)
    expect(facts.map(item => item.value)).toEqual([36_000, 8_000])
    const next = { next: 12_000, canPause: true, covered: false }
    expect(recommendHandoff(facts, next)).toContain('8,000')
    expect(recommendHandoff(facts, { ...next, covered: true })).toBeUndefined()
    expect(recommendHandoff(facts, { ...next, canPause: false })).toBeUndefined()
    expect(recommendHandoff(contextHeadroom(scope, { ...input, automatic: false }), next)).toBeUndefined()
    expect(contextHeadroom(scope, { ...input, estimated: null })[0]).toMatchObject({ accuracy: 'unknown', value: null })
    expect(recommendHandoff(contextHeadroom(scope, { ...input, estimated: null }), next)).toBeUndefined()

    expect(previewPredictionEnvironment(draft)).toMatchObject({ facts: [], unavailable: expect.any(String) })
    expect(clockFacts(scope, {})).toEqual([])
    expect(clockFacts(scope, { simulation: '雨夜', lastInteraction: 4000, startedAt: 2000 }).map(f => f.value)).toEqual([200, 2200, '雨夜'])
    expect(() => parseInstructionPredictionRequest({ ...draft, estimate: { tokens: -1 } })).toThrow()

    const media = { id: 'photo', version: 'v1', whole: false, start: 0, end: 3 }
    for (const trigger of ['auto_after_turn', 'unknown']) expect(() => parseInstructionPredictionRequest({ ...draft, media, trigger, review: 'deep' })).toThrow()
    expect(() => parseInstructionPredictionRequest({ ...draft, review: 'deep', media: { ...media, end: 0 } })).toThrow()
    expect(() => permittedMediaTransfer('image', media)).toThrow()
    expect(() => permittedMediaTransfer('video', media, 'openai')).toThrow()
    expect(permittedMediaTransfer('video', media, 'google')).toBe('本机截取片段')
    expect(permittedMediaTransfer('audio', { ...media, whole: true }, 'google')).toBe('完整原文件')
    const approve = readOnlyIssuer()
    const predict = readOnlyIssuer()
    const grant = {}
    predict.issue(grant)
    expect(approve.current(grant)).toBe(false)
    expect(predict.current({ ...grant })).toBe(false)
    expect(predict.current(grant, AbortSignal.abort())).toBe(false)
    expect(predict.current(grant, undefined, () => false)).toBe(false)
    predict.revoke(grant)
    expect(predict.current(grant)).toBe(false)
  })

  it('uses resolved commands and Core catalog observation without executing leaf tools', async () => {
    const entry: CommandDefinition = {
      id: 'composer.context', label: '上下文', source: 'host', revision: '1',
      input: 'draft', effects: ['ui'], triggers: ['button'], defaultPlace: 'hidden',
    }
    const extra = { ...entry, id: 'p', source: 'plugin' as const, label: '检查设计' }
    const directory = commandDirectory([
      entry, extra, { ...entry, id: 'composer.predict' }, { ...entry, id: 'composer.clear' },
      { ...extra, id: 'denied', unavailable: 'disabled' }, { ...extra, id: 'duplicate' }, { ...extra, id: 'duplicate' },
      { ...extra, id: 'remote', effects: ['network'] }, { ...extra, source: 'personal', id: 'local' },
    ])
    expect(relatedCommands(directory.query(), '检查设计，整理上下文').map(item => item.id)).toEqual(['composer.context', 'p', 'local'])

    const execute = vi.fn()
    const leaf = { name: 'create_goal', description: 'test', inputSchema: { type: 'object' as const, properties: {} }, execute }
    const tools = [leaf, ...createHbsHarnessProgrammaticTools([leaf], false)]
    let i = 0
    const core = createHarnessCore({
      tools,
      model: {
        async *stream(request) {
          const query = ['@commands', '@context', '@time'][i++]
          if (query) {
            yield { type: 'tool_call', call: { id: query, name: 'access_tool_catalog', arguments: { query }, argumentsJson: JSON.stringify({ query }) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            const body = JSON.stringify(request.messages)
            expect(body).toContain('composer.compact')
            expect(body).toContain('create_goal')
            expect(body).toContain('Harness Core')
            expect(body).toContain('本机时钟')
            yield { type: 'done' }
          }
        },
      },
    })
    for await (const event of core.runTurn({ sessionId: 'test', message: [{ type: 'text', text: 'check' }], inputCapacityTokens: 128000 })) {
      if (event.type === 'turn_failed') throw new Error(JSON.stringify(event))
    }
    expect(i).toBe(4)
    expect(execute).not.toHaveBeenCalled()
  })
})
