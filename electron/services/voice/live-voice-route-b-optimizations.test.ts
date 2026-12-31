// SPDX-License-Identifier: MPL-2.0
import { mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import { ABOUT_YOU_SETTINGS_POLICY } from '@shared/settings/settingsOperations'
import { createDefaultRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { createModelCacheHint, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import {
  ARTIFACT_ROOT,
  createAutoHandshakeWebSocketHarness,
  createOpenAiLiveConfig,
  installLiveVoiceCleanup,
  isolatedStorage,
} from './test-support/live-voice-harness'
import {
  DEFERRED_SKILL_CATALOG_CONTENT,
  defaultSkillCatalog,
  deferSkillCatalog,
} from '../assets/skill-discovery'
import {
  assembleRuntimeSystemPromptParts,
  shouldDeclareSkillsListDirectly,
} from '../harness/prompts/agent-runtime-prompt'
import { buildToolActionSurfaceSummary } from '../harness/contracts/tool-action-surface-contract'
import { buildGenUiPolicyGuidance } from '../gen-ui/gen-ui-state-store'
import {
  LIVE_SPEECH_GAP_TOLERANCE_MS,
  LIVE_SUSTAINED_SPEECH_PREWARM_MS,
  LivePerceptionCoordinator,
  livePerception,
} from './live-perception-coordinator'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import {
  createHostLiveVoiceSessionAgentBridge,
  resolveLiveDelegationThinkingTier,
} from './live-session-context-bridge'
import { OpenAIResponsesProvider } from '../providers/openai-responses/provider'
import { createResponsesHarnessModelRequest } from '../providers/openai-responses/harness-request'
import { resolveReadOnlyVoiceChatSpeedTier } from '../chat/providers/main-chat-speed-tier'
import { createTestProviderConfig } from '../providers/test-support'
import { closeDatabase, getDb, getSessionMetadata, initDatabase } from '../persistence/database/app-database'
import { createMainOwnedSession } from '../persistence/main-owned-session-service'
import { ChatTurnControlStore } from '../persistence/database/chat-turn-control-store'
import { installChatTurnControlService } from '../harness/sessions/chat-turn-control-service'
import { rememberSessionExecutionRoute } from '../chat/dispatch/chat-dispatch-support'
import { normalizeQueuedChatSendRequest } from '../chat/dispatch/chat-user-turn-admission'
import { publishWorkbenchAttention } from '../notifications/workbench-notification-events'
import { saveModalitySettings } from '../config/config-store'

const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='

function createSmallSkillInventory(empty = false): AssetInventoryResult {
  return {
    roots: { profileRoot: '/profile', workspaceRoot: null },
    assets: empty
      ? []
      : [{
          kind: 'skill',
          scope: 'system',
          manifestPath: '/skills/demo/SKILL.md',
          asset: {
            kind: 'skill',
            id: 'skill:demo',
            schemaVersion: 1,
            version: '1.0.0',
            source: 'official',
            scope: 'global',
            name: 'Demo Skill',
            description: 'Small test skill.',
            entry: 'SKILL.md',
            enabled: true,
            exposureMode: 'global',
            metadata: { body: 'Demo instructions' },
          },
        }],
    errors: [],
  }
}

describe('Route B optimizations: lightweight live scene, sustained prewarm, and smart effort lowering', () => {
  installLiveVoiceCleanup()

  describe('B3-1 Groundcrawl lightweight scene assembly', () => {
    it('defers non-empty small skill catalogs when forceDeferred is true while preserving empty catalogs', () => {
      const nonEmpty = createSmallSkillInventory(false)
      const inlineCatalog = defaultSkillCatalog(nonEmpty, false, false)
      expect(inlineCatalog.skillCount).toBe(1)
      expect(inlineCatalog.content).toContain('Available skills')
      expect(inlineCatalog.content).toContain('skill:demo')

      const deferredCatalog = defaultSkillCatalog(nonEmpty, false, true)
      expect(deferredCatalog).toEqual({ content: DEFERRED_SKILL_CATALOG_CONTENT, skillCount: 1 })
      expect(deferSkillCatalog(inlineCatalog)).toEqual({ content: DEFERRED_SKILL_CATALOG_CONTENT, skillCount: 1 })

      const empty = createSmallSkillInventory(true)
      expect(defaultSkillCatalog(empty, false, true)).toEqual({ content: '', skillCount: 0 })
      expect(deferSkillCatalog({ content: '', skillCount: 0 })).toEqual({ content: '', skillCount: 0 })
    })

    it('declares skills_list directly and omits ABOUT_YOU, Goal, and GenUI boilerplate under liveLeanDisclosure', () => {
      const deferredSkills = defaultSkillCatalog(createSmallSkillInventory(false), false, true)
      const inlineSkills = defaultSkillCatalog(createSmallSkillInventory(false), false, false)
      const baseAssembly = {
        promptParts: { persona: 'Base persona', skills: deferredSkills, browserStatus: '' },
        runtimeContextPolicy: createDefaultRuntimeContextPolicy(),
        route: { backendType: 'native_agent' as const, apiProvider: 'openai', model: 'gpt-6.1-terra' },
      }

      expect(shouldDeclareSkillsListDirectly(baseAssembly)).toBe(true)
      expect(shouldDeclareSkillsListDirectly({
        ...baseAssembly,
        promptParts: { ...baseAssembly.promptParts, skills: inlineSkills },
      })).toBe(false)

      const leanParts = assembleRuntimeSystemPromptParts({ ...baseAssembly, liveLeanDisclosure: true }, {})
      const fullParts = assembleRuntimeSystemPromptParts({ ...baseAssembly, liveLeanDisclosure: false }, {})
      expect(leanParts['narration-guidance'] ?? '').not.toContain(ABOUT_YOU_SETTINGS_POLICY)
      expect(fullParts['narration-guidance'] ?? '').toContain(ABOUT_YOU_SETTINGS_POLICY)

      const compiledSurface = {
        allowedTools: ['observe', 'act', 'access_tool_catalog', 'create_goal'],
        visibleToolNames: ['observe', 'act', 'access_tool_catalog', 'create_goal'],
        executableToolNames: ['observe', 'act', 'access_tool_catalog', 'create_goal'],
        toolsSourceEnabled: true,
      }
      const leanSurface = buildToolActionSurfaceSummary({
        compiledSurface,
        nativeToolNames: ['observe', 'act', 'access_tool_catalog'],
        programmaticToolNames: ['create_goal'],
        liveLean: true,
      })
      const normalSurface = buildToolActionSurfaceSummary({
        compiledSurface,
        nativeToolNames: ['observe', 'act', 'access_tool_catalog'],
        programmaticToolNames: ['create_goal'],
        liveLean: false,
      })
      expect(leanSurface.text).not.toContain('收到 /goal')
      expect(normalSurface.text).toContain('收到 /goal')

      expect(buildGenUiPolicyGuidance({
        generativeUiPolicy: 'auto',
        hasProjectWorkspace: true,
        publishUiAdmitted: false,
      })).toBeUndefined()
      expect(buildGenUiPolicyGuidance({
        generativeUiPolicy: 'auto',
        hasProjectWorkspace: true,
        publishUiAdmitted: true,
      })).toContain('publish_ui')
    })
  })

  describe('B3-2 Sustained 500ms speech prewarm and OpenAI WS generate:false', () => {
    it('fires Stage-1 socket preconnect immediately and Stage-2 prewarm only after >= 500ms sustained speech', async () => {
      vi.useFakeTimers()
      const live = new LivePerceptionCoordinator()
      const stage1 = vi.fn()
      const stage2 = vi.fn()
      try {
        const started = await live.start(
          { actorKind: 'chat', actorLabel: 'chat', sessionId: 'prewarm-s1', rootSessionId: 'prewarm-s1' },
          false,
          async callId => ({ ok: true, callId }),
          async () => true,
        )
        const callId = started.callId!
        live.warmOnMicrophone(callId, stage1)
        live.warmOnSustainedSpeech(callId, stage2, LIVE_SUSTAINED_SPEECH_PREWARM_MS)

        // Stage 1 fires immediately on first speech level; brief burst + silence gap resets Stage 2.
        live.levels({ callId, muted: false, speakerMuted: true, micLevel: 0.12, outputLevel: 0, elapsedSeconds: 1 })
        expect(stage1).toHaveBeenCalledOnce()
        expect(stage2).not.toHaveBeenCalled()

        vi.advanceTimersByTime(200)
        live.levels({ callId, muted: false, speakerMuted: true, micLevel: 0.01, outputLevel: 0, elapsedSeconds: 1 })
        vi.advanceTimersByTime(LIVE_SPEECH_GAP_TOLERANCE_MS + 10)
        live.levels({ callId, muted: false, speakerMuted: true, micLevel: 0.01, outputLevel: 0, elapsedSeconds: 2 })
        vi.advanceTimersByTime(400)
        expect(stage2).not.toHaveBeenCalled()

        // Muting mid-utterance cancels sustained speech prewarm.
        live.levels({ callId, muted: false, speakerMuted: true, micLevel: 0.14, outputLevel: 0, elapsedSeconds: 2 })
        vi.advanceTimersByTime(250)
        live.levels({ callId, muted: true, speakerMuted: true, micLevel: 0.14, outputLevel: 0, elapsedSeconds: 2 })
        vi.advanceTimersByTime(400)
        expect(stage2).not.toHaveBeenCalled()

        // Unmute and sustain speech across a brief < 250ms inter-syllable dip -> fires once at 500ms.
        live.levels({ callId, muted: false, speakerMuted: true, micLevel: 0.15, outputLevel: 0, elapsedSeconds: 3 })
        vi.advanceTimersByTime(160)
        live.levels({ callId, muted: false, speakerMuted: true, micLevel: 0.16, outputLevel: 0, elapsedSeconds: 3 })
        vi.advanceTimersByTime(40)
        live.levels({ callId, muted: false, speakerMuted: true, micLevel: 0.01, outputLevel: 0, elapsedSeconds: 3 })
        vi.advanceTimersByTime(150)
        live.levels({ callId, muted: false, speakerMuted: true, micLevel: 0.18, outputLevel: 0, elapsedSeconds: 3 })
        expect(stage2).not.toHaveBeenCalled()
        vi.advanceTimersByTime(150)
        expect(stage2).toHaveBeenCalledOnce()

        // Sparse isolated noises separated by >= gap tolerance without intermediate low ticks never trigger Stage 2.
        live.end(callId)
        const sparse = await live.start(
          { actorKind: 'chat', actorLabel: 'chat', sessionId: 'prewarm-sparse', rootSessionId: 'prewarm-sparse' },
          false,
          async id => ({ ok: true, callId: id }),
          async () => true,
        )
        const stage2Sparse = vi.fn()
        live.warmOnSustainedSpeech(sparse.callId!, stage2Sparse, LIVE_SUSTAINED_SPEECH_PREWARM_MS)
        live.levels({ callId: sparse.callId!, muted: false, speakerMuted: true, micLevel: 0.15, outputLevel: 0, elapsedSeconds: 1 })
        vi.advanceTimersByTime(LIVE_SPEECH_GAP_TOLERANCE_MS + 100)
        live.levels({ callId: sparse.callId!, muted: false, speakerMuted: true, micLevel: 0.16, outputLevel: 0, elapsedSeconds: 1 })
        vi.advanceTimersByTime(250)
        expect(stage2Sparse).not.toHaveBeenCalled()
        live.end(sparse.callId!)

        // Further sustained speech in the same call never re-fires Stage 2.
        const repeat = await live.start(
          { actorKind: 'chat', actorLabel: 'chat', sessionId: 'prewarm-repeat', rootSessionId: 'prewarm-repeat' },
          false,
          async id => ({ ok: true, callId: id }),
          async () => true,
        )
        const stage2Repeat = vi.fn()
        live.warmOnSustainedSpeech(repeat.callId!, stage2Repeat, LIVE_SUSTAINED_SPEECH_PREWARM_MS)
        live.levels({ callId: repeat.callId!, muted: false, speakerMuted: true, micLevel: 0.2, outputLevel: 0, elapsedSeconds: 1 })
        vi.advanceTimersByTime(200)
        live.levels({ callId: repeat.callId!, muted: false, speakerMuted: true, micLevel: 0.2, outputLevel: 0, elapsedSeconds: 1 })
        vi.advanceTimersByTime(200)
        live.levels({ callId: repeat.callId!, muted: false, speakerMuted: true, micLevel: 0.2, outputLevel: 0, elapsedSeconds: 1 })
        vi.advanceTimersByTime(100)
        expect(stage2Repeat).toHaveBeenCalledOnce()
        vi.advanceTimersByTime(1000)
        live.levels({ callId: repeat.callId!, muted: false, speakerMuted: true, micLevel: 0.2, outputLevel: 0, elapsedSeconds: 2 })
        expect(stage2Repeat).toHaveBeenCalledOnce()

        // Ending a call before 500ms cancels any pending timer cleanly.
        live.end(repeat.callId!)
        const second = await live.start(
          { actorKind: 'chat', actorLabel: 'chat', sessionId: 'prewarm-s2', rootSessionId: 'prewarm-s2' },
          false,
          async id => ({ ok: true, callId: id }),
          async () => true,
        )
        const stage2Second = vi.fn()
        live.warmOnSustainedSpeech(second.callId!, stage2Second, LIVE_SUSTAINED_SPEECH_PREWARM_MS)
        live.levels({ callId: second.callId!, muted: false, speakerMuted: true, micLevel: 0.16, outputLevel: 0, elapsedSeconds: 1 })
        vi.advanceTimersByTime(300)
        live.end(second.callId!)
        vi.advanceTimersByTime(400)
        expect(stage2Second).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('runs OpenAIResponsesProvider.prewarmSessionTransport (generate:false) and links Turn 1 via previous_response_id', async () => {
      const sentFrames: Array<Record<string, unknown>> = []
      const config = createTestProviderConfig({
        provider: 'openai',
        model: 'gpt-6.1-terra',
        apiKey: 'synthetic-key',
        baseUrl: 'https://api.openai.com/v1',
      })
      const provider = new OpenAIResponsesProvider(config, {
        connectWebSocket: (_url, _headers, observer) => {
          queueMicrotask(() => observer.opened())
          return {
            readyState: 1,
            close() {},
            send(raw) {
              const payload = JSON.parse(String(raw)) as Record<string, unknown>
              sentFrames.push(payload)
              const isPrewarm = payload.generate === false
              const responseId = isPrewarm ? 'resp_prewarm_1' : 'resp_turn_1'
              queueMicrotask(() => {
                observer.message(JSON.stringify({ type: 'response.created', response: { id: responseId } }))
                if (!isPrewarm) {
                  const item = {
                    type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
                    content: [{ type: 'output_text', text: 'Done', annotations: [] }],
                  }
                  observer.message(JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } }))
                  observer.message(JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Done' }))
                  observer.message(JSON.stringify({ type: 'response.output_item.done', output_index: 0, item }))
                }
                observer.message(JSON.stringify({
                  type: 'response.completed',
                  response: {
                    id: responseId,
                    status: 'completed',
                    output: [],
                    usage: { input_tokens: 120, output_tokens: isPrewarm ? 0 : 4, total_tokens: isPrewarm ? 120 : 124 },
                  },
                }))
              })
            },
          }
        },
      })
      try {
        const tools = [{
          name: 'act',
          description: 'Perform desktop action',
          inputSchema: { type: 'object', properties: { point: { type: 'array', items: { type: 'number' } } } },
        }]
        const baseRequest: HarnessModelRequest = {
          sessionId: 'ws-prewarm-session',
          turnId: 'prewarm-turn',
          modelId: 'gpt-6.1-terra',
          systemPrompt: 'Compact live system prompt',
          messages: [],
          context: [],
          tools,
          cacheHint: createModelCacheHint({
            cacheIdentity: 'ws-prewarm-session',
            systemPrompt: 'Compact live system prompt',
            messages: [],
            tools,
          }),
          reasoning: { enabled: true, effort: 'low' },
          signal: new AbortController().signal,
        }
        const prewarmWire = createResponsesHarnessModelRequest(config, baseRequest, undefined, { allowEmptyHistory: true })
        const { stream: _stream, background: _background, ...requestConfig } = prewarmWire

        await provider.prewarmSessionTransport('ws-prewarm-session', requestConfig)
        expect(sentFrames).toHaveLength(1)
        expect(sentFrames[0]).toMatchObject({
          type: 'response.create',
          generate: false,
          model: 'gpt-6.1-terra',
          input: [{
            role: 'developer',
            content: expect.arrayContaining([
              expect.objectContaining({ type: 'input_text', text: 'Compact live system prompt' }),
            ]),
          }],
        })

        const turn1Request: HarnessModelRequest = {
          ...baseRequest,
          turnId: 'turn-1',
          messages: [{ role: 'user', content: [{ type: 'text', text: '点击确定' }] }],
        }
        const deltas: string[] = []
        for await (const event of provider.harnessModel.stream(turn1Request)) {
          if (event.type === 'text_delta') deltas.push(event.delta)
        }
        expect(deltas.join('')).toBe('Done')
        expect(sentFrames).toHaveLength(2)
        expect(sentFrames[1]).toMatchObject({
          type: 'response.create',
          previous_response_id: 'resp_prewarm_1',
          model: 'gpt-6.1-terra',
        })
        expect(sentFrames[1]!.generate).toBeUndefined()
        expect(Array.isArray(sentFrames[1]!.input)).toBe(true)
        const turn1Delta = sentFrames[1]!.input as Array<{ role?: string }>
        expect(turn1Delta).toHaveLength(1)
        expect(turn1Delta[0]!.role).toBe('user')
      } finally {
        provider.destroy()
      }
    })

    it('matches formal Turn-1 service_tier in prewarm via resolveReadOnlyVoiceChatSpeedTier', () => {
      const config = createTestProviderConfig({
        provider: 'openai',
        apiKey: 'sk-test',
        model: 'gpt-6.1-terra',
        baseUrl: 'https://api.openai.com/v1',
      })
      const sessionMetadata = {
        lastChatSpeedSelection: { route: 'responses', model: 'gpt-6.1-terra', tier: 'standard' },
      }
      const speedTier = resolveReadOnlyVoiceChatSpeedTier({
        model: 'gpt-6.1-terra',
        config,
        metadata: sessionMetadata,
      })
      expect(speedTier).toBe('standard')

      const prewarmWire = createResponsesHarnessModelRequest(config, {
        sessionId: 'ws-prewarm-speed-tier',
        turnId: 'prewarm-turn',
        modelId: 'gpt-6.1-terra',
        systemPrompt: 'Compact live system prompt',
        messages: [],
        context: [],
        tools: [],
        cacheHint: createModelCacheHint({
          cacheIdentity: 'ws-prewarm-speed-tier',
          systemPrompt: 'Compact live system prompt',
          messages: [],
          tools: [],
        }),
        speedTier,
        reasoning: { enabled: true, effort: 'low' },
        signal: new AbortController().signal,
      }, undefined, { allowEmptyHistory: true })
      expect(prewarmWire.service_tier).toBe('default')

      // Model mismatch returns undefined rather than inheriting a stale tier; secretaryBackground forces standard.
      expect(resolveReadOnlyVoiceChatSpeedTier({
        model: 'gpt-6.1-terra',
        config,
        metadata: { lastChatSpeedSelection: { route: 'responses', model: 'gpt-5.4', tier: 'fast' } },
      })).toBeUndefined()
      expect(resolveReadOnlyVoiceChatSpeedTier({
        model: 'gpt-6.1-terra',
        config,
        metadata: {
          secretaryBackground: true,
          lastChatSpeedSelection: { route: 'responses', model: 'gpt-6.1-terra', tier: 'fast' },
        },
      })).toBe('standard')
    })
  })

  describe('B3-3 Smart effort lowering, cache preservation, strict opt-out, and auto-rebound', () => {
    it('exposes effortHint on delegate_to_session_agent and forwards it from Realtime and Live 1.2 RTC', async () => {
      const live = new LivePerceptionCoordinator()
      const manager = new LiveVoiceSessionManager(live)
      const ws = createAutoHandshakeWebSocketHarness()
      const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'r1' })
      try {
        const rt = await manager.startSession(
          { sessionId: 'oa-rt-effort', screenReplies: true },
          {
            configSnapshot: createOpenAiLiveConfig(),
            connectWebSocket: ws.connectWebSocket,
            readSessionMetadata: () => ({}),
            persistTurn: async () => true,
            sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
          },
        )
        expect(rt.ok).toBe(true)
        const socket = ws.sockets[0]!
        const sessionConfig = socket.sent[0] as { session: { tools: Array<{ name: string; parameters?: { properties?: Record<string, unknown> } }> } }
        const delegateTool = sessionConfig.session.tools.find(tool => tool.name === 'delegate_to_session_agent')
        expect(delegateTool?.parameters?.properties?.effortHint).toMatchObject({
          type: 'string',
          enum: ['low', 'default'],
        })

        socket.serverSendJson({
          type: 'response.function_call_arguments.done',
          call_id: 'call-effort-1',
          name: 'delegate_to_session_agent',
          arguments: JSON.stringify({ request: '点一下保存', effortHint: 'low' }),
        })
        await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledOnce())
        expect(delegateTask.mock.calls[0]![0]).toMatchObject({
          request: '点一下保存',
          effortHint: 'low',
        })
        await manager.stopSession(rt.callId!)

        // OpenAI Live 1.2 RTC client delegation forwarding
        delegateTask.mockClear()
        const rtc = await manager.startSession(
          { sessionId: 'oa-rtc-effort', screenReplies: true },
          {
            configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }),
            fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\nm=audio 9' } }),
            readSessionMetadata: () => ({}),
            persistTurn: async () => true,
            sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
          },
        )
        expect(rtc.ok).toBe(true)
        await manager.handleMedia({ callId: rtc.callId!, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
        await manager.handleMedia({ callId: rtc.callId!, type: 'rtc', event: { type: 'session.started' } })
        await manager.handleMedia({
          callId: rtc.callId!,
          type: 'rtc',
          event: {
            type: 'session.delegation.created',
            delegation: {
              id: 'del-low',
              target: 'client',
              arguments: JSON.stringify({ request: '点开设置', effortHint: 'low' }),
            },
          },
        })
        await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledOnce())
        expect(delegateTask.mock.calls[0]![0]).toMatchObject({
          request: '点开设置',
          effortHint: 'low',
        })
        expect(delegateTask.mock.calls[0]![0].framelessDelegation).toBeUndefined()

        // OpenAI Live 1.2 frameless client delegation (no arguments payload) forwards framelessDelegation: true.
        delegateTask.mockClear()
        await manager.handleMedia({
          callId: rtc.callId!,
          type: 'rtc',
          event: { type: 'session.input_transcript.delta', delta: '把靶子都点掉' },
        })
        await manager.handleMedia({
          callId: rtc.callId!,
          type: 'rtc',
          event: {
            type: 'session.delegation.created',
            delegation: {
              id: 'del-frameless',
              type: 'delegation',
              target: 'client',
            },
          },
        })
        await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledOnce())
        expect(delegateTask.mock.calls[0]![0]).toMatchObject({
          request: '把靶子都点掉',
          framelessDelegation: true,
        })
        expect(delegateTask.mock.calls[0]![0].effortHint).toBeUndefined()
      } finally {
        await manager.shutdownAll()
      }
    })

    it('enforces Tier-1 lossless switching, Tier-2/3 Turn-1-only cache protection, low floor, and strict opt-out', () => {
      const appConfig = {
        activeMode: 'api' as const,
        providers: {
          openai: { apiKey: 'k' },
          anthropic: { apiKey: 'k' },
          google: { apiKey: 'k' },
          volcengine: { apiKey: 'k' },
          tencent_hunyuan: { apiKey: 'k' },
        },
      }

      // Tier 1 lossless (OpenAI GPT-6+ and Anthropic Claude 5+): lowers on Turn 1 AND Turn N.
      for (const route of [
        { apiProvider: 'openai', model: 'gpt-6.1-terra' },
        { apiProvider: 'anthropic', model: 'claude-opus-5-5' },
      ]) {
        expect(resolveLiveDelegationThinkingTier({
          sessionId: 's', userTier: 'high', ...route, hasFrame: true, effortHint: 'low',
          interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
        })).toBe('low')
        expect(resolveLiveDelegationThinkingTier({
          sessionId: 's', userTier: 'mid', ...route, hasFrame: true, effortHint: 'low',
          interactionReasoningMode: 'inherit', hasPriorMessages: true, appConfig,
        })).toBe('low')
      }

      // Guards & strict opt-out strictly preserve userTier.
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'high', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, effortHint: 'default', interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('high')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'high', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: false, effortHint: 'low', interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('high')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'high', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, deliverToChat: true, effortHint: 'low', interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('high')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'high', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, effortHint: 'low', interactionReasoningMode: 'strict', hasPriorMessages: false, appConfig,
      })).toBe('high')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'high', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, effortHint: 'low', interactionReasoningMode: 'inherit', reboundActive: true, hasPriorMessages: false, appConfig,
      })).toBe('high')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'off', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, effortHint: 'low', interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('off')

      // Hard floor 'low': never raises above userTier, never drops to off, models without 'low' keep supported floor.
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'low', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, effortHint: 'low', interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('low')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'high', apiProvider: 'tencent_hunyuan', model: 'hy4',
        hasFrame: true, effortHint: 'low', interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('high')

      // Tier 2/3 cache preservation: lowers on fresh Turn 1, preserves established tier once history exists.
      for (const route of [
        { apiProvider: 'google', model: 'gemini-3.5-pro' },
        { apiProvider: 'volcengine', model: 'doubao-seed-2-0-pro' },
        { apiProvider: 'anthropic', model: 'claude-sonnet-4-6' },
      ]) {
        expect(resolveLiveDelegationThinkingTier({
          sessionId: 's', userTier: 'high', ...route, hasFrame: true, effortHint: 'low',
          interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
        })).toBe('low')
        expect(resolveLiveDelegationThinkingTier({
          sessionId: 's', userTier: 'high', ...route, hasFrame: true, effortHint: 'low',
          interactionReasoningMode: 'inherit', hasPriorMessages: true,
          metadata: { lastExecutionThinkingTier: 'high' }, appConfig,
        })).toBe('high')
      }

      // Legacy adaptive_high keeps static high->mid on Claude 4.6 even with prior messages.
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'high', apiProvider: 'anthropic', model: 'claude-sonnet-4-6',
        hasFrame: true, interactionReasoningMode: 'adaptive_high', hasPriorMessages: true, appConfig,
      })).toBe('mid')

      // Frameless GPT-Live 1.2 client delegations lower mid/high -> low when screen frame is active,
      // while honoring every guard (no frame, deliverToChat, strict mode, rebound, explicit effortHint: 'default').
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'mid', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, framelessDelegation: true, interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('low')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'high', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, framelessDelegation: true, interactionReasoningMode: 'inherit', hasPriorMessages: true, appConfig,
      })).toBe('low')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'mid', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: false, framelessDelegation: true, interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('mid')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'mid', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, deliverToChat: true, framelessDelegation: true, interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('mid')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'mid', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, framelessDelegation: true, interactionReasoningMode: 'strict', hasPriorMessages: false, appConfig,
      })).toBe('mid')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'mid', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, framelessDelegation: true, interactionReasoningMode: 'inherit', reboundActive: true, hasPriorMessages: false, appConfig,
      })).toBe('mid')
      expect(resolveLiveDelegationThinkingTier({
        sessionId: 's', userTier: 'mid', apiProvider: 'openai', model: 'gpt-6.1-terra',
        hasFrame: true, effortHint: 'default', framelessDelegation: true, interactionReasoningMode: 'inherit', hasPriorMessages: false, appConfig,
      })).toBe('mid')
    })

    it('rebounds to the user tier after a lowered delegation fails or receives mid-flight voice steering', async () => {
      mkdirSync(ARTIFACT_ROOT, { recursive: true })
      const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, 'route-b-rebound-'))
      isolatedStorage.baseDir = runDirectory
      let callId: string | undefined
      let detachUpdates: (() => void) | undefined
      let turnControl: ReturnType<typeof installChatTurnControlService> | undefined
      try {
        initDatabase()
        saveModalitySettings({ voice: { live: { interactionReasoningMode: 'inherit' } } })
        const session = createMainOwnedSession({ title: '自动回弹会话', provisional: false })
        const sessionId = session.id
        rememberSessionExecutionRoute({
          sessionId,
          backendType: 'native_agent',
          apiProvider: 'openai',
          model: 'gpt-6.1-terra',
          thinkingTier: 'high',
        })

        let sessionBusy = false
        const dispatched: Array<{ thinkingTier: string; requestId?: string }> = []
        turnControl = installChatTurnControlService({
          store: new ChatTurnControlStore(getDb),
          isBusy: () => sessionBusy,
          assertSession: () => {},
          normalizeSend: normalizeQueuedChatSendRequest,
          normalizeDraft: value => value as never,
          hasMessage: () => false,
          dispatch: send => {
            rememberSessionExecutionRoute({
              ...send,
              preservePreferredThinkingTier: Boolean(send.userTurn?.messageId?.startsWith('voice-user-')),
            })
            dispatched.push({ thinkingTier: send.thinkingTier ?? 'off', requestId: send.requestId })
            return {
              admission: Promise.resolve({ ok: true as const }),
              completion: Promise.resolve({ ok: true as const }),
            }
          },
          prepareSteering: async () => ({ id: 'steer-1', message: [{ type: 'text', text: 'steer' }] }),
          changed: () => {},
          inputAccepted: () => {},
          onError: () => {},
        })

        const started = await livePerception.start(
          { sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
          false,
          async id => ({ ok: true, callId: id }),
          async () => true,
        )
        callId = started.callId!
        livePerception.authorizeSource(callId, { sourceKind: 'window', windowId: 'hwnd:0x99', title: 'Target' })
        livePerception.tap({
          callId,
          frame: {
            sourceKind: 'window',
            capturedAt: Date.now(),
            width: 1,
            height: 1,
            data: PIXEL_PNG,
            mimeType: 'image/png',
            windowId: 'hwnd:0x99',
          },
        })

        const bridge = createHostLiveVoiceSessionAgentBridge()
        detachUpdates = bridge.subscribeSessionUpdates?.(sessionId, () => {}, callId)
        const routeHint = { apiProvider: 'openai', model: 'gpt-6.1-terra', thinkingTier: 'high' as const }

        // 1) Initial simple task lowers high -> low without overwriting preferredThinkingTier in session metadata.
        const first = await bridge.delegateTask({
          callId, sessionId, request: '点一下按钮', effortHint: 'low', routeHint,
        })
        expect(first.ok).toBe(true)
        await vi.waitFor(() => expect(dispatched).toHaveLength(1))
        expect(dispatched[0]!.thinkingTier).toBe('low')
        expect(getSessionMetadata(sessionId)).toMatchObject({
          preferredThinkingTier: 'high',
          lastExecutionThinkingTier: 'low',
        })

        // 2) Failure triggers automatic rebound on the next delegation even with effortHint='low'.
        publishWorkbenchAttention({ kind: 'failed', sessionId, id: first.requestId!, window: {} as BrowserWindow })
        const second = await bridge.delegateTask({
          callId, sessionId, request: '再试一次', effortHint: 'low', routeHint,
        })
        expect(second.ok).toBe(true)
        await vi.waitFor(() => expect(dispatched).toHaveLength(2))
        expect(dispatched[1]!.thinkingTier).toBe('high')

        // 3) After rebound is consumed, subsequent delegation lowers again.
        const third = await bridge.delegateTask({
          callId, sessionId, request: '点击下一页', effortHint: 'low', routeHint,
        })
        expect(third.ok).toBe(true)
        await vi.waitFor(() => expect(dispatched).toHaveLength(3))
        expect(dispatched[2]!.thinkingTier).toBe('low')

        // 4) Mid-flight voice steering while the lowered task is busy triggers rebound immediately and on next turn.
        sessionBusy = true
        const steered = await bridge.delegateTask({
          callId, sessionId, request: '不对点左边那个', delivery: 'steer', effortHint: 'low', routeHint,
        })
        expect(steered.ok).toBe(true)
        expect(steered.delivery).toBe('steered')
        const steeredQueued = turnControl.read(sessionId).queue.find(item => item.id === steered.requestId)
        expect(steeredQueued?.send.thinkingTier).toBe('high')
        turnControl.act({
          type: 'cancel',
          sessionId,
          itemId: steered.requestId!,
          expectedRevision: turnControl.read(sessionId).revision,
        })
        sessionBusy = false
        const afterSteer = await bridge.delegateTask({
          callId, sessionId, request: '继续下一步', effortHint: 'low', routeHint,
        })
        expect(afterSteer.ok).toBe(true)
        await vi.waitFor(() => expect(dispatched.at(-1)?.requestId).toBe(afterSteer.requestId))
        expect(dispatched.at(-1)!.thinkingTier).toBe('high')
      } finally {
        detachUpdates?.()
        if (callId) livePerception.end(callId)
        turnControl?.shutdown()
        closeDatabase()
        isolatedStorage.baseDir = ''
        await rm(runDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
      }
    })
  })
})
