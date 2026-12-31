// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { useComposerHarness } from './test-support/composer-harness'
import { voiceModelUpdate } from '@/features/agent/modalitySettings'

describe('Session call picker for local voice', () => {
  const h = useComposerHarness()
  const local = 'local-8000'
  const service = { channelId: local, configured: true, hasEnabledApiKey: false, supportsLiveVoice: true }
  const models = [
    { id: 'my-custom-voice-v1', label: '自定义声音', capabilities: ['live'], inputModalities: ['audio'] },
    { id: 'camera-service', label: '镜头', capabilities: ['live'], inputModalities: ['audio', 'image'] },
    { id: 'other-audio', label: '仅声音', capabilities: ['live'] },
  ]
  const picker = () => document.querySelector<HTMLElement>('[data-modality-model-picker]')!
  const vendor = (id: string) => picker().querySelector<HTMLButtonElement>('[data-vendor-id="' + id + '"]')
  const choose = async (id: string, label: string) => {
    await act(async () => vendor(id)!.click())
    const item = [...picker().querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el => el.textContent?.startsWith(label))
    await act(async () => item!.click())
  }

  async function open(enabled = true, model = 'my-custom-voice-v1', video = true) {
    const google = { channelId: 'google', configured: true, hasEnabledApiKey: true, supportsLiveVoice: true }
    const voice = {
      speechToText: { execution: 'auto' }, textToSpeech: { execution: 'auto' },
      live: { execution: 'auto', localRoutes: { [local]: { model, protocol: 'realtime', video, toolMode: 'transcript' } } },
      channels: { google, [local]: { ...service, supportsLiveVoice: enabled } },
    }
    let metadata: Record<string, unknown> = {}
    const save = vi.fn(async ({ patch }: { patch: { set: Record<string, unknown> } }) => {
      metadata = { ...metadata, ...patch.set }
      return { sessionId: h.sessionId, metadata }
    })
    Object.assign(window.workbench, {
      loadAgentProfiles: async () => [], getSessionMetadata: async () => metadata, patchSessionState: save,
      getModalitySettings: async () => ({ voice }), setModalitySettings: vi.fn(),
      discoverModalityCatalog: async () => ({ channels: [
        { ...google, displayName: 'Gemini', governed: true,
          models: [{ id: 'gemini-4-live', label: 'Gemini 4 Live', capabilities: ['live'] }] },
        { ...service, displayName: '本机服务', local: true, models },
      ] }),
    })
    await h.render()
    await h.click('模型与推理设置')
    await act(async () => document.querySelector<HTMLButtonElement>('.hbs-modelmenu-1[aria-expanded]')!.click())
    await act(async () => { await vi.dynamicImportSettled() })
    await act(async () => document.querySelector<HTMLButtonElement>('[data-route="voice"]')!.click())
    const live = document.querySelector<HTMLButtonElement>('button[aria-label="通话模型"]')!
    await act(async () => live.click())
    return { live, save }
  }

  it.each(models)('pins $id for this session and can return to cloud without rewriting global voice preferences', async ({ id, label }) => {
    expect(voiceModelUpdate('live', { kind: 'model', channelId: local, modelId: id, providerFamily: 'openai' })).toEqual({
      voice: { live: { execution: local, channelId: local, localRoutes: { [local]: { model: id } } } },
    })
    const { live, save } = await open()
    await choose(local, label)
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: h.sessionId, patch: { set: { liveVoiceRoute: { channelId: local, model: id } } },
    }))
    expect(live.textContent).toContain('本机服务 · ' + label)
    expect(document.querySelector('[aria-label="关于通话模型"]')?.getAttribute('aria-description'))
      .toContain(id === 'other-audio' ? '仅传输音频' : '可接收共享画面')
    await act(async () => live.click())
    await choose('google', 'Gemini 4 Live')
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { set: {
      liveVoiceRoute: { channelId: 'google', model: 'gemini-4-live' },
    } } }))
    expect(window.workbench.setModalitySettings).not.toHaveBeenCalled()
  })

  it('honors an explicit audio-only profile over the input modalities of the same model', async () => {
    await open(true, 'camera-service', false)
    await choose(local, '镜头')
    expect(document.querySelector('[aria-label="关于通话模型"]')?.getAttribute('aria-description')).toContain('仅传输音频')
  })

  it('does not resurrect a revoked local service from a stale directory', async () => {
    const { save } = await open(false)
    expect(vendor(local)).toBeNull()
    expect(vendor('google')).toBeTruthy()
    expect(save).not.toHaveBeenCalled()
  })
})
