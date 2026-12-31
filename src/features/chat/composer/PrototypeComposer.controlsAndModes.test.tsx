// SPDX-License-Identifier: MPL-2.0
import {
  defaultComposerModels,
  deferred,
  digest,
  useComposerHarness,
} from './test-support/composer-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ChatTurnControlRequest, ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import { parseAuxiliarySettings, type AuxiliarySettings } from '@shared/providers/auxiliaryRouting'
import type { HbsCustomPermissionProfileId } from '@shared/permissions/permissionProfiles'
import { useWorkbenchStore } from '@/store'
import { insertComposerReference } from './composerInsertion'
import { cycleModelSpeedTier, presentModelSpeedBadge, resolveModelSpeedCapability } from '../models/modelSpeedTier'
import { buildWelcomeModelCatalog } from '@/hooks/workbenchBridgeModelCatalog'
import geminiColorIcon from '@/assets/icons/providers/gemini-color.svg'
import vertexaiColorIcon from '@/assets/icons/providers/vertexai-color.svg'

describe('PrototypeComposer — model selector, modes, permissions, and channel bar', () => {
  const h = useComposerHarness()

  describe('model selection, reasoning effort, presets, and Orchestrator mode', () => {
    it('keeps the draft and disables sending until the user chooses a model', async () => {
      const availableModels = useWorkbenchStore.getState().availableModels
      h.publicModels.items = []
      useWorkbenchStore.setState({ availableModels: [], selectedModel: '' })
      h.locale.translateKeys = true
      await h.render()
      await h.edit('First message')

      const send = () => h.container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!
      const modelControl = () => h.container.querySelector<HTMLButtonElement>('[data-composer-chip="model"]')!
      expect(send().disabled).toBe(true)
      expect(send().getAttribute('aria-description')).toBe('连接模型')
      expect(send().dataset.hbsTooltip).toBe('连接模型')
      expect(send().dataset.hbsTooltipShortcut).toBeUndefined()
      expect(send().style.background).toBe('var(--disabled)')
      expect(modelControl().hasAttribute('data-model-selection-needed')).toBe(true)
      expect(h.input().disabled).toBe(false)

      await act(async () => {
        h.publicModels.items = [defaultComposerModels[0]]
        useWorkbenchStore.setState({ availableModels })
      })
      expect(send().disabled).toBe(true)
      expect(send().getAttribute('aria-description')).toBe('选择模型')
      expect(send().dataset.hbsTooltip).toBe('选择模型')
      expect(send().dataset.hbsTooltipShortcut).toBeUndefined()
      expect(modelControl().hasAttribute('data-model-selection-needed')).toBe(true)
      await h.click('发送')
      await h.key('Enter')
      await h.key('Enter', { ctrlKey: true })
      expect(h.input().value).toBe('First message')
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(h.mocks.sendRich).not.toHaveBeenCalled()

      h.mocks.select.mockImplementationOnce(async ({ modelId }) => {
        useWorkbenchStore.setState({ selectedModel: modelId })
        return { ok: true }
      })
      await h.click('模型与推理设置')
      const modelChoices = () => [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="模型选择器"] button')]
      await act(async () => modelChoices().find((button) => button.textContent?.includes('选择模型'))!.click())
      await act(async () => modelChoices().find((button) => button.textContent?.includes('Model A'))!.click())
      expect(h.mocks.select).toHaveBeenCalledExactlyOnceWith({ modelId: 'native::model-a' })
      expect(send().disabled).toBe(false)
      expect(modelControl().hasAttribute('data-model-selection-needed')).toBe(false)
      expect(send().dataset.hbsTooltip).toBe('发送')
      expect(send().dataset.hbsTooltipShortcut).toBe('Ctrl+Enter')
      expect(h.input().value).toBe('First message')
      expect(h.mocks.send).not.toHaveBeenCalled()
      await h.click('发送')
      expect(h.mocks.send).toHaveBeenCalledExactlyOnceWith({ target: { kind: 'session', sessionId: h.sessionId }, text: 'First message' })
    })

    it('switches the current session preset while retaining its model, reasoning and unrelated metadata', async () => {
      const profiles = normalizeAgentProfiles([{ id: 'preset-a', name: 'Preset A', defaultForChat: true }, { id: 'preset-b', name: 'Preset B', model: 'model-b', backendType: 'native_agent' }])
      let metadata: Record<string, unknown> = { untouched: 'keep', agentConfig: { id: 'preset-a', name: 'Preset A', model: 'model-a', backendType: 'native_agent' } }
      const persist = vi.fn(async ({ patch }) => { metadata = { ...metadata, ...patch.set }; return { sessionId: h.sessionId, metadata, updatedAt: 2 } })
      Object.assign(window.workbench, { loadAgentProfiles: vi.fn(async () => profiles), getSessionMetadata: vi.fn(async () => metadata), patchSessionState: persist })
      useWorkbenchStore.setState({ thinkingTier: 'high', sessions: [{ id: h.sessionId, title: 'Existing', createdAt: 1, updatedAt: 1, messageCount: 0, status: 'active', backendType: 'native_agent', model: 'model-a', metadata }] })
      await h.render()
      await h.click('模型与推理设置')
      const menu = document.querySelector('[data-screen-label="模型选择器"]')!
      const presetButton = [...menu.querySelectorAll('button')].find((item) => item.textContent?.startsWith('会话预设'))!
      expect(presetButton.textContent).toContain('Preset A')
      await act(async () => presetButton.click())
      await act(async () => [...menu.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === 'Preset B')!.click())
      expect(persist.mock.calls[0][0].patch.set).toEqual({
        preferredModelId: 'native::model-a', preferredBackendType: 'native_agent', preferredApiProvider: 'channel-a', preferredThinkingTier: 'high',
        agentConfig: expect.objectContaining({ id: 'preset-b', name: 'Preset B', model: 'model-a' }),
      })
      expect(metadata).toMatchObject({ preferredModelId: 'native::model-a', preferredThinkingTier: 'high', untouched: 'keep' })
      expect(useWorkbenchStore.getState()).toMatchObject({ selectedModel: 'native::model-a', thinkingTier: 'high' })
      expect(h.mocks.select).not.toHaveBeenCalled()
      expect(menu.querySelector('a')?.getAttribute('href')).toBe('#/agent?section=persona&preset=preset-b')
      expect(menu.textContent).toContain('编辑共享预设会影响引用它的会话。')
    })

    it('keeps a saved preset when reopening the menu produces a delayed older metadata read', async () => {
      const profiles = normalizeAgentProfiles([{ id: 'a', name: 'Preset A', defaultForChat: true }, { id: 'b', name: 'Preset B' }])
      const previous = { agentConfig: { id: 'a', name: 'Preset A' } }
      const lateRead = deferred<typeof previous>()
      const saved = deferred<{ sessionId: string; updatedAt: number; metadata: typeof previous }>()
      Object.assign(window.workbench, {
        loadAgentProfiles: vi.fn(async () => profiles),
        getSessionMetadata: vi.fn().mockResolvedValueOnce(previous).mockResolvedValueOnce(previous).mockReturnValueOnce(lateRead.promise),
        patchSessionState: vi.fn(() => saved.promise),
      })
      await h.render()
      await h.click('模型与推理设置')
      const rootPreset = () => [...document.querySelectorAll('button')].find((button) => button.textContent?.startsWith('会话预设'))!
      await act(async () => rootPreset().click())
      await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === 'Preset B')!.click())
      await h.click('模型与推理设置')
      await h.click('模型与推理设置')
      await act(async () => saved.resolve({ sessionId: h.sessionId, updatedAt: 1, metadata: { agentConfig: { id: 'b', name: 'Preset B' } } }))
      await act(async () => lateRead.resolve(previous))
      expect(rootPreset().textContent).toContain('Preset B')
    })

    it('opens four session routes directly below the model, edits voice slots and unwinds one level per Escape', async () => {
      const voice = {
        speechToText: { execution: 'auto' }, textToSpeech: { execution: 'auto' }, live: { execution: 'auto' },
        channels: {
          google: { channelId: 'google', configured: true, hasEnabledApiKey: true, supportsLiveVoice: true, supportsSpeechToText: true },
          openai: { channelId: 'openai', protocol: 'openai_compatible_relay', supportsSpeechToText: true },
        },
      }
      let metadata: Record<string, unknown> = { liveVoiceExecution: 'auto', speechToTextExecution: 'auto' }
      const save = vi.fn(async ({ patch }: { patch: { set: Record<string, unknown> } }) => {
        if (patch.set.speechToTextRoute === 'off') throw new Error('保存失败')
        metadata = { ...metadata, ...patch.set }
        return { sessionId: h.sessionId, metadata }
      })
      const discover = vi.fn().mockResolvedValue({ channels: [{
        channelId: 'google', displayName: 'Gemini', governed: true,
        models: [{ id: 'gemini-4-live', label: 'Gemini 4 Live', capabilities: ['live'] }],
      }] })
      Object.assign(window.workbench, {
        loadAgentProfiles: async () => [], getSessionMetadata: async () => metadata, patchSessionState: save,
        getModalitySettings: vi.fn().mockResolvedValue({ voice }), setModalitySettings: vi.fn(), discoverModalityCatalog: discover,
      })
      await h.render()
      await h.click('模型与推理设置')
      const menu = document.querySelector('[data-screen-label="模型选择器"]')!
      const rows = [...menu.querySelectorAll('button')]
      const row = rows.find(button => button.textContent?.startsWith('能力路由'))!
      expect(row.textContent).toBe('能力路由')
      expect(menu.textContent).not.toContain('语音模型')
      expect(rows[rows.indexOf(row) - 1].textContent).toMatch(/^模型/)
      expect(discover).not.toHaveBeenCalled()
      await act(async () => row.click())
      await act(async () => { await vi.dynamicImportSettled() })
      expect([...document.querySelectorAll<HTMLElement>('[data-route]')].map(item => item.dataset.route)).toEqual(['voice', 'image', 'video', 'auxiliary'])
      expect(discover).not.toHaveBeenCalled()
      await act(async () => document.querySelector<HTMLButtonElement>('[data-route="voice"]')!.click())
      const [stt, live, tts] = document.querySelectorAll<HTMLButtonElement>('.hbs-route-picker')
      const picker = () => document.querySelector<HTMLElement>('[data-modality-model-picker]')!
      const option = (name: string) => [...picker().querySelectorAll<HTMLButtonElement>('[role="option"]')].find(item => item.textContent?.startsWith(name))!
      expect(live.textContent).toBe('自动跟随会话渠道')
      await act(async () => live.click())
      expect(picker().textContent).not.toContain('OpenAI')
      expect(picker().textContent).not.toContain('沿用默认')
      expect(option('自动跟随会话渠道').getAttribute('aria-selected')).toBe('true')
      await act(async () => picker().querySelector<HTMLButtonElement>('[data-vendor-id="google"]')!.click())
      await act(async () => option('Gemini 4 Live').click())
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ sessionId: h.sessionId,
        patch: { set: { liveVoiceRoute: { channelId: 'google', model: 'gemini-4-live' } } } }))
      expect(live.textContent).toContain('Gemini · Gemini 4 Live')
      await act(async () => stt.click())
      expect(picker().textContent).toContain('OpenAI')
      await act(async () => option('已关闭').click())
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { set: { speechToTextRoute: 'off' } } }))
      expect(document.querySelector('.hbs-capability-settings [role="alert"]')?.textContent).toContain('保存失败')
      expect(stt.textContent).toBe('自动跟随会话渠道')
      expect(live.textContent).toContain('Gemini 4 Live')
      await act(async () => live.click())
      await act(async () => option('自动跟随会话渠道').click())
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { set: { liveVoiceRoute: 'auto' } } }))
      expect(document.querySelector('.hbs-capability-settings [role="alert"]')).toBeNull()
      expect(row.textContent).toContain('1 项自定义')
      await act(async () => live.click())
      await act(async () => option('恢复默认').click())
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { set: { liveVoiceRoute: null } } }))
      expect(live.textContent).toBe('自动跟随会话渠道')
      expect(row.textContent).toBe('能力路由')
      await act(async () => tts.click())
      expect(picker().textContent).not.toContain('Gemini 4 Live')
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(picker()).toBeNull()
      expect(document.activeElement).toBe(tts)
      await act(async () => { live.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(document.activeElement?.getAttribute('data-route')).toBe('voice')
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(document.activeElement).toBe(row)
      expect(window.workbench.setModalitySettings).not.toHaveBeenCalled()
      expect(h.mocks.select).not.toHaveBeenCalled()
    })

    it('shows automatic models in the compact route list and per voice slot, without saving a selection', async () => {
      const preview = vi.fn(async () => ({
        live: { channelId: 'openai', model: 'gpt-realtime-2.1' }, stt: { channelId: 'google-vertex', model: 'gemini-transcribe-1' },
        tts: { channelId: 'openai', model: 'gpt-realtime-2.1-mini' }, image: { channelId: 'openai', model: 'gpt-image-2' },
      }))
      const settings = parseAuxiliarySettings({ groups: [], tasks: {} })
      Object.assign(window.workbench, {
        loadAgentProfiles: async () => [], getSessionMetadata: async () => ({ generationDefaults: { image: 'auto', video: 'auto' } }),
        getModalitySettings: async () => ({ imageGeneration: { execution: 'auto' }, voice: {
          speechToText: { execution: 'auto' }, textToSpeech: { execution: 'auto' }, live: { execution: 'auto' }, channels: {},
        } }),
        previewAutomaticModalityModels: preview, patchSessionState: vi.fn(),
        getAuxiliaryRouting: async () => ({ settings, models: [] }), setAuxiliaryRouting: vi.fn(),
      })
      await h.render()
      await h.click('模型与推理设置')
      expect(preview).not.toHaveBeenCalled()
      const menu = document.querySelector('[data-screen-label="模型选择器"]')!
      const row = [...menu.querySelectorAll('button')].find(button => button.textContent?.startsWith('能力路由'))!
      await act(async () => row.click())
      await act(async () => { await vi.dynamicImportSettled() })
      expect(preview).toHaveBeenCalledWith(h.sessionId, 'channel-a')
      expect(document.querySelector<HTMLElement>('.hbs-route-dock')?.style.width).toBe('260px')
      const route = (key: string) => document.querySelector<HTMLButtonElement>('[data-route="' + key + '"]')!
      expect(route('voice').textContent).toContain('自动（gpt-realtime-2.1）')
      expect(route('voice').dataset.hbsTooltip).toContain('自动（gemini-transcribe-1）')
      expect(route('voice').dataset.hbsTooltip).toContain('自动（gpt-realtime-2.1-mini）')
      expect(route('image').textContent).toContain('自动（gpt-image-2）')
      expect(route('video').textContent).toContain('自动（暂无可用模型）')
      expect(route('auxiliary').querySelector('.hbs-route-label')?.textContent).toBe('输入与预测')
      expect(route('auxiliary').textContent).toContain('自动（model-a）')
      await act(async () => route('voice').click())
      const triggers = [...document.querySelectorAll<HTMLButtonElement>('.hbs-route-picker')]
      expect(triggers.map(b => b.textContent)).toEqual(['自动跟随会话渠道 · Google Vertex AI', '自动跟随会话渠道 · OpenAI', '自动跟随会话渠道 · OpenAI'])
      expect(triggers[0].dataset.hbsTooltip).toBe('自动（gemini-transcribe-1）')
      expect(triggers[2].dataset.hbsTooltip).toBe('自动（gpt-realtime-2.1-mini）')
      const help = [...document.querySelectorAll<HTMLButtonElement>('.hbs-route-help')]
      expect(help.map(button => button.getAttribute('aria-label'))).toEqual(['关于识别模型', '关于通话模型', '关于朗读模型'])
      for (const [index, text] of ['麦克风', '转写模型', '朗读按钮'].entries()) {
        const button = help[index]!
        const tooltip = button.dataset.hbsTooltip
        expect(tooltip).toContain(text)
        expect(button.getAttribute('aria-description')).toBe(tooltip)
        await act(async () => button.click())
        expect(document.querySelectorAll('.hbs-route-description')).toHaveLength(1)
        expect(document.querySelector('.hbs-route-description')?.textContent).toBe(tooltip)
      }
      await act(async () => help[2]!.click())
      expect(document.querySelector('.hbs-route-description')).toBeNull()
      expect(document.querySelector('.hbs-route-fields')?.textContent).not.toContain('沿用默认')
      expect(row.textContent).toBe('能力路由')
      expect(window.workbench.patchSessionState).not.toHaveBeenCalled()
      expect(window.workbench.setAuxiliaryRouting).not.toHaveBeenCalled()
    })

    it('discards a previous preview and distinguishes unavailable routes from a failed lookup', async () => {
      const late = deferred<{ image: { channelId: string; model: string } }>()
      const preview = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValueOnce({ image: { channelId: 'openai', model: 'new-image' }, video: null })
        .mockResolvedValueOnce({ unavailable: { live: { reason: 'not_enabled', preset: 'gemini-live-1' }, video: { reason: 'unsupported' } } })
      Object.assign(window.workbench, {
        getModalitySettings: async () => ({ imageGeneration: { execution: 'auto' } }),
        loadAgentProfiles: async () => [], getSessionMetadata: async () => null,
        previewAutomaticModalityModels: preview, patchSessionState: vi.fn(),
      })
      await h.render()
      await h.click('模型与推理设置')
      const toggle = () => act(async () => document.querySelector<HTMLButtonElement>('.hbs-modelmenu-1[aria-expanded]')!.click())
      await toggle()
      await act(async () => { await vi.dynamicImportSettled() })
      await toggle()
      await toggle()
      await act(async () => late.resolve({ image: { channelId: 'openai', model: 'old-image' } }))
      expect(document.querySelector('[data-route="image"]')?.textContent).toContain('自动（new-image）')
      expect(document.querySelector('[data-route="video"]')?.textContent).toContain('自动（暂无法预览）')
      expect(document.querySelector('[data-route="voice"]')?.textContent).toContain('自动（暂无可用模型）')
      await toggle()
      await toggle()
      expect(document.querySelector('[data-route="voice"]')?.textContent).toContain('自动（模型未启用）')
      expect(document.querySelector('[data-route="voice"]')?.getAttribute('data-hbs-tooltip')).toContain('gemini-live-1 · 未启用')
      expect(document.querySelector('[data-route="video"]')?.textContent).toContain('当前渠道暂不支持此用途')
    })

    it.each([
      ['google', 'gemini-live-1', 'Gemini Live'],
      ['openai', 'gpt-live-1.2', '同一个通话模型'],
      ['deepseek', '', '手动选择其他渠道'],
    ])('explains the effective %s call without promising a Realtime switch', async (channelId, model, description) => {
      Object.assign(window.workbench, {
        getModalitySettings: async () => ({ imageGeneration: { execution: 'auto' }, voice: {
          speechToText: { execution: 'auto' }, textToSpeech: { execution: 'auto' }, live: { execution: 'auto' }, channels: {},
        } }),
        loadAgentProfiles: async () => [], getSessionMetadata: async () => null,
        previewAutomaticModalityModels: async () => model ? { live: { channelId, model } } : { unavailable: { live: { reason: 'unsupported' } } },
        patchSessionState: vi.fn(),
      })
      await h.render()
      await h.click('模型与推理设置')
      await act(async () => document.querySelector<HTMLButtonElement>('.hbs-modelmenu-1[aria-expanded]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      await act(async () => document.querySelector<HTMLButtonElement>('[data-route="voice"]')!.click())
      const text = document.querySelector('[aria-label="关于通话模型"]')?.getAttribute('aria-description')
      expect(text).toContain(description)
      expect(text).not.toContain('OpenAI Realtime')
      expect(window.workbench.patchSessionState).not.toHaveBeenCalled()
    })

    it('preserves a saved voice model when its catalog cannot load', async () => {
      const save = vi.fn()
      Object.assign(window.workbench, {
        getModalitySettings: vi.fn().mockResolvedValue({ voice: {
          speechToText: { execution: 'auto' }, textToSpeech: { execution: 'auto' }, channels: {},
          live: { execution: 'openai', channelId: 'openai', openaiModel: 'saved-live-model' },
        } }),
        patchSessionState: save, discoverModalityCatalog: vi.fn().mockRejectedValue(new Error('目录不可用')),
        loadAgentProfiles: async () => [], getSessionMetadata: async () => null,
      })
      await h.render()
      await h.click('模型与推理设置')
      const menu = document.querySelector('[data-screen-label="模型选择器"]')!
      const row = [...menu.querySelectorAll('button')].find(button => button.textContent?.startsWith('能力路由'))!
      await act(async () => row.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const voice = document.querySelector<HTMLButtonElement>('[data-route="voice"]')!
      expect(voice.textContent).toContain('saved-live-model')
      await act(async () => voice.click())
      const live = document.querySelector<HTMLButtonElement>('button[aria-label="通话模型"]')!
      expect(live.textContent).toContain('OpenAI · saved-live-model')
      expect(document.querySelector('.hbs-capability-settings [role="alert"]')?.textContent).toBe('目录不可用')
      expect(save).not.toHaveBeenCalled()
    })

    it('creates a provisional chat only when a route is changed, keeps the editor open and isolates the next chat', async () => {
      useWorkbenchStore.setState({ currentSessionId: null })
      let metadata: Record<string, unknown> = {}
      const prepare = vi.fn(async () => {
        useWorkbenchStore.setState({ currentSessionId: h.sessionId })
        return h.sessionId
      })
      const patchSessionState = vi.fn(async ({ sessionId, patch }: { sessionId: string; patch: { set: Record<string, unknown> } }) => {
        metadata = { ...metadata, ...patch.set }
        return { sessionId, metadata }
      })
      Object.assign(window.workbench, {
        loadAgentProfiles: async () => [], getSessionMetadata: async (id: string) => id === h.sessionId ? metadata : {},
        getModalitySettings: async () => ({ imageGeneration: { execution: 'auto' }, channels: { openai: { supportsImageGeneration: true } } }),
        patchSessionState,
      })
      await h.render({ ensureProvisionalSession: prepare })
      const click = (name: string) => act(async () => [...document.querySelectorAll('.hbs-composer-menu button')]
        .find(b => b.textContent?.startsWith(name))!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await h.click('模型与推理设置')
      await click('能力路由')
      await act(async () => { await vi.dynamicImportSettled() })
      await click('生图')
      expect(prepare).not.toHaveBeenCalled()
      await click('已关闭')
      expect(prepare).toHaveBeenCalledOnce()
      expect(patchSessionState).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: h.sessionId, patch: { set: { imageGenerationRoute: 'off' } },
      }))
      expect(document.querySelector('.hbs-capability-settings')).not.toBeNull()
      await click('完成')
      expect(document.querySelector('[data-route="image"]')?.textContent).toContain('已关闭')
      await act(async () => useWorkbenchStore.setState({ currentSessionId: 'another-chat' }))
      expect(document.querySelector('.hbs-capability-settings')).toBeNull()
      await h.click('模型与推理设置')
      expect(document.querySelector('[data-screen-label="模型选择器"] .hbs-modelmenu-1[aria-expanded]')?.textContent).toBe('能力路由')
      expect(h.mocks.select).not.toHaveBeenCalled()
    })

    it('uses the single-page layout in a narrow column, counts only visible overrides and restores creation defaults', async () => {
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(390)
      let metadata: Record<string, unknown> = {
        generationDefaults: { image: { channelId: 'openai', model: 'gpt-image-2' }, video: 'auto' },
        model3dGenerationRoute: 'off', generativeUiPolicy: 'off', liveVoiceExecution: 'auto',
      }
      let settings = parseAuxiliarySettings({ groups: [], tasks: {} })
      const models = [{ name: 'Small', channel: 'Test', provider: 'test', modelId: 'small', supportedTiers: [], local: true }]
      Object.assign(window.workbench, {
        loadAgentProfiles: async () => [], getSessionMetadata: async () => metadata,
        getModalitySettings: async () => ({ imageGeneration: { execution: 'auto' }, channels: { openai: { supportsImageGeneration: true } } }),
        patchSessionState: async ({ patch }: { patch: { set: Record<string, unknown> } }) => {
          metadata = { ...metadata, ...patch.set }
          return { metadata, sessionId: h.sessionId }
        },
        getAuxiliaryRouting: async () => ({ settings, models }),
        setAuxiliaryRouting: async (next: AuxiliarySettings) => {
          settings = next
          return { settings, models }
        },
      })
      await h.render()
      await h.click('模型与推理设置')
      const menu = document.querySelector('[data-screen-label="模型选择器"]')!
      const select = (selector: string) => act(async () => menu.querySelector<HTMLButtonElement>(selector)!.click())
      const press = (name: string) => act(async () => [...menu.querySelectorAll('button')].find(b => b.textContent?.startsWith(name))!.click())
      expect(menu.textContent).not.toContain('沿用默认')
      await press('能力路由')
      await act(async () => { await vi.dynamicImportSettled() })
      expect(document.querySelector('.hbs-route-dock')).toBeNull()
      expect(menu.querySelector('[data-route="image"]')?.textContent).toContain('gpt-image-2')
      await select('[data-route="image"]')
      expect(menu.textContent).not.toContain('沿用默认')
      expect(menu.textContent).not.toContain('恢复默认')
      await press('已关闭')
      expect(metadata.imageGenerationRoute).toBe('off')
      await press('恢复默认')
      expect(metadata.imageGenerationRoute).toBeNull()
      await press('完成')
      await select('[data-route="video"]')
      expect(menu.querySelector('.hbs-route-option[aria-pressed="true"]')?.textContent).toBe('自动')
      expect(menu.textContent).not.toContain('沿用默认')
      await press('已关闭')
      expect(metadata.videoGenerationRoute).toBe('off')
      await press('完成')
      await select('[data-route="auxiliary"]')
      expect(menu.querySelector('.hbs-capability-settings > header strong')?.textContent).toBe('输入与预测')
      const help = menu.querySelector<HTMLButtonElement>('button[aria-label="关于输入预测"]')!
      expect(menu.querySelectorAll('.hbs-route-help')).toHaveLength(1)
      const hint = help.dataset.hbsTooltip
      expect(hint).toContain('跟随会话模型')
      expect(hint).toContain('其他服务商或模型')
      expect(hint).toContain('本地模型')
      expect(help.getAttribute('aria-description')).toBe(hint)
      await act(async () => help.click())
      expect(menu.querySelector('.hbs-route-description')?.textContent).toBe(hint)
      await act(async () => { help.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(help.getAttribute('aria-expanded')).toBe('false')
      expect(menu.querySelector('.hbs-route-description')).toBeNull()
      expect(menu.querySelectorAll('.hbs-route-fields select')).toHaveLength(2)
      for (const field of menu.querySelectorAll('select')) await act(async () => {
        field.value = JSON.stringify(['test', 'small'])
        field.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(settings.scopes?.['session:' + h.sessionId]).toMatchObject({
        compaction: { target: { modelId: 'small' } }, prediction: { target: { modelId: 'small' } },
      })
      expect(settings.tasks.compaction.target).toBeUndefined()
      await press('完成')
      await select('button[aria-label="返回"]')
      expect(menu.textContent).toContain('2 项自定义')
      expect(metadata.model3dGenerationRoute).toBe('off')
    })

    it.each([128_000, 272_000])('places context settings inside the real model selector for a %s default window', async defaultTokens => {
      useWorkbenchStore.setState(state => ({ availableModels: state.availableModels.map(model => ({ ...model,
        endpointFingerprint: 'ep_0123456789abcdef', contextWindow: Math.floor(defaultTokens * .95),
        contextWindowOptions: { defaultTokens, defaultEffectiveTokens: Math.floor(defaultTokens * .95), maximumTokens: 872_000 },
      })) }))
      await h.render()
      await h.click('模型与推理设置')
      const menu = document.querySelector('[data-screen-label="模型选择器"]')!
      const context = [...menu.querySelectorAll('button')].find(button => button.textContent?.startsWith('上下文'))
      if (defaultTokens < 256_000) { expect(context).toBeUndefined(); return }
      expect(context?.textContent).toBe('上下文272K')
      await act(async () => context!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      expect(document.querySelector('[aria-label="上下文设置"]')).not.toBeNull()
      expect(menu.textContent).toContain('窗口上限此渠道的当前模型272K')
      expect(menu.textContent).toContain('最大872K')
      expect(menu.querySelector('header [aria-label="刷新模型信息"]')).not.toBeNull()
      expect(document.activeElement).toBe(menu.querySelector('button[aria-label="返回"]'))
      const custom = [...menu.querySelectorAll('button')].find(button => button.textContent === '自定义')!
      await act(async () => custom.click())
      const escape = () => act(async () => {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await escape()
      expect(menu.querySelector('input')).toBeNull()
      expect(document.activeElement).toBe(menu.querySelector('[aria-pressed="true"]'))
      await escape()
      expect(menu.querySelector('[aria-label="上下文设置"]')).toBeNull()
      expect(document.activeElement?.textContent).toBe('上下文272K')
    })

    it.each([
      { draftScope: 'main' as const, window: true }, { draftScope: 'side' as const, window: false },
    ])('keeps session cache below the model window when present, including the $draftScope composer', async ({ draftScope, window: hasWindow }) => {
      h.locale.translateKeys = true
      const scope = draftScope === 'side' ? 'side-session' : h.sessionId
      const read = vi.fn(async () => ({ ok: true, value: { revision: 'A', protocol: 'openai-responses', choices: ['30m', '12h'], override: null, channelDefault: '30m' } }))
      const catalog = vi.fn(), save = vi.fn()
      Object.assign(window.workbench, { readSessionPromptCache: read, readProviderModelCatalog: catalog, updateConfig: save })
      useWorkbenchStore.setState(state => ({ availableModels: state.availableModels.map(model => ({ ...model,
        endpointFingerprint: 'ep_0123456789abcdef', contextWindowOptions: { defaultTokens: hasWindow ? 1_050_000 : 128_000 },
      })) }))
      await h.render({ draftScope, sessionId: scope })
      await h.click('模型与推理设置')
      const menu = document.querySelector('[data-screen-label="模型选择器"]')!
      const context = [...menu.querySelectorAll('button')].find(button => button.textContent?.startsWith('上下文'))!
      await act(async () => context.click())
      await act(async () => { await vi.dynamicImportSettled() })
      expect(menu.querySelector('[aria-label="本会话缓存"]')).not.toBeNull()
      expect(Boolean(menu.querySelector('.hbs-model-context + .hbs-session-cache'))).toBe(hasWindow)
      expect(read).toHaveBeenCalledWith({ sessionId: scope, provider: 'channel-a', model: 'model-a' })
      await h.click('当前协议与缓存费率', menu)
      expect(menu.querySelector('[role="tooltip"]')).not.toBeNull()
      await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      expect(menu.querySelector('[role="tooltip"]')).toBeNull()
      expect(menu.querySelector('[aria-label="本会话缓存"]')).not.toBeNull()
      expect(save).not.toHaveBeenCalled()
      expect(catalog).not.toHaveBeenCalled()
    })

    it('requires an explicit effort choice for an always-on model, preserving the draft and off intent', async () => {
      h.locale.value = 'en-US'
      const patchSessionState = vi.fn(async (request: { sessionId: string; patch: { set?: Record<string, string> } }) => ({
        sessionId: request.sessionId, updatedAt: 2, metadata: request.patch.set ?? null,
      }))
      vi.stubGlobal('workbench', { ...window.workbench, patchSessionState })
      useWorkbenchStore.setState((state) => ({
        thinkingTier: 'off',
        availableModels: state.availableModels.map((model) => ({
          ...model, provider: 'Anthropic', providerId: 'anthropic', modelId: 'claude-opus-5-5',
          endpointFingerprint: fingerprintProviderEndpoint('https://api.anthropic.com'),
        })),
      }))
      await h.render()
      await h.edit('Keep this draft until I choose an effort.')
      await h.click('Send')
      expect(h.mocks.send).not.toHaveBeenCalled()
      expect(h.mocks.sendRich).not.toHaveBeenCalled()
      expect(h.input().value).toBe('Keep this draft until I choose an effort.')
      expect(useWorkbenchStore.getState().thinkingTier).toBe('off')
      expect(patchSessionState).not.toHaveBeenCalled()
      expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toContain('cannot turn thinking off')
      await h.click('Model and reasoning settings')
      const selector = () => document.querySelector<HTMLElement>('[data-screen-label="模型选择器"]')!
      await act(async () => [...selector().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Reasoning effort'))!.click())
      const off = [...selector().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Thinking is always on for this model')!
      expect(off.disabled).toBe(true)
      expect(off.getAttribute('aria-description')).toContain('does not reduce thinking costs')
      expect(off.dataset.hbsTooltip).toBe(off.getAttribute('aria-description'))
      expect(off.hasAttribute('title')).toBe(false)
      const low = [...selector().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Low')!
      await act(async () => low.click())
      expect(useWorkbenchStore.getState().thinkingTier).toBe('low')
      expect(patchSessionState).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: h.sessionId,
        patch: expect.objectContaining({ set: expect.objectContaining({ preferredThinkingTier: 'low' }) }),
      }))
      await h.click('Send')
      expect(h.mocks.send).toHaveBeenCalledOnce()
    })

    it.each([
      { model: 'claude-sonnet-5-5', endpoint: 'https://api.anthropic.com', label: 'Turn off up-front thinking' },
      { model: 'claude-opus-5-5', endpoint: 'https://gateway.example/v1', label: 'Off' },
    ])('explains the off choice for $model at $endpoint without changing the selected tier', async ({ model, endpoint, label }) => {
      h.locale.value = 'en-US'
      useWorkbenchStore.setState((state) => ({
        thinkingTier: 'off',
        availableModels: state.availableModels.map((item) => ({
          ...item, provider: 'Anthropic', providerId: 'anthropic', modelId: model, endpointFingerprint: fingerprintProviderEndpoint(endpoint),
        })),
      }))
      await h.render()
      await h.click('Model and reasoning settings')
      const selector = document.querySelector<HTMLElement>('[data-screen-label="模型选择器"]')!
      await act(async () => [...selector.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Reasoning effort'))!.click())
      const off = [...selector.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === label)!
      expect(off.disabled).toBe(false)
      expect(off.getAttribute('aria-selected')).toBe('true')
      expect(useWorkbenchStore.getState().thinkingTier).toBe('off')
    })

    it('shows only Standard and Fast with the Astra billing multiplier', () => {
      for (const route of ['subscription', 'responses', 'chat_completions'] as const) {
        const capability = resolveModelSpeedCapability('gpt-6.3-astra', route)
        expect(capability.tiers).toEqual(['standard', 'fast'])
        expect(presentModelSpeedBadge('fast', capability).multiplier).toBe('2x')
        expect(cycleModelSpeedTier('fast', capability)).toBe('standard')
      }
    })

    it('queues a one-turn persistent choice only on official Astra Responses', async () => {
      const snapshot: ChatTurnControlSnapshot = { version: 1, sessionId: h.sessionId, revision: 0, queue: [], pausedReason: null, active: true, defaultMode: 'steer' }
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true as const, snapshot }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      const option = { ...useWorkbenchStore.getState().availableModels[0]!, modelId: 'gpt-6.3-astra' }
      useWorkbenchStore.setState({ availableModels: [{ ...option, serviceTierRoute: 'subscription' }] })
      await h.render({ generating: true })
      const items = () => [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="模型选择器"] button')]
      const openReasoning = async () => {
        await h.click('模型与推理设置')
        await act(async () => items().find((item) => item.textContent?.startsWith('推理强度'))!.click())
      }
      await openReasoning()
      expect(items().some((item) => item.textContent === '持久')).toBe(false)
      await h.click('模型与推理设置')
      await act(async () => useWorkbenchStore.setState({ availableModels: [{ ...option, serviceTierRoute: 'responses' }] }))
      expect([...h.container.querySelectorAll('button')].some((button) => button.textContent === 'Astra')).toBe(false)
      const persistent = () => items().find((item) => item.textContent === '持久')!
      await openReasoning()
      await act(async () => persistent().click())
      await openReasoning()
      expect(items().filter((item) => item.getAttribute('aria-selected') === 'true')).toEqual([persistent()])
      await act(async () => items().find((item) => item.textContent === '高')!.click())
      await openReasoning()
      expect(persistent().getAttribute('aria-selected')).toBe('false')
      await act(async () => persistent().click())
      await h.edit('long task')
      await h.key('Enter')
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ type: 'enqueue', mode: 'queue', send: expect.objectContaining({ astra: { persistent: 'start' } }) }))
      await openReasoning()
      expect(persistent().getAttribute('aria-selected')).toBe('false')
      expect(items().find((item) => item.textContent === '高')?.getAttribute('aria-selected')).toBe('true')
    })

    it.each(['row', 'bar'] as const)(
      'shows Orchestrator in the model list regardless of provider, swaps the lightning icon for a gear button, supports per-session override, and exits cleanly (%s layout)',
      async (channelLayout) => {
        window.localStorage.setItem('hbs-model-selector.v1', JSON.stringify({ appearance: { channelLayout, channelBarSide: 'top' } }))
        h.publicModels.items = [
          { id: 'native::model-a', name: 'gpt-6.1-sol', description: 'gpt-6.1-sol', source: { id: 'openai', name: 'OpenAI API', kind: 'api' } },
          { id: 'native::model-b', name: 'claude-opus-4-6', description: 'claude-opus-4-6', source: { id: 'anthropic', name: 'Anthropic API', kind: 'api' } },
        ]
        const patchSessionState = vi.fn(async ({ patch }: { sessionId: string; patch: { set?: Record<string, unknown> } }) => ({
          sessionId: h.sessionId, metadata: { ...(patch.set ?? {}) },
        }))
        Object.assign(window.workbench, {
          getOrchestratorSettings: vi.fn().mockResolvedValue({
            version: 1,
            orchestratorModel: { provider: 'openai', model: 'gpt-6.1-sol', thinkingTier: 'high' },
            executorModel: { provider: 'anthropic', model: 'claude-opus-4-6', thinkingTier: 'mid' },
          }),
          onOrchestratorSettingsChanged: () => () => undefined,
          getSessionMetadata: vi.fn().mockResolvedValue({}),
          patchSessionState,
        })
        useWorkbenchStore.setState({
          sessions: [{ id: h.sessionId, title: 'Orchestrator chat', createdAt: 1, updatedAt: 1, messageCount: 0, status: 'active', backendType: 'native_agent', model: 'gpt-6.1-sol', metadata: {} }],
          availableModels: [
            { id: 'native::model-a', name: 'gpt-6.1-sol', modelId: 'gpt-6.1-sol', provider: 'OpenAI', providerId: 'openai', channelName: 'OpenAI API', channelType: 'api', backendType: 'native_agent', available: true, serviceTierRoute: 'responses' },
            { id: 'native::model-b', name: 'claude-opus-4-6', modelId: 'claude-opus-4-6', provider: 'Anthropic', providerId: 'anthropic', channelName: 'Anthropic API', channelType: 'api', backendType: 'native_agent', available: true },
          ],
        })

        await h.render()
        const modelChip = () => h.container.querySelector<HTMLButtonElement>('[aria-label="模型与推理设置"]')!
        const menuEl = () => document.querySelector<HTMLElement>('[data-screen-label="模型选择器"]')!
        const menuButtons = () => [...menuEl().querySelectorAll<HTMLButtonElement>('button')]

        await h.click('模型与推理设置')
        expect(menuEl().querySelector('[data-speed-tier]')).not.toBeNull()
        expect(menuEl().querySelector('[data-orchestrator-gear="true"]')).toBeNull()

        await act(async () => menuButtons().find((b) => b.textContent?.startsWith('模型'))!.click())
        expect(menuButtons().filter((b) => b.getAttribute('role') === 'option').map((b) => b.textContent)).toEqual(['双模协作', 'gpt-6.1-sol'])
        expect(menuEl().querySelector('[data-orchestrator-gear="true"]')).not.toBeNull()

        await act(async () => menuEl().querySelector<HTMLButtonElement>('[aria-label="返回"]')!.click())
        if (channelLayout === 'row') {
          await act(async () => menuButtons().find((b) => b.textContent?.startsWith('渠道'))!.click())
          await act(async () => menuButtons().find((b) => b.textContent?.startsWith('Anthropic API'))!.click())
        } else {
          const barBtns = [...document.querySelectorAll<HTMLButtonElement>('[data-model-channel-bar] button')]
          await act(async () => barBtns.find((b) => b.getAttribute('aria-label')?.includes('Anthropic API') || b.title?.includes('Anthropic API'))!.click())
        }
        await act(async () => menuButtons().find((b) => b.textContent?.startsWith('模型'))!.click())
        expect(menuButtons().filter((b) => b.getAttribute('role') === 'option').map((b) => b.textContent)).toEqual(['双模协作', 'claude-opus-4-6'])

        await act(async () => menuButtons().find((b) => b.getAttribute('role') === 'option' && b.textContent === '双模协作')!.click())
        expect(modelChip().textContent).toContain('双模协作')
        expect(patchSessionState).toHaveBeenCalledWith(expect.objectContaining({
          sessionId: h.sessionId,
          patch: { set: { orchestratorConfigV1: { version: 1, enabled: true, orchestratorModel: null } } },
        }))

        await h.click('模型与推理设置')
        expect(menuButtons().find((b) => b.textContent?.startsWith('模型'))?.textContent).toBe('模型双模协作')
        expect(menuEl().querySelector('[data-speed-tier]')).toBeNull()
        const gearBtn = menuEl().querySelector<HTMLAnchorElement>('[data-orchestrator-gear="true"]')!
        expect(gearBtn).not.toBeNull()
        expect(gearBtn.getAttribute('href')).toBe('#/agent?section=orchestrator')

        await act(async () => gearBtn.click())
        expect(document.querySelector('[data-screen-label="模型选择器"]')).toBeNull()
        expect(window.location.hash).toBe('#/agent?section=orchestrator')

        await h.click('模型与推理设置')
        if (channelLayout === 'bar') {
          const barBtns = [...document.querySelectorAll<HTMLButtonElement>('[data-model-channel-bar] button')]
          await act(async () => barBtns.find((b) => b.getAttribute('aria-label')?.includes('OpenAI API') || b.title?.includes('OpenAI API'))!.click())
        } else {
          await act(async () => menuButtons().find((b) => b.textContent?.startsWith('模型'))!.click())
          await act(async () => menuButtons().find((b) => b.getAttribute('role') === 'option' && b.textContent === 'claude-opus-4-6')!.click())
        }
        expect(modelChip().textContent).not.toContain('双模协作')
        expect(patchSessionState).toHaveBeenLastCalledWith(expect.objectContaining({
          sessionId: h.sessionId,
          patch: { set: { orchestratorConfigV1: expect.objectContaining({ version: 1, enabled: false }) } },
        }))
      },
    )

    it('shows a missing-model hint link in the drilled model header that deep-links to the active channel catalog', async () => {
      const gptModel = { id: 'api::openai::gpt-6.2-sol', name: 'GPT-6.2-Sol', provider: 'OpenAI', providerId: 'openai', modelId: 'gpt-6.2-sol', channelName: 'OpenAI API', channelType: 'api' as const, sourceKind: 'api' as const, backendType: 'native_agent' as const, available: true }
      const claudeModel = { id: 'api::anthropic::claude-opus-4-6', name: 'claude-opus-4-6', provider: 'Anthropic', providerId: 'anthropic', modelId: 'claude-opus-4-6', channelName: 'Anthropic API', channelType: 'api' as const, sourceKind: 'api' as const, backendType: 'native_agent' as const, available: true }
      h.publicModels.items = [
        { id: gptModel.id, name: gptModel.name, description: gptModel.modelId, source: { id: 'openai', name: 'OpenAI API', kind: 'api' } },
        { id: claudeModel.id, name: claudeModel.name, description: claudeModel.modelId, source: { id: 'anthropic', name: 'Anthropic API', kind: 'api' } },
      ]
      useWorkbenchStore.setState({ availableModels: [gptModel, claudeModel], modelCatalog: [gptModel, claudeModel], selectedModel: gptModel.id, selectedBackendType: 'native_agent' })
      window.location.hash = '#/'
      await h.render()

      const menuEl = () => document.querySelector<HTMLElement>('[data-screen-label="模型选择器"]')!
      const menuButtons = () => [...menuEl().querySelectorAll<HTMLButtonElement>('button')]

      await h.click('模型与推理设置')
      await act(async () => menuButtons().find((b) => b.textContent?.startsWith('模型'))!.click())

      const openAiLink = menuEl().querySelector<HTMLAnchorElement>('[data-model-missing-link="true"]')
      expect(openAiLink?.textContent).toBe('没有出现你想要的模型？')
      expect(openAiLink?.getAttribute('href')).toBe('#/agent?section=exec&provider=openai&channelTab=catalog')

      await act(async () => menuEl().querySelector<HTMLButtonElement>('[aria-label="返回"]')!.click())
      await act(async () => menuButtons().find((b) => b.textContent?.startsWith('渠道'))!.click())
      await act(async () => menuButtons().find((b) => b.textContent?.startsWith('Anthropic API'))!.click())
      await act(async () => menuButtons().find((b) => b.textContent?.startsWith('模型'))!.click())

      const anthropicLink = menuEl().querySelector<HTMLAnchorElement>('[data-model-missing-link="true"]')
      expect(anthropicLink?.getAttribute('href')).toBe('#/agent?section=exec&provider=anthropic&channelTab=catalog')
      await act(async () => anthropicLink!.click())
      expect(document.querySelector('[data-screen-label="模型选择器"]')).toBeNull()
      expect(window.location.hash).toBe('#/agent?section=exec&provider=anthropic&channelTab=catalog')
    })
  })

  describe('channel bar, speed tiers, permissions, native visibility, and locale switch', () => {
    it.each([
      ['上下文占用：', '上下文估算浮层'], ['模型与推理设置', '模型选择器'], ['权限档位', '权限档位菜单'], ['添加到这条消息', '添加菜单'],
    ])('keeps the adjacent native browser visible when toggling %s', async (label, panel) => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute('data-browser-probe')) return new DOMRect(600, 80, 400, 600)
        if (this.hasAttribute('data-screen-label')) return new DOMRect(160, 300, 340, 260)
        return new DOMRect()
      })
      await h.render()
      const button = h.container.querySelector<HTMLButtonElement>(`[aria-label^="${label}"]`)!
      expect(button).not.toBeNull()
      await act(async () => button.click())
      await act(async () => { await vi.dynamicImportSettled() })
      expect(document.querySelector(`[data-screen-label="${panel}"]`)).not.toBeNull()
      expect(h.container.querySelector('[data-browser-visible]')?.getAttribute('data-browser-visible')).toBe('true')
      await act(async () => button.click())
      expect(document.querySelector(`[data-screen-label="${panel}"]`)).toBeNull()
      expect(h.browserVisibility).not.toContain(false)
    })

    it('switches Composer UI language while preserving user text, file names, and attachment data', async () => {
      await h.render()
      const text = '描述你的想法…\n用户写下的原文'
      await h.edit(text)
      await act(async () => insertComposerReference({ kind: 'attachment', attachment: { type: 'file', name: '选择模型.txt', content: 'aGk=', mimeType: 'text/plain' } }))
      const originalInput = h.input()
      await h.click('展开输入器')
      h.locale.value = 'en-US'
      await h.render()
      expect(h.input()).toBe(originalInput)
      expect(h.input().value).toBe(text)
      expect(h.input().placeholder).toBe('Describe your idea…')
      const contextLabel = h.container.querySelector('[aria-label^="Context usage:"]')?.getAttribute('aria-label')
      expect(contextLabel).toMatch(/Context usage: about .+ \/ unknown tokens/u)
      expect(contextLabel).not.toMatch(/usageSource=|budgetBasis=|contextWindowSource=/u)
      expect(h.container.textContent).toContain('选择模型.txt')
      expect(h.container.querySelector('[aria-label="Remove files"]')).not.toBeNull()
      expect(h.container.querySelector('[aria-label="Collapse composer"]')).not.toBeNull()
      await h.click('Model and reasoning settings')
      await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="模型选择器"] button')].find((button) => button.textContent?.includes('Reasoning effort'))!.click())
      expect([...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="模型选择器"] button')].some((button) => button.textContent === 'Off')).toBe(true)
      await h.click('Model and reasoning settings')
      expect(h.container.textContent).toContain('选择模型.txt')
      expect(useWorkbenchStore.getState().pendingAttachments).toMatchObject([{ name: '选择模型.txt', content: 'aGk=' }])
      h.locale.value = 'zh-CN'
      await h.render()
      expect(h.input().value).toBe(text)
      expect(h.container.textContent).toContain('选择模型.txt')
      expect(h.container.querySelector('[aria-label="移除文件"]')).not.toBeNull()
      expect(h.container.querySelector('[aria-label="收起输入器"]')).not.toBeNull()
    })

    it('labels each model source by kind and marks only the vendor holding the current model', async () => {
      h.publicModels.items = [
        { id: 'native::model-a', name: 'Model A', source: { id: 'channel-a', name: 'Provider A', kind: 'api' } },
        { id: 'native::model-b', name: 'Model B', source: { id: 'channel-b', name: 'Provider B', kind: 'subscription' } },
        { id: 'native::model-c', name: 'Model C', source: { id: 'channel-c', name: 'Provider C', kind: 'local' } },
        { id: 'native::model-d', name: 'Model D', source: { id: 'channel-d', name: 'Provider D' } },
      ]
      await h.render()
      await h.click('模型与推理设置')
      const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="模型选择器"] button')]
      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      const vendors = buttons().filter((button) => button.textContent?.startsWith('Provider'))
      expect(vendors.map((button) => button.textContent)).toEqual(['Provider A· API', 'Provider B· OAuth', 'Provider C· 本地', 'Provider D'])
      expect(vendors.map((button) => Boolean(button.querySelector('span[style*="border-radius: 50%"]')))).toEqual([true, false, false, false])
      await act(async () => vendors[1]!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('模型'))!.click())
      const header = document.querySelector<HTMLButtonElement>('[data-screen-label="模型选择器"] [aria-label="返回"]')!
      expect([...(header.parentElement?.querySelectorAll('span') ?? [])].map((span) => span.textContent)).toEqual(['Provider B', 'OAuth'])
      await act(async () => header.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      h.locale.value = 'en-US'
      await h.render()
      expect(buttons().filter((button) => button.textContent?.startsWith('Provider')).map((button) => button.textContent)).toEqual(['Provider A· API', 'Provider B· OAuth', 'Provider C· Local', 'Provider D'])
    })

    it('splits channel and model rows, preserves channel brand logos, and remembers the last selected model per channel with catalog fallback', async () => {
      h.publicModels.items = [
        { id: 'native::model-a', name: 'gpt-6-sol', description: 'gpt-6-sol', source: { id: 'openai', name: 'OpenAI API', kind: 'api' } },
        { id: 'native::claude-sonnet', name: 'claude-sonnet-4-6', description: 'claude-sonnet-4-6', source: { id: 'anthropic', name: 'Anthropic API', kind: 'api' } },
        { id: 'native::claude-opus', name: 'claude-opus-4-6', description: 'claude-opus-4-6', source: { id: 'anthropic', name: 'Anthropic API', kind: 'api' } },
      ]
      await h.render()
      await h.click('模型与推理设置')
      const menuEl = () => document.querySelector<HTMLElement>('[data-screen-label="模型选择器"]')!
      const buttons = () => [...menuEl().querySelectorAll<HTMLButtonElement>('button')]
      expect(menuEl().querySelector('.lucide-cpu')).toBeNull()
      expect(menuEl().querySelectorAll('[data-sc-name="鸿宝书 文件图标"]').length).toBe(2)
      expect(buttons().find((button) => button.textContent?.startsWith('渠道'))?.textContent).toBe('渠道OpenAI API')
      expect(buttons().find((button) => button.textContent?.startsWith('模型'))?.textContent).toBe('模型gpt-6-sol')

      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('Anthropic API'))!.click())
      expect(h.mocks.select).toHaveBeenLastCalledWith({ modelId: 'native::claude-sonnet' })
      expect(buttons().find((button) => button.textContent?.startsWith('渠道'))?.textContent).toBe('渠道Anthropic API')
      expect(buttons().find((button) => button.textContent?.startsWith('模型'))?.textContent).toBe('模型claude-sonnet-4-6')

      await act(async () => buttons().find((button) => button.textContent?.startsWith('模型'))!.click())
      expect(buttons().filter((button) => button.getAttribute('role') === 'option').map((button) => button.textContent)).toEqual(['双模协作', 'claude-sonnet-4-6', 'claude-opus-4-6'])
      await act(async () => buttons().find((button) => button.textContent === 'claude-opus-4-6')!.click())
      expect(h.mocks.select).toHaveBeenLastCalledWith({ modelId: 'native::claude-opus' })

      await h.click('模型与推理设置')
      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('OpenAI API'))!.click())
      expect(h.mocks.select).toHaveBeenLastCalledWith({ modelId: 'native::model-a' })
      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('Anthropic API'))!.click())
      expect(h.mocks.select).toHaveBeenLastCalledWith({ modelId: 'native::claude-opus' })

      h.publicModels.items = h.publicModels.items.filter((item) => item.id !== 'native::claude-opus')
      await h.render()
      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('Anthropic API'))!.click())
      expect(h.mocks.select).toHaveBeenLastCalledWith({ modelId: 'native::claude-sonnet' })
    })

    it.each([
      ['openai', 'responses', 'gpt-6.2-sol'],
      ['openai-codex', 'subscription', 'gpt-6.2-sol'],
      ['google', 'google_ai_studio', 'gemini-4-hydrogen'],
      ['google-vertex', 'google_vertex', 'google/gemini-4-hydrogen'],
      ['anthropic', 'anthropic_api', 'claude-opus-5-5'],
    ] as const)('dials with the selected %s entry even when a second channel shares its model id', async (providerId, serviceTierRoute, modelId) => {
      const { resetGlobalLiveVoiceForTesting } = await import('@/features/voice/liveVoiceController')
      const { __resetVoicePersonalPreferencesForTests } = await import('@/features/voice/voicePersonalPreferences')
      __resetVoicePersonalPreferencesForTests()
      const mic = h.setupDictation()
      mic.getModalitySettings.mockResolvedValue({ voice: {
        speechToText: { execution: 'auto' }, live: { execution: 'auto' }, automaticAvailability: { live: true },
      } })
      mic.startLiveVoiceCall.mockResolvedValue({ ok: false, reasonCode: 'call_cancelled' })
      const selected = { ...useWorkbenchStore.getState().availableModels[0]!, id: 'native::model-a', providerId,
        name: modelId, modelId, serviceTierRoute }
      useWorkbenchStore.setState({ selectedModel: selected.id,
        availableModels: [{ ...selected, id: 'native::other', providerId: 'other' }, selected] })
      window.localStorage.setItem('hbs-model-selector.v1', JSON.stringify({ speedByModel: { [selected.id]: 'fast' } }))
      try {
        await h.render()
        await h.click('实时语音通话')
        await h.click('electronUi.voiceCall')
        await vi.waitFor(() => expect(mic.startLiveVoiceCall).toHaveBeenCalledWith(expect.objectContaining({
          sessionAgentRoute: expect.objectContaining({ apiProvider: providerId, model: modelId, speedTier: 'fast' }),
        })))
      } finally {
        await act(async () => resetGlobalLiveVoiceForTesting())
        __resetVoicePersonalPreferencesForTests()
      }
    })

    it('merges the inline speed regulator after the model name, hiding on unsupported models and cycling multipliers by channel and model capability', async () => {
      h.publicModels.items = [
        { id: 'native::model-a', name: 'gpt-6.1-sol', description: 'gpt-6.1-sol', source: { id: 'openai', name: 'OpenAI API', kind: 'api' } },
        { id: 'native::sol-oauth', name: 'gpt-6.1-sol', description: 'gpt-6.1-sol', source: { id: 'codex', name: 'ChatGPT', kind: 'subscription' } },
        { id: 'native::gemini-pro', name: 'gemini-4-carbon', description: 'gemini-4-carbon', source: { id: 'google', name: 'Gemini API', kind: 'api' } },
        { id: 'native::gemini-vertex', name: 'gemini-4-carbon', description: 'google/gemini-4-carbon', source: { id: 'google-vertex', name: 'Vertex AI', kind: 'api' } },
        { id: 'native::deepseek', name: 'deepseek-chat', description: 'deepseek-chat', source: { id: 'deepseek', name: 'DeepSeek API', kind: 'api' } },
        { id: 'native::claude', name: 'claude-sonnet-4-6', description: 'claude-sonnet-4-6', source: { id: 'anthropic', name: 'Anthropic API', kind: 'api' } },
      ]
      const option = useWorkbenchStore.getState().availableModels[0]!
      useWorkbenchStore.setState({
        availableModels: h.publicModels.items.map((item) => ({
          ...option, id: item.id, name: item.name, modelId: item.description!, providerId: item.source.id,
          ...(item.source.id === 'openai' ? { serviceTierRoute: 'responses' as const }
            : item.source.id === 'codex' ? { serviceTierRoute: 'subscription' as const }
              : item.source.id === 'google' ? { serviceTierRoute: 'google_ai_studio' as const }
                : item.source.id === 'google-vertex' ? { serviceTierRoute: 'google_vertex' as const } : {}),
        })),
      })
      await h.render()
      await h.click('模型与推理设置')
      const menuEl = () => document.querySelector<HTMLElement>('[data-screen-label="模型选择器"]')!
      const speedBtn = () => menuEl().querySelector<HTMLButtonElement>('[data-speed-tier]')
      const buttons = () => [...menuEl().querySelectorAll<HTMLButtonElement>('button')]

      expect(speedBtn()?.dataset.speedTier).toBe('standard')
      expect(speedBtn()?.textContent).toBe('')
      await act(async () => speedBtn()!.click())
      expect(menuEl().querySelector('[aria-label="返回"]')).toBeNull()
      expect(speedBtn()?.dataset.speedTier).toBe('fast')
      expect(speedBtn()?.textContent).toBe('2x')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('ultrafast')
      expect(speedBtn()?.textContent).toBe('6x')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('flex')
      expect(speedBtn()?.textContent).toBe('0.5x')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('standard')

      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('ChatGPT'))!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('standard')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('fast')
      expect(speedBtn()?.textContent).toBe('2.5x')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('ultrafast')
      expect(speedBtn()?.textContent).toBe('8x')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('standard')

      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('Gemini API'))!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('standard')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('fast')
      expect(speedBtn()?.textContent).toBe('1.8x')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('flex')
      expect(speedBtn()?.textContent).toBe('0.5x')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('standard')

      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('Vertex AI'))!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('standard')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('fast')
      expect(speedBtn()?.textContent).toBe('1.8x')
      await act(async () => speedBtn()!.click())
      expect(speedBtn()?.dataset.speedTier).toBe('standard')

      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('DeepSeek API'))!.click())
      expect(speedBtn()).toBeNull()
      await act(async () => buttons().find((button) => button.textContent?.startsWith('渠道'))!.click())
      await act(async () => buttons().find((button) => button.textContent?.startsWith('Anthropic API'))!.click())
      expect(speedBtn()).toBeNull()
    })

    it.each([
      { provider: 'openai' as const, endpoint: 'https://api.openai.com/v1', modelId: 'gpt-6.2-sol', expectedRoute: 'responses' as const, clicks: 1, expectedTier: 'fast' as const },
      { provider: 'google' as const, endpoint: 'https://generativelanguage.googleapis.com/v1beta', modelId: 'gemini-4-hydrogen', expectedRoute: 'google_ai_studio' as const, clicks: 2, expectedTier: 'flex' as const },
      { provider: 'google-vertex' as const, endpoint: 'https://aiplatform.googleapis.com/v1/projects/hbs-test/locations/global/endpoints/openapi', modelId: 'google/gemini-4-hydrogen', expectedRoute: 'google_vertex' as const, clicks: 1, expectedTier: 'fast' as const },
    ])('queues the tier selected in the composer for $provider ($modelId -> $expectedTier)', async ({
      provider, endpoint, modelId, expectedRoute, clicks, expectedTier,
    }) => {
      const { availableModels } = buildWelcomeModelCatalog({
        providers: [{ name: provider, configured: true, endpoint, defaultModel: modelId, modelAllowlist: [modelId], models: [{ id: modelId, displayName: modelId }] }],
      })
      expect(availableModels[0]?.serviceTierRoute).toBe(expectedRoute)
      const model = { ...availableModels[0]!, id: 'native::model-a' }
      useWorkbenchStore.setState({ availableModels: [model], selectedModel: model.id })
      h.publicModels.items = [{ id: model.id, name: modelId, description: modelId, source: { id: provider, name: provider, kind: 'api' } }]
      const control = vi.fn(async (_request: ChatTurnControlRequest) => ({ ok: true as const, defaultMode: 'queue' as const }))
      Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
      await h.render()
      await h.click('模型与推理设置')
      const speed = document.querySelector<HTMLButtonElement>('[data-speed-tier]')!
      for (let i = 0; i < clicks; i += 1) await act(async () => speed.click())
      expect(speed.dataset.speedTier).toBe(expectedTier)
      await h.edit('Hello')
      await h.key('Enter')
      const enqueued = control.mock.calls.find(([request]) => request.type === 'enqueue')?.[0]
      expect(enqueued).toMatchObject({ send: { apiProvider: provider, model: modelId, speedTier: expectedTier } })
    })

    it('aligns the borderless floating channel bar to the menu bounds without moving the menu, supporting fade scroll, wheel scroll, dock drag, and channel reorder', async () => {
      window.localStorage.setItem('hbs-model-selector.v1', JSON.stringify({ appearance: { channelLayout: 'bar', channelBarSide: 'top' } }))
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 })
      h.publicModels.items = [
        { id: 'native::model-a', name: 'gpt-6-sol', description: 'gpt-6-sol', source: { id: 'openai', name: 'OpenAI API', kind: 'api' } },
        { id: 'native::codex', name: 'gpt-6-sol', description: 'gpt-6-sol', source: { id: 'codex', name: 'ChatGPT', kind: 'subscription' } },
        { id: 'native::claude', name: 'claude-sonnet-4-6', description: 'claude-sonnet-4-6', source: { id: 'anthropic', name: 'Anthropic API', kind: 'api' } },
        { id: 'native::ollama', name: 'qwen3', description: 'qwen3', source: { id: 'ollama', name: 'Ollama', kind: 'local' } },
      ]
      await h.render()
      await h.click('模型与推理设置')

      const menuEl = () => document.querySelector<HTMLElement>('[data-screen-label="模型选择器"]')!
      const barEl = () => document.querySelector<HTMLElement>('[data-model-channel-bar]')!
      expect(barEl()).not.toBeNull()
      expect([...menuEl().querySelectorAll('button')].some((button) => button.textContent?.startsWith('渠道'))).toBe(false)

      const initialMenuRight = menuEl().style.right
      const initialMenuBottom = menuEl().style.bottom
      const cardRect = { left: 400, top: 220, right: 636, bottom: 360, width: 236, height: 140, x: 400, y: 220, toJSON: () => ({}) } as DOMRect
      vi.spyOn(menuEl(), 'getBoundingClientRect').mockReturnValue(cardRect)
      await act(async () => { window.dispatchEvent(new Event('resize')) })

      expect(barEl().dataset.dockSide).toBe('top')
      expect(barEl().style.left).toBe('400px')
      expect(barEl().style.width).toBe('236px')
      expect(menuEl().style.right).toBe(initialMenuRight)
      expect(menuEl().style.bottom).toBe(initialMenuBottom)

      const scroller = barEl().querySelector<HTMLElement>('[data-channel-bar-scroller]')!
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 160 })
      Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 340 })
      await act(async () => { scroller.dispatchEvent(new Event('scroll')) })
      expect(scroller.style.maskImage).toContain('linear-gradient(to right')
      expect(barEl().querySelector('[data-channel-bar-scroll="start"]')).toBeNull()
      const endArrow = barEl().querySelector<HTMLButtonElement>('[data-channel-bar-scroll="end"]')!
      expect(endArrow).not.toBeNull()
      await act(async () => { endArrow.click() })
      expect(scroller.scrollLeft).toBeGreaterThan(0)
      expect(barEl().querySelector('[data-channel-bar-scroll="start"]')).not.toBeNull()
      const prevScroll = scroller.scrollLeft
      await act(async () => { barEl().dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true })) })
      expect(scroller.scrollLeft).toBe(prevScroll + 40)

      const grip = barEl().querySelector<HTMLButtonElement>('[data-channel-bar-grip]')!
      await act(async () => {
        grip.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0, clientX: 410, clientY: 195, bubbles: true }))
        grip.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 370, clientY: 290, bubbles: true }))
        grip.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 370, clientY: 290, bubbles: true }))
      })
      expect(barEl().dataset.dockSide).toBe('left')
      expect(barEl().style.top).toBe('220px')
      expect(barEl().style.height).toBe('140px')
      expect(menuEl().style.right).toBe(initialMenuRight)
      expect(menuEl().style.bottom).toBe(initialMenuBottom)

      await act(async () => {
        grip.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, button: 0, clientX: 370, clientY: 230, bubbles: true }))
        grip.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, clientX: 370, clientY: 230, bubbles: true }))
      })
      expect(barEl().dataset.dockSide).toBe('right')
      expect(barEl().style.left).toBe('642px')
      expect(barEl().style.top).toBe('220px')
      expect(barEl().style.height).toBe('140px')
      expect(menuEl().style.right).toBe(initialMenuRight)
      expect(menuEl().style.bottom).toBe(initialMenuBottom)

      const channelButtons = () => [...barEl().querySelectorAll<HTMLButtonElement>('[data-channel-id]')]
      expect(channelButtons().map((button) => button.dataset.channelId)).toEqual(['openai', 'codex', 'anthropic', 'ollama'])
      await act(async () => { channelButtons()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true })) })
      expect(channelButtons().map((button) => button.dataset.channelId)).toEqual(['codex', 'openai', 'anthropic', 'ollama'])
      await act(async () => {
        const target = channelButtons()[3]!
        target.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, button: 0, clientX: 655, clientY: 320, bubbles: true }))
        target.dispatchEvent(new PointerEvent('pointermove', { pointerId: 3, clientX: 655, clientY: 5, bubbles: true }))
        target.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, clientX: 655, clientY: 5, bubbles: true }))
      })
      expect(channelButtons().map((button) => button.dataset.channelId)).toEqual(['ollama', 'codex', 'openai', 'anthropic'])
      expect(JSON.parse(window.localStorage.getItem('hbs-model-selector.v1')!).channelOrder).toEqual(['ollama', 'codex', 'openai', 'anthropic'])
    })

    it('distinguishes Gemini API and Vertex API channels with the Gemini and Vertex AI logos respectively', async () => {
      window.localStorage.setItem('hbs-model-selector.v1', JSON.stringify({ appearance: { channelLayout: 'bar', channelBarSide: 'top' } }))
      h.publicModels.items = [
        { id: 'native::model-a', name: 'gemini-3.8-flash', description: 'gemini-3.8-flash', source: { id: 'google', name: 'Google API', kind: 'api' } },
        { id: 'api_google-vertex::google/gemini-4-carbon', name: 'gemini-4-carbon', description: 'google/gemini-4-carbon', source: { id: 'google-vertex', name: 'Google Vertex AI API', kind: 'api' } },
        { id: 'api_vertex-api::gemini-4-argon', name: 'gemini-4-argon', description: 'gemini-4-argon', source: { id: 'vertex-api', name: 'Vertex API', kind: 'api' } },
      ]
      await h.render()
      await h.click('模型与推理设置')
      const barEl = document.querySelector<HTMLElement>('[data-model-channel-bar]')!
      const iconFor = (channelId: string) => barEl.querySelector<HTMLElement>(`[data-channel-id="${channelId}"] img`)?.getAttribute('src')
      expect(iconFor('google')).toBe(geminiColorIcon)
      expect(iconFor('google-vertex')).toBe(vertexaiColorIcon)
      expect(iconFor('vertex-api')).toBe(vertexaiColorIcon)
    })

    it('shows only the three permission modes without looking up saved media grants', async () => {
      const imageTransferPermissions = vi.fn().mockResolvedValue([])
      Object.assign(window.workbench, { imageTransferPermissions })
      await h.render()
      await h.click('权限档位')
      const choices = [...document.querySelectorAll('[data-screen-label="权限档位菜单"] button')]
      expect(choices.map(button => button.textContent)).toEqual([
        expect.stringContaining('请求批准'), expect.stringContaining('帮我批准'), expect.stringContaining('完全访问'),
      ])
      expect(imageTransferPermissions).not.toHaveBeenCalled()
    })

    it('projects the three permission choices while preserving Host revision and digest checks', async () => {
      await h.render()
      await h.click('权限档位')
      const choice = [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="权限档位菜单"] button')].find((button) => button.textContent?.includes('帮我批准'))!
      await act(async () => choice.click())
      expect(h.mocks.permission).toHaveBeenCalledExactlyOnceWith({
        sessionId: h.sessionId, profileId: ':workspace', approvalPolicy: 'on-request', approvalReviewer: 'reviewer',
        expectedRevision: 7, expectedCatalogDigest: digest('a'), expectedProfileDigest: digest('b'),
      })
      expect(h.container.querySelector('[aria-label="权限档位"]')?.textContent).toContain('帮我批准')
      expect(document.querySelector('[data-screen-label="权限档位菜单"]')).toBeNull()
      await h.click('模型与推理设置')
      const channelRow = [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="模型选择器"] button')].find((button) => button.textContent?.startsWith('渠道'))!
      await act(async () => channelRow.click())
      const channel = [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="模型选择器"] button')].find((button) => button.textContent?.includes('Provider B'))!
      await act(async () => channel.click())
      expect(h.mocks.select).toHaveBeenCalledExactlyOnceWith({ modelId: 'native::model-b' })
    })

    it('writes the global new-session default and clears stale workspace overrides instead of creating a conversation when none exists yet', async () => {
      const workspace = { id: 'workspace-a', name: 'Workspace A', path: 'F:/workspace', branch: 'main' }
      const profiles = [
        { profileId: ':workspace', kind: 'built-in', selectable: true, profileDigest: digest('b'), compilerVersion: 'v1', diagnostics: [] },
        { profileId: ':danger-full-access', kind: 'built-in', selectable: true, profileDigest: digest('c'), compilerVersion: 'v1', diagnostics: [] },
      ]
      const selection = { schemaVersion: 1, profileId: ':workspace', approvalPolicy: 'on-request', approvalReviewer: 'user', modeId: 'request', revision: 0, source: 'defaults' }
      const scopedRead = { ok: true, selection: { ...selection, modeId: 'full_access', profileId: ':danger-full-access', approvalPolicy: 'never' }, catalogDigest: digest('a'), catalogGeneration: 1, profiles, defaultsDigest: digest('d'), workspacePath: 'F:/workspace', overridden: true }
      const globalRead = { ok: true, selection, catalogDigest: digest('a'), catalogGeneration: 1, profiles, defaultsDigest: digest('g') }
      h.mocks.readPermission.mockImplementation(async (input?: { workspaceId?: string }) => (input?.workspaceId ? scopedRead : globalRead))
      h.mocks.setDefaultPermission
        .mockResolvedValueOnce({ ...globalRead, overridden: false })
        .mockResolvedValueOnce({ ...globalRead, selection: { ...selection, modeId: 'approve_for_me', approvalReviewer: 'reviewer' }, defaultsDigest: digest('e') })
      useWorkbenchStore.setState({ currentSessionId: null, sessions: [], currentWorkspace: workspace, workspaces: [workspace] })
      await h.render({ sessionId: null })
      await h.click('权限档位')
      const menu = document.querySelector<HTMLElement>('[data-screen-label="权限档位菜单"]')!
      expect(menu.textContent).not.toContain('智能体的操作要怎么批准')
      expect(menu.textContent).not.toContain('去权限设置')
      const choice = [...menu.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('帮我批准'))!
      await act(async () => choice.click())
      expect(h.mocks.setDefaultPermission).toHaveBeenNthCalledWith(1, { workspaceId: 'workspace-a', expectedWorkspacePath: 'F:/workspace', modeId: null, expectedDefaultsDigest: digest('d'), expectedCatalogDigest: digest('a') })
      expect(h.mocks.setDefaultPermission).toHaveBeenNthCalledWith(2, { modeId: 'approve_for_me', expectedDefaultsDigest: digest('g'), expectedCatalogDigest: digest('a'), expectedProfileDigest: digest('b') })
      expect(h.mocks.permission).not.toHaveBeenCalled()
      expect(useWorkbenchStore.getState().sessions).toHaveLength(0)
      expect(useWorkbenchStore.getState().currentSessionId).toBeNull()
      expect(h.container.querySelector('[aria-label="权限档位"]')?.textContent).toContain('帮我批准')
    })

    it('retains the actual permission selection if Host confirmation is cancelled', async () => {
      h.mocks.permission.mockResolvedValue({ ok: false, reasonCode: 'hbs_permission_profile_confirmation_cancelled' })
      await h.render()
      await h.click('权限档位')
      const choice = [...document.querySelectorAll<HTMLButtonElement>('[data-screen-label="权限档位菜单"] button')].find((button) => button.textContent?.includes('完全访问'))!
      await act(async () => choice.click())
      expect(h.mocks.permission).toHaveBeenCalledWith(expect.objectContaining({ profileId: ':danger-full-access', approvalPolicy: 'never', expectedRevision: 7, expectedProfileDigest: digest('c') }))
      expect(h.container.querySelector('[aria-label="权限档位"]')?.textContent).toContain('请求批准')
      expect(useWorkbenchStore.getState().toasts.map((toast) => toast.message)).not.toContain('permissions.profile.cancelled')
    })

    it('shows localized built-in labels and danger styling instead of internal English built-in profile descriptions', async () => {
      const profiles = [
        { profileId: ':read-only' as const, kind: 'built-in' as const, description: 'Built-in read-only profile', selectable: false, profileDigest: digest('a'), compilerVersion: 'v1', diagnostics: [] },
        { profileId: ':workspace' as const, kind: 'built-in' as const, description: 'Built-in workspace-write profile', selectable: true, profileDigest: digest('b'), compilerVersion: 'v1', diagnostics: [] },
        { profileId: ':danger-full-access' as const, kind: 'built-in' as const, description: 'Built-in unrestricted host profile', selectable: true, profileDigest: digest('c'), compilerVersion: 'v1', diagnostics: [] },
        { profileId: 'team-safe' as HbsCustomPermissionProfileId, kind: 'custom' as const, description: '团队受限配置', selectable: true, profileDigest: digest('d'), compilerVersion: 'v1', diagnostics: [] },
      ]
      h.mocks.readPermission.mockResolvedValueOnce({
        ok: true,
        selection: { schemaVersion: 1, sessionId: h.sessionId, profileId: ':danger-full-access', approvalPolicy: 'never', approvalReviewer: 'reviewer', revision: 3, source: 'session-metadata' },
        catalogDigest: digest('e'),
        catalogGeneration: 1,
        profiles,
      })
      await h.render()
      const chip = h.container.querySelector<HTMLElement>('[aria-label="权限档位"]')!
      expect(chip.textContent).toContain('完全访问')
      expect(chip.textContent).not.toContain('Built-in unrestricted host profile')
      expect(chip.style.color).toBe('var(--danger)')

      h.mocks.readPermission.mockResolvedValueOnce({
        ok: true,
        selection: { schemaVersion: 1, sessionId: h.sessionId, profileId: 'team-safe' as HbsCustomPermissionProfileId, approvalPolicy: 'on-request', approvalReviewer: 'user', revision: 4, source: 'session-metadata' },
        catalogDigest: digest('e'),
        catalogGeneration: 1,
        profiles,
      })
      await h.render({ sessionId: 'session-custom' })
      expect(h.container.querySelector('[aria-label="权限档位"]')?.textContent).toContain('团队受限配置')
    })
  })
})
