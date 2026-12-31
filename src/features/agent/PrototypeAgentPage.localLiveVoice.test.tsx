// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ModalitySettingsUpdatePayload } from '@shared/contracts/modalityRouting'
import type { LocalRuntimeRequest, LocalRuntimeSnapshot } from '@shared/contracts/localRuntime'
import { getVoicePersonalPreferences } from '@/features/voice/voicePersonalPreferences'
import { useAgentPageHarness } from './test-support/agent-page-harness'

describe('Local live voice registration and call settings', () => {
  const h = useAgentPageHarness()
  const online = { status: 'online', owned: false, models: [] } satisfies LocalRuntimeSnapshot
  const click = (name: string) => h.click([...h.container.querySelectorAll('button')].find(b =>
    b.getAttribute('aria-label') === name || b.textContent?.trim() === name) ?? null)
  const select = async (label: string, value: string) => {
    const el = [...h.container.querySelectorAll('label')].find(item => item.firstChild?.textContent === label)?.querySelector('select')
    expect(el).toBeDefined()
    await act(async () => { el!.value = value; el!.dispatchEvent(new Event('change', { bubbles: true })) })
  }
  const input = (label: string) => h.container.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')
  async function open(state: LocalRuntimeSnapshot) {
    const localRuntime = vi.fn(async (_request: LocalRuntimeRequest) => state)
    const updateConfig = vi.fn(async patch => ({ apiKeys: [], legacyContextWindowOverridesPresent: false, ...patch }))
    Object.assign(window.workbench, { loadConfig: async () => ({ providers: {} }), localRuntime, updateConfig })
    await h.render('exec')
    await click('本地模型')
    return { localRuntime, updateConfig }
  }

  it.each(['manual', 'on-demand', 'app'])('shares the local service process settings for %s', async startup => {
    const { updateConfig } = await open(online)
    await click('＋ 添加本地服务')
    await select('服务类型', 'generation')
    await select('服务协议', 'live')
    expect(input('启动程序')).toBeNull()
    await select('启动方式', startup)
    const executable = 'C:/services/realtime.exe'
    await h.type(input('启动程序'), executable)
    await click('手动添加')
    await h.type(input('模型 ID'), 'my-custom-voice-v1')
    await click('加入名单')
    await click('添加')
    expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({
      localRuntime: { engine: 'generation', generationProtocol: 'live', startup, executable,
        generationModels: { 'my-custom-voice-v1': { kind: 'live', enabled: true } } },
    }))
  })

  it('saves only chosen realtime models and rejects unsafe local URLs before a config write', async () => {
    const { updateConfig } = await open(online)
    Object.assign(window.workbench, { readProviderModelCatalog: async () => ({ status: 'ready', models: [
      { id: 'plain-chat', outputModalities: ['text'] }, { id: 'unknown', capabilities: ['live'], inputModalities: ['audio', 'image'] },
    ] }) })
    await click('＋ 添加本地服务')
    await select('服务类型', 'generation')
    await select('服务协议', 'live')
    await click('读取目录')
    await click('手动添加')
    await h.type(input('模型 ID'), 'my-custom-voice')
    await click('加入名单')
    await h.type(input('服务地址'), 'http://localhost:8000/v1/realtime?override=1')
    await click('添加')
    expect(updateConfig).not.toHaveBeenCalled()
    await h.type(input('服务地址'), 'http://localhost:8000/v1')
    await click('添加')
    expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'local-8000', baseUrl: 'http://localhost:8000/v1',
      localRuntime: { engine: 'generation', generationProtocol: 'live', startup: 'connect', generationModels: {
        unknown: { kind: 'live', enabled: true, inputModalities: ['audio', 'image'] }, 'my-custom-voice': { kind: 'live', enabled: true },
      } },
    }))
  })

  it('merges protocol, video and tool preferences for consecutive changes to a custom model', async () => {
    const channelId = 'local-8000'
    const model = 'my-custom-voice-v1'
    const channel = { channelId, configured: true, hasEnabledApiKey: false, supportsLiveVoice: true, baseUrl: 'http://localhost:8000/v1' }
    const voice = {
      speechToText: { execution: 'off' }, textToSpeech: { execution: 'off' },
      live: { execution: channelId, channelId, localRoutes: { [channelId]: { model } } },
      channels: { [channelId]: channel, google: {}, 'google-vertex': {}, openai: {}, deepseek: {} },
    }
    const settings = { imageGeneration: { execution: 'off' }, channels: { google: {}, openai: {} }, voice }
    const save = vi.fn(async (patch: ModalitySettingsUpdatePayload) => {
      const live = { ...voice.live, ...patch.voice?.live }
      return { ...settings, voice: { ...voice, live } }
    })
    Object.assign(window.workbench, {
      getModalitySettings: async () => settings, setModalitySettings: save,
      discoverModalityCatalog: async () => ({ channels: [{ ...channel, local: true, displayName: '本地服务',
        models: [{ id: model, label: model, capabilities: ['live'] }] }] }),
    })
    await h.render('route')
    await click('语音')
    for (const label of ['实时协议', '画面输入', '通话指令']) expect(h.container.textContent).toContain(label)
    let previous = { model }
    let current = 'Realtime 24k'
    const changeProtocol = async (name: string) => {
      await click(current)
      await click(name)
      current = name
    }
    for (const [label, change] of [
      ['VAD 16k', { protocol: 'server_vad' }], ['支持共享画面', { video: true }], ['原生工具', { toolMode: 'native' }],
      ['双工 16k', { protocol: 'duplex' }], ['用户转写', { toolMode: 'transcript' }], ['仅音频', { video: false }],
      ['Realtime 24k', { protocol: 'realtime' }], ['支持共享画面', { video: true }],
    ] as const) {
      if ('protocol' in change) await changeProtocol(label)
      else await click(label)
      previous = { ...previous, ...change }
      expect(save).toHaveBeenLastCalledWith({ voice: { live: { localRoutes: { [channelId]: previous } } } })
    }
    expect(save).toHaveBeenCalledTimes(8)
    await changeProtocol('MAP · MiniCPM')
    expect(save).toHaveBeenLastCalledWith({ voice: { live: { localRoutes: {
      [channelId]: { ...previous, protocol: 'map.realtime' },
    } } } })
    expect(h.container.textContent).toContain('MAP 直连需要原生工具')
    await click('原生工具')
    const reference = input('MAP 参考音频')!
    await h.type(reference, '/example/voice.wav')
    await act(async () => { reference.dispatchEvent(new Event('focusout', { bubbles: true })) })
    expect(save).toHaveBeenLastCalledWith({ voice: { live: { localRoutes: {
      [channelId]: { ...previous, protocol: 'map.realtime', toolMode: 'native', mapReferenceWav: '/example/voice.wav' },
    } } } })
    await changeProtocol('Moshi')
    expect(input('MAP 参考音频')).toBeNull()
    expect(h.container.textContent).toContain('不提供用户转写或工具调用')
    expect(h.container.textContent).not.toContain('原生工具')
    await changeProtocol('PersonaPlex')
    expect(input('服务端音色')?.value).toBe('NATF2.pt')
    for (const [name, value] of [['服务端音色', 'NATM1.pt'], ['角色提示词', 'A science teacher']]) {
      const el = input(name)!
      await h.type(el, value)
      await act(async () => { el.dispatchEvent(new Event('focusout', { bubbles: true })) })
    }
    expect(save).toHaveBeenLastCalledWith({ voice: { live: { localRoutes: {
      [channelId]: { ...previous, protocol: 'personaplex', toolMode: 'native', mapReferenceWav: '/example/voice.wav',
        personaVoice: 'NATM1.pt', personaPrompt: 'A science teacher' },
    } } } })
    await changeProtocol('双工 16k')
    expect(input('角色提示词')).toBeNull()
    expect(h.container.textContent).toContain('原生工具')
    await click('自动识别')
    expect(save.mock.calls.at(-1)?.[0].voice?.live?.localRoutes?.[channelId]?.toolMode).toBe('auto')
    const probe = vi.fn(async () => ({ status: 'unknown', models: [], owned: false,
      liveCapabilities: { source: 'handshake', tools: true, transcription: false, video: true } }))
    const autoVideo = [...h.container.querySelectorAll('button')].find(b =>
      b.textContent === '自动' && b.parentElement?.textContent?.includes('支持共享画面'))
    await h.click(autoVideo ?? null)
    expect(save.mock.calls.at(-1)?.[0].voice?.live?.localRoutes?.[channelId]?.video).toBe('auto')
    const liveCallModels = [{ channelId, model, video: true, automaticVoice: false, fixedVoice: true }]
    Object.assign(window.workbench, { localRuntime: probe,
      getModalitySettings: async () => ({ ...settings, voice: { ...voice, liveCallModels } }),
    })
    await click('检测能力')
    expect(probe).toHaveBeenCalledWith({ action: 'probeLive', provider: channelId, model, baseUrl: channel.baseUrl })
    expect(h.container.textContent).toContain('握手声明')
    expect(h.container.textContent).toContain('用户转写 不支持')
    expect(getVoicePersonalPreferences().liveCallModels).toEqual(liveCallModels)
  })

  it('checks an existing local service and stores limits for one model without changing the selected call', async () => {
    const channelId = 'local-8098'
    const model = 'unknown-video'
    const baseUrl = 'http://127.0.0.1:8098/v1'
    const voice = { channels: {}, speechToText: {}, live: { execution: 'openai',
      localRoutes: { [channelId]: { model, protocol: 'duplex', toolMode: 'native', video: true } } } }
    const save = vi.fn(async () => ({ voice }))
    const probe = vi.fn(async () => ({ ...online, liveCapabilities: {
      source: 'handshake', video: true, maxVideoFps: 5, chunkPeriodMs: 200, maxVideoLongEdge: 1280,
    } }))
    Object.assign(window.workbench, {
      loadConfig: async () => ({ providers: { [channelId]: { baseUrl, apiKeys: [], localRuntime: {
        engine: 'generation', generationProtocol: 'live', startup: 'connect', generationModels: { [model]: { kind: 'live', enabled: true } },
      } } } }),
      getModalitySettings: async () => ({ voice }), setModalitySettings: save, localRuntime: probe,
    })
    await h.render('exec')
    await click('本地模型')
    await click('地爬接入 · ' + model)
    const dialog = h.container.querySelector('[role="dialog"][aria-label="地爬接入"]')!
    expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="实时协议"]')?.value).toBe('duplex')
    await click('检测能力')
    expect(probe).toHaveBeenCalledWith({ action: 'probeLive', provider: channelId, model, baseUrl })
    expect(dialog.textContent).toContain('5 FPS')
    expect(dialog.textContent).toContain('200 ms')
    await h.type(input('视觉帧率上限（FPS）'), '2')
    await h.type(input('画面长边 (px)'), '960')
    await h.click(dialog.querySelector('button[type="submit"]'))
    expect(save).toHaveBeenCalledWith({ voice: { live: { modelProfile: {
      channelId, model, protocol: 'duplex', toolMode: 'native', video: true, maxVideoFps: 2, maxVideoLongEdge: 960,
    } } } })
  })

  it('keeps registered remote calls scoped to the admitted model and excludes local probes', async () => {
    const channelId = 'api_my-service'
    const model = 'live-custom'
    const voice = { speechToText: {}, textToSpeech: {},
      channels: { [channelId]: { supportsLiveVoice: true, baseUrl: 'https://example.org/v1', localLiveModel: model } },
      live: { execution: channelId, modelProfiles: [{ channelId, model, providerId: 'my-service' }] },
      liveCallModels: [{ channelId, model, fixedVoice: true, automaticVoice: false, video: true }],
    }
    Object.assign(window.workbench, {
      getModalitySettings: async () => ({ imageGeneration: { execution: 'off' }, channels: { google: {}, openai: {} }, voice }),
      discoverModalityCatalog: async () => ({ channels: [{ channelId: 'my-service', governed: true, displayName: 'My service',
        models: [{ id: 'other', label: 'Other', capabilities: ['live'] }] }] }),
    })
    await h.render('route')
    await click('语音')
    expect(h.container.textContent).toContain(model)
    expect(h.container.textContent).not.toContain('检测能力')
    expect(h.container.textContent).not.toContain('MAP 参考音频')
  })
})
