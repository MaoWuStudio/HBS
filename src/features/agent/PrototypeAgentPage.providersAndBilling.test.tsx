// SPDX-License-Identifier: MPL-2.0
import { useAgentPageHarness } from './test-support/agent-page-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import type { LocalRuntimeRequest, LocalRuntimeSnapshot } from '@shared/contracts/localRuntime'
import { useWorkbenchStore, type ModelOption } from '@/store'
import type { PrototypeAgentSection } from './prototypeAgentModelNavigation'
import geminiColorIcon from '@/assets/icons/providers/gemini-color.svg'
import vertexaiColorIcon from '@/assets/icons/providers/vertexai-color.svg'
import { buildUpdatedModelCatalog } from '@/hooks/workbenchBridgeModelCatalog'

describe('PrototypeAgentPage — providers, billing, quotas, and section caching', () => {
  const h = useAgentPageHarness()

  describe('local model runtime', () => {
    const url = 'http://127.0.0.1:11434/v1'
    const provider = 'local-11434'
    const base = { displayName: 'Ollama', baseUrl: url, apiKeys: [], legacyContextWindowOverridesPresent: false,
      localRuntime: { engine: 'ollama', startup: 'connect' } } satisfies RendererApiProviderConfig
    const model = 'fixture:3b'
    const online = { status: 'online', owned: false, models: [] } satisfies LocalRuntimeSnapshot
    const byName = (name: string) => [...h.container.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === name || b.textContent?.trim() === name)
    const click = (name: string) => h.click(byName(name) ?? null)
    const select = async (label: string, value: string) => {
      const el = [...h.container.querySelectorAll('label')].find(item => item.firstChild?.textContent === label)?.querySelector('select')
      expect(el).toBeDefined()
      await act(async () => { el!.value = value; el!.dispatchEvent(new Event('change', { bubbles: true })) })
    }
    const input = (label: string) => h.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
    async function open(config: RendererApiProviderConfig | null, get: (request: LocalRuntimeRequest) => LocalRuntimeSnapshot) {
      const localRuntime = vi.fn(async (request: LocalRuntimeRequest) => get(request))
      const updateConfig = vi.fn(async patch => ({ ...base, ...config, ...patch }))
      Object.assign(window.workbench, { loadConfig: async () => ({ providers: config ? { [provider]: config } : {} }), localRuntime, updateConfig })
      await h.render('exec')
      await click('本地模型')
      return { localRuntime, updateConfig }
    }

    it.each([['download', '下载并配置', 'installPackage'], ['import', '选择权重并配置', 'importPackage']])(
      'prepares a managed MOSS model from %s without supplying an executable',
      async (source, title, action) => {
        const { updateConfig, localRuntime } = await open(null, () => ({
          status: 'stopped', owned: false, models: [], modelPackage: { phase: 'environment' },
        }))
        await click('获取模型')
        expect(localRuntime).toHaveBeenCalledWith({ action: 'discover' })
        expect(h.container.querySelector('.hbs-local-dialog p')).toBeNull()
        expect(h.container.querySelector('.hbs-model-hint[tabindex="0"]')?.getAttribute('data-hbs-tooltip')).toBeTruthy()
        expect(input('服务地址')).toBeNull()
        await select('模型来源', source)
        await select('空闲释放显存', '15')
        await click(title)
        expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({
          provider: 'local-moss-sfx-v2',
          localRuntime: { engine: 'generation', generationProtocol: 'audio', managedPackage: 'moss-sfx-v2', idleMinutes: 15,
            startup: 'on-demand', generationModels: { 'MOSS-SoundEffect-v2.0': { kind: 'audio', enabled: true } } },
        }))
        expect(localRuntime).toHaveBeenCalledWith({ action, provider: 'local-moss-sfx-v2', baseUrl: 'http://127.0.0.1/hbs-managed/moss-sfx-v2' })
        expect(h.container.textContent).toContain('配置 Python 和推理环境')
        await click('取消安装')
        expect(localRuntime).toHaveBeenCalledWith(expect.objectContaining({ action: 'cancelPackage' }))
      },
    )

    it('keeps the model library lazy and labels a base still used by a video worker', async () => {
      const { localRuntime } = await open(null, () => ({
        ...online, library: { root: '/profile/model-runtimes', weights: 123, dependencies: 222, cache: 0,
          items: [{ id: 'sd15', model: 'base', installed: false, usedBy: ['video'], imported: false, weightBytes: 123, estimateMiB: 4500 }] },
        schedule: { budgetMiB: 0, active: 1, queued: 1, loaded: ['renderer'], waiting: ['video'], reservedMiB: 5120, releases: 0, busy: true },
      }))
      expect(localRuntime).not.toHaveBeenCalled()
      await click('模型资源库')
      expect(localRuntime).toHaveBeenCalledWith({ action: 'library', op: 'inspect' })
      expect(h.container.textContent).toContain('共享给 video')
      expect(h.container.textContent).toContain('等待显存')
      expect(byName('卸载 · base')?.disabled).toBe(true)
      expect(byName('迁移资源库')?.disabled).toBe(true)
      expect(byName('清理缓存')?.disabled).toBe(true)
    })

    it('chooses a different engine and license from the same catalog', async () => {
      const { updateConfig, localRuntime } = await open(null, () => online)
      await click('获取模型')
      await select('模型', 'audioldm-s-full-v2')
      expect(h.container.textContent).toContain('Diffusers · AudioLDM')
      expect(h.container.textContent).toContain('仅限非商用')
      expect(h.container.textContent).not.toContain('BF16')
      await click('下载并配置')
      expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({ provider: 'local-audioldm-s-full-v2',
        localRuntime: expect.objectContaining({ managedPackage: 'audioldm-s-full-v2', generationProtocol: 'audio',
          generationModels: { 'audioldm-s-full-v2': { kind: 'audio', enabled: true } } }) }))
      expect(localRuntime).toHaveBeenCalledWith(expect.objectContaining({ action: 'installPackage' }))
    })

    it('registers independent audio models from discovery and manual entry without inference', async () => {
      const { updateConfig, localRuntime } = await open(null, () => online)
      Object.assign(window.workbench, { readProviderModelCatalog: async () => ({ status: 'ready', models: [
        { id: 'sound-1', outputModalities: ['audio'] }, { id: 'other', outputModalities: ['text'] },
      ] }) })
      await click('＋ 添加本地服务')
      await select('服务类型', 'generation')
      await select('服务协议', 'audio')
      await click('读取目录')
      await click('手动添加')
      await h.type(input('模型 ID'), 'my-ambient-2')
      await click('加入名单')
      await click('添加')
      expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'local-9090', baseUrl: 'http://127.0.0.1:9090/v1',
        localRuntime: { engine: 'generation', generationProtocol: 'audio', startup: 'connect', generationModels: {
          'sound-1': { kind: 'audio', enabled: true }, 'my-ambient-2': { kind: 'audio', enabled: true },
        } },
      }))
      expect(localRuntime.mock.calls.map(([request]) => request.action)).toEqual(['read'])
    })

    it('reads a generation catalog only on demand and registers the checked purposes without a chat test', async () => {
      const { updateConfig, localRuntime } = await open(null, () => online)
      const read = vi.fn(async () => ({ status: 'ready', models: [
        { id: 'poster', displayName: 'Poster', capabilities: ['image', 'image-edit'] },
        { id: 'movie', outputModalities: ['video'] },
      ] }))
      Object.assign(window.workbench, { readProviderModelCatalog: read })
      await click('＋ 添加本地服务')
      await select('服务类型', 'generation')
      expect(read).not.toHaveBeenCalled()
      await click('读取目录')
      expect(read).toHaveBeenCalledOnce()
      await click('添加')
      expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'local-9090', baseUrl: 'http://127.0.0.1:9090/v1',
        localRuntime: { engine: 'generation', generationProtocol: 'openai', startup: 'connect', generationModels: {
          poster: { name: 'Poster', kind: 'image-edit', enabled: true }, movie: { kind: 'video', enabled: true },
        } },
      }))
      expect(localRuntime.mock.calls.map(([request]) => request.action)).toEqual(['read'])
      expect(byName('在对话列表显示 · poster')).toBeUndefined()
      expect(byName('停止服务 · 本地生成')).toBeUndefined()
    })

    it('preserves the launch mode and existing registrations while editing one generation model', async () => {
      const { localRuntime, updateConfig } = await open({ ...base, displayName: 'Image service',
        localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'openai',
          generationModels: { poster: { kind: 'image', enabled: true, seed: 42 }, movie: { kind: 'video', enabled: true } } } }, () => online)
      await click('poster')
      await h.type(input('画面尺寸'), '2048 × 1536')
      await click('可调')
      await h.type(input('种子'), '0')
      await click('保存')
      expect(localRuntime).toHaveBeenCalledWith({ action: 'saveGenerationModel', provider, baseUrl: url, model: 'poster',
        options: { kind: 'image', enabled: true, locked: true, size: '2048x1536', seed: 0 } })
      await click('movie')
      await h.type(input('分辨率'), '3840X2160')
      await click('保存')
      expect(localRuntime).toHaveBeenCalledWith({ action: 'saveGenerationModel', provider, baseUrl: url, model: 'movie',
        options: { kind: 'video', enabled: true, resolution: '3840x2160' } })
      await click('启用模型 · movie')
      expect(localRuntime).toHaveBeenCalledWith({ action: 'saveGenerationModel', provider, baseUrl: url, model: 'movie',
        options: { kind: 'video', enabled: false, resolution: '3840x2160' } })
      expect(updateConfig).not.toHaveBeenCalled()
      await click('服务设置 · Image service')
      await click('保存')
      expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({
        localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'openai' },
      }))
    })

    it('edits the operation for one local model without replacing its saved workflow or other channels', async () => {
      const media = { protocol: 'comfyui', version: 'v1', graph: {
        '4': { class_type: 'Text', inputs: { prompt: '' } }, '9': { class_type: 'SaveImage', inputs: { images: ['4', 0] } },
      }, bindings: { prompt: ['4', 'prompt'] }, output: { node: '9' } } as const
      const { localRuntime, updateConfig } = await open({ ...base, localRuntime: {
        engine: 'generation', startup: 'connect', generationProtocol: 'openai', generationModels: {
          poster: { kind: 'image', enabled: true, media: { ...media, bindings: { prompt: ['4', 'prompt'] } } },
          movie: { kind: 'video', enabled: true },
        },
      } }, () => online)
      await click('poster')
      const template = h.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="工作流模板"]')!
      expect(JSON.parse(template.value)).toEqual(media)
      await click('保存')
      expect(localRuntime).toHaveBeenCalledWith(expect.objectContaining({ model: 'poster', options: { kind: 'image', enabled: true, media } }))
      await click('movie')
      await select('生成接口', 'sync')
      await click('保存')
      expect(localRuntime).toHaveBeenCalledWith(expect.objectContaining({ model: 'movie',
        options: { kind: 'video', enabled: true, media: { protocol: 'vllm-videos', mode: 'sync' } } }))
      expect(updateConfig).not.toHaveBeenCalled()
    })

    it('registers one ComfyUI service without fetching an OpenAI catalog', async () => {
      const { updateConfig } = await open(null, () => online)
      await click('＋ 添加本地服务')
      await select('服务类型', 'generation')
      await select('服务协议', 'comfyui')
      expect(byName('读取目录')).toBeUndefined()
      await click('添加')
      expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({
        baseUrl: 'http://127.0.0.1:8188',
        localRuntime: { engine: 'generation', generationProtocol: 'comfyui', startup: 'connect', generationModels: {} },
      }))
    })

    it.each(['image-edit', 'video', 'audio', 'model3d'])('registers a %s template on the same workflow endpoint', async kind => {
      const { localRuntime } = await open({ ...base, baseUrl: 'http://127.0.0.1:8188', localRuntime: {
        engine: 'generation', startup: 'connect', generationProtocol: 'comfyui', generationModels: {},
      } }, () => online)
      await click('添加模型 · Ollama')
      await h.type(input('模型 ID'), 'workflow')
      await select('用途', kind)
      const file = kind === 'image-edit' ? 'reference0' : kind === 'video' ? 'firstFrame' : 'sourceImage'
      const media = { protocol: 'comfyui', version: 'v2', graph: {
        '1': { class_type: 'LoadImage', inputs: { image: 'placeholder.png' }, _meta: { label: 'keep me' } },
        '2': { class_type: 'Save', inputs: { prompt: '' } },
      }, bindings: { prompt: ['2', 'prompt'] }, ...(kind !== 'audio' && { files: { [file]: ['1', 'image'] } }), output: { node: '2' } }
      const template = h.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="工作流模板"]')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(template, JSON.stringify(media))
        template.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await click('添加')
      expect(localRuntime).toHaveBeenCalledWith(expect.objectContaining({ model: 'workflow', options: { kind, enabled: true, media } }))
    })

    it('detects only on demand, retains dialog keyboard ownership and registers an empty native service', async () => {
      const { localRuntime, updateConfig } = await open(null, () => online)
      expect(localRuntime).not.toHaveBeenCalled()
      const trigger = byName('＋ 添加本地服务')!
      trigger.focus()
      await h.click(trigger)
      const dialog = h.container.querySelector('[data-hbs-modal="svc"]')
      expect(dialog?.contains(document.activeElement)).toBe(true)
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(h.container.querySelector('[data-hbs-modal="svc"]')).toBeNull()
      expect(document.activeElement).toBe(trigger)
      await click('检测 Ollama')
      expect(localRuntime).toHaveBeenCalledWith({ action: 'detect', baseUrl: 'http://127.0.0.1:11434' })
      expect(updateConfig).not.toHaveBeenCalled()
      await click('连接本地服务')
      expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({ provider, baseUrl: url, localRuntime: base.localRuntime }))
      expect(h.container.textContent).toContain('已连接')
      expect(h.container.textContent).toContain('暂无模型')
      expect(byName('停止服务 · Ollama')).toBeUndefined()
    })

    it('exposes start only for a stopped managed instance, records startup without implicit stops', async () => {
      const { localRuntime, updateConfig } = await open({ ...base, localRuntime: { engine: 'ollama', startup: 'manual' } },
        request => request.action === 'start' ? { ...online, owned: true } : { ...online, status: 'stopped' })
      await click('启动')
      expect(localRuntime).toHaveBeenLastCalledWith({ provider, baseUrl: url, action: 'start' })
      expect(byName('停止服务 · Ollama')).toBeDefined()
      await click('服务设置 · Ollama')
      await select('启动方式', 'on-demand')
      await click('保存')
      expect(updateConfig).toHaveBeenLastCalledWith(expect.objectContaining({ provider, localRuntime: { engine: 'ollama', startup: 'on-demand' } }))
      expect(localRuntime.mock.calls.some(([request]) => request.action === 'stop')).toBe(false)
    })

    it('only changes a legacy channel to native Ollama on explicit save, preserving the channel ID and credentials', async () => {
      const { updateConfig, localRuntime } = await open({ displayName: '旧服务', baseUrl: url, legacyContextWindowOverridesPresent: false,
        apiKeys: [{ id: 'known', name: 'Key', enabled: true, configured: true }] }, () => online)
      expect(localRuntime).not.toHaveBeenCalled()
      await click('服务设置 · 旧服务')
      await select('服务类型', 'ollama')
      await click('取消')
      expect(updateConfig).not.toHaveBeenCalled()
      await click('服务设置 · 旧服务')
      await select('服务类型', 'ollama')
      await click('保存')
      expect(updateConfig).toHaveBeenCalledWith({ provider, baseUrl: url, displayName: '旧服务', localRuntime: base.localRuntime })
      expect(localRuntime).toHaveBeenCalledWith({ action: 'refresh', provider, baseUrl: url })
    })

    it('can stop an owned unresponsive daemon and does not confuse it with an unowned service', async () => {
      const { localRuntime } = await open(base, () => ({ ...online, status: 'offline', owned: true, error: 'ollama_server_unavailable' }))
      await click('停止服务 · Ollama')
      const stop = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '停止')
      await h.click(stop ?? null)
      expect(localRuntime).toHaveBeenLastCalledWith({ action: 'stop', provider, baseUrl: url })
    })

    it('keeps residency, cloud and dialogue visibility independent and requires a deliberate allowlist choice', async () => {
      const { localRuntime, updateConfig } = await open({ ...base, modelPolicy: { favorites: [model] }, modelAllowlistMode: 'explicit', modelAllowlist: [model] },
        request => ({ ...online, models: [{ name: model, loaded: request.action !== 'release', sizeVram: 1024 }, { name: 'cloud', cloud: true }] }))
      expect(h.container.textContent).toContain('云端推理')
      expect(byName('加载 · cloud')).toBeUndefined()
      await click('在对话列表显示 · ' + model)
      expect(updateConfig).toHaveBeenCalledWith({ provider, modelPolicy: { favorites: [model], hidden: [model] } })
      expect(byName('在对话列表显示 · ' + model)?.getAttribute('aria-checked')).toBe('false')
      await click('释放 · ' + model)
      expect(localRuntime).toHaveBeenLastCalledWith({ provider, baseUrl: url, model, action: 'release' })
      await click('加载 · ' + model)
      expect(localRuntime).toHaveBeenLastCalledWith({ provider, baseUrl: url, model, action: 'load' })
      expect(updateConfig).toHaveBeenCalledTimes(1)
      await click('加入名单 · cloud')
      expect(updateConfig).toHaveBeenLastCalledWith(expect.objectContaining({ provider, modelAllowlistMode: 'explicit', modelAllowlist: [model, 'cloud'] }))
    })

    it('submits and cancels only the requested model download with host-reported progress', async () => {
      const { localRuntime } = await open(base, request => request.action === 'pull'
        ? { ...online, downloads: [{ model, status: 'downloading', completed: 3, total: 8 }] } : online)
      await click('下载模型')
      await h.type(h.container.querySelector('input[placeholder="qwen3:4b"]'), model)
      await h.click(h.container.querySelector('.hbs-local-check input'))
      await click('下载')
      expect(localRuntime).toHaveBeenLastCalledWith({ provider, baseUrl: url, action: 'pull', model, showInChat: true })
      expect(h.container.querySelector('progress')?.value).toBe(3 / 8)
      await click('取消下载 · ' + model)
      expect(localRuntime).toHaveBeenLastCalledWith({ provider, baseUrl: url, action: 'cancel', model })
      expect(h.container.querySelector('progress')).toBeNull()
    })

    it('restores downloads across tab switches and rejects repeated requests even for implicit latest tags', async () => {
      const { localRuntime, updateConfig } = await open(base, () => ({ ...online, models: [{ name: 'saved:latest', loaded: false }],
        downloads: [{ model, status: 'downloading', completed: 1, total: 4 }] }))
      expect(h.container.querySelector('progress')?.value).toBe(0.25)
      await click('云端模型')
      await click('本地模型')
      expect(h.container.querySelector('progress')?.value).toBe(0.25)
      await click('下载模型')
      const entry = h.container.querySelector<HTMLInputElement>('input[placeholder="qwen3:4b"]')
      await h.type(entry, 'saved')
      await click('下载')
      expect(h.container.textContent).toContain('模型已在本机')
      await h.type(entry, model)
      await click('下载')
      expect(h.container.textContent).toContain('已在下载')
      expect(localRuntime.mock.calls.map(([request]) => request.action)).not.toContain('pull')
      expect(updateConfig).not.toHaveBeenCalled()
    })

    it('reconciles a completed background download with the latest persisted list policy', async () => {
      const get = vi.fn(async () => ({ providers: { [provider]: { ...base, modelPolicy: { hidden: [model] } } } }))
      const { updateConfig } = await open(base, () => {
        Object.assign(window.workbench, { loadConfig: get })
        return { ...online, models: [{ name: model, loaded: false }], downloads: [{ model, status: 'completed' }] }
      })
      expect(get).toHaveBeenCalledTimes(1)
      expect(byName('在对话列表显示 · ' + model)?.getAttribute('aria-checked')).toBe('false')
      expect(updateConfig).not.toHaveBeenCalled()
    })

    it('saves independent model overrides, restores only one tab, and verifies on explicit demand', async () => {
      const { localRuntime } = await open(base, request => ({ ...online, models: [{ name: model, loaded: false }], verified: request.action === 'verify' }))
      await click(model)
      await select('加载时机', 'preload')
      await select('空闲驻留', 'custom')
      await h.type(input('驻留时间 (分钟)'), '37')
      await h.type(input('引擎窗口'), '16384')
      await click('推理参数')
      await h.type(input('种子'), '0')
      await h.type(input('重复惩罚'), '1.2')
      expect(localRuntime).toHaveBeenCalledTimes(1)
      await click('保存')
      const runtime = { preload: true, keepAlive: 2220, numCtx: 16384 }
      expect(localRuntime).toHaveBeenLastCalledWith({ provider, baseUrl: url, action: 'saveOptions', model, options: { ...runtime, seed: 0, repeatPenalty: 1.2 } })
      await click(model)
      await click('验证')
      expect(localRuntime).toHaveBeenLastCalledWith({ provider, baseUrl: url, action: 'verify', model })
      expect(h.container.textContent).toContain('验证通过')
      await click('推理参数')
      expect(input('种子')?.value).toBe('0')
      await click('恢复本页默认')
      await click('保存')
      expect(localRuntime).toHaveBeenLastCalledWith({ provider, baseUrl: url, action: 'saveOptions', model, options: runtime })
    })

    it('retains the verification button as the Escape target through the async operation, then restores the initiating row', async () => {
      const state = { ...online, models: [{ name: model, loaded: true }] }
      const { localRuntime } = await open(base, () => state)
      const row = byName(model)!
      row.focus()
      await h.click(row)
      let resolve!: (result: LocalRuntimeSnapshot) => void
      localRuntime.mockImplementationOnce(() => new Promise(done => { resolve = done }))
      const verify = byName('验证')!
      verify.focus()
      await h.click(verify)
      expect(verify.matches(':disabled')).toBe(false)
      expect(verify.getAttribute('aria-disabled')).toBe('true')
      await h.click(verify)
      expect(localRuntime.mock.calls.filter(([req]) => req.action === 'verify')).toHaveLength(1)
      await act(async () => resolve({ ...state, verified: true }))
      expect(document.activeElement).toBe(verify)
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(h.container.querySelector('[data-hbs-modal="svc"]')).toBeNull()
      expect(document.activeElement).toBe(row)
    })
  })

  describe('section read reuse and invalidation', () => {
    it('mounts only the hook settings controller and reuses the model configuration across section switches', async () => {
      await h.render('hooks')
      expect({
        hooks: vi.mocked(window.workbench.readAgentHooks).mock.calls.length,
        profiles: vi.mocked(window.workbench.loadAgentProfiles).mock.calls.length,
        assets: vi.mocked(window.workbench.listAssetManifests).mock.calls.length,
        user: vi.mocked(window.workbench.getUserProfile).mock.calls.length,
        channels: vi.mocked(window.workbench.loadConfig).mock.calls.length,
      }).toEqual({ hooks: 1, profiles: 0, assets: 0, user: 0, channels: 0 })
      await h.render('exec')
      await h.render('hooks')
      await h.render('exec')
      expect(window.workbench.loadConfig).toHaveBeenCalledTimes(1)
    })

    it('refreshes the visible channel inventory for successful legacy acknowledgements and defers hidden reads', async () => {
      let notify!: Parameters<typeof window.workbench.onConfigAck>[0]
      const config = { apiKeys: [{ id: 'a', name: 'Key', enabled: true, configured: true }], legacyContextWindowOverridesPresent: false }
      let label = 'Channel before'
      const loadConfig = vi.fn(async () => ({ providers: { google: { ...config, displayName: label } } }))
      Object.assign(window.workbench, { loadConfig, onConfigAck: (listener: typeof notify) => { notify = listener; return () => {} } })
      await h.render('exec')
      expect(h.container.textContent).toContain('Channel before')
      label = 'Channel after'
      await act(async () => {
        notify({ success: false, message: '' })
        notify({ success: true, modelCatalogInvalidated: false, message: '' })
      })
      expect(loadConfig).toHaveBeenCalledTimes(1)
      await act(async () => notify({ success: true, message: '' }))
      expect(h.container.textContent).toContain('Channel after')
      expect(loadConfig).toHaveBeenCalledTimes(2)
      await h.render('hooks')
      await act(async () => notify({ success: true, modelCatalogInvalidated: true, message: '' }))
      expect(loadConfig).toHaveBeenCalledTimes(2)
      await h.render('exec')
      expect(loadConfig).toHaveBeenCalledTimes(3)
    })

    it('reuses section reads, retries partial service lists and scopes service results to the session', async () => {
      const changes = new Set<() => void>()
      const listen = (listener: () => void) => { changes.add(listener); return () => { changes.delete(listener) } }
      const configure = vi.fn()
        .mockResolvedValueOnce({ status: 'partial', connections: [], message: 'Partial read' })
        .mockResolvedValue({ status: 'completed', connections: [] })
      const catalog = vi.fn().mockResolvedValue({ schemaVersion: 1, entries: [] })
      const orchestrator = vi.fn().mockResolvedValue({ version: 1, orchestratorModel: null, executorModel: null })
      Object.assign(window.workbench, {
        configureService: configure,
        getRuntimeToolCatalog: catalog,
        onServiceConnectionsChanged: listen,
        getOrchestratorSettings: orchestrator,
        onOrchestratorSettingsChanged: () => () => {},
      })
      useWorkbenchStore.setState({ currentSessionId: 'session-a' })
      await h.render('tools')
      expect(configure).toHaveBeenCalledWith({ action: 'list' }, { sessionId: 'session-a' })
      expect(h.container.textContent).toContain('Partial read')
      await h.render('sub')
      await h.render('tools')
      expect(configure).toHaveBeenCalledTimes(2)
      expect(catalog).toHaveBeenCalledTimes(1)
      await h.render('sub')
      expect(window.workbench.loadSubagentProfiles).toHaveBeenCalledTimes(1)
      await h.render('tools')
      expect(configure).toHaveBeenCalledTimes(2)
      await h.render('orchestrator')
      await h.render('hooks')
      for (const listener of changes) listener()
      expect(configure).toHaveBeenCalledTimes(2)
      await h.render('orchestrator')
      expect(orchestrator).toHaveBeenCalledTimes(1)
      await h.render('tools')
      expect(catalog).toHaveBeenCalledTimes(2)
      expect(configure).toHaveBeenCalledTimes(3)
      await act(async () => useWorkbenchStore.setState({ currentSessionId: 'session-b' }))
      expect(configure).toHaveBeenLastCalledWith({ action: 'list' }, { sessionId: 'session-b' })
    })
  })

  describe('overview quotas and cross-section billing dialogs', () => {
    it('opens the shared Gemini billing manager from model settings', async () => {
      h.apiFixture()
      const billing = vi.fn().mockResolvedValue({ connections: [], accounts: [], keys: [] })
      Object.assign(window.workbench, { googleBilling: billing })
      await h.openApiProvider()
      await h.click(h.apiButton('额度与账务'))
      await h.click(h.apiButton('管理账务'))
      await act(async () => { await vi.dynamicImportSettled() })
      expect(document.querySelector('[role="dialog"][aria-labelledby="google-billing-title"]')).not.toBeNull()
      expect(billing).toHaveBeenCalledWith({ action: 'read' })
      const dialog = document.querySelector('[role="dialog"][aria-labelledby="google-billing-title"]')!
      await h.click([...dialog.querySelectorAll('button')].find((button) => button.textContent === '在 HBS 中连接 Google 账户') ?? null)
      expect(billing).toHaveBeenLastCalledWith({ action: 'create_embedded' })
    })

    it('keeps an open Google billing dialog, selected keys and one pending action across Agent sections', async () => {
      h.apiFixture()
      vi.mocked(window.workbench.loadAgentProfiles).mockResolvedValue(normalizeAgentProfiles([
        { id: 'primary', name: 'Cold default fixture', defaultForChat: true },
        { id: 'other', name: 'Explicit fixture' },
      ]))
      const state = {
        connections: [{ id: 'fixture', kind: 'embedded', name: 'Test connection', connected: true }],
        accounts: [{ id: 'fixture-account', observations: [{ accountId: 'fixture-account', currency: 'USD', amount: '1.00', observedAt: 10, connectionId: 'fixture' }] }],
        keys: [{ id: 'one', name: 'First' }, { id: 'two', name: 'Second' }],
      }
      let finish!: (next: typeof state) => void
      const billing = vi.fn((input: { action: string }) => (input.action === 'read' ? Promise.resolve(state) : new Promise<typeof state>((resolve) => { finish = resolve })))
      const usage = vi.fn().mockRejectedValue(new Error('usage fixture'))
      const quotas = vi.fn().mockResolvedValue({ generatedAt: 1, channels: [{ id: 'google', provider: 'google', name: 'Gemini API', status: 'not_integrated', reason: 'google_billing_authorization', source: 'none', checkedAt: 1 }] })
      Object.assign(window.workbench, { googleBilling: billing, readAgentUsage: usage, readProviderQuotas: quotas })
      await h.openApiProvider()
      await h.click(h.apiButton('额度与账务'))
      await h.click(h.apiButton('管理账务'))
      await act(async () => { await vi.dynamicImportSettled() })
      const dialog = document.querySelector<HTMLElement>('[aria-labelledby="google-billing-title"]')!
      const checks = dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      await h.click(checks[1]!)
      const connect = [...dialog.querySelectorAll('button')].find((button) => button.textContent === '在 HBS 中连接 Google 账户')!
      await h.click(connect)
      expect(window.workbench.loadAgentProfiles).not.toHaveBeenCalled()
      await h.render('persona')
      expect(h.container.textContent).toContain('Cold default fixture')
      expect(window.workbench.loadAgentProfiles).toHaveBeenCalledTimes(1)
      expect(document.querySelector('[aria-labelledby="google-billing-title"]')).toBe(dialog)
      await h.render('overview')
      await h.render('hooks')
      expect(document.querySelector('[aria-labelledby="google-billing-title"]')).toBe(dialog)
      expect(checks[1]!.checked).toBe(true)
      expect(connect.disabled).toBe(true)
      expect(billing.mock.calls.filter(([request]) => request.action === 'create_embedded')).toHaveLength(1)
      await act(async () => finish(state))
      expect(connect.disabled).toBe(false)
      await h.click(dialog.querySelector('button[aria-label="关闭"]'))
      expect(document.querySelector('[aria-labelledby="google-billing-title"]')).toBeNull()
      expect(usage).toHaveBeenCalledTimes(1)
      await h.render('exec')
      expect(h.apiDialog()).not.toBeNull()
      await h.click(h.apiButton('关闭'))
      await h.render('overview')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '账务连接') ?? null)
      await h.render('exec')
      await h.render('overview')
      const overviewDialog = document.querySelector<HTMLElement>('[aria-labelledby="google-billing-title"]')!
      expect(overviewDialog).not.toBe(dialog)
      expect(overviewDialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!.checked).toBe(false)
      const beforeClose = usage.mock.calls.length
      await h.click(overviewDialog.querySelector('button[aria-label="关闭"]'))
      expect(usage).toHaveBeenCalledTimes(beforeClose + 1)
      expect(quotas).toHaveBeenCalledWith({ force: true, mode: 'background' })
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '账务连接') ?? null)
      await act(async () => h.navigate('/agent?section=persona&preset=other'))
      await h.render('persona')
      expect(h.container.textContent).toContain('Explicit fixture')
      expect(document.querySelector('[aria-labelledby="google-billing-title"]')).toBeNull()
    })

    it.each((['exec', 'overview'] as const).flatMap((origin) => (['persona', 'sub', 'context'] as const).map((target) => ({ origin, target }))))(
      'keeps the billing interaction open when cold $origin first resolves the default profile in $target',
      async ({ origin, target }) => {
        h.apiFixture()
        vi.mocked(window.workbench.loadAgentProfiles).mockResolvedValue(normalizeAgentProfiles([
          { id: 'primary', name: 'Default fixture', defaultForChat: true },
        ]))
        Object.assign(window.workbench, {
          googleBilling: vi.fn().mockResolvedValue({ accounts: [], connections: [], keys: [] }),
          readAgentUsage: vi.fn().mockRejectedValue(new Error('usage fixture')),
          readProviderQuotas: vi.fn().mockResolvedValue({ generatedAt: 1, channels: [{ id: 'google', provider: 'google', name: 'Gemini', status: 'not_integrated', source: 'none', checkedAt: 1 }] }),
        })
        if (origin === 'exec') {
          await h.openApiProvider()
          await h.click(h.apiButton('额度与账务'))
          await h.click(h.apiButton('管理账务'))
        } else {
          await h.render('overview')
          await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '账务连接') ?? null)
        }
        await act(async () => { await vi.dynamicImportSettled() })
        const dialog = document.querySelector('[aria-labelledby="google-billing-title"]')
        expect(dialog).not.toBeNull()
        expect(window.workbench.loadAgentProfiles).not.toHaveBeenCalled()
        await h.render(target)
        expect(window.workbench.loadAgentProfiles).toHaveBeenCalled()
        expect(document.querySelector('[aria-labelledby="google-billing-title"]')).toBe(dialog)
      },
    )

    it('retains OpenAI billing drafts and isolates a delayed save when a new provider deep link replaces the channel', async () => {
      const config = { authType: 'api_key', baseUrl: 'https://api.openai.com/v1', apiKeys: [{ id: 'key-a', name: 'Primary', configured: true, enabled: true }], legacyContextWindowOverridesPresent: false }
      const account = { keyId: 'key-a', revision: 'r1', configured: false }
      let saved!: () => void
      const billing = vi.fn((request: { action: string }) => (request.action === 'save'
        ? new Promise((resolve) => { saved = () => resolve({ ...account, revision: 'r2', configured: true }) })
        : Promise.resolve(account)))
      Object.assign(window.workbench, {
        loadConfig: vi.fn().mockResolvedValue({ providers: { openai: config, google: { ...config, displayName: 'Google fixture' } } }),
        openaiBilling: billing,
        readAgentUsage: vi.fn().mockRejectedValue(new Error('usage fixture')),
      })
      await h.render('exec', '/agent?section=exec&provider=openai&channelTab=quota')
      await h.click(h.apiButton('编辑账务密钥 · Primary'))
      const secret = h.apiDialog().querySelector<HTMLInputElement>('input[aria-label="Admin API key"]')!
      await h.type(secret, 'fixture-only-admin-value')
      await h.render('overview')
      await h.render('hooks')
      expect(h.apiDialog().querySelector('[aria-label="Admin API key"]')).toBe(secret)
      expect(secret.value).toBe('fixture-only-admin-value')
      await h.click(h.apiButton('保存并查询'))
      await h.render('exec')
      expect(h.apiDialog().querySelector('fieldset[disabled]')).not.toBeNull()
      await act(async () => h.navigate('/agent?section=exec&provider=google&channelTab=quota'))
      await act(async () => { await vi.dynamicImportSettled() })
      expect(h.apiDialog().textContent).toContain('Google fixture')
      expect(h.apiDialog().querySelector('[aria-label="Admin API key"]')).toBeNull()
      await act(async () => saved())
      expect(h.apiDialog().textContent).toContain('Google fixture')
      expect(billing.mock.calls.filter(([request]) => request.action === 'save')).toEqual([[{ action: 'save', keyId: 'key-a', revision: 'r1', adminKey: 'fixture-only-admin-value' }]])
    })

    it('distinguishes the Claude usage website from refreshing an existing CLI login', async () => {
      const now = Date.now()
      const channel = { id: 'claude-code', provider: 'claude-code', name: 'Claude Code', source: 'claude_oauth', status: 'refresh_required', reason: 'credentials_expired', checkedAt: now, recovery: 'claude_cli_refresh', billingUrl: 'https://claude.ai/settings/usage' }
      const repair = vi.fn().mockResolvedValue({ generatedAt: now, channels: [{ ...channel, status: 'ready', reason: undefined, observedAt: now, reading: { balances: [], windows: [{ id: 'five_hour', usedPercent: 5, durationSeconds: 18000 }] } }] })
      const external = vi.fn().mockResolvedValue(undefined)
      Object.assign(window.workbench, {
        readProviderQuotas: vi.fn().mockResolvedValue({ generatedAt: now, channels: [channel] }),
        refreshClaudeQuotaCredentials: repair,
        browserWorkbenchOpenExternalLink: external,
        readAgentUsage: vi.fn().mockResolvedValue({ days: [], channels: [], totalTokens: 0, sessionCount: 0, measuredRequests: 0 }),
      })
      await h.render('overview')
      expect(window.workbench.listAssetManifests).not.toHaveBeenCalled()
      expect(window.workbench.loadAgentProfiles).not.toHaveBeenCalled()
      expect(h.container.textContent).toContain('账号不一定需要重新登录')
      expect(h.container.textContent).not.toContain('登录已过期')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent === '官网用量') ?? null)
      expect(external).toHaveBeenCalledWith({ url: 'https://claude.ai/settings/usage' })
      expect(repair).not.toHaveBeenCalled()
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent === '刷新 CLI 凭据') ?? null)
      expect(repair).toHaveBeenCalledOnce()
      expect(h.container.textContent).toContain('5 小时额度 · 剩余 95%')
      expect(h.container.textContent).not.toContain('刷新 CLI 凭据')
      await h.render('persona')
      expect(window.workbench.loadAgentProfiles).toHaveBeenCalled()
      expect(window.workbench.listAssetManifests).toHaveBeenCalledWith({ kinds: ['prompt-module', 'prompt-pack'], workspacePath: null })
    })

    it('shows authoritative balances and subscription windows, explains Google authorization and refreshes them', async () => {
      const now = Date.now()
      const read = vi.fn().mockResolvedValue({
        generatedAt: now,
        channels: [
          { id: 'ds', provider: 'deepseek', name: 'DeepSeek API', status: 'ready', source: 'deepseek_balance', checkedAt: now, observedAt: now, reading: { balances: [{ id: 'CNY', currency: 'CNY', amount: '19.38', granted: '0.00', paid: '19.38' }], windows: [] } },
          { id: 'codex', provider: 'openai-codex', name: 'Codex 订阅', status: 'ready', source: 'codex_usage', checkedAt: now, observedAt: now, reading: { balances: [{ id: 'extra_credits', unit: 'credits', amount: '0' }], windows: [{ id: 'codex:primary_window', usedPercent: 62, durationSeconds: 604800, resetsAt: now + 3600000 }] } },
          { id: 'google', provider: 'google', name: 'Gemini API', status: 'not_integrated', reason: 'google_billing_authorization', source: 'none', checkedAt: now, billingUrl: 'https://aistudio.google.com/billing' },
        ],
      })
      const external = vi.fn().mockResolvedValue(undefined)
      Object.assign(window.workbench, {
        readProviderQuotas: read,
        browserWorkbenchOpenExternalLink: external,
        readAgentUsage: vi.fn().mockResolvedValue({ schemaVersion: 3, generatedAt: now, days: [], totalTokens: 0, peakSessionTokens: null, longestSessionDurationMs: null, sessionCount: 0, measuredRequests: 0, unmeasuredRequests: 0, cachedInputTokens: null, cacheMeasuredInputTokens: null, channels: [], recent: { since: now, requests: 0, topChannel: null, topModel: null } }),
      })
      await h.render('overview')
      expect(h.container.textContent).toContain('¥19.38')
      expect(h.container.textContent).toContain('每周额度 · 剩余 38%')
      expect(h.container.textContent).toContain('Gemini 余额自动读取尚未接入')
      expect(h.container.textContent).toContain('上次更新')
      expect(h.container.textContent).not.toContain('渠道未提供额度读回')
      const details = [...h.container.querySelectorAll('button')].filter((button) => button.getAttribute('aria-label') === '额度详情')
      await h.click(details[1])
      expect(h.container.textContent).toContain('0 点数')
      expect(h.container.textContent).not.toContain('$0')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent === '官网账单') ?? null)
      expect(external).toHaveBeenCalledWith({ url: 'https://aistudio.google.com/billing' })
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent === '刷新全部额度') ?? null)
      expect(read).toHaveBeenLastCalledWith({ force: true, mode: 'background' })
      await h.changeLocale('en-US')
      expect(h.container.textContent).toContain('Weekly allowance · 38% remaining')
    })
  })

  describe('exec channels, CLI backends, and provider model catalog', () => {
    it('opens API settings directly from the provider row and uses distinct Gemini and Google Vertex color logos', async () => {
      const vertexConfig: RendererApiProviderConfig = { displayName: 'Google Vertex AI', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs/locations/global/endpoints/openapi', apiKeys: [{ id: 'vkey', name: 'Vertex Key', configured: true, enabled: true }], activeApiKeyId: 'vkey', legacyContextWindowOverridesPresent: false }
      h.apiFixture()
      const baseLoad = window.workbench.loadConfig
      Object.assign(window.workbench, {
        loadConfig: vi.fn(async () => {
          const loaded = await baseLoad()
          return { ...loaded, providers: { ...loaded.providers, 'google-vertex': vertexConfig } }
        }),
      })
      await h.render('exec')
      const provider = [...h.container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('我的 Google'))!
      const vertex = [...h.container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('Google Vertex AI'))!
      expect(provider.querySelector('img')?.getAttribute('src')).toBe(geminiColorIcon)
      expect(vertex.querySelector('img')?.getAttribute('src')).toBe(vertexaiColorIcon)
      await h.click(provider)
      expect(h.apiDialog()).not.toBeNull()
      expect(h.apiDialog().querySelector('img')?.getAttribute('src')).toBe(geminiColorIcon)
      expect(h.container.textContent).not.toContain('管理连接')
      await h.click(h.apiButton('模型目录'))
      expect(h.apiDialog().querySelectorAll('input[type="checkbox"]')).toHaveLength(4)
      expect([...h.apiDialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].every((input) => input.checked)).toBe(true)
    })

    it('reopens an existing local service, rejects invalid URLs, and preserves distinct service paths on one port', async () => {
      const saved = { displayName: '原有服务', baseUrl: 'http://localhost:11434/v1', apiKeys: [], legacyContextWindowOverridesPresent: false }
      const read = vi.fn(async () => ({ models: [], status: 'empty' }))
      const write = vi.fn(async () => ({ ...saved, baseUrl: 'http://localhost:11434/second/v1' }))
      Object.assign(window.workbench, {
        loadConfig: async () => ({ providers: { 'local-11434': saved } }),
        readProviderModelCatalog: read, updateConfig: write,
      })
      await h.render('exec')
      const go = (label: string) => h.click([...h.container.querySelectorAll('button')].find(b => b.textContent?.trim() === label) ?? null)
      await go('本地模型')
      await go('＋ 添加本地服务')
      await go('连接本地服务')
      expect(h.apiDialog().textContent).toContain('原有服务')
      expect(write).not.toHaveBeenCalled()
      await h.click(h.apiButton('关闭'))
      await go('＋ 添加本地服务')
      const address = h.container.querySelector<HTMLInputElement>('input[aria-label="服务地址"]')
      read.mockClear()
      await h.type(address, 'invalid endpoint')
      await go('连接本地服务')
      expect(read).not.toHaveBeenCalled()
      expect(write).not.toHaveBeenCalled()
      await h.type(address, 'http://localhost:11434/second/v1')
      await go('连接本地服务')
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ provider: 'local-11434-2', baseUrl: 'http://localhost:11434/second/v1' }))
    })

    it('opens the subscription, CLI and local service dialogs straight from their rows', async () => {
      const codex: RendererApiProviderConfig = { authType: 'oauth', apiKeys: [], legacyContextWindowOverridesPresent: false }
      const local: RendererApiProviderConfig = { displayName: '本地 Ollama', baseUrl: 'http://localhost:11434/v1', apiKeys: [], legacyContextWindowOverridesPresent: false }
      const localAnthropic: RendererApiProviderConfig = { displayName: '本机 Claude 代理', baseUrl: 'http://localhost:8082', apiKeys: [], legacyContextWindowOverridesPresent: false }
      Object.assign(window.workbench, { loadConfig: vi.fn().mockResolvedValue({ providers: { 'openai-codex': codex, 'local-11434': local, anthropic: localAnthropic } }), updateConfig: vi.fn() })
      useWorkbenchStore.setState({ backendStatus: { backends: [{ id: 'claude_code', name: 'Claude Code', installed: true, available: true, version: '1.2.0' }], defaultBackend: null } })
      await h.render('exec')
      const buttons = () => [...h.container.querySelectorAll<HTMLButtonElement>('button')]
      const tab = (label: string) => buttons().find((button) => button.textContent?.trim() === label) ?? null
      const row = (label: string) => buttons().find((button) => { const text = button.textContent?.trim() ?? ''; return text.includes(label) && text !== label }) ?? null
      await h.click(tab('云端模型'))
      expect(h.container.querySelector('.hbs-cloud__columns > section + section')?.textContent).not.toContain('ChatGPT')
      await h.click(tab('＋ 添加订阅'))
      await h.click(row('ChatGPT'))
      expect(h.apiDialog()).not.toBeNull()
      await h.click(h.apiButton('关闭'))
      expect(h.container.textContent).not.toContain('管理连接')
      await h.click(tab('CLI 派遣'))
      await h.click(row('Claude Code'))
      expect(h.container.querySelector('[data-screen-label="CLI 子智能体派遣"]')).not.toBeNull()
      expect(h.container.textContent).not.toContain('渠道设置>')
      await h.click(tab('本地模型'))
      await h.click(tab('本地 Ollama'))
      expect(h.apiDialog()).not.toBeNull()
      expect(h.apiDialog().textContent).toContain('本地 Ollama')
      await h.click(h.apiButton('模型目录'))
      await h.click(h.apiButton('刷新模型'))
      expect(window.workbench.readProviderModelCatalog).toHaveBeenLastCalledWith({ provider: 'local-11434', force: true })
      expect(window.workbench.updateConfig).not.toHaveBeenCalled()
      await h.click(h.apiButton('关闭'))
      await h.click(tab('本机 Claude 代理'))
      expect(h.apiDialog().textContent).toContain('本机 Claude 代理')
      await h.click(h.apiButton('＋ 添加密钥'))
      expect(h.apiDialog().querySelector<HTMLInputElement>('[aria-label="密钥内容"]')).not.toBeNull()
      expect(window.workbench.updateConfig).not.toHaveBeenCalled()
    })

    it('shows the Grok Build CLI catalog separately from xAI API models and saves its model IDs', async () => {
      const backend = { id: 'grok_build', name: 'Grok Build', installed: true, available: true, version: '1.0.34', authStatus: 'logged_in' }
      const ids = ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5']
      const projection = buildUpdatedModelCatalog({
        models: {
          'cli:grok_build': ids.map((id) => ({ id, displayName: id })),
          'api:xai': [{ id: 'grok-api-only', displayName: 'Grok API only' }],
        },
        providers: [{ name: 'xai', configured: true }],
      }, [backend])
      const save = vi.fn().mockResolvedValue(undefined)
      Object.assign(window.workbench, { updateCliConfig: save })
      useWorkbenchStore.setState({ ...projection, backendStatus: { backends: [backend], defaultBackend: null } })
      await h.render('exec')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'CLI 派遣')!)
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.includes('Grok Build'))!)
      const dialog = h.container.querySelector('[data-screen-label="CLI 子智能体派遣"]')!
      expect(dialog.querySelectorAll('[role="checkbox"]')).toHaveLength(4)
      expect(dialog.textContent).not.toContain('未检测到')
      expect(dialog.textContent).not.toContain('grok-api-only')
      await h.type(dialog.querySelector('input[aria-label="搜索模型"]'), 'xAI')
      expect(dialog.querySelectorAll('[role="checkbox"]')).toHaveLength(4)
      await h.type(dialog.querySelector('input[aria-label="搜索模型"]'), 'missing')
      expect(dialog.textContent).toContain('没有匹配的模型')
      await h.type(dialog.querySelector('input[aria-label="搜索模型"]'), 'build-fast')
      await h.click(dialog.querySelector('[role="checkbox"]'))
      await h.click([...dialog.querySelectorAll('button')].find((button) => button.textContent?.trim() === '保存显示模型')!)
      expect(save).toHaveBeenCalledExactlyOnceWith({ modelAllowlist: { grok_build: ['grok-4.7', 'grok-4.6', 'grok-4.5'] } })
    })

    it.each([true, false])('distinguishes an empty CLI model catalog from a missing installation (installed=%s)', async (installed) => {
      useWorkbenchStore.setState({ backendStatus: { backends: [{ id: 'grok_build', name: 'Grok Build', installed, available: installed, version: installed ? '1.0.34' : undefined }], defaultBackend: null } })
      await h.render('exec')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'CLI 派遣')!)
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.includes('Grok Build'))!)
      const dialog = h.container.querySelector('[data-screen-label="CLI 子智能体派遣"]')!
      expect(dialog.querySelectorAll('[role="checkbox"]')).toHaveLength(0)
      if (installed) {
        expect(dialog.textContent).toContain('刷新这个后端')
        expect(dialog.textContent).not.toContain('未检测到该 CLI')
      } else {
        expect(dialog.textContent).toContain('未检测到该 CLI，暂无可用模型')
      }
    })

    it('shows only connected subscriptions, retaining disabled and temporarily unreadable identities', async () => {
      const base = { apiKeys: [], legacyContextWindowOverridesPresent: false }
      const providers = {
        'openai-codex': { ...base, authType: 'oauth', oauthConfigured: true },
        xai: { ...base, authType: 'oauth', oauthConfigured: false },
        kimi_code: { ...base, baseUrl: 'https://api.kimi.com/coding/v1' },
        qwen_token_plan: { ...base, apiKeys: [{ id: 'a', name: 'A', enabled: false, configured: true }], modelPolicy: { disabled: true } },
        minimax_m_plan: { ...base, apiKeysUnavailable: true },
      }
      Object.assign(window.workbench, { loadConfig: vi.fn().mockResolvedValue({ providers }) })
      await h.render('exec')
      const column = h.container.querySelector('.hbs-cloud__columns > section + section')!
      const items = Array.from(column.querySelectorAll('.hbs-cloud__label > span'), item => item.textContent)
      expect(items).toEqual(['ChatGPT', '百炼 Token Plan', 'MiniMax M Plan'])
      expect(column.textContent).toContain('已停用')
      await h.click(column.querySelector('header button'))
      const picker = h.container.querySelector('.hbs-cloud__picker')!
      expect(picker.textContent).toContain('Grok')
      expect(picker.textContent).toContain('Kimi Code')
      expect(picker.textContent).not.toContain('ChatGPT')
      expect(picker.textContent).not.toContain('MiniMax M Plan')
    })

    it('isolates a new Kimi Code key from the configured Moonshot channel in the full editor', async () => {
      const existing = { displayName: 'Kimi API', baseUrl: 'https://api.moonshot.cn/v1',
        apiKeys: [{ id: 'metered', name: 'Metered', enabled: true, configured: true }], legacyContextWindowOverridesPresent: false }
      const save = vi.fn(async () => ({ displayName: 'Kimi Code', baseUrl: 'https://api.kimi.com/coding/v1',
        apiKeys: [{ id: 'plan', name: 'Subscriber', enabled: true, configured: true }], legacyContextWindowOverridesPresent: false }))
      Object.assign(window.workbench, { loadConfig: vi.fn().mockResolvedValue({ providers: { moonshotai: existing } }), updateConfig: save })
      await h.render('exec')
      const columns = h.container.querySelectorAll('.hbs-cloud__columns > section')
      expect(columns).toHaveLength(2)
      expect(columns[0].textContent).toContain('Kimi API')
      expect(columns[0].textContent).not.toContain('Kimi Code')
      expect(columns[1].textContent).not.toContain('Kimi Code')
      await h.click(columns[1].querySelector('header button'))
      const code = [...h.container.querySelectorAll<HTMLButtonElement>('.hbs-cloud__picker button')].find(item => item.textContent?.includes('Kimi Code'))!
      await h.click(code)
      expect(h.apiDialog().querySelectorAll('[role="tab"]')).toHaveLength(4)
      expect(h.apiDialog().textContent).not.toContain('Metered')
      await h.click(h.apiButton('渠道信息'))
      expect(h.apiDialog().querySelector<HTMLInputElement>('input[aria-label="服务地址"]')?.value).toBe('https://api.kimi.com/coding/v1')
      expect(h.apiDialog().querySelector('option:checked')?.textContent).toContain('Responses')
      await h.click(h.apiButton('身份与凭据'))
      await h.click(h.apiButton('＋ 添加密钥'))
      await h.type(h.apiDialog().querySelector<HTMLInputElement>('input[aria-label="密钥内容"]'), 'subscription-fixture')
      await h.click(h.apiButton('添加到草稿'))
      await h.click(h.apiButton('保存'))
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        provider: 'kimi_code', baseUrl: 'https://api.kimi.com/coding/v1', authType: 'api_key',
        apiKeyMutations: [expect.objectContaining({ apiKey: 'subscription-fixture' })],
      }))
      await h.click(h.apiButton('关闭'))
      expect(h.container.querySelector('.hbs-cloud__columns > section + section')?.textContent).toContain('Kimi Code')
    })

    it('lists only configured Chat API providers and adds a preset or a custom provider from the dialog card', async () => {
      const google: RendererApiProviderConfig = { displayName: '我的 Google', apiKeys: [{ id: 'stored', name: 'Primary', configured: true, enabled: true }], activeApiKeyId: 'stored', legacyContextWindowOverridesPresent: false }
      const grok: RendererApiProviderConfig = { displayName: 'Grok 订阅额度通道', authType: 'oauth', oauthConfigured: true, apiKeys: [], legacyContextWindowOverridesPresent: false }
      const save = vi.fn(async (update: { provider: string; displayName?: string; baseUrl?: string }): Promise<RendererApiProviderConfig> => ({ displayName: update.displayName, baseUrl: update.baseUrl, apiKeys: [], legacyContextWindowOverridesPresent: false }))
      Object.assign(window.workbench, { loadConfig: vi.fn().mockResolvedValue({ providers: { google, xai: grok } }), updateConfig: save })
      await h.render('exec')
      const buttons = () => [...h.container.querySelectorAll<HTMLButtonElement>('button')]
      const texts = () => buttons().map((entry) => entry.textContent?.trim() ?? '')
      const dialogInput = (label: string) => h.apiDialog().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
      expect(texts().some((text) => text.startsWith('我的 Google'))).toBe(true)
      expect(texts().some((text) => text.startsWith('Anthropic') || text.startsWith('OpenAI'))).toBe(false)
      expect(h.container.querySelector('[aria-label="API 按量付费"]')?.textContent).not.toContain('Grok')
      expect(h.container.querySelector('[aria-label="订阅额度"]')?.textContent).toContain('Grok')
      await h.click(buttons().find((entry) => entry.textContent?.trim() === '＋ 添加服务商') ?? null)
      expect(h.apiDialog()).not.toBeNull()
      expect(h.apiDialog().querySelector('[role="radio"][aria-checked="true"]')).toBeNull()
      const initialSelect = h.apiDialog().querySelector<HTMLSelectElement>('select[aria-label="服务商"]')!
      expect(initialSelect.value).not.toBe('custom')
      expect([...initialSelect.options].map((option) => option.value)).not.toContain('google')
      expect([...initialSelect.options].map((option) => option.value)).not.toContain('xai')
      expect(dialogInput('渠道名称')?.value).toBe(initialSelect.selectedOptions[0].textContent)
      expect(dialogInput('服务地址')?.value).toBe(resolveProviderRouteBaseUrl(initialSelect.value, undefined))
      expect(save).not.toHaveBeenCalled()
      await act(async () => { initialSelect.value = 'anthropic'; initialSelect.dispatchEvent(new Event('change', { bubbles: true })) })
      expect(dialogInput('渠道名称')?.value).toBe('Anthropic')
      expect(dialogInput('服务地址')?.value).toBe('https://api.anthropic.com')
      await act(async () => { const select = h.apiDialog().querySelector<HTMLSelectElement>('select[aria-label="服务商"]')!; select.value = 'custom'; select.dispatchEvent(new Event('change', { bubbles: true })) })
      expect(dialogInput('渠道名称')?.value).toBe('')
      await h.type(dialogInput('渠道名称'), 'My Relay')
      await h.type(dialogInput('服务地址'), 'https://relay.example.com/v1')
      await h.click(h.apiButton('保存'))
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: 'my-relay', displayName: 'My Relay', baseUrl: 'https://relay.example.com/v1', authType: 'api_key' }))
      expect(h.apiDialog().textContent).toContain('My Relay')
      await h.click(h.apiButton('关闭'))
      expect(texts().some((text) => text.startsWith('My Relay'))).toBe(true)
    })

    it.each([
      { setup: 'the first preset is configured', all: false },
      { setup: 'every preset is configured', all: true },
    ])('adds from remaining provider choices when $setup', async ({ all }) => {
      let providers: Record<string, RendererApiProviderConfig> = {}
      let configChanged = () => {}
      const save = vi.fn()
      Object.assign(window.workbench, {
        loadConfig: vi.fn(async () => ({ providers })),
        updateConfig: save,
        onConfigAck: (listener: Parameters<typeof window.workbench.onConfigAck>[0]) => {
          configChanged = () => listener({ success: true, message: '', modelCatalogInvalidated: true })
          return () => {}
        },
      })
      await h.render('exec')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '＋ 添加服务商') ?? null)
      const presets = [...h.apiDialog().querySelector<HTMLSelectElement>('select[aria-label="服务商"]')!.options]
        .filter((option) => option.value !== 'custom')
        .map((option) => ({ id: option.value, name: option.textContent }))
      const configured = all ? presets : presets.slice(0, 1)
      providers = Object.fromEntries(configured.map((preset) => [preset.id, {
        displayName: `已配置 ${preset.name}`, authType: 'api_key',
        apiKeys: [{ id: 'configured', name: 'Primary', configured: true, enabled: true }], legacyContextWindowOverridesPresent: false,
      } satisfies RendererApiProviderConfig]))
      await h.click(h.apiButton('关闭'))
      await h.render('persona')
      configChanged()
      await h.render('exec')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '＋ 添加服务商') ?? null)
      const select = h.apiDialog().querySelector<HTMLSelectElement>('select[aria-label="服务商"]')
      const remaining = presets[configured.length]
      if (all) expect(select).toBeNull()
      else {
        expect(select?.value).toBe(remaining?.id)
        for (const preset of configured) expect([...select!.options].map(option => option.value)).not.toContain(preset.id)
      }
      expect(h.apiDialog().querySelector<HTMLInputElement>('input[aria-label="渠道名称"]')?.value).toBe(remaining?.name ?? '')
      expect(h.apiDialog().querySelector<HTMLInputElement>('input[aria-label="服务地址"]')?.value).toBe(remaining ? resolveProviderRouteBaseUrl(remaining.id, undefined) : '')
      expect(save).not.toHaveBeenCalled()
    })

    it('opens a logged-in subscription in its management stage and saves the model whitelist without touching auth', async () => {
      const grok: RendererApiProviderConfig = { displayName: 'Grok 订阅额度通道', authType: 'oauth', oauthConfigured: true, oauthAccountId: 'grok@example.com', oauthAccounts: [{ id: 'grok-main', name: '主号', accountId: 'grok@example.com', enabled: true }], activeOAuthCredentialId: 'grok-main', apiKeys: [], legacyContextWindowOverridesPresent: false }
      const codex: RendererApiProviderConfig = { authType: 'oauth', apiKeys: [], legacyContextWindowOverridesPresent: false }
      const save = vi.fn(async (update: { provider: string; modelAllowlist?: string[] }) => ({ ...grok, modelAllowlist: update.modelAllowlist }))
      const models: ModelOption[] = ['grok-4.5', 'grok-4.3'].map((id) => ({ id: `api:xai:${id}`, modelId: id, name: id, provider: 'xAI', providerId: 'xai', channelName: 'Grok', channelType: 'api', backendType: 'native_agent', available: true, contextWindow: 100_000 }))
      Object.assign(window.workbench, { loadConfig: vi.fn().mockResolvedValue({ providers: { xai: grok, 'openai-codex': codex } }), updateConfig: save })
      useWorkbenchStore.setState({ modelCatalog: models, availableModels: models })
      await h.render('exec')
      const buttons = () => [...h.container.querySelectorAll<HTMLButtonElement>('button')]
      const button = (label: string) => buttons().find((entry) => entry.textContent?.trim() === label) ?? null
      await h.click(button('云端模型'))
      await h.click(buttons().find(entry => entry.textContent?.startsWith('Grok')) ?? null)
      expect(h.apiDialog()?.textContent).toContain('身份与凭据')
      expect(h.apiDialog()?.textContent).toContain('grok@example.com')
      await h.click(h.apiButton('模型目录'))
      expect(h.apiDialog()?.querySelectorAll('input[type="checkbox"]')).toHaveLength(2)
      expect(h.apiButton('仅选')).toBeUndefined()
      await h.click(h.apiDialog().querySelector<HTMLInputElement>('input[aria-label="grok-4.3"]')!)
      await h.click(h.apiButton('保存'))
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: 'xai', modelAllowlist: ['grok-4.5'], modelAllowlistMode: 'explicit' }))
      expect(save.mock.calls[0]?.[0]).not.toHaveProperty('oauthAccounts')
      expect(save.mock.calls[0]?.[0]).not.toHaveProperty('activeOAuthCredentialId')
      await h.click(h.apiButton('身份与凭据'))
      expect(h.apiDialog().querySelector('.hbs-channel__member:has(.hbs-channel__badge)')?.textContent).toContain('grok@example.com')
      await h.click(h.apiButton('关闭'))
      await h.click(button('＋ 添加订阅'))
      expect(h.container.querySelector('.hbs-cloud__picker')?.textContent).not.toContain('Grok')
      await h.click(h.container.querySelector<HTMLButtonElement>('.hbs-cloud__picker .hbs-cloud__row'))
      expect(h.apiDialog()?.textContent).toContain('尚未登录订阅账号')
      expect(h.apiDialog()?.querySelector('input[type="password"]')).toBeNull()
    })

    it('filters and changes model views without writing, then updates only the existing allowlist while retaining uncatalogued IDs and credentials', async () => {
      const { save, models } = h.apiFixture(['gemini-fast', 'private-model'])
      await h.openApiProvider()
      expect(h.apiDialog().textContent).not.toContain('白名单')
      expect(h.apiDialog().textContent).toContain('已显示 2 / 5')
      const infoButton = h.apiDialog().querySelector<HTMLButtonElement>('button[aria-label="模型显示说明"]')!
      expect(h.apiDialog().querySelector('[role="tooltip"]')).toBeNull()
      await act(async () => { infoButton.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
      expect(h.apiDialog().querySelector('[role="tooltip"]')?.textContent).toContain('模型选择器')
      await act(async () => { infoButton.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })) })
      expect(h.apiDialog().querySelector('[role="tooltip"]')).toBeNull()
      await h.click(infoButton)
      expect(infoButton.getAttribute('aria-expanded')).toBe('true')
      expect(h.apiDialog().querySelector('[role="tooltip"]')?.textContent).toContain('模型选择器')
      await h.click(infoButton)
      expect(infoButton.getAttribute('aria-expanded')).toBe('false')
      expect(h.apiDialog().querySelector('[role="tooltip"]')).toBeNull()
      expect(h.apiDialog().querySelectorAll('input[type="checkbox"]')).toHaveLength(5)
      expect(h.apiDialog().textContent).toContain('private-model')
      await h.click(h.apiButton('仅看已显示 2'))
      expect(h.apiDialog().querySelectorAll('input[type="checkbox"]')).toHaveLength(2)
      await h.click(h.apiButton('仅看已显示 2'))
      await h.searchModels('PRO')
      expect(h.apiDialog().querySelectorAll('input[type="checkbox"]')).toHaveLength(2)
      expect(save).not.toHaveBeenCalled()
      await h.click(h.apiButton('选中匹配项'))
      await h.click(h.apiButton('保存'))
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'google', modelAllowlist: ['gemini-fast', 'private-model', 'gemini-pro', 'gemini-pro-preview'] }))
      await h.click(h.apiButton('排除匹配项'))
      await h.click(h.apiButton('保存'))
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: ['gemini-fast', 'private-model'] }))
      for (const [update] of save.mock.calls) {
        for (const field of ['apiKeyMutations', 'apiKeyOrder', 'deletedApiKeyIds', 'activeApiKeyId']) expect(update).not.toHaveProperty(field)
      }
      expect(useWorkbenchStore.getState().modelCatalog).toEqual(models)
      await h.click(h.apiButton('身份与凭据'))
      expect(h.apiDialog().textContent).toContain('Primary')
    })

    it('selects filtered models and persists deselecting the last model as an explicit empty selection', async () => {
      const { save, models } = h.apiFixture()
      await h.openApiProvider()
      await h.searchModels('pro')
      await h.click(h.apiButton('仅选匹配项'))
      expect(h.apiDialog().querySelectorAll('input[type="checkbox"]')).toHaveLength(2)
      await h.click(h.apiButton('保存'))
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: ['gemini-pro', 'gemini-pro-preview'] }))
      expect(h.apiButton('仅选')).toBeUndefined()
      await h.click(h.apiButton('仅看已显示 2'))
      const proCheckbox = h.apiDialog().querySelector<HTMLInputElement>('input[aria-label="gemini-pro"]')!
      const proPreviewCheckbox = h.apiDialog().querySelector<HTMLInputElement>('input[aria-label="gemini-pro-preview"]')!
      await h.click(proCheckbox)
      await h.click(proPreviewCheckbox)
      expect(proCheckbox.checked).toBe(false)
      expect(proPreviewCheckbox.checked).toBe(false)
      await h.click(h.apiButton('保存'))
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: [], modelAllowlistMode: 'explicit' }))
      expect(useWorkbenchStore.getState().modelCatalog).toEqual(models)
    })

    it('groups provider catalog models into collapsible model families sorted newest-first with formal display names', async () => {
      const config: RendererApiProviderConfig = {
        displayName: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-6.2-sol',
        apiKeys: [{ id: 'stored', name: 'Primary', configured: true, enabled: true }],
        activeApiKeyId: 'stored',
        legacyContextWindowOverridesPresent: false,
        modelAllowlist: ['gpt-6.2-sol'],
        modelAllowlistMode: 'explicit',
      }
      const models: ModelOption[] = [
        { id: 'api:openai:o3', modelId: 'o3', name: 'o3', provider: 'OpenAI', providerId: 'openai', channelName: 'OpenAI', channelType: 'api', backendType: 'native_agent', available: true, contextWindow: 190_000, releaseDate: '2025-04-16T00:00:00.000Z' },
        { id: 'api:openai:o3-2025-04-16', modelId: 'o3-2025-04-16', name: 'o3-2025-04-16', provider: 'OpenAI', providerId: 'openai', channelName: 'OpenAI', channelType: 'api', backendType: 'native_agent', available: true, contextWindow: 190_000, releaseDate: '2025-04-16T00:00:00.000Z' },
        { id: 'api:openai:gpt-6.2-sol', modelId: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', provider: 'OpenAI', providerId: 'openai', channelName: 'OpenAI', channelType: 'api', backendType: 'native_agent', available: true, contextWindow: 997_500, releaseDate: '2026-11-24T00:00:00.000Z' },
        { id: 'api:openai:gpt-6.2-astra', modelId: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', provider: 'OpenAI', providerId: 'openai', channelName: 'OpenAI', channelType: 'api', backendType: 'native_agent', available: true, contextWindow: 997_500, releaseDate: '2026-11-24T00:00:00.000Z' },
      ]
      const save = vi.fn(async (update: { modelAllowlist?: string[]; modelAllowlistMode?: 'implicit' | 'explicit' }) => ({ ...config, modelAllowlist: update.modelAllowlist, modelAllowlistMode: update.modelAllowlistMode }))
      Object.assign(window.workbench, { loadConfig: vi.fn().mockResolvedValue({ providers: { openai: config } }), updateConfig: save })
      useWorkbenchStore.setState({ modelCatalog: models, availableModels: models, selectedModel: 'gpt-6.2-sol', selectedBackendType: 'native_agent' })

      await h.render('exec')
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.includes('OpenAI')) ?? null)
      await h.click(h.apiButton('模型目录'))

      const titles = [...h.apiDialog().querySelectorAll('.prototype-api-models__group-title')].map((el) => el.textContent?.trim())
      expect(titles).toEqual(['GPT-6.2 模型家族', 'o3 模型家族'])
      expect(h.apiDialog().querySelector('input[aria-label="gpt-6.2-sol"]')).toBeNull()
      expect(h.apiDialog().querySelector('input[aria-label="o3"]')).toBeNull()

      const gpt62Toggle = [...h.apiDialog().querySelectorAll<HTMLButtonElement>('.prototype-api-models__group-toggle')].find((button) => button.textContent?.includes('GPT-6.2 模型家族'))!
      await h.click(gpt62Toggle)
      expect(h.apiDialog().querySelector('input[aria-label="gpt-6.2-sol"]')).not.toBeNull()
      expect(h.apiDialog().querySelector('input[aria-label="gpt-6.2-astra"]')).not.toBeNull()
      expect(h.apiDialog().textContent).toContain('GPT-6.2 Sol')
      expect(h.apiDialog().textContent).toContain('gpt-6.2-sol')

      const o3Toggle = [...h.apiDialog().querySelectorAll<HTMLButtonElement>('.prototype-api-models__group-toggle')].find((button) => button.textContent?.includes('o3 模型家族'))!
      await h.click(o3Toggle)
      expect(h.apiDialog().querySelector('input[aria-label="o3"]')).not.toBeNull()
      await h.click(h.apiButton('全选 GPT-6.2 模型家族'))
      await h.click(h.apiButton('保存'))
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
        provider: 'openai',
        modelAllowlist: ['gpt-6.2-sol', 'gpt-6.2-astra'],
        modelAllowlistMode: 'explicit',
      }))
    })

    it('jumps from the provider model catalog shortcut to capability routing voice tab and closes the modal', async () => {
      h.apiFixture(['gemini-fast'])
      let activeSection: PrototypeAgentSection = 'exec'
      const renderStateful = () => h.render(activeSection, '/agent?section=exec', (next) => {
        activeSection = next
        h.mocks.sectionChanged(next)
      })

      await renderStateful()
      await h.click([...h.container.querySelectorAll('button')].find((button) => button.textContent?.includes('我的 Google')) ?? null)
      await h.click(h.apiButton('模型目录'))
      await h.click(h.apiButton('能力路由'))

      expect(h.mocks.sectionChanged).toHaveBeenCalledWith('route')
      expect(h.container.querySelector('[data-screen-label="渠道管理"]')).toBeNull()

      await renderStateful()
      expect(h.container.textContent).toContain('语音识别')
      expect(h.container.textContent).toContain('生图')
      expect(h.container.textContent).not.toContain('搜索执行方式')
    })

    it('opens the requested provider directly on the catalog tab when channelTab=catalog is passed', async () => {
      await h.render('exec', '/agent?section=exec&provider=openai&channelTab=catalog')
      await act(async () => { await vi.dynamicImportSettled() })
      const catalogTab = document.querySelector<HTMLButtonElement>('#channel-tab-catalog')
      expect(catalogTab).not.toBeNull()
      expect(catalogTab?.getAttribute('aria-selected')).toBe('true')
    })
  })
})
