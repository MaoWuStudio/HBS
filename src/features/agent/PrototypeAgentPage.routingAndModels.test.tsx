// SPDX-License-Identifier: MPL-2.0
import { useAgentPageHarness } from './test-support/agent-page-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { parseAuxiliarySettings, type AuxiliarySettings, type AuxiliarySnapshot } from '@shared/providers/auxiliaryRouting'
import type { WebSearchSettingsDto, WebSearchSettingsUpdatePayload } from '@shared/chat/workbenchProtocol'
import type { ModalitySettingsSnapshotDto, ModalitySettingsUpdatePayload } from '@shared/contracts/modalityRouting'
import { useWorkbenchStore, type ModelOption } from '@/store'

describe('PrototypeAgentPage — auxiliary, capability routing, and orchestrator', () => {
  const h = useAgentPageHarness()

  describe('auxiliary model settings', () => {
    const setup = () => {
      const data: AuxiliarySnapshot = {
        settings: parseAuxiliarySettings(),
        models: [
          { provider: 'a', channel: '云端', modelId: 'same', name: 'same', supportedTiers: ['high'], local: false },
          { provider: 'b', channel: '本机 B', modelId: 'same', name: 'same', supportedTiers: ['mid'], local: true },
        ],
      }
      const save = vi.fn(async (settings: AuxiliarySettings) => {
        data.settings = parseAuxiliarySettings(settings)
        return { ...data }
      })
      const test = vi.fn(async () => ({ ok: true }))
      Object.assign(window.workbench, { getAuxiliaryRouting: vi.fn(async () => ({ ...data })), setAuxiliaryRouting: save, testAuxiliaryRoute: test })
      return { data, save, test }
    }
    const action = (name: string) =>
      [...h.container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === name || item.getAttribute('aria-label') === name) ?? null
    const select = (name: string) => h.container.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!
    const choose = (name: string, value: string) => act(async () => {
      const picker = select(name)
      picker.value = value
      expect(picker.value).toBe(value)
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    })

    it('saves capability routing by installation and task without granting execution or probing', async () => {
      const { data, test } = setup()
      data.settings.groups.push({ id: 'g', name: 'Group', targets: [{ provider: 'a', modelId: 'same' }] })
      window.workbench.extensionsBackgroundTasks = vi.fn().mockResolvedValue({
        ok: true,
        value: [{
          installationId: 'book', pluginTitle: 'Notes', id: 'summary', title: 'Summary', capability: 'text.generate', enabled: true, authorized: false,
        }],
      })
      await h.render('route', '/agent?section=route&tab=plugins')
      await choose('文字生成', JSON.stringify(['a', 'same']))
      await choose('Notes · 文字生成 · 插件默认', JSON.stringify(['b', 'same']))
      expect(action('未获执行授权')).not.toBeNull()
      await choose('Notes · 文字生成 · Summary', 'group:g')
      expect(select('Notes · 文字生成 · Summary').value).toBe('group:g')
      await choose('Notes · 文字生成 · Summary', 'off')
      await h.click(action('保存更改'))
      expect(data.settings.routes).toMatchObject([
        { capability: 'text.generate', target: { provider: 'a' } },
        { installationId: 'book', target: { provider: 'b' } },
        { installationId: 'book', taskId: 'summary', mode: 'off' },
      ])
      expect(test).not.toHaveBeenCalled()
    })

    it('keeps the plugin tier and task draft separate from chat defaults and honors parent restrictions', async () => {
      const { data, test } = setup()
      const cloud = JSON.stringify(['a', 'same'])
      const local = JSON.stringify(['b', 'same'])
      const task = 'Notes · 结构化提取 · Keywords'
      window.workbench.extensionsBackgroundTasks = vi.fn().mockResolvedValue({ ok: true, value: [{
        installationId: 'book', pluginTitle: 'Notes', id: 'keywords', title: 'Keywords', capability: 'text.extract',
        enabled: true, authorized: true,
      }] })
      await h.render('exec', '/agent?section=exec&tab=auxiliary')
      await choose('输入预测', cloud)
      await h.render('route')
      await h.click(action('插件'))
      await h.click(action('模型档位'))
      await choose('插件模型档位 · 快速', local)
      await h.click(action('任务分配'))
      await choose(task, 'tier:fast')
      expect(select(task).getAttribute('aria-description')).toContain('本机 B')
      await choose('结构化提取', 'off')
      expect(select(task).disabled).toBe(true)
      expect(select(task).value).toBe('tier:fast')
      await h.click(action('结构化提取 · 恢复跟随默认辅助模型'))
      expect(select(task).disabled).toBe(false)
      await h.click(action('结构化提取 · 编辑'))
      await h.click(action('结构化提取 · 仅本机处理'))
      expect([...select(task).options].find(item => item.value === cloud)?.disabled).toBe(true)
      await h.click(action('保存更改'))
      expect(data.settings.tasks.prediction).toEqual({ mode: 'original' })
      expect(data.settings.routes).toContainEqual(expect.objectContaining({ taskId: 'keywords', mode: 'tier', tier: 'fast' }))
      await h.click(action('辅助模型'))
      expect(select('输入预测').value).toBe(cloud)
      await choose('上下文压缩', local)
      await h.click(action('输入预测 · 恢复跟随会话模型'))
      await h.click(action('保存更改'))
      expect(data.settings.tasks).toMatchObject({ prediction: { mode: 'session' }, compaction: { mode: 'model', target: { provider: 'b' } } })
      expect(data.settings.routes).toContainEqual(expect.objectContaining({ capability: 'text.extract', localOnly: true }))
      expect(test).not.toHaveBeenCalled()
    })

    it('separates a registered purpose from a similarly named task and retains a narrower local boundary', async () => {
      const { data } = setup()
      const local = { provider: 'b', modelId: 'same' }
      data.modalities = { 'text.generate': {
        installations: [{ installationId: 'book', label: 'Notes' },
          { installationId: 'book', purposeId: 'summary', label: 'Notes · Writer', eligible: [local] }], candidates: [],
      } }
      window.workbench.extensionsBackgroundTasks = vi.fn().mockResolvedValue({ ok: true, value: [{
        installationId: 'book', pluginTitle: 'Notes', id: 'summary', title: 'Summary', capability: 'text.generate',
        enabled: true, authorized: true,
      }] })
      await h.render('route', '/agent?section=route&tab=auxiliary&installationId=book&taskId=summary')
      const purpose = 'Notes · 文字生成 · Writer'
      expect([...select(purpose).options].find(item => item.value === '["a","same"]')).toBeUndefined()
      await choose(purpose, '["b","same"]')
      await choose('Notes · 文字生成 · Summary', 'off')
      await h.click(action(purpose + ' · 编辑'))
      await h.click(action(purpose + ' · 仅本机处理'))
      await h.click(action(purpose + ' · 恢复跟随插件默认'))
      await h.click(action('保存更改'))
      expect(data.settings.routes).toContainEqual(expect.objectContaining({ taskId: 'summary', mode: 'off' }))
      expect(data.settings.routes).toContainEqual(expect.objectContaining({ purposeId: 'summary', mode: 'inherit', localOnly: true }))
    })

    it('keeps discovery unrouted until a model is configured and preserves its separate local policy', async () => {
      const { data, test } = setup()
      await h.render('route', '/agent?section=route&tab=auxiliary')
      expect(select('需求识别').value).toBe('inherit')
      expect(select('需求识别').getAttribute('aria-description')).toContain('未选择辅助模型时不分析消息')
      await h.click(action('需求识别 · 编辑'))
      await h.click(action('需求识别 · 仅本机处理'))
      await choose('需求识别', JSON.stringify(['b', 'same']))
      await choose('需求识别 · 推理强度', 'mid')
      await h.click(action('保存更改'))
      expect(data.settings.tasks.discovery).toMatchObject({ mode: 'model', localOnly: true, thinkingTier: 'mid', target: { provider: 'b' } })
      expect(test).not.toHaveBeenCalled()
      await h.changeLocale('en-US')
      expect(select('Needs discovery').value).toBe(JSON.stringify(['b', 'same']))
    })

    it('keeps plugin media defaults implicit, links to the source and hides unresolved automatic matches', async () => {
      const { data, test } = setup()
      data.modalities = {
        'image.generate': {
          provider: 'openai', model: 'gpt-image-2', candidates: [{ provider: 'openai', modelId: 'gpt-image-2', local: false }],
          installations: [{ installationId: 'video', label: 'Video' }],
        },
        'video.generate': { candidates: [], reason: 'missing_channel', installations: [{ installationId: 'video', label: 'Video' }] },
        'speech.synthesize': { candidates: [], reason: 'manual_only', installations: [{ installationId: 'video', label: 'Video' }] },
      }
      window.workbench.extensionsBackgroundTasks = vi.fn().mockResolvedValue({ ok: true, value: [] })
      await h.render('route', '/agent?section=route&tab=plugins')
      expect(select('图像生成')).toBeNull()
      expect(select('Video · 图像生成').value).toBe('inherit')
      expect(h.container.textContent).not.toMatch(/原有路由|暂不可用|渠道或模型已不可用/)
      await h.click(action('查看视频设置'))
      expect(h.container.textContent).toContain('默认生视频模型')
      expect(h.container.textContent).not.toContain('视频渠道不可用')
      await h.click(action('插件'))
      await choose('添加用途', 'image.generate')
      await choose('图像生成', 'off')
      expect(select('Video · 图像生成').disabled).toBe(true)
      await h.click(action('图像生成 · 恢复跟随生图设置'))
      expect(select('Video · 图像生成').disabled).toBe(false)
      expect(test).not.toHaveBeenCalled()
    })

    it('reuses ordered channel-specific choices across both tabs, and tests only the explicit local candidate', async () => {
      const { save, test, data } = setup()
      await h.render('exec')
      await h.click(action('辅助模型'))
      await h.click(action('新建组合'))
      await h.type(h.container.querySelector('input[aria-label="组合名称"]'), '专用')
      expect(action('保存更改')?.disabled).toBe(true)
      await choose('添加候选模型', JSON.stringify(['a', 'same']))
      expect(select('添加候选模型').options.length).toBe(2)
      await choose('添加候选模型', JSON.stringify(['b', 'same']))
      await h.click(action('上移 · 本机 B · same'))
      const value = [...select('默认辅助模型').options].find((item) => item.textContent === '专用')!.value
      await choose('默认辅助模型', value)
      await h.render('route')
      await h.click(action('辅助模型'))
      expect(select('默认辅助模型').value).toBe(value)
      await h.click(action('Dream 记忆整理 · 编辑'))
      await h.click(action('Dream 记忆整理 · 仅本机处理'))
      await choose('Dream 记忆整理 · 推理强度', 'mid')
      expect(h.container.textContent).toContain('仅限本机，已排除远端模型')
      expect(test).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
      await h.click(action('测试推理'))
      expect(test).toHaveBeenCalledWith({ provider: 'b', modelId: 'same', thinkingTier: 'mid' }, true)
      expect(h.container.textContent).toContain('推理成功')
      await choose('上下文压缩', 'inherit')
      expect([...select('上下文压缩').options].map(option => option.value)).toEqual(['session', 'inherit', '["a","same"]', '["b","same"]'])
      expect(select('上下文压缩').getAttribute('aria-description')).toContain('保留原推理，仅用首选')
      await choose('主动研究评估', 'original')
      await h.click(action('保存更改'))
      expect(save).toHaveBeenCalledOnce()
      expect(data.settings).toMatchObject({
        groups: [{ name: '专用', targets: [{ provider: 'b' }, { provider: 'a' }] }],
        tasks: { dream: { mode: 'inherit', localOnly: true, thinkingTier: 'mid' }, research: { mode: 'original' }, compaction: { mode: 'inherit' }, prediction: { mode: 'original' } },
      })
      await h.changeLocale('en-US')
      expect(select('Default auxiliary model').value).toBe(value)
      expect(h.container.textContent).toContain('Research evaluation')
    })

    it('keeps missing references visible, rejects stale saves and restores current choices', async () => {
      const { save, test, data } = setup()
      data.settings.default = { mode: 'group', groupId: 'lost' }
      await h.render('route', '/agent?section=route&tab=auxiliary')
      expect(action('组合已移除，请重新选择')).not.toBeNull()
      expect(select('默认辅助模型').value).toBe('group:lost')
      await choose('主动研究评估', JSON.stringify(['a', 'same']))
      await h.render('exec')
      await h.click(action('辅助模型'))
      expect(select('主动研究评估').value).toBe(JSON.stringify(['a', 'same']))
      data.settings = parseAuxiliarySettings()
      await h.click(action('保存更改'))
      expect(h.container.textContent).toContain('设置已在别处更新')
      expect(save).not.toHaveBeenCalled()
      expect(test).not.toHaveBeenCalled()
      await h.click(action('取消更改'))
      expect(select('默认辅助模型').value).toBe('original')
      expect(select('主动研究评估').value).toBe('inherit')
    })

    it('shows unsupported settings and drops stale inference test results after a channel change', async () => {
      const { data } = setup()
      data.settings.default = { mode: 'model', target: { provider: 'b', modelId: 'same' }, localOnly: true, thinkingTier: 'high' }
      let settle!: (result: { ok: boolean }) => void
      const run = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { settle = resolve }))
      Object.assign(window.workbench, { testAuxiliaryRoute: run })
      await h.render('route', '/agent?section=route&tab=auxiliary')
      await h.click(action('Dream 记忆整理 · 编辑'))
      expect(h.container.textContent).toContain('不支持此推理强度')
      expect(action('测试推理')).toBeNull()
      await choose('Dream 记忆整理 · 推理强度', 'mid')
      expect(action('Dream 记忆整理 · 仅本机处理')?.disabled).toBe(true)
      await h.click(action('测试推理'))
      await choose('Dream 记忆整理', JSON.stringify(['a', 'same']))
      await act(async () => settle({ ok: true }))
      expect(h.container.textContent).not.toContain('推理成功')
      expect(h.container.textContent).toContain('推理强度 · 高')
      expect(run).toHaveBeenCalledOnce()
    })
  })

  describe('web search, voice, and image modality routing', () => {
    const parameterButton = (level: string) => h.container.querySelector<HTMLButtonElement>(`[data-scope="${level}"] .gen-adjust`)
    const dialog = () => h.container.querySelector<HTMLDialogElement>('.gen-parameters[open]')!
    const field = (key: string) => dialog().querySelector<HTMLElement>(`[data-field="${key}"]`)!
    const fieldValue = (key: string) => field(key).querySelector<HTMLInputElement | HTMLSelectElement>('input, select')!
    const chooseValue = (key: string, value: string) => act(async () => {
      const node = fieldValue(key)
      node.value = value
      expect(node.value).toBe(value)
      node.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const commit = () => h.click(dialog().querySelector('[type=submit]'))
    const configure = (current: NonNullable<ModalitySettingsSnapshotDto['videoGeneration']>, metadata: Record<string, unknown> = {}) => {
      const settings: ModalitySettingsSnapshotDto = {
        imageGeneration: { execution: 'google', preferenceRecognized: true, googleModel: 'gemini-3.1-flash-image', openaiModel: '' },
        channels: {
          google: { providerId: 'google', configured: true, hasEnabledApiKey: true, protocol: 'google_native', supportsImageGeneration: true, supportsImageEdit: true },
          openai: { providerId: 'openai', configured: false, hasEnabledApiKey: false, protocol: 'unconfigured', supportsImageGeneration: false, supportsImageEdit: false },
        },
        videoGeneration: current,
      }
      const update = vi.fn(async (patch: ModalitySettingsUpdatePayload) => ({
        ...settings, imageGeneration: { ...settings.imageGeneration, ...patch.imageGeneration },
      }))
      const patch = vi.fn(async ({ sessionId, patch }: { sessionId: string; patch: { set: Record<string, unknown> } }) =>
        ({ sessionId, metadata: { ...metadata, ...patch.set }, updatedAt: 2 }))
      Object.assign(window.workbench, {
        getModalitySettings: vi.fn(async () => settings), setModalitySettings: update, patchSessionState: patch,
      })
      useWorkbenchStore.setState({
        sessions: [{ id: 'clip', title: '会话', messageCount: 0, metadata, createdAt: 1, updatedAt: 1 }], currentSessionId: 'clip',
      })
      return { update, patch }
    }

    it('keeps generation parameters out of the routing row and saves only overrides for the chosen image model', async () => {
      const { update } = configure({ execution: 'auto' })
      await h.render('route', '/agent?section=route&tab=image')
      await h.click(parameterButton('global'))
      expect(dialog().textContent).not.toMatch(/背景模式|质量|GIF|SVG|8K/)
      expect(dialog().textContent).toContain('0.5K')
      await chooseValue('imageSize', '2K')
      await h.click(dialog().querySelector('[aria-label="关闭"]'))
      expect(update).not.toHaveBeenCalled()
      await h.click(parameterButton('global'))
      await chooseValue('imageSize', '2K')
      await commit()
      const target = { channelId: 'google', model: 'gemini-3.1-flash-image' }
      expect(update).toHaveBeenCalledExactlyOnceWith({ imageGeneration: { parameters: [{ ...target, values: { imageSize: '2K' } }] } })
      expect(dialog()).toBeNull()
      expect(h.container.querySelector('fieldset:has(.generation-choice)')!.textContent).not.toContain('2K')
      await h.click(parameterButton('agent'))
      expect(fieldValue('imageSize').value).toBe('2K')
      expect(field('imageSize').textContent).toContain('全局默认')
      await chooseValue('imageSize', '4K')
      await h.click(field('imageSize').querySelector('.aux-icon'))
      expect(fieldValue('imageSize').value).toBe('2K')
      await chooseValue('imageSize', '')
      await commit()
      expect(h.mocks.savedProfiles.mock.calls.at(-1)?.[0]).toContainEqual(expect.objectContaining({
        imageGenerationParameters: [{ ...target, values: { imageSize: null } }],
      }))
      expect(update).toHaveBeenCalledOnce()
    })

    it('keeps false and zero, honours a locked local resolution and restores a single field from creation', async () => {
      const target = { channelId: 'local-9211', model: 'wan-2' }
      const { patch, update } = configure({ execution: 'auto' }, {
        generationDefaults: { video: target, parameters: { video: [{ ...target, values: { durationSec: 6, resolution: '720p' } }] } },
        videoGenerationParameters: [{ ...target, values: { durationSec: 8, generateAudio: false } }],
      })
      window.workbench.discoverModalityCatalog = vi.fn().mockResolvedValue({ channels: [{
        channelId: target.channelId, displayName: 'Local', providerFamily: 'openai', local: true,
        generationOnly: true, configured: true, hasEnabledApiKey: true, supportsVideoGeneration: true,
        models: [{ id: target.model, label: 'Wan', capabilities: ['video'],
          localGeneration: { kind: 'video', enabled: true, locked: true, seed: 0, resolution: '1080p' } }],
      }] })
      await h.render('route', '/agent?section=route&tab=video')
      expect(parameterButton('global')).toBeNull()
      await h.click(parameterButton('session'))
      expect(fieldValue('resolution').disabled).toBe(true)
      expect(fieldValue('resolution').value).toBe('1080p')
      expect(fieldValue('seed').value).toBe('0')
      expect(fieldValue('generateAudio').value).toBe('false')
      await h.click(field('durationSec').querySelector('.aux-icon'))
      expect(field('durationSec').textContent).toContain('创建时保留')
      expect(fieldValue('durationSec').value).toBe('6')
      await commit()
      expect(patch).toHaveBeenCalledExactlyOnceWith({ sessionId: 'clip', patch: { set: {
        videoGenerationParameters: [{ ...target, values: { generateAudio: false } }],
      } } })
      expect(update).not.toHaveBeenCalled()
    })

    it('shows only supported Omni choices and leaves the draft editable after a failed save', async () => {
      const { update } = configure({ execution: 'google', model: 'gemini-omni-1.2-flash' })
      await h.render('route', '/agent?section=route&tab=video')
      await h.click(parameterButton('global'))
      expect(field('generateAudio')).toBeNull()
      expect(field('aspectRatio').textContent).not.toContain('1:1')
      await h.type(field('durationSec').querySelector('input'), '16')
      expect(dialog().querySelector<HTMLButtonElement>('[type=submit]')?.disabled).toBe(true)
      await h.type(field('durationSec').querySelector('input'), '6')
      update.mockRejectedValueOnce(new Error('save_failed'))
      await commit()
      expect(dialog().querySelector('[role=alert]')?.textContent).toContain('保存失败')
      expect(fieldValue('durationSec').value).toBe('6')
      await commit()
      expect(update).toHaveBeenCalledTimes(2)
      expect(dialog()).toBeNull()
    })

    it.each(['fixed', 'auto'])('adopts the current %s agent settings without carrying over fields removed since creation', async mode => {
      const target = { channelId: 'volcengine', model: 'doubao-seedance-2-0' }
      const route = mode === 'fixed' ? target : 'auto'
      const { patch } = configure({
        execution: mode === 'fixed' ? 'volcengine' : 'auto',
        ...(mode === 'fixed' && target),
        parameters: [{ ...target, values: { resolution: '1080p', generateAudio: false } }],
      }, {
        agentId: 'custom',
        generationDefaults: { video: route, parameters: { video: [{ ...target, values: { durationSec: 6, resolution: '720p' } }] } },
      })
      await h.render('route', '/agent?section=route&tab=video')
      await h.click(h.container.querySelector('[data-scope=session] .aux-source'))
      await h.click(h.container.querySelector('.aux-popup .hbs-button'))
      expect(patch).toHaveBeenCalledWith({ sessionId: 'clip', patch: { set: {
        videoGenerationRoute: route,
        videoGenerationParameters: [{ ...target, values: { durationSec: null, resolution: '1080p', generateAudio: false } }],
      } } })
      await h.click(h.container.querySelector('[data-scope=session] .aux-actions button'))
      expect(patch).toHaveBeenLastCalledWith({ sessionId: 'clip', patch: { set: { videoGenerationRoute: null, videoGenerationParameters: [] } } })
    })

    it.each(['off', 'other'])('restores the original target from %s without erasing another model’s settings', async mode => {
      const original = { channelId: 'volcengine', model: 'doubao-seedance-2-0' }
      const other = { channelId: 'local-9100', model: 'wan' }
      const saved = { ...other, values: { durationSec: 7, seed: 0 } }
      const { patch } = configure({ execution: 'auto' }, {
        generationDefaults: { video: original, parameters: { video: [{ ...original, values: { durationSec: 6 } }] } },
        videoGenerationRoute: mode === 'off' ? 'off' : other,
        videoGenerationParameters: [{ ...original, values: { durationSec: 12 } }, saved],
      })
      await h.render('route', '/agent?section=route&tab=video')
      if (mode === 'off') expect(parameterButton('session')).toBeNull()
      await h.click(h.container.querySelector('[data-scope=session] .aux-actions button'))
      expect(patch).toHaveBeenCalledExactlyOnceWith({ sessionId: 'clip',
        patch: { set: { videoGenerationRoute: null, videoGenerationParameters: [saved] } } })
      await h.click(parameterButton('session'))
      expect(fieldValue('durationSec').value).toBe('6')
    })

    it.each([['video', '视频', 'wan-2', 'Wan Local'], ['model3d', '3D', 'mesh-local', 'Mesh Local'], ['audio', '音频', 'custom-sound-v3', 'Audio Local']] as const)(
      'preserves %s conversation creation state across local model selection and per-chat reset',
      async (kind, label, id, displayName) => {
        const routeKey = kind + 'GenerationRoute'
        const channelId = 'local-9211'
        const settings: ModalitySettingsSnapshotDto = {
          imageGeneration: { execution: 'auto', preferenceRecognized: true, googleModel: '', openaiModel: '' },
          channels: {
            google: { providerId: 'google', configured: false, hasEnabledApiKey: false, protocol: 'unconfigured', supportsImageGeneration: false, supportsImageEdit: false },
            openai: { providerId: 'openai', configured: false, hasEnabledApiKey: false, protocol: 'unconfigured', supportsImageGeneration: false, supportsImageEdit: false },
          },
          videoGeneration: { execution: 'auto' }, model3dGeneration: { execution: 'auto' },
          videoRoute: { reason: 'missing_channel' }, model3dRoute: { reason: 'missing_model' },
        }
        const set = vi.fn(async (patch: ModalitySettingsUpdatePayload) => Object.assign({}, settings, patch))
        const metadata = { generationDefaults: { [kind]: 'auto' } }
        const patch = vi.fn(async ({ sessionId, patch }: { sessionId: string; patch: { set: Record<string, unknown> } }) =>
          ({ sessionId, metadata: { ...metadata, ...patch.set }, updatedAt: 2 }))
        let notify!: Parameters<typeof window.workbench.onConfigAck>[0]
        Object.assign(window.workbench, {
          onConfigAck: (listener: typeof notify) => { notify = listener; return () => {} },
          getModalitySettings: vi.fn(async () => settings),
          setModalitySettings: set, patchSessionState: patch,
          discoverModalityCatalog: vi.fn(async () => ({ updatedAt: 1, channels: [{
            channelId, displayName: 'Local', providerFamily: 'openai', isRelay: false, local: true,
            configured: true, hasEnabledApiKey: true, generationOnly: true, governed: true,
            acceptsVideoModelId: kind === 'video', supportsVideoGeneration: kind === 'video', supportsModel3dGeneration: kind === 'model3d',
            models: [{ id, label: displayName, capabilities: [kind] }],
          }] })),
        })
        useWorkbenchStore.setState({
          sessions: [{ id: 'chat', title: '会话', messageCount: 0, metadata, createdAt: 1, updatedAt: 1 }], currentSessionId: 'chat',
        })
        await h.render('route', '/agent?section=route&tab=' + kind)
        const row = (level: string) => h.container.querySelector<HTMLElement>(`[data-scope="${level}"]`)!
        expect(h.container.textContent).toContain(label)
        expect(h.container.textContent).not.toMatch(/不可用|未验证|已就绪/)
        const reads = vi.mocked(window.workbench.discoverModalityCatalog).mock.calls.length
        await act(async () => notify({ success: true, message: '', modelCatalogInvalidated: true }))
        expect(window.workbench.discoverModalityCatalog).toHaveBeenCalledTimes(reads + 1)
        const chooseModel = async (level: string) => {
          await h.click(row(level).querySelector('.generation-picker'))
          const menu = document.querySelector<HTMLElement>('[data-modality-model-picker]')!
          await h.click(menu.querySelector(`[data-vendor-id="${channelId}"]`))
          expect(menu.querySelector('input')).toBeNull()
          await h.click([...menu.querySelectorAll('button')].find(b => b.textContent?.includes(displayName))!)
        }
        await chooseModel('global')
        expect(set).toHaveBeenCalledWith({ [kind + 'Generation']: { channelId, execution: channelId, model: id } })
        expect(row('agent').textContent).toContain(displayName)
        expect(row('session').textContent).toContain('创建时保留')
        expect(row('session').textContent).toContain('自动匹配')
        await chooseModel('session')
        expect(patch).toHaveBeenCalledWith({ sessionId: 'chat', patch: { set: { [routeKey]: { channelId, model: id } } } })
        await h.click(row('session').querySelector('.aux-actions button'))
        expect(patch).toHaveBeenLastCalledWith({ sessionId: 'chat', patch: { set: { [routeKey]: null } } })
        expect(row('session').textContent).toContain('创建时保留')
        expect(set).toHaveBeenCalledOnce()
      },
    )
    it('edits search defaults and a persistent session override independently, with compatibility and delegation notices', async () => {
      let settings: WebSearchSettingsDto = { activeProviderId: 'disabled', providers: [], execution: 'host', executionCompatibility: 'unrecognized' }
      const setSettings = vi.fn(async (update: WebSearchSettingsUpdatePayload) => {
        settings = { ...settings, ...(update.execution ? { execution: update.execution, executionCompatibility: 'recognized' as const } : {}) }
        return settings
      })
      const patchSession = vi.fn(async ({ sessionId, patch }) => ({ sessionId, updatedAt: 2, metadata: { retained: true, webSearchExecution: patch.set.webSearchExecution } }))
      Object.assign(window.workbench, { getWebSearchSettings: vi.fn(async () => settings), setWebSearchSettings: setSettings, patchSessionState: patchSession })
      useWorkbenchStore.setState({ currentSessionId: 'search-session', sessions: [{ id: 'search-session', title: 'Search', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: { webSearchExecution: 'provider', retained: true } }] })
      await h.render('route')
      expect(h.container.textContent).toContain('原值保留')
      for (const scope of ['全局默认', '智能体默认', '当前会话']) expect(h.container.textContent).toContain(scope)
      const delegationNotice = h.container.querySelector<HTMLButtonElement>('button[aria-label="关于搜索执行方式"]')
      expect(delegationNotice?.getAttribute('data-hbs-tooltip')).toContain('无法逐条预审')
      expect(delegationNotice?.getAttribute('data-hbs-tooltip')).toContain('收取工具费用')
      expect(delegationNotice?.getAttribute('data-hbs-tooltip')).toContain('DeepSeek 在自动模式下只使用已配置的自备搜索')
      const option = (name: string, scope: number) => [...h.container.querySelectorAll('button')].filter((button) => button.textContent?.trim() === name)[scope]
      expect(option('自动（按渠道）', 0)?.getAttribute('aria-description')).toContain('已有设置保持不变')
      expect(option('供应商搜索', 1)?.getAttribute('aria-description')).toContain('此智能体')
      expect(option('关闭搜索', 2)?.getAttribute('aria-description')).toContain('只修改当前会话')
      await h.click(option('自动（按渠道）', 0))
      expect(setSettings).toHaveBeenCalledExactlyOnceWith({ execution: 'auto' })
      expect(patchSession).not.toHaveBeenCalled()
      expect(h.mocks.savedProfiles).not.toHaveBeenCalled()
      await h.click(option('自备搜索', 1))
      expect(h.mocks.savedProfiles).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id: 'custom', webSearchExecution: 'host', future: { retained: true } })]))
      await h.click(option('关闭搜索', 2))
      expect(patchSession).toHaveBeenCalledExactlyOnceWith({ sessionId: 'search-session', patch: { set: { webSearchExecution: 'off' } } })
      expect(useWorkbenchStore.getState().sessions[0].metadata).toEqual({ webSearchExecution: 'off', retained: true })
      expect(setSettings).toHaveBeenCalledTimes(1)
      await h.changeLocale('en-US')
      expect(h.container.textContent).toContain('Default external search service')
      expect(h.container.textContent).toContain('Agent default')
      expect(option('Auto by channel', 0)?.getAttribute('aria-description')).toContain('Existing choices stay unchanged')
    })

    it('shows external search services as channel rows and saves a key from the dialog without changing the active service', async () => {
      const audit = { logProviderId: true, logResultCount: true, logQueryText: false }
      let settings: WebSearchSettingsDto = {
        activeProviderId: 'brave',
        execution: 'host',
        providers: [
          { providerId: 'brave', displayName: 'Brave Search', status: 'enabled', hasApiKey: true, endpointHost: 'api.search.brave.com', maxResults: 5, audit },
          { providerId: 'tavily', displayName: 'Tavily', status: 'disabled', hasApiKey: false, maxResults: 5, audit },
        ],
      }
      const setSettings = vi.fn(async (payload: WebSearchSettingsUpdatePayload) => {
        settings = {
          ...settings,
          providers: settings.providers.map((provider) => (payload.providers?.some((entry) => entry.providerId === provider.providerId && entry.apiKey)
            ? { ...provider, hasApiKey: true, status: 'enabled' as const }
            : provider)),
        }
        return settings
      })
      Object.assign(window.workbench, { getWebSearchSettings: vi.fn(async () => settings), setWebSearchSettings: setSettings, readWebSearchApiKey: vi.fn().mockResolvedValue(null), testWebSearchConnection: vi.fn() })
      await h.render('route')
      const rows = () => [...h.container.querySelectorAll<HTMLButtonElement>('button')]
      expect(rows().find((button) => button.textContent?.includes('Brave Search'))?.textContent).toContain('已选用')
      expect(h.container.textContent).toContain('默认外部搜索服务')
      expect(h.container.textContent).not.toContain('已配置 · 未测试')
      const tavily = rows().find((button) => button.textContent?.includes('Tavily'))!
      expect(tavily.textContent).toContain('已停用')
      await h.click(tavily)
      const dialog = () => h.container.querySelector<HTMLElement>('[data-screen-label="搜索服务设置"]')
      expect(dialog()?.textContent).toContain('Tavily')
      expect(dialog()?.textContent).toContain('「默认外部搜索服务」')
      expect(dialog()?.textContent).toContain('尚未配置密钥')
      expect(dialog()?.textContent).not.toContain('端点由服务商固定，不可改')
      expect(dialog()?.textContent).not.toContain('每次搜索返回给模型的条数')
      const key = dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!
      await h.type(key, 'tv-key')
      const count = dialog()!.querySelector<HTMLInputElement>('input[aria-label="结果数量"]')!
      await h.type(count, '20')
      expect(count.validity.rangeOverflow).toBe(false)
      await h.render('hooks')
      expect(dialog()).toBeNull()
      await h.render('route')
      expect(dialog()!.querySelector<HTMLInputElement>('input[aria-label="结果数量"]')!.value).toBe('20')
      await h.click([...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === '保存') ?? null)
      expect(setSettings).toHaveBeenCalledExactlyOnceWith({ providers: [{ providerId: 'tavily', status: 'enabled', maxResults: 20, apiKey: 'tv-key' }] })
      expect(dialog()).toBeNull()
      expect(h.container.textContent).not.toContain('已配置 · 未测试')
      await h.click(rows().find((button) => button.textContent?.trim() === '＋ 添加服务') ?? null)
      expect(dialog()?.textContent).toContain('已支持的搜索服务都已添加')
    })

    it('tests a saved non-default search service directly from its dialog without writing settings', async () => {
      const audit = { logProviderId: true, logResultCount: true, logQueryText: false }
      const settings: WebSearchSettingsDto = {
        activeProviderId: 'brave',
        execution: 'auto',
        providers: [
          { providerId: 'brave', displayName: 'Brave Search', status: 'enabled', hasApiKey: true, runtimeAvailable: true, maxResults: 5, audit },
          { providerId: 'exa', displayName: 'Exa Search', status: 'enabled', hasApiKey: true, runtimeAvailable: true, maxResults: 5, audit },
        ],
      }
      const save = vi.fn()
      const test = vi.fn().mockResolvedValue({ providerId: 'exa', status: 'completed', category: 'ok', safeSummary: 'Exa fixture succeeded' })
      Object.assign(window.workbench, { getWebSearchSettings: vi.fn(async () => settings), setWebSearchSettings: save, readWebSearchApiKey: vi.fn().mockResolvedValue(null), testWebSearchConnection: test })
      await h.render('route')
      await h.click([...h.container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Exa Search'))!)
      const dialog = h.container.querySelector<HTMLElement>('[data-screen-label="搜索服务设置"]')!
      const testButton = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === '测试')!
      expect(testButton).toBeDefined()
      expect(testButton.disabled).toBe(false)
      await h.click(testButton)
      expect(test).toHaveBeenCalledExactlyOnceWith({ providerId: 'exa' })
      expect(save).not.toHaveBeenCalled()
      expect(settings.activeProviderId).toBe('brave')
      expect(dialog.textContent).toContain('Exa fixture succeeded')
    })

    it('hides retired/testing services, displays the effective endpoint, and distinguishes saved credentials from a successful test', async () => {
      const audit = { logProviderId: true, logResultCount: true, logQueryText: false }
      const settings: WebSearchSettingsDto = {
        activeProviderId: 'bing',
        execution: 'host',
        providers: [
          { providerId: 'bing', displayName: 'Bing Search', status: 'enabled', hasApiKey: true, runtimeAvailable: false, maxResults: 5, audit },
          { providerId: 'mock', displayName: 'Mock Search', status: 'enabled', hasApiKey: false, runtimeAvailable: false, maxResults: 5, audit },
          { providerId: 'serper', displayName: 'Serper Search', status: 'enabled', hasApiKey: true, runtimeAvailable: true, endpoint: 'https://google.serper.dev/search', maxResults: 5, audit },
          { providerId: 'tavily', displayName: 'Tavily Search', status: 'enabled', hasApiKey: true, runtimeAvailable: true, endpoint: 'https://api.tavily.com/search', maxResults: 5, audit },
        ],
      }
      const save = vi.fn()
      const test = vi.fn()
        .mockResolvedValueOnce({ providerId: 'serper', status: 'failed', category: 'auth', safeSummary: 'Invalid key' })
        .mockResolvedValueOnce({ providerId: 'serper', status: 'completed', category: 'ok', safeSummary: 'Connected' })
      Object.assign(window.workbench, { getWebSearchSettings: vi.fn(async () => settings), setWebSearchSettings: save, readWebSearchApiKey: vi.fn().mockResolvedValue(null), testWebSearchConnection: test })
      await h.render('route')
      expect(h.container.textContent).toContain('配置和密钥已保留')
      const rows = () => [...h.container.querySelectorAll<HTMLButtonElement>('button')]
      expect(rows().some((button) => button.textContent?.includes('Mock Search'))).toBe(false)
      await h.click(rows().find((button) => button.textContent?.includes('Serper Search'))!)
      const dialog = h.container.querySelector<HTMLElement>('[data-screen-label="搜索服务设置"]')!
      expect(dialog.textContent).not.toContain('Bing Search')
      expect(dialog.textContent).not.toContain('Mock Search')
      expect(dialog.textContent).toContain('https://google.serper.dev/search')
      expect(dialog.textContent).not.toContain('已配置 · 未测试')
      expect(dialog.textContent).not.toContain('测试成功')
      const testButton = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === '测试')!
      await h.click(testButton)
      expect(dialog.textContent).toContain('测试失败')
      await h.click(testButton)
      expect(dialog.textContent).toContain('测试成功')
      const count = dialog.querySelector<HTMLInputElement>('input[aria-label="结果数量"]')!
      await h.type(count, '10')
      expect(dialog.textContent).not.toContain('测试成功')
      expect(testButton.disabled).toBe(true)
      expect(save).not.toHaveBeenCalled()
      expect(settings.activeProviderId).toBe('bing')
    })

    it('keeps configured disabled providers selectable and turns search off without disabling a different service', async () => {
      const audit = { logProviderId: true, logResultCount: true, logQueryText: false }
      let settings: WebSearchSettingsDto = {
        activeProviderId: 'exa',
        execution: 'host',
        providers: [
          { providerId: 'disabled', displayName: 'Disabled', status: 'disabled', hasApiKey: false, runtimeAvailable: false, maxResults: 5, audit },
          { providerId: 'brave', displayName: 'Brave Search', status: 'enabled', hasApiKey: true, runtimeAvailable: true, maxResults: 5, audit },
          { providerId: 'exa', displayName: 'Exa Search', status: 'enabled', hasApiKey: true, runtimeAvailable: true, maxResults: 5, audit },
          { providerId: 'tavily', displayName: 'Tavily Search', status: 'disabled', hasApiKey: true, runtimeAvailable: true, maxResults: 5, audit },
        ],
      }
      const save = vi.fn(async (input: WebSearchSettingsUpdatePayload) => {
        settings = { ...settings, activeProviderId: input.activeProviderId ?? settings.activeProviderId }
        return settings
      })
      Object.assign(window.workbench, { getWebSearchSettings: vi.fn(async () => settings), setWebSearchSettings: save, readWebSearchApiKey: vi.fn().mockResolvedValue(null) })
      await h.render('route')
      const button = (label: string) => [...h.container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === label) ?? null
      await h.click(button('Exa Search'))
      expect(button('Tavily Search（已停用，选择后启用）')).not.toBeNull()
      await h.click(button('不使用外部搜索'))
      expect(save).toHaveBeenLastCalledWith({ activeProviderId: 'disabled' })
      await h.click(button('不使用外部搜索'))
      await h.click(button('Tavily Search（已停用，选择后启用）'))
      expect(save).toHaveBeenLastCalledWith({ activeProviderId: 'tavily', providers: [{ providerId: 'tavily', status: 'enabled', maxResults: 5 }] })
      expect(settings.providers.find((item) => item.providerId === 'brave')?.status).toBe('enabled')
    })

    it('does not display a late test result under another search service after switching the dialog', async () => {
      const audit = { logProviderId: true, logResultCount: true, logQueryText: false }
      const settings: WebSearchSettingsDto = {
        activeProviderId: 'brave',
        execution: 'auto',
        providers: [
          { providerId: 'brave', displayName: 'Brave Search', status: 'enabled', hasApiKey: true, runtimeAvailable: true, maxResults: 5, audit },
          { providerId: 'exa', displayName: 'Exa Search', status: 'enabled', hasApiKey: true, runtimeAvailable: true, maxResults: 5, audit },
        ],
      }
      let finish!: (result: unknown) => void
      const test = vi.fn().mockImplementation(() => new Promise((resolve) => { finish = resolve }))
      const save = vi.fn()
      Object.assign(window.workbench, { getWebSearchSettings: vi.fn(async () => settings), setWebSearchSettings: save, readWebSearchApiKey: vi.fn().mockResolvedValue(null), testWebSearchConnection: test })
      await h.render('route')
      await h.click([...h.container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Exa Search'))!)
      const dialog = () => h.container.querySelector<HTMLElement>('[data-screen-label="搜索服务设置"]')!
      await h.click([...dialog().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === '测试')!)
      expect(test).toHaveBeenCalledExactlyOnceWith({ providerId: 'exa' })
      await h.click([...dialog().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Brave Search'))!)
      await act(async () => finish({ providerId: 'exa', status: 'completed', category: 'ok', safeSummary: 'Late Exa fixture result' }))
      expect(dialog().textContent).not.toContain('Late Exa fixture result')
      expect([...dialog().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === '测试')?.disabled).toBe(false)
      expect(save).not.toHaveBeenCalled()
    })

    it('configures image generation routing across global, profile, and session scopes', async () => {
      const webSearchSnapshot: WebSearchSettingsDto = {
        execution: 'auto',
        activeProviderId: 'disabled',
        providers: [{
          providerId: 'deepseek',
          displayName: 'DeepSeek Search',
          status: 'disabled',
          hasApiKey: true,
          hasDedicatedApiKey: false,
          reusesChannelApiKey: true,
          runtimeAvailable: true,
          endpoint: 'https://api.deepseek.com/v1/tools/search',
          endpointHost: 'api.deepseek.com',
          maxResults: 5,
          audit: { logProviderId: true, logResultCount: true, logQueryText: false },
        }],
      }
      let modalitySnapshot: ModalitySettingsSnapshotDto = {
        imageGeneration: {
          execution: 'auto', preferenceRecognized: true, openaiModel: 'gpt-image-2.6-sunburst', googleModel: 'gemini-nano-banana-2.1',
        },
        channels: {
          google: { providerId: 'google', configured: true, hasEnabledApiKey: true, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/', protocol: 'google_native', supportsImageGeneration: true, supportsImageEdit: true },
          openai: { providerId: 'openai', configured: true, hasEnabledApiKey: true, baseUrl: 'https://relay.example.com/v1', protocol: 'openai_compatible_relay', supportsImageGeneration: true, supportsImageEdit: false },
        },
        voice: {
          speechToText: { execution: 'auto', preferenceRecognized: true, googleModel: 'gemini-3.5-transcribe', openaiModel: 'gpt-transcribe' },
          textToSpeech: { execution: 'auto', preferenceRecognized: true, googleModel: 'gemini-3.8-flash-tts', openaiModel: 'gpt-realtime-2.1-mini', deepseekVoice: 'stella', googleVoice: 'Kore', openaiVoice: 'marin' },
          live: { execution: 'auto', preferenceRecognized: true, googleModel: 'gemini-3.8-live', openaiModel: 'gpt-realtime-2.1', googleVoice: 'Kore', openaiVoice: 'marin' },
          channels: {
            'google-vertex': { channelId: 'google-vertex', configured: true, hasEnabledApiKey: true, baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs-prod/locations/global/endpoints/openapi', protocol: 'google_vertex_native', supportsSpeechToText: true, supportsTextToSpeech: true, supportsLiveVoice: true },
            google: { channelId: 'google', configured: true, hasEnabledApiKey: true, baseUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'google_native', supportsSpeechToText: true, supportsTextToSpeech: true, supportsLiveVoice: true },
            deepseek: { channelId: 'deepseek', configured: true, hasEnabledApiKey: true, baseUrl: 'https://api.deepseek.com', protocol: 'deepseek_official', supportsSpeechToText: true, supportsTextToSpeech: true, supportsLiveVoice: false },
            openai: { channelId: 'openai', configured: true, hasEnabledApiKey: true, baseUrl: 'https://relay.example.com/v1', protocol: 'openai_compatible_relay', supportsSpeechToText: true, supportsTextToSpeech: false, supportsLiveVoice: false },
          },
        },
      }
      const setModalitySettings = vi.fn(async (patch: ModalitySettingsUpdatePayload) => {
        const nextSttExec = patch.voice?.speechToText?.execution ?? modalitySnapshot.voice!.speechToText.execution
        const nextSttChannel = patch.voice?.speechToText?.channelId === null ? undefined : (patch.voice?.speechToText?.channelId ?? modalitySnapshot.voice!.speechToText.channelId)
        const nextSttStreaming = patch.voice?.speechToText?.streaming ?? modalitySnapshot.voice!.speechToText.streaming ?? false
        modalitySnapshot = {
          ...modalitySnapshot,
          imageGeneration: {
            ...modalitySnapshot.imageGeneration,
            ...(patch.imageGeneration?.execution ? { execution: patch.imageGeneration.execution } : {}),
            ...(patch.imageGeneration?.openaiModel ? { openaiModel: patch.imageGeneration.openaiModel } : {}),
            ...(patch.imageGeneration?.googleModel ? { googleModel: patch.imageGeneration.googleModel } : {}),
            channelId: patch.imageGeneration?.channelId === null ? undefined : (patch.imageGeneration?.channelId ?? modalitySnapshot.imageGeneration.channelId),
          },
          voice: {
            ...modalitySnapshot.voice!,
            speechToText: {
              ...modalitySnapshot.voice!.speechToText,
              execution: nextSttExec,
              channelId: nextSttChannel,
              streaming: nextSttStreaming,
              effectiveStreaming: nextSttStreaming && nextSttExec !== 'deepseek' && nextSttChannel !== 'custom-relay',
              ...(patch.voice?.speechToText?.googleModel ? { googleModel: patch.voice.speechToText.googleModel } : {}),
              ...(patch.voice?.speechToText?.openaiModel ? { openaiModel: patch.voice.speechToText.openaiModel } : {}),
            },
            textToSpeech: {
              ...modalitySnapshot.voice!.textToSpeech,
              ...(patch.voice?.textToSpeech?.execution ? { execution: patch.voice.textToSpeech.execution } : {}),
              ...(patch.voice?.textToSpeech?.cacheMode ? { cacheMode: patch.voice.textToSpeech.cacheMode } : {}),
              ...(patch.voice?.textToSpeech?.googleModel ? { googleModel: patch.voice.textToSpeech.googleModel } : {}),
              ...(patch.voice?.textToSpeech?.openaiModel ? { openaiModel: patch.voice.textToSpeech.openaiModel } : {}),
              ...(patch.voice?.textToSpeech?.deepseekVoice ? { deepseekVoice: patch.voice.textToSpeech.deepseekVoice } : {}),
              ...(patch.voice?.textToSpeech?.googleVoice ? { googleVoice: patch.voice.textToSpeech.googleVoice } : {}),
              ...(patch.voice?.textToSpeech?.openaiVoice ? { openaiVoice: patch.voice.textToSpeech.openaiVoice } : {}),
              channelId: patch.voice?.textToSpeech?.channelId === null ? undefined : (patch.voice?.textToSpeech?.channelId ?? modalitySnapshot.voice!.textToSpeech.channelId),
            },
            live: {
              ...modalitySnapshot.voice!.live!,
              ...(patch.voice?.live?.execution ? { execution: patch.voice.live.execution } : {}),
              ...(patch.voice?.live?.transcriptMode ? { transcriptMode: patch.voice.live.transcriptMode } : {}),
              ...(patch.voice?.live?.recordingScope ? { recordingScope: patch.voice.live.recordingScope } : {}),
              ...(patch.voice?.live?.recordingMode ? { recordingMode: patch.voice.live.recordingMode } : {}),
              ...(patch.voice?.live?.googleModel ? { googleModel: patch.voice.live.googleModel } : {}),
              ...(patch.voice?.live?.openaiModel ? { openaiModel: patch.voice.live.openaiModel } : {}),
              ...(patch.voice?.live?.metaResponsesModel ? { metaResponsesModel: patch.voice.live.metaResponsesModel } : {}),
              channelId: patch.voice?.live?.channelId === null ? undefined : (patch.voice?.live?.channelId ?? modalitySnapshot.voice!.live!.channelId),
            },
          },
        }
        return modalitySnapshot
      })
      const discoverModalityCatalog = vi.fn().mockResolvedValue({
        updatedAt: 1000,
        channels: [{
          channelId: 'google-vertex', displayName: 'Google Vertex AI', providerFamily: 'google', isRelay: false,
          configured: true, hasEnabledApiKey: true, governed: true, models: [],
          automaticDefaults: ['gemini-3.8-flash-tts', 'gemini-transcribe-live-1', 'gemini-4-live'],
        }, {
          channelId: 'meta_muse', displayName: 'Meta Muse', providerFamily: 'meta_muse', isRelay: false,
          hasEnabledApiKey: true, supportsLiveVoice: true, models: [{ id: 'muse-realtime-voice-1.0', label: 'Muse Realtime Voice', capabilities: ['live'] }],
          metaResponsesModels: [{ id: 'muse-ember-1.1', label: 'Muse Ember 1.1' }],
        }, {
          channelId: 'custom-relay', displayName: 'My Relay Hub', providerFamily: 'openai', isRelay: true, configured: true, hasEnabledApiKey: true,
          supportsImageGeneration: true, supportsSpeechToText: true, supportsStreamingStt: false, supportsTextToSpeech: false, supportsLiveVoice: false,
          models: [
            { id: 'openai/gpt-image-3-nebula', label: 'openai/gpt-image-3-nebula', capabilities: ['image'] },
            { id: 'openai/gpt-transcribe-turbo', label: 'openai/gpt-transcribe-turbo', capabilities: ['stt'] },
          ],
        }],
      })
      const patchSessionState = vi.fn(async ({ sessionId, patch }: { sessionId: string; patch: { set: Record<string, unknown> } }) => ({
        sessionId, updatedAt: 999, metadata: { ...patch.set },
      }))
      Object.assign(window.workbench, {
        getWebSearchSettings: vi.fn().mockResolvedValue(webSearchSnapshot),
        getModalitySettings: vi.fn().mockImplementation(async () => modalitySnapshot),
        discoverModalityCatalog,
        setModalitySettings,
        patchSessionState,
      })
      useWorkbenchStore.setState({
        sessions: [{ id: 'sess-1', title: '当前对话', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: { imageGenerationExecution: 'auto' } }],
        currentSessionId: 'sess-1',
      })

      await h.render('route')
      const findButton = (text: string, rootNode: ParentNode = h.container) =>
        [...rootNode.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text) ?? null

      expect(h.container.textContent).toContain('DeepSeek Search')
      expect(h.container.textContent).not.toContain('已停用')
      expect(h.container.textContent).not.toContain('复用渠道密钥')
      expect(h.container.textContent).not.toContain('HBS 无法逐条预审这些查询')
      expect(h.container.querySelector<HTMLButtonElement>('button[aria-label="关于搜索执行方式"]')?.getAttribute('data-hbs-tooltip')).toContain('HBS 无法逐条预审这些查询')
      const deepseekRow = [...h.container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')].find((b) => b.textContent?.includes('DeepSeek Search'))
      expect(deepseekRow?.getAttribute('data-hbs-tooltip')).toContain('默认复用「模型与渠道 › DeepSeek」密钥')
      expect(deepseekRow?.getAttribute('aria-description')).toContain('默认复用「模型与渠道 › DeepSeek」密钥')

      expect(findButton('视觉识图')).toBeNull()
      expect(findButton('语音输入')).toBeNull()
      expect(findButton('语音朗读')).toBeNull()
      expect(findButton('语音')).not.toBeNull()
      expect(findButton('语音')?.getAttribute('aria-description')).toContain('实时通话')
      expect(findButton('音频')?.getAttribute('aria-description')).toBe('音频生成')
      expect(discoverModalityCatalog).toHaveBeenCalledTimes(1)

      await h.click(findButton('语音'))
      expect(h.container.textContent).toContain('语音识别（STT）')
      expect(h.container.textContent).toContain('语音朗读（TTS）')
      expect(h.container.textContent).toContain('实时语音通话（Live）')
      const routingHelp = h.container.querySelector('button[aria-label="关于语音路由"]')?.getAttribute('data-hbs-tooltip')
      expect(routingHelp).toContain('只使用当前渠道')
      expect(routingHelp).toContain('Gemini Live 1')

      expect(h.container.textContent).toContain('朗读音色 · Gemini / Vertex')
      expect(h.container.textContent).toContain('Kore (Kore)')
      expect(h.container.textContent).not.toContain('Stella (stella)')
      expect(h.container.textContent).toContain('音频缓存')
      expect(h.container.textContent).not.toContain('已合成的朗读音频')
      expect(h.container.querySelector('[aria-label="音频缓存"]')?.getAttribute('data-hbs-tooltip')).toContain('保存在本地缓存目录')
      await h.click(findButton('仅内存'))
      expect(setModalitySettings).toHaveBeenCalledWith({ voice: { textToSpeech: { cacheMode: 'memory' } } })
      expect(h.container.querySelector('[aria-label="音频缓存"]')?.getAttribute('data-hbs-tooltip')).toContain('仅保留在运行内存中')

      expect(h.container.textContent).toContain('Meta 语音委派')
      expect(h.container.textContent).not.toContain('Meta 委派联网搜索')
      await h.click(findButton('当前会话智能体'))
      await h.click(findButton('Muse Ember 1.1', document))
      expect(setModalitySettings).toHaveBeenCalledWith({ voice: { live: { metaResponsesModel: 'muse-ember-1.1' } } })
      expect(h.container.textContent).toContain('Meta 委派联网搜索')
      expect(h.container.textContent).toContain('通话记录展示')
      expect(h.container.textContent).toContain('通话原声缓存')
      expect(h.container.textContent).toContain('录音轨道范围')
      await h.click(findButton('逐句气泡'))
      expect(setModalitySettings).toHaveBeenCalledWith({ voice: { live: { transcriptMode: 'bubbles' } } })
      await h.click(findButton('仅助手'))
      expect(setModalitySettings).toHaveBeenCalledWith({ voice: { live: { recordingScope: 'assistant_only' } } })
      await h.click(findButton('仅文字'))
      expect(setModalitySettings).toHaveBeenCalledWith({ voice: { live: { recordingMode: 'transcript_only' } } })
      expect(h.container.textContent).not.toContain('录音轨道范围')

      const streamSeg = findButton('流式')
      expect(streamSeg?.getAttribute('aria-disabled')).toBe('false')
      await h.click(streamSeg)
      expect(setModalitySettings).toHaveBeenCalledWith({ voice: { speechToText: { streaming: true } } })

      const autoTriggers = [...h.container.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent?.includes('自动跟随会话渠道'))
      expect(autoTriggers.length).toBeGreaterThanOrEqual(3)
      await h.click(autoTriggers[0] ?? null)
      const sttPicker = document.querySelector<HTMLElement>('[data-modality-model-picker]')
      expect(sttPicker?.textContent).toContain('Google Vertex AI')
      expect(sttPicker?.textContent).toContain('DeepSeek')
      expect(sttPicker?.textContent).toContain('My Relay Hub')
      await h.click([...(sttPicker?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.includes('DeepSeek')) ?? null)
      await h.click([...(sttPicker?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.includes('DeepSeek ASR')) ?? null)
      expect(setModalitySettings).toHaveBeenCalledWith({ voice: { speechToText: { execution: 'deepseek', channelId: 'deepseek' } } })
      expect(findButton('流式')?.getAttribute('aria-disabled')).toBe('true')
      expect(h.container.querySelector<HTMLButtonElement>('button[aria-label="关于流式识别限制"]')?.getAttribute('data-hbs-tooltip')).toContain('/v1/tools/asr')

      const remainingAutoTriggers = [...h.container.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent?.includes('自动跟随会话渠道'))
      expect(remainingAutoTriggers[0]?.textContent).toContain('Google Vertex AI')
      await h.click(remainingAutoTriggers[0] ?? null)
      const ttsPicker = document.querySelector<HTMLElement>('[data-modality-model-picker]')
      const vertex = ttsPicker!.querySelector<HTMLButtonElement>('[data-vendor-id="google-vertex"]')!
      expect(vertex.textContent).toContain('自动匹配')
      expect(ttsPicker?.querySelector('[aria-selected="true"]')?.textContent).toContain('自动跟随会话渠道')
      const writes = setModalitySettings.mock.calls.length
      await h.click(vertex)
      const preview = ttsPicker!.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]')!
      expect(preview.textContent).toContain('Gemini 3.8 Flash TTS')
      expect(preview.disabled).toBe(true)
      expect(ttsPicker?.textContent).not.toContain('自定义)')
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(setModalitySettings).toHaveBeenCalledTimes(writes)
      await h.click([...(ttsPicker?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.includes('DeepSeek')) ?? null)
      await h.click([...(ttsPicker?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.includes('DeepSeek TTS')) ?? null)
      expect(h.container.textContent).toContain('朗读音色 · DeepSeek')
      expect(h.container.textContent).toContain('Stella (stella)')

      await h.click(findButton('生图'))
      expect(h.container.textContent).toContain('图像生成')
      expect(h.container.textContent).toContain('默认生图模型')
      expect(h.container.querySelector('button[aria-label="关于图像生成路由"]')).not.toBeNull()

      const imgAutoTriggers = [...h.container.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent?.includes('自动匹配'))
      expect(imgAutoTriggers[0]?.textContent).toContain('Google Gemini')
      await h.click(imgAutoTriggers[0] ?? null)
      const imgPicker = document.querySelector<HTMLElement>('[data-modality-model-picker]')
      expect(imgPicker?.querySelector('[data-vendor-id="google"]')?.textContent).toContain('自动匹配')
      expect(imgPicker?.textContent).toContain('My Relay Hub')
      await h.click([...(imgPicker?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.includes('My Relay Hub')) ?? null)
      expect(imgPicker?.textContent).toContain('openai/gpt-image-3-nebula')
      const customInput = imgPicker?.querySelector<HTMLInputElement>('input[aria-label="自定义模型 ID"]')
      expect(customInput).not.toBeNull()
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(customInput, 'openai/gpt-image-3-custom')
        customInput!.dispatchEvent(new Event('input', { bubbles: true }))
        customInput!.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await h.click(findButton('使用', imgPicker!))
      expect(setModalitySettings).toHaveBeenCalledWith({
        imageGeneration: { execution: 'openai', channelId: 'custom-relay', openaiModel: 'openai/gpt-image-3-custom' },
      })

      await h.click(h.container.querySelector('[data-scope="session"] .generation-picker'))
      const menu = document.querySelector<HTMLElement>('[data-modality-model-picker]')!
      await h.click(menu.querySelector('button[data-vendor-id="google"]'))
      const field = menu.querySelector<HTMLInputElement>('input[aria-label="自定义模型 ID"]')!
      await h.type(field, 'gemini-3-pro-image')
      await h.click(findButton('使用', menu))
      expect(patchSessionState).toHaveBeenCalledWith({
        sessionId: 'sess-1', patch: { set: { imageGenerationRoute: { channelId: 'google', model: 'gemini-3-pro-image' } } },
      })
    })
  })

  describe('orchestrator dual-model settings', () => {
    it('renders the Orchestrator settings section and persists orchestrator and executor models with reasoning tiers', async () => {
      let savedSettings = {
        version: 1 as const,
        orchestratorModel: null as { provider: string; model: string; thinkingTier?: string } | null,
        executorModel: null as { provider: string; model: string; thinkingTier?: string } | null,
      }
      const getOrchestratorSettings = vi.fn(async () => savedSettings)
      const setOrchestratorSettings = vi.fn(async (patch: Record<string, unknown>) => {
        savedSettings = {
          ...savedSettings,
          ...(Object.prototype.hasOwnProperty.call(patch, 'orchestratorModel')
            ? { orchestratorModel: patch.orchestratorModel as typeof savedSettings.orchestratorModel }
            : {}),
          ...(Object.prototype.hasOwnProperty.call(patch, 'executorModel')
            ? { executorModel: patch.executorModel as typeof savedSettings.executorModel }
            : {}),
        }
        return savedSettings
      })
      Object.assign(window.workbench, { getOrchestratorSettings, setOrchestratorSettings, onOrchestratorSettingsChanged: () => () => undefined })

      const models: ModelOption[] = [
        {
          id: 'api:google:gemini-4-neon', modelId: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'Google', providerId: 'google', channelName: 'Google Gemini',
          channelType: 'api', backendType: 'native_agent', available: true, supportsThinking: true, serviceTierRoute: 'google_ai_studio',
          reasoningCapability: { source: 'provider_metadata', supportedTiers: ['low', 'mid', 'high', 'xhigh'] },
        },
        {
          id: 'api:google:gemini-4-carbon', modelId: 'gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'Google', providerId: 'google', channelName: 'Google Gemini',
          channelType: 'api', backendType: 'native_agent', available: true, supportsThinking: true, serviceTierRoute: 'google_ai_studio',
          reasoningCapability: { source: 'provider_metadata', supportedTiers: ['low', 'mid', 'high', 'xhigh'] },
        },
        {
          id: 'api:openai:gpt-6.1-terra', modelId: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', provider: 'OpenAI', providerId: 'openai', channelName: 'OpenAI API',
          channelType: 'api', backendType: 'native_agent', available: true, supportsThinking: true, serviceTierRoute: 'responses',
          reasoningCapability: { source: 'provider_metadata', supportedTiers: ['low', 'mid', 'high'] },
        },
        {
          id: 'api:anthropic:claude-opus-4-6', modelId: 'claude-opus-4-6', name: 'Claude Opus 4.6', provider: 'Anthropic', providerId: 'anthropic', channelName: 'Anthropic API',
          channelType: 'api', backendType: 'native_agent', available: true, supportsThinking: true,
          reasoningCapability: { source: 'provider_metadata', supportedTiers: ['low', 'mid', 'high', 'max'] },
        },
      ]
      useWorkbenchStore.setState({ modelCatalog: models, availableModels: models })

      await h.render('orchestrator')
      expect(h.container.textContent).toContain('双模协作设置')
      expect(h.container.textContent).toContain('规划模型')
      expect(h.container.textContent).toContain('执行模型')
      expect(h.container.textContent).not.toContain('跟随会话模型')

      const orchestratorList = h.container.querySelector<HTMLElement>('[role="listbox"][data-orchestrator-slot="orchestrator"]')!
      const executorList = h.container.querySelector<HTMLElement>('[role="listbox"][data-orchestrator-slot="executor"]')!
      expect(orchestratorList).not.toBeNull()
      expect(executorList).not.toBeNull()

      const leftOptionIds = [...orchestratorList.querySelectorAll<HTMLButtonElement>('[data-orchestrator-model-option]')].map((b) => b.dataset.orchestratorModelOption)
      const rightOptionIds = [...executorList.querySelectorAll<HTMLButtonElement>('[data-orchestrator-model-option]')].map((b) => b.dataset.orchestratorModelOption)
      expect(leftOptionIds).toEqual(['api:google:gemini-4-neon', 'api:google:gemini-4-carbon', 'api:openai:gpt-6.1-terra', 'api:anthropic:claude-opus-4-6'])
      expect(rightOptionIds).toEqual(leftOptionIds)

      expect(executorList.querySelector('[data-orchestrator-speed-trigger="api:openai:gpt-6.1-terra"] [data-speed-tier="standard"]')).not.toBeNull()
      expect(executorList.querySelector('[data-orchestrator-speed-trigger="api:google:gemini-4-neon"] [data-speed-tier="standard"]')).not.toBeNull()
      expect(executorList.querySelector('[data-orchestrator-speed-trigger="api:anthropic:claude-opus-4-6"]')).toBeNull()

      expect(orchestratorList.querySelector('[data-orchestrator-model-option="api:google:gemini-4-carbon"]')?.getAttribute('aria-selected')).toBe('true')
      expect(orchestratorList.querySelector('[data-orchestrator-tier-trigger="api:google:gemini-4-carbon"]')?.textContent).toContain('高')
      expect(executorList.querySelector('[data-orchestrator-model-option="api:google:gemini-4-neon"]')?.getAttribute('aria-selected')).toBe('true')
      expect(executorList.querySelector('[data-orchestrator-tier-trigger="api:google:gemini-4-neon"]')?.textContent).toContain('中')

      await h.click(orchestratorList.querySelector('[data-orchestrator-model-option="api:anthropic:claude-opus-4-6"]'))
      expect(setOrchestratorSettings).toHaveBeenLastCalledWith({
        orchestratorModel: { provider: 'anthropic', model: 'claude-opus-4-6', thinkingTier: 'mid' },
      })
      expect(orchestratorList.querySelector('[data-orchestrator-model-option="api:anthropic:claude-opus-4-6"]')?.getAttribute('aria-selected')).toBe('true')
      expect(executorList.querySelector('[data-orchestrator-model-option="api:google:gemini-4-neon"]')?.getAttribute('aria-selected')).toBe('true')

      await h.click(orchestratorList.querySelector('[data-orchestrator-tier-trigger="api:anthropic:claude-opus-4-6"]'))
      const tierMenu = document.querySelector<HTMLElement>('[role="menu"][aria-label="推理强度"]')!
      expect(tierMenu).not.toBeNull()
      expect(document.activeElement).toBe(tierMenu.querySelector('[role="menuitemradio"][aria-checked="true"]'))
      await h.click([...tierMenu.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '最大') ?? null)
      expect(setOrchestratorSettings).toHaveBeenLastCalledWith({
        orchestratorModel: { provider: 'anthropic', model: 'claude-opus-4-6', thinkingTier: 'max' },
      })
      expect(orchestratorList.querySelector('[data-orchestrator-tier-trigger="api:anthropic:claude-opus-4-6"]')?.textContent).toContain('最大')

      const rightGptSpeedButton = () => executorList.querySelector<HTMLButtonElement>('[data-orchestrator-speed-trigger="api:openai:gpt-6.1-terra"] button')
      await h.click(rightGptSpeedButton())
      expect(rightGptSpeedButton()?.getAttribute('data-speed-tier')).toBe('fast')
      expect(rightGptSpeedButton()?.textContent).toBe('2x')
      expect(setOrchestratorSettings).toHaveBeenLastCalledWith({
        executorModel: { provider: 'openai', model: 'gpt-6.1-terra', thinkingTier: 'mid', speedTier: 'fast' },
      })
      await h.click(rightGptSpeedButton())
      expect(rightGptSpeedButton()?.getAttribute('data-speed-tier')).toBe('flex')
      expect(rightGptSpeedButton()?.textContent).toBe('0.5x')
      expect(setOrchestratorSettings).toHaveBeenLastCalledWith({
        executorModel: { provider: 'openai', model: 'gpt-6.1-terra', thinkingTier: 'mid', speedTier: 'flex' },
      })

      await h.click(executorList.querySelector('[data-orchestrator-tier-trigger="api:openai:gpt-6.1-terra"]'))
      const execTierMenu = document.querySelector<HTMLElement>('[role="menu"][aria-label="推理强度"]')!
      expect(execTierMenu).not.toBeNull()
      await h.click([...execTierMenu.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '高') ?? null)
      expect(setOrchestratorSettings).toHaveBeenLastCalledWith({
        executorModel: { provider: 'openai', model: 'gpt-6.1-terra', thinkingTier: 'high', speedTier: 'flex' },
      })
      expect(executorList.querySelector('[data-orchestrator-tier-trigger="api:openai:gpt-6.1-terra"]')?.textContent).toContain('高')
      expect(rightGptSpeedButton()?.textContent).toBe('0.5x')
      expect(orchestratorList.querySelector('[data-orchestrator-tier-trigger="api:anthropic:claude-opus-4-6"]')?.textContent).toContain('最大')
    })
  })
})
