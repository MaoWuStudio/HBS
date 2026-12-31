// SPDX-License-Identifier: MPL-2.0
import { deferred, makeCatalogModel, useChannelManagerHarness } from './test-support/channel-manager-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderModelCatalogSnapshot } from '@shared/providers/providerModelCatalog'
import type { ExtensionsSnapshot, InstalledExtension } from '@shared/extensions/extensionContracts'
import { useWorkbenchStore } from '@/store'

describe('ProviderChannelManager — protocols and model catalog', () => {
  const h = useChannelManagerHarness()

  describe('API protocols and adapters', () => {
    it('saves a gateway protocol and restores automatic routing from channel settings', async () => {
      await h.render({ initialTab: 'info' })
      const select = () => h.container.querySelector<HTMLOptionElement>('option[value="responses"]')!.parentElement as HTMLSelectElement
      expect(select().value).toBe('auto')
      for (const choice of ['responses', 'chat_completions', 'auto'] as const) {
        await h.selectOption(select(), choice)
        await h.click('保存')
        expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, openaiProtocol: choice }))
        expect(select().value).toBe(choice)
      }
    })

    it('saves an explicit adapter, keeps its ID when disabled, and restores the independent protocol preference on clear', async () => {
      h.config = { ...h.config, openaiProtocol: 'responses' }
      const extension: InstalledExtension = {
        id: 'install-1', packageId: 'kit', name: 'Kit', enabled: true, source: 'local', installedAt: '', version: '1', settings: {},
        bundledCapabilities: { skills: false, mcp: false }, contributes: { apps: [], settings: [], themes: [], actions: [], providerAdapters: [
          { id: 'gateway', label: 'Gateway', baseProtocol: 'openai-compatible', declarative: { omitParameters: ['temperature'] } },
        ] },
      }
      const pluginListeners = new Set<(snapshot: ExtensionsSnapshot) => void>()
      Object.assign(window.workbench, {
        extensionsList: async () => ({ ok: true, value: { extensions: [extension] } }),
        onExtensionsChanged: (listener: (snapshot: ExtensionsSnapshot) => void) => {
          pluginListeners.add(listener)
          return () => { pluginListeners.delete(listener) }
        },
      })
      await h.render({ initialTab: 'info' })
      const choose = () => h.container.querySelector<HTMLOptionElement>('option[value="kit:gateway"]')!.closest('select')!
      const protocol = () => h.container.querySelector<HTMLOptionElement>('option[value="responses"]')!.closest('select')!
      expect(choose().value).toBe('')
      await act(async () => { choose().value = 'kit:gateway'; choose().dispatchEvent(new Event('change', { bubbles: true })) })
      expect(h.container.querySelector('select[aria-label="API 协议"]')).toBeNull()
      expect(h.button('测试连接').disabled).toBe(true)
      await h.click('模型目录')
      expect(h.button('刷新模型').disabled).toBe(true)
      await h.click('渠道信息')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, protocolAdapterId: 'kit:gateway' }))
      expect(h.mocks.save.mock.calls.at(-1)![0]).not.toHaveProperty('openaiProtocol')
      await act(async () => { for (const listener of pluginListeners) listener({ extensions: [{ ...extension, enabled: false }] }) })
      expect(choose().value).toBe('kit:gateway')
      expect(choose().querySelector('option[value="kit:gateway"]')).toMatchObject({
        disabled: true, textContent: expect.stringContaining('未就绪'),
      })
      await act(async () => { choose().value = ''; choose().dispatchEvent(new Event('change', { bubbles: true })) })
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, protocolAdapterId: null }))
      expect(protocol().disabled).toBe(false)
      expect(protocol().value).toBe('responses')
    })

    it('filters protocol adapters on the Anthropic channel to anthropic-messages contributions', async () => {
      h.provider = 'anthropic'
      h.config = { ...h.config, baseUrl: 'https://claude-relay.example.com' }
      const extension: InstalledExtension = {
        id: 'install-1', packageId: 'kit', name: 'Kit', enabled: true, source: 'local', installedAt: '', version: '1', settings: {},
        bundledCapabilities: { skills: false, mcp: false },
        contributes: {
          apps: [], settings: [], themes: [], actions: [],
          providerAdapters: [
            { id: 'openai-gw', label: 'OpenAI Gateway', baseProtocol: 'openai-compatible', declarative: { omitParameters: ['store'] } },
            { id: 'claude-gw', label: 'Claude Relay', baseProtocol: 'anthropic-messages', declarative: { omitParameters: ['cache_control'] } },
          ],
        },
      }
      Object.assign(window.workbench, {
        extensionsList: async () => ({ ok: true, value: { extensions: [extension] } }),
        onExtensionsChanged: () => () => {},
      })
      await h.render({ initialTab: 'info' })
      expect(h.container.querySelector('option[value="kit:openai-gw"]')).toBeNull()
      const option = h.container.querySelector<HTMLOptionElement>('option[value="kit:claude-gw"]')!
      expect(option).not.toBeNull()
      await h.selectOption(option.closest('select')!, 'kit:claude-gw')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'anthropic', protocolAdapterId: 'kit:claude-gw' }))
    })

    it('shows the resolved automatic protocol and explains model-level precedence on demand', async () => {
      h.provider = 'openai'
      h.config = { ...h.config, baseUrl: 'https://api.openai.com/v1', openaiProtocol: 'auto' }
      await h.render({ initialTab: 'info' })

      const protocolSelect = h.container.querySelector<HTMLSelectElement>('select[aria-label="API 协议"]')!
      const autoOption = protocolSelect.querySelector<HTMLOptionElement>('option[value="auto"]')!
      expect(autoOption.textContent).toBe('自动（OpenAI Responses）')

      await h.input('服务地址', 'https://relay.example.com/v1')
      expect(autoOption.textContent).toBe('自动（Chat Completions）')

      const infoButton = h.container.querySelector<HTMLButtonElement>('button[aria-label="API 协议说明"]')!
      expect(h.container.querySelector('[role="tooltip"]')).toBeNull()
      await h.click('API 协议说明')
      const tooltip = h.container.querySelector('[role="tooltip"]')
      expect(tooltip?.textContent).toBe('自动根据服务地址选择协议。模型目录中的单独设置优先。')
      await act(async () => infoButton.click())
      expect(h.container.querySelector('[role="tooltip"]')).toBeNull()
      expect(h.mocks.test).not.toHaveBeenCalled()
    })

    it('counts protocol exceptions and lets the user remove an override for a model outside the current catalog', async () => {
      h.config.modelProtocols = { 'private-id': 'responses', 'saved-model': 'chat_completions' }
      await h.render({ initialTab: 'info' })
      h.mocks.read.mockClear()
      await h.click('协议例外 · 2')
      expect(document.activeElement).toBe(h.button('模型目录'))
      const protocol = h.container.querySelector<HTMLSelectElement>('select[aria-label="private-id API 协议"]')!
      expect(protocol.value).toBe('responses')
      await h.selectOption(protocol, '')
      await h.click('渠道信息')
      expect(h.button('协议例外 · 1')).toBeDefined()
      expect(h.mocks.read).not.toHaveBeenCalled()
      expect(h.mocks.test).not.toHaveBeenCalled()
      await h.click('保存')
      expect(h.mocks.save.mock.lastCall?.[0]).toMatchObject({ modelProtocols: { 'saved-model': 'chat_completions' } })
      expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('modelAllowlist')
    })

    it('keeps a custom channel automatic without model references or expert configuration', async () => {
      h.provider = 'custom-relay'
      h.config = { ...h.config, baseUrl: 'https://gateway.example/v1', displayName: 'Gateway' }
      await h.render({ initialTab: 'info' })
      const protocol = h.container.querySelector<HTMLSelectElement>('select[aria-label="API 协议"]')!
      expect(protocol.closest('details')).toBeNull()
      expect(protocol.value).toBe('auto')
      expect(h.container.textContent).not.toMatch(/参考模型|参考服务商|显示别名|专家设置|思考字段/u)
      await h.input('渠道名称', 'My gateway')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ displayName: 'My gateway' }))
      expect(h.mocks.save.mock.calls.at(-1)?.[0]).not.toHaveProperty('compatibility')
    })

    it('shows and saves maxOutputTokens when a custom channel selects anthropic_messages', async () => {
      h.provider = 'custom-minimax-relay'
      h.config = {
        ...h.config,
        displayName: 'MiniMax Relay',
        baseUrl: 'https://relay.example.com/anthropic',
        openaiProtocol: 'auto',
      }
      await h.render({ initialTab: 'info' })

      const limit = h.container.querySelector<HTMLInputElement>('input[aria-label="最大输出令牌数"]')!
      expect(limit.closest('details')).toBeNull()
      expect(limit.getAttribute('aria-description')).toContain('尚未验证')
      expect(limit.closest('.hbs-channel__field')?.querySelector('button.hbs-field-info')).not.toBeNull()
      const protocolSelect = h.container.querySelector<HTMLSelectElement>('select[aria-label="API 协议"]')!
      await act(async () => {
        protocolSelect.value = 'anthropic_messages'
        protocolSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })

      const maxOutputInput = h.container.querySelector<HTMLInputElement>('input[aria-label="最大输出令牌数"]')
      expect(maxOutputInput).not.toBeNull()
      await h.input('最大输出令牌数', '262144')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'custom-minimax-relay',
        openaiProtocol: 'anthropic_messages',
        maxTokens: 262_144,
      }))
    })
  })

  describe('model catalog refresh, allowlists, lifecycle, and per-model protocols', () => {
    it('configures a custom Realtime endpoint under the saved provider without probing remote services', async () => {
      const save = vi.fn(async () => ({}))
      const probe = vi.fn()
      Object.assign(window.workbench, { getModalitySettings: async () => ({ voice: { channels: {} } }),
        setModalitySettings: save, localRuntime: probe })
      await h.render({ initialTab: 'catalog' })
      await h.click('地爬接入 · saved-model')
      const dialog = h.container.querySelector('[role="dialog"][aria-label="地爬接入"]')!
      const protocol = dialog.querySelector<HTMLSelectElement>('select[aria-label="实时协议"]')!
      expect([...protocol.options].map(option => option.value)).not.toContain('map.realtime')
      expect(dialog.textContent).not.toContain('检测能力')
      await h.selectOption(protocol, 'duplex')
      await h.selectOption(dialog.querySelector<HTMLSelectElement>('select[aria-label="画面输入"]')!, 'video')
      const fps = dialog.querySelector('input[aria-label="视觉帧率上限（FPS）"]')!
      const hint = fps.closest('label')?.querySelector('[data-hbs-tooltip]')?.getAttribute('data-hbs-tooltip')
      expect(hint).toContain('按当前模型和服务实际支持的帧率填写')
      expect(hint).toContain('留空则自动匹配')
      expect(hint).toContain('豆包 Seed Realtime 1.0 为 2 FPS')
      expect(hint).toContain('Gemini Live 为 1 FPS')
      expect(fps.getAttribute('aria-description')).toBe(hint)
      await h.input('视觉帧率上限（FPS）', '1.5')
      await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())
      expect(save).toHaveBeenCalledWith({ voice: { live: { modelProfile: {
        channelId: 'api_' + h.provider, providerId: h.provider, model: 'saved-model', protocol: 'duplex', video: true, maxVideoFps: 1.5,
      } } } })
      expect(probe).not.toHaveBeenCalled()
    })

    it('keeps official call capabilities fixed and presents the advertised upper bounds', async () => {
      h.provider = 'qwen'
      const model = 'qwen3.8-omni-flash-realtime'
      h.config = { ...h.config, modelAllowlist: [model], baseUrl: 'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' }
      h.mocks.read.mockResolvedValue(h.catalog([model]))
      const save = vi.fn(async () => ({}))
      Object.assign(window.workbench, { setModalitySettings: save,
        getModalitySettings: async () => ({ voice: { liveCallModels: [{ channelId: h.provider, model,
          capabilities: { source: 'protocol', video: true, maxVideoFps: 1, maxVideoLongEdge: 1024 } }] } }) })
      await h.render({ initialTab: 'catalog' })
      await h.click('地爬接入 · ' + model)
      const dialog = h.container.querySelector('[role="dialog"][aria-label="地爬接入"]')!
      expect(dialog.querySelector('select[aria-label="实时协议"]')).toBeNull()
      expect(dialog.querySelector('select[aria-label="通话指令"]')).toBeNull()
      expect(dialog.querySelector('input[aria-label="视觉帧率上限（FPS）"]')?.getAttribute('max')).toBe('1')
      await h.input('画面长边 (px)', '800')
      await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click())
      expect(save).toHaveBeenCalledWith({ voice: { live: { modelProfile: { channelId: 'qwen', model, maxVideoLongEdge: 800 } } } })
    })
    it.each([{ models: [] }, { models: ['saved-model'] }])('preserves readable selections $models and damaged data while saving other channel settings', async ({ models }) => {
      h.config = { ...h.config, modelAllowlist: models, modelAllowlistMode: 'explicit', modelAllowlistUnavailable: true }
      await h.render({ initialTab: 'catalog' })
      expect(h.container.textContent).toContain('有效选择和原数据已保留。')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="saved-model"]')?.checked).toBe(models.includes('saved-model'))
      await h.click('渠道信息')
      await h.input('渠道名称', 'Renamed')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[0]?.[0]).toMatchObject({ displayName: 'Renamed' })
      expect(h.mocks.save.mock.calls[0]?.[0]).not.toHaveProperty('modelAllowlist')
      expect(h.mocks.save.mock.calls[0]?.[0]).not.toHaveProperty('modelAllowlistMode')
      await h.click('模型目录')
      await h.click('恢复默认')
      await h.click('应用到草稿')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[1]?.[0]).toMatchObject({ modelAllowlist: [], modelAllowlistMode: 'implicit' })
    })

    it('identifies reference models and keeps an unverified connection result neutral', async () => {
      const reference = { ...h.catalog(['MiniMax-M3.1-Flash']), source: 'official_reference' as const }
      reference.models[0] = { ...reference.models[0], catalogSource: 'official_reference', catalogReviewedAt: '2026-10-31', maxOutputTokens: 524288 }
      h.mocks.read.mockResolvedValue(reference)
      h.mocks.test.mockResolvedValue({ success: false, status: 'not_verified', message: 'Not verified', checkedAt: 100 })
      await h.render({ initialTab: 'catalog' })
      expect(h.container.textContent).toContain('官方参考目录 · 未验证账号可用性')
      expect(h.container.querySelector('[data-hbs-tooltip="输出上限 524,288"]')).not.toBeNull()
      await h.click('渠道信息'); await h.click('测试连接')
      const status = h.button('尚未验证')
      expect(status?.textContent).toBe('尚未验证')
      expect(status?.getAttribute('data-outcome')).toBe('unverified')
      expect(status?.querySelector('svg')).toBeNull()
    })

    it('saves a fresh channel without rendering per-row use-model actions and shows advertised context window shorthand', async () => {
      h.config = { ...h.config, modelAllowlist: undefined }
      h.mocks.read.mockImplementation(async ({ draft }) => ({
        ...h.catalog(['first-model'], 100, Boolean(draft)),
        models: [{
          id: 'first-model',
          displayName: 'first-model',
          supportsThinking: true,
          provider: h.provider,
          contextWindow: 996_147,
          advertisedContextWindow: 1_048_576,
          contextWindowStatus: 'known' as const,
        }],
        enabledModelIds: [],
      }))
      const originalSelect = useWorkbenchStore.getState().selectModelAndWait
      const select = vi.fn().mockResolvedValue('selected')
      const modelUsed = vi.fn()
      useWorkbenchStore.setState({ selectModelAndWait: select })
      try {
        await h.render({ fresh: true, initialTab: 'catalog', onModelUsed: modelUsed })
        await h.click('刷新模型')
        expect(h.container.querySelector<HTMLInputElement>('input[aria-label="first-model"]')?.checked).toBe(false)
        expect(h.container.textContent).not.toContain('使用模型')
        expect(h.container.textContent).not.toContain('仅选')
        expect(h.container.querySelector('.prototype-api-models__meta')?.textContent).toBe('1M')
        expect(h.container.querySelector('.prototype-api-models__meta')?.getAttribute('data-hbs-tooltip')).toBe('1,048,576 tokens')
        await h.click('保存')
        expect(h.mocks.save).toHaveBeenCalledOnce()
        expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('model')
        expect(select).not.toHaveBeenCalled()
        expect(modelUsed).not.toHaveBeenCalled()
      } finally {
        useWorkbenchStore.setState({ selectModelAndWait: originalSelect })
      }
    })

    it('subscribes a new official channel without freezing its preview or replacing the application default', async () => {
      h.provider = 'anthropic'
      h.config = { ...h.config, baseUrl: 'https://api.anthropic.com', modelAllowlist: undefined }
      h.mocks.read.mockResolvedValue(h.catalog(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-4-6'], 100, true))
      await h.render({ fresh: true, initialTab: 'catalog' })
      await h.click('刷新模型')
      expect(h.container.textContent).toContain('推荐名单')
      expect(h.container.querySelector('.prototype-api-models__summary')?.textContent).toContain('2 / 3')
      await h.click('保存')
      const saved = h.mocks.save.mock.lastCall?.[0]
      expect(saved).toMatchObject({ provider: 'anthropic', modelPolicy: { selection: { preset: 'recommended' } } })
      expect(saved).not.toHaveProperty('modelAllowlist')
      expect(saved).not.toHaveProperty('initializeChatDefaults')
    })

    it('restores recommended models only after preview and leaves non-recommended models searchable', async () => {
      h.provider = 'anthropic'
      h.config = { ...h.config, baseUrl: 'https://api.anthropic.com', modelAllowlist: ['claude-sonnet-4-6'], modelAllowlistMode: 'explicit' }
      h.mocks.read.mockResolvedValue(h.catalog(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-sonnet-4-6']))
      await h.render({ initialTab: 'catalog' })
      await h.click('恢复推荐名单')
      expect(h.container.querySelector('.hbs-model-rules__models')?.textContent).toContain('claude-opus-5-6加入')
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.click('应用到草稿')
      await h.click('保存')
      expect(h.mocks.save.mock.lastCall?.[0]).toMatchObject({ modelAllowlistMode: 'implicit', modelPolicy: { selection: { preset: 'recommended' } } })
      const search = h.container.querySelector<HTMLInputElement>('.prototype-api-models__search input')!
      await h.input(search.getAttribute('aria-label')!, 'claude-sonnet-4-6')
      expect(h.container.textContent).toContain('claude-sonnet-4-6')
    })

    it('saves an explicitly empty model selection without re-enabling on catalog refresh', async () => {
      await h.render({ initialTab: 'catalog' })
      await act(async () => h.container.querySelector<HTMLInputElement>('input[aria-label="saved-model"]')!.click())
      await act(async () => h.container.querySelector<HTMLInputElement>('input[aria-label="private-model"]')!.click())
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: [], modelAllowlistMode: 'explicit' }))
      await h.click('身份与凭据')
      await h.click('模型目录')
      const checkboxes = [...h.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      expect(checkboxes).toHaveLength(1)
      expect(checkboxes.every((checkbox) => !checkbox.checked)).toBe(true)
      await h.click('刷新模型')
      expect([...h.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].every((checkbox) => !checkbox.checked)).toBe(true)
      expect(h.mocks.save).toHaveBeenCalledTimes(1)
      await act(async () => h.container.querySelector<HTMLInputElement>('input[aria-label="saved-model"]')!.click())
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: ['saved-model'], modelAllowlistMode: 'explicit' }))
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="saved-model"]')?.checked).toBe(true)
    })

    it.each([undefined, []])('keeps newly discovered models unchecked in legacy all mode (%j) without saving on refresh', async (allowlist) => {
      h.config.modelAllowlist = allowlist
      h.mocks.read.mockResolvedValueOnce({ ...h.catalog(['saved-model']), enabledModelIds: ['saved-model'] })
      await h.render({ initialTab: 'catalog' })
      h.mocks.read.mockResolvedValueOnce({ ...h.catalog(['saved-model', 'new-model'], 200), enabledModelIds: ['saved-model'] })
      await h.click('刷新模型')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="saved-model"]')?.checked).toBe(true)
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="new-model"]')?.checked).toBe(false)
      expect(h.mocks.save).not.toHaveBeenCalled()
      expect(h.config.modelAllowlist).toEqual(allowlist)
      await act(async () => h.container.querySelector<HTMLInputElement>('input[aria-label="new-model"]')!.click())
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: ['saved-model', 'new-model'] }))
    })

    it('keeps saved catalog updates and selections when cancelling a tested draft, including late previews', async () => {
      await h.render({ initialTab: 'catalog' })
      expect(h.container.textContent).toContain('private-model')
      h.mocks.read.mockResolvedValueOnce(h.catalog(['saved-model', 'new-model'], 200))
      await h.click('刷新模型')
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="new-model"]')?.checked).toBe(false)
      await h.click('渠道信息')
      await h.input('服务地址', 'https://draft.example/v1')
      await h.click('测试连接')
      expect(h.mocks.test).toHaveBeenLastCalledWith({ provider: h.provider, force: true, draft: { baseUrl: 'https://draft.example/v1', keyId: 'primary' } })
      await h.click('模型目录')
      await h.click('刷新模型')
      expect(h.container.textContent).toContain('草稿预览')
      expect(h.container.textContent).toContain('preview-model')
      expect(h.button('地爬接入 · preview-model').disabled).toBe(true)
      expect(h.mocks.save).not.toHaveBeenCalled()
      // A saved Host update received during preview must survive cancellation.
      await act(async () => h.emitCatalogChanged(h.catalog(['saved-model', 'new-model', 'background-model'], 250)))
      await h.click('取消编辑')
      expect(h.container.textContent).not.toContain('preview-model')
      expect(h.container.textContent).toContain('background-model')
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="private-model"]')?.checked).toBe(true)
      await h.click('渠道信息')
      await h.input('服务地址', 'https://later.example/v1')
      const pending = deferred<ProviderModelCatalogSnapshot>()
      h.mocks.read.mockReturnValueOnce(pending.promise)
      await h.click('模型目录')
      await h.click('刷新模型')
      await h.click('取消编辑')
      await act(async () => pending.resolve(h.catalog(['late-draft-model'], 400, true)))
      expect(h.container.textContent).not.toContain('late-draft-model')
      expect(h.container.textContent).toContain('background-model')
    })

    it('adds from the catalog popover only after composition and keeps duplicate entries in the same draft', async () => {
      h.mocks.read.mockResolvedValue(h.catalog(['saved-model', 'second'], 80, false))
      await h.render({ initialTab: 'catalog' })
      await h.click('添加自定义模型')
      const input = h.container.querySelector<HTMLInputElement>('[aria-label="自定义模型 ID"]')!
      await h.input('自定义模型 ID', '  my-model  ')
      const enter = (isComposing: boolean) => act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing }))
      })
      await enter(true)
      expect(input.isConnected).toBe(true)
      await enter(false)
      expect(input.isConnected).toBe(false)
      expect(document.activeElement).toBe(h.button('添加自定义模型'))
      await h.click('添加自定义模型')
      await h.input('自定义模型 ID', 'my-model')
      expect(h.button('添加模型').disabled).toBe(true)
      expect(h.container.textContent).toContain('已在当前名单中')
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it('offers a jump link to capability routing next to the model catalog heading and guards unsaved edits', async () => {
      const openCapabilityRouting = vi.fn()
      await h.render({ initialTab: 'catalog', onOpenCapabilityRouting: openCapabilityRouting })
      const jumpButton = h.button('能力路由')
      expect(jumpButton.closest('.hbs-channel__section-title')?.querySelector('h3')?.textContent?.trim()).toBe('模型目录')

      await h.click('能力路由')
      expect(openCapabilityRouting).toHaveBeenCalledTimes(1)

      expect(h.container.querySelector('[aria-label="自定义模型 ID"]')).toBeNull()
      await h.click('添加自定义模型')
      await h.input('自定义模型 ID', 'custom-draft-model')
      await h.click('添加模型')
      expect(h.container.querySelector('[aria-label="自定义模型 ID"]')).toBeNull()
      await h.click('能力路由')
      expect(h.confirmation()?.textContent).toContain('放弃未保存的渠道设置？')
      await h.decide('cancel')
      expect(openCapabilityRouting).toHaveBeenCalledTimes(1)

      await h.click('能力路由')
      await h.decide('confirm')
      expect(openCapabilityRouting).toHaveBeenCalledTimes(2)
    })

    it('keeps a deprecated Claude selectable without a date and labels overdue schedules as planned', async () => {
      h.config = { ...h.config, modelAllowlist: ['postponed'] }
      h.mocks.read.mockResolvedValue({
        ...h.catalog([]),
        models: [
          makeCatalogModel('current'),
          { ...makeCatalogModel('postponed'), lifecycle: 'deprecated', shutdownDate: '2020-01-15' },
          { ...makeCatalogModel('no-date'), lifecycle: 'deprecated' },
          { ...makeCatalogModel('gone'), lifecycle: 'retired', availability: 'removed' },
        ],
      })
      await h.render({ initialTab: 'catalog' })
      expect(h.container.textContent).toContain('预计 2020-01-15 停用')
      expect(h.container.querySelector('input[aria-label="no-date"]')).toBeNull()
      const control = h.container.querySelector<HTMLSelectElement>('select[aria-label="模型状态"]')!
      await h.selectOption(control, 'retiring')
      expect(h.container.querySelector('input[aria-label="no-date"]')).not.toBeNull()
      await h.click('选中匹配项')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ modelAllowlist: ['postponed', 'no-date'] }))
    })

    it('keeps chosen retiring models, reveals others by status or search and excludes expired candidates', async () => {
      h.config = { ...h.config, modelAllowlist: ['old-active', 'expired-saved'] }
      h.mocks.read.mockResolvedValue({
        ...h.catalog([]),
        models: [
          makeCatalogModel('current'),
          { ...makeCatalogModel('old-active'), shutdownDate: '2027-04-01' },
          { ...makeCatalogModel('old-hidden'), shutdownDate: '2027-04-01' },
          { ...makeCatalogModel('expired'), shutdownDate: '2026-12-11', availability: 'removed' },
          { ...makeCatalogModel('delisted'), availability: 'removed' },
          { ...makeCatalogModel('expired-saved'), shutdownDate: '2026-12-11', availability: 'removed' },
        ],
      })
      await h.render({ initialTab: 'catalog' })
      const ids = () => [...h.container.querySelectorAll('.prototype-api-models__choice input')].map((item) => item.getAttribute('aria-label'))
      expect(ids()).toEqual(expect.arrayContaining(['current', 'old-active', 'expired-saved']))
      expect(ids()).not.toContain('old-hidden')
      expect(ids()).not.toContain('delisted')
      expect(h.container.textContent).toContain('2027-04-01')
      expect(h.container.textContent).toContain('2026-12-11')
      await h.click('选中匹配项')
      const control = h.container.querySelector<HTMLSelectElement>('select[aria-label="模型状态"]')!
      await h.selectOption(control, 'retiring')
      expect(ids().sort()).toEqual(['old-active', 'old-hidden'])
      await h.selectOption(control, '')
      const field = h.container.querySelector('.prototype-api-models__search input')!
      await h.input(field.getAttribute('aria-label')!, 'old-hidden')
      expect(ids()).toEqual(['old-hidden'])
      await h.input(field.getAttribute('aria-label')!, 'expired')
      expect(ids()).toEqual(['expired-saved'])
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ modelAllowlist: ['old-active', 'expired-saved', 'current'] }))
    })

    it('keeps the model catalog free of per-row protocol controls on official channels', async () => {
      h.provider = 'openai'
      h.config = { ...h.config, baseUrl: 'https://api.openai.com/v1', openaiProtocol: 'auto' }
      h.mocks.read.mockResolvedValue(h.catalog(['gpt-5.4', 'gpt-4o'], 100, false))
      await h.render({ initialTab: 'catalog' })
      await vi.waitFor(() => {
        expect(
          h.container.querySelector('input[aria-label="gpt-5.4"]')
          ?? h.container.querySelector('.prototype-api-models__group-toggle'),
        ).not.toBeNull()
      })
      for (const toggle of [...h.container.querySelectorAll<HTMLButtonElement>('.prototype-api-models__group-toggle')]) {
        await act(async () => toggle.click())
      }
      expect(h.container.querySelector('input[aria-label="gpt-5.4"]')).not.toBeNull()
      expect(h.container.querySelector('select[aria-label="gpt-5.4 API 协议"]')).toBeNull()
    })

    it('keeps custom single-protocol catalogs clean and reveals per-model protocol controls when by_model is selected', async () => {
      h.provider = 'my-relay'
      h.config = {
        ...h.config,
        displayName: 'Custom Relay',
        baseUrl: 'https://relay.example.com/v1',
        openaiProtocol: 'auto',
      }
      h.mocks.read.mockResolvedValue(h.catalog(['gpt-5.4', 'claude-opus-4-6', 'gemini-4-hydrogen', 'deepseek-reasoner'], 100, false))
      await h.render({ initialTab: 'catalog' })
      await vi.waitFor(() => {
        expect(h.container.querySelectorAll('.prototype-api-models__group-toggle').length).toBeGreaterThan(0)
      })
      for (const toggle of [...h.container.querySelectorAll<HTMLButtonElement>('.prototype-api-models__group-toggle')]) {
        await act(async () => toggle.click())
      }
      expect(h.container.querySelector('input[aria-label="gpt-5.4"]')).not.toBeNull()
      expect(h.container.querySelector('select[aria-label="gpt-5.4 API 协议"]')).toBeNull()

      await h.click('渠道信息')
      const protocolSelect = h.container.querySelector<HTMLSelectElement>('select[aria-label="API 协议"]')!
      expect(protocolSelect.querySelector<HTMLOptionElement>('option[value="auto"]')?.textContent).toBe('自动（Chat Completions）')
      expect([...protocolSelect.options].map(option => option.value)).toEqual([
        'auto',
        'by_model',
        'chat_completions',
        'responses',
        'anthropic_messages',
        'google_generate_content',
      ])

      await act(async () => {
        protocolSelect.value = 'by_model'
        protocolSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(h.container.querySelector('input[aria-label="最大输出令牌数"]')).not.toBeNull()

      await h.click('模型目录')
      await vi.waitFor(() => {
        expect(h.container.querySelector('select[aria-label="gpt-5.4 API 协议"]')).not.toBeNull()
      })

      const gptProtocol = h.container.querySelector<HTMLSelectElement>('select[aria-label="gpt-5.4 API 协议"]')!
      const claudeProtocol = h.container.querySelector<HTMLSelectElement>('select[aria-label="claude-opus-4-6 API 协议"]')!
      const geminiProtocol = h.container.querySelector<HTMLSelectElement>('select[aria-label="gemini-4-hydrogen API 协议"]')!
      const deepseekProtocol = h.container.querySelector<HTMLSelectElement>('select[aria-label="deepseek-reasoner API 协议"]')!

      expect(gptProtocol.options[0]?.textContent).toBe('默认 · Responses')
      expect(claudeProtocol.options[0]?.textContent).toBe('默认 · Messages')
      expect(geminiProtocol.options[0]?.textContent).toBe('默认 · Gemini')
      expect(deepseekProtocol.options[0]?.textContent).toBe('默认 · Chat')

      await act(async () => {
        geminiProtocol.value = 'chat_completions'
        geminiProtocol.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(geminiProtocol.dataset.overridden).toBe('true')

      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({
        provider: 'my-relay',
        openaiProtocol: 'by_model',
        modelProtocols: { 'gemini-4-hydrogen': 'chat_completions' },
      }))

      await act(async () => {
        geminiProtocol.value = ''
        geminiProtocol.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({
        provider: 'my-relay',
        modelProtocols: {},
      }))
    })

    it('auto-resolves OpenRouter to Responses (clean catalog) and OpenCode Zen to native per-model routing', async () => {
      h.provider = 'my-gateway'
      h.config = {
        ...h.config,
        displayName: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        openaiProtocol: 'auto',
      }
      h.mocks.read.mockResolvedValue(h.catalog(['gpt-6.2-sol', 'claude-opus-4-6', 'gemini-4-hydrogen'], 100, false))
      await h.render({ initialTab: 'info' })

      const protocolSelect = h.container.querySelector<HTMLSelectElement>('select[aria-label="API 协议"]')!
      expect(protocolSelect.querySelector<HTMLOptionElement>('option[value="auto"]')?.textContent).toBe('自动（OpenAI Responses）')
      const limit = h.container.querySelector<HTMLInputElement>('input[aria-label="最大输出令牌数"]')!
      expect(limit.closest('details')).toBeNull()
      expect(limit.getAttribute('aria-description')).toContain('尚未验证')
      expect(limit.closest('.hbs-channel__field')?.querySelector('button.hbs-field-info')).not.toBeNull()

      await h.click('模型目录')
      await vi.waitFor(() => {
        expect(h.container.querySelectorAll('.prototype-api-models__group-toggle').length).toBeGreaterThan(0)
      })
      for (const toggle of [...h.container.querySelectorAll<HTMLButtonElement>('.prototype-api-models__group-toggle')]) {
        await act(async () => toggle.click())
      }
      expect(h.container.querySelector('select[aria-label="gpt-6.2-sol API 协议"]')).toBeNull()

      await h.click('渠道信息')
      await h.input('服务地址', 'https://opencode.ai/zen/v1')
      const updatedProtocolSelect = h.container.querySelector<HTMLSelectElement>('select[aria-label="API 协议"]')!
      expect(updatedProtocolSelect.querySelector<HTMLOptionElement>('option[value="auto"]')?.textContent).toBe('自动（按模型原生协议（多协议中转））')
      expect(h.container.querySelector('input[aria-label="最大输出令牌数"]')).not.toBeNull()

      await h.click('模型目录')
      await vi.waitFor(() => {
        expect(h.container.querySelector('select[aria-label="gpt-6.2-sol API 协议"]')).not.toBeNull()
      })
      expect(h.container.querySelector<HTMLSelectElement>('select[aria-label="gpt-6.2-sol API 协议"]')?.options[0]?.textContent).toBe('默认 · Responses')
      expect(h.container.querySelector<HTMLSelectElement>('select[aria-label="claude-opus-4-6 API 协议"]')?.options[0]?.textContent).toBe('默认 · Messages')
      expect(h.container.querySelector<HTMLSelectElement>('select[aria-label="gemini-4-hydrogen API 协议"]')?.options[0]?.textContent).toBe('默认 · Gemini')
    })

    it('uses one Host catalog for chat and media, scopes bulk edits and keeps explicit empty distinct from defaults', async () => {
      const discover = vi.fn()
      Object.assign(window.workbench, { discoverModalityCatalog: discover })
      h.mocks.read.mockResolvedValue({
        ...h.catalog([], 100, false),
        defaultModelIds: ['saved-model'],
        newModelIds: ['audio'],
        models: [
          { id: 'saved-model', displayName: 'Assistant', capabilities: ['chat', 'tts'], aliases: ['voice-chat'] },
          { id: 'audio', displayName: 'Narrator', capabilities: ['tts', 'stt'], origins: [{ evidence: 'metadata', status: 'current' }] },
        ],
      })
      await h.render({ initialTab: 'catalog' })
      const filter = (name: string, value: string) => h.selectOption(h.container.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!, value)
      const list = () => [...h.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map((el) => el.getAttribute('aria-label'))
      expect(discover).not.toHaveBeenCalled()
      expect(h.button('保存').disabled).toBe(true)
      await filter('模型用途', 'tts')
      expect(list()).toEqual(expect.arrayContaining(['saved-model', 'audio']))
      await filter('模型来源', 'metadata')
      expect(list()).toEqual(['audio'])
      await h.click('选中匹配项')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: ['saved-model', 'private-model', 'audio'] }))
      await filter('模型状态', 'new')
      await h.click('排除匹配项')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: ['saved-model', 'private-model'] }))
      await h.click('清空整个渠道')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: [], modelAllowlistMode: 'explicit' }))
      await h.click('恢复默认')
      // Custom endpoints have no implicit official lineup.
      expect(h.container.querySelector('.hbs-model-rules__models')?.textContent).toBe('')
      await h.click('应用到草稿')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ modelAllowlist: [], modelAllowlistMode: 'implicit' }))
      await filter('模型来源', '')
      await filter('模型状态', '')
      await h.click('自动纳入新模型')
      await h.input('模型 ID 前缀', 'au')
      expect(h.button('应用到草稿').disabled).toBe(true)
      await h.click('添加条件')
      expect(h.container.querySelector('.hbs-model-rules__models')?.textContent).toContain('audio')
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="audio"]')?.checked).toBe(false)
      await h.click('应用到草稿')
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="audio"]')?.checked).toBe(true)
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ modelPolicy: { selection: { preset: 'rules' }, autoInclude: { families: ['au'] } } }))
      expect(discover).not.toHaveBeenCalled()
    })

    it('offers one relay deployment for confirmation without subscribing to future deployments', async () => {
      h.provider = 'api_relay'
      h.config = { ...h.config, modelAllowlist: [], modelAllowlistMode: 'implicit', defaultModel: undefined,
        modelPolicy: { selection: { preset: 'rules' } } }
      h.mocks.read.mockResolvedValue(h.catalog(['only-deployment']))
      await h.render({ initialTab: 'catalog' })
      await h.click('加入 · only-deployment')
      await h.click('保存')
      expect(h.config.modelPolicy?.selection).toEqual({ preset: 'rules', pinned: ['only-deployment'] })
    })

    it('shows why an older model is retained and points to its current track without changing bindings', async () => {
      h.config = { ...h.config, modelAllowlist: [], modelAllowlistMode: 'implicit', defaultModel: undefined,
        modelPolicy: { selection: { preset: 'current' } } }
      const base = h.catalog(['demo-1', 'demo-2'])
      h.mocks.read.mockResolvedValue({ ...base, direct: true,
        models: [{ ...base.models[0], retainedBy: ['session', 'task'] }, base.models[1]] })
      await h.render({ initialTab: 'catalog' })
      await h.click('模型偏好 · demo-1')
      const detail = h.container.querySelector('.hbs-model-preferences')
      expect(detail?.textContent).toContain('会话 · 任务')
      expect(detail?.textContent).toContain('demo-2')
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it('pins a current model independently of the subscription and can release it again', async () => {
      const policy = { autoInclude: { families: ['auto-'] }, selection: { preset: 'rules' as const } }
      h.config = { ...h.config, modelAllowlist: [], modelAllowlistMode: 'implicit', defaultModel: 'saved-model', modelPolicy: policy }
      h.mocks.read.mockResolvedValue(h.catalog(['saved-model', 'auto-one', 'auto-two']))
      await h.render({ initialTab: 'catalog' })
      await h.click('模型偏好 · auto-one')
      await h.click('手动保留 · auto-one')
      await h.click('保存')
      expect(h.config.modelPolicy?.selection).toEqual({ preset: 'rules', pinned: ['auto-one'] })
      expect(h.config.modelAllowlistMode).toBe('implicit')
      await h.click('手动保留 · auto-one')
      await h.click('保存')
      expect(h.config.modelPolicy?.selection?.pinned ?? []).toEqual([])
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="auto-one"]')?.checked).toBe(true)
    })

    it('persists only manual exceptions, keeps refreshed matches and allows an explicit freeze and reset', async () => {
      const policy = { favorites: ['saved-model'], autoInclude: { families: ['auto-'] }, selection: { preset: 'rules' as const } }
      h.config = { ...h.config, modelAllowlist: [], modelAllowlistMode: 'implicit', defaultModel: 'saved-model', modelPolicy: policy }
      const base = h.catalog(['saved-model', 'auto-one', 'auto-old', 'other-model'])
      base.models[2].availability = 'removed'
      h.mocks.read.mockResolvedValue({ ...base, defaultModelIds: ['saved-model'] })
      await h.render({ initialTab: 'catalog' })
      const box = (id: string) => h.container.querySelector<HTMLInputElement>(`input[aria-label="${id}"]`)!
      expect(box('auto-one').checked).toBe(true)
      await act(async () => box('auto-one').click())
      await act(async () => box('other-model').click())
      expect(h.container.textContent).toContain('自动纳入 · 1')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[0][0]).not.toHaveProperty('modelAllowlist')
      expect(h.config.modelPolicy?.selection).toEqual({ preset: 'rules', excluded: ['auto-one'], pinned: ['other-model'] })
      h.mocks.read.mockResolvedValue(h.catalog(['saved-model', 'auto-one', 'auto-two', 'other-model'], 200))
      await h.click('刷新模型')
      expect(box('auto-one').checked).toBe(false)
      expect(box('auto-two').checked).toBe(true)
      expect(box('other-model').checked).toBe(true)
      const search = h.container.querySelector<HTMLInputElement>('.prototype-api-models__search input')!
      await h.input(search.getAttribute('aria-label')!, 'other')
      await h.click('自动纳入新模型')
      const preview = () => h.container.querySelector('.hbs-model-rules__models')?.textContent
      expect(preview()).toBe('')
      await h.click('移除条件 · 模型 ID 前缀 · auto-')
      expect(preview()).toBe('auto-two移出')
      await h.click('取消')
      expect(h.button('保存').disabled).toBe(true)
      await h.click('自动纳入新模型')
      await h.click('冻结当前名单')
      await h.click('保存')
      expect(h.config.modelAllowlistMode).toBe('explicit')
      expect(h.config.modelAllowlist).toEqual(['auto-two', 'other-model', 'saved-model'])
      expect(h.config.modelPolicy?.autoInclude).toEqual(policy.autoInclude)
      await h.click('自动纳入新模型')
      expect(preview()).toBe('auto-one加入other-model移出')
      await h.click('改用规则')
      await h.click('保存')
      expect(h.config.modelAllowlistMode).toBe('implicit')
      expect(h.config.modelPolicy).toEqual(policy)
      expect(search.value).toBe('other')
      await h.click('恢复默认')
      expect(preview()).toBe('auto-one移出auto-two移出')
      expect(h.container.textContent).toContain('将移除 1 条自动纳入规则')
      await h.click('应用到草稿')
      await h.click('保存')
      expect(h.config.modelPolicy?.favorites).toEqual(policy.favorites)
      expect(h.config.modelPolicy?.autoInclude).toBeUndefined()
      expect(h.mocks.test).not.toHaveBeenCalled()
    })

    it('shows and copies the exact model ID without changing eligibility', async () => {
      const id = 'sample/' + 'extended-'.repeat(18) + 'release'
      h.mocks.read.mockResolvedValue(h.catalog([id]))
      await h.render({ initialTab: 'catalog' })
      await h.click('查看模型 ID · ' + id)
      expect(h.container.querySelector('.hbs-model-id code')?.textContent).toBe(id)
      await h.click('复制模型 ID')
      expect(h.mocks.writeClipboard).toHaveBeenCalledWith(id)
      expect(h.button('保存').disabled).toBe(true)
    })

    it('keeps the full filtered selection across pages, including the last entry', async () => {
      const ids = Array.from({ length: 203 }, (_, index) => `demo-${String(index).padStart(5, '0')}`)
      h.mocks.read.mockResolvedValue(h.catalog(ids, 90, false))
      await h.render({ initialTab: 'catalog' })
      expect(h.container.querySelectorAll('.prototype-api-models__row').length).toBeLessThan(ids.length)
      await h.click('下一页')
      await h.click('下一页')
      expect(h.button('下一页').disabled).toBe(true)
      await h.click('选中匹配项')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[0][0].modelAllowlist).toEqual(expect.arrayContaining([...ids, 'saved-model', 'private-model']))
    })

    it('shows only the current session’s last matching channel and model wire limit', async () => {
      const { currentSessionId, messages } = useWorkbenchStore.getState()
      const turn = (id: string, api: string, limit: number) => ({
        id, content: '', role: 'assistant' as const, timestamp: 100,
        meta: { providerDispatchRecord: { provider: api, model: 'saved-model', source: 'openai_compatible', stage: 'request', maxTokensSent: limit } },
      })
      try {
        useWorkbenchStore.setState({ currentSessionId: 'test', messages: [turn('a', h.provider, 534), turn('b', 'other', 658)] })
        await h.render({ initialTab: 'catalog' })
        await h.click('模型偏好 · saved-model')
        const panel = h.container.querySelector('.hbs-model-preferences')
        expect(panel?.textContent).toContain('上次请求的上限 · 534')
        expect(panel?.textContent).not.toContain('max_tokens')
        await h.click('模型输出上限')
        expect(panel?.querySelector('[role=tooltip]')?.textContent).toContain('max_tokens')
        expect(panel?.textContent).not.toContain('658')
        await act(async () => useWorkbenchStore.setState({ currentSessionId: 'other', messages: [turn('c', 'other', 122)] }))
        expect(panel?.textContent).not.toContain('上次请求')
      } finally {
        await act(async () => useWorkbenchStore.setState({ currentSessionId, messages }))
      }
    })

    it('edits model preferences independently of the restricted list and keeps the same footer after rejection', async () => {
      h.mocks.read.mockResolvedValue({ ...h.catalog(['saved-model'], 80, false), status: 'stale', reason: '403' })
      await h.render({ initialTab: 'catalog' })
      const footer = h.container.querySelector('.hbs-channel__footer')
      expect(h.container.textContent).toContain('403')
      await h.click('模型偏好 · saved-model')
      await h.click('日常显示 · saved-model')
      await h.click('自动匹配 · saved-model')
      await h.click('收藏 · saved-model')
      await h.input('模型输出上限 · saved-model', '0')
      await h.click('保存')
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.input('模型输出上限 · saved-model', '7654')
      h.mocks.save.mockRejectedValueOnce(new Error('save failed'))
      await h.click('保存')
      expect(h.container.querySelector('.hbs-channel__footer')).toBe(footer)
      expect(footer?.textContent).toContain('save failed')
      expect(h.container.textContent).toContain('手动名单')
      expect(h.button('自动纳入新模型').textContent).toBe('自动纳入新模型')
      expect(h.container.querySelector('.hbs-model-rules summary')).toBeNull()
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({
        modelPolicy: { hidden: ['saved-model'], manualOnly: ['saved-model'], favorites: ['saved-model'], maxTokensByModel: { 'saved-model': 7654 } },
      }))
      expect(h.mocks.save.mock.calls[1][0]).not.toHaveProperty('modelAllowlist')
      await h.click('渠道信息')
      await h.click('启用渠道')
      expect(h.container.textContent).toContain('定时任务')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[2][0].modelPolicy).toMatchObject({ disabled: true, favorites: ['saved-model'] })
      expect(h.mocks.save.mock.calls[2][0]).not.toHaveProperty('apiKeyMutations')
      await h.click('启用渠道')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[3][0].modelPolicy).toMatchObject({ disabled: false, hidden: ['saved-model'] })
      expect(h.mocks.test).not.toHaveBeenCalled()
    })

    it('keeps automatic checks independent, confirms the chosen item and exposes the spent counter before disabling', async () => {
      const modes = { image: 'unknown', audio: 'unsupported', video: 'unsupported', tools: 'unknown', strictJson: 'unknown' }
      const current = {
        endpoint: 'ep_1234567890abcdef', protocol: 'openai-chat-completions', local: false, revision: 'saved',
        overrides: {}, automatic: modes, effective: modes, sources: Object.fromEntries(Object.keys(modes).map(k => [k, 'protocol'])),
        evidence: [], observing: true, testing: false, spent: 0, contextSource: 'unknown',
      }
      const governance = vi.fn(async input => ({ ...current, policy: input.policy || undefined, spent: input.policy ? 2 : 0 }))
      Object.assign(window.workbench, { governProviderModel: governance })
      await h.render({ initialTab: 'catalog' })
      await h.click('模型能力 · private-model')
      const panel = h.container.querySelector('.hbs-model-detail')!
      const check = () => panel.querySelector<HTMLSelectElement>('select[aria-label="自动验证项目"]')
      expect(check()).toBeNull()
      expect(panel.querySelector('details')).toBeNull()
      await h.click('自动验证')
      await h.selectOption(check()!, 'inference')
      await h.input('累计请求上限', '5')
      expect(h.button('保存并启用').disabled).toBe(true)
      await h.click('仅限本机')
      expect(panel.querySelector<HTMLSelectElement>('select[aria-label="测试项目"]')?.value).toBe('tools')
      await h.click('保存并启用')
      expect(h.confirmation()?.textContent).toContain('基础推理')
      expect(h.confirmation()?.textContent).toContain('0 / 5')
      await h.decide('cancel')
      expect(governance).toHaveBeenCalledTimes(1)
      await h.click('保存并启用')
      await h.decide('confirm')
      expect(governance).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'schedule', revision: 'saved',
        policy: { item: 'inference', localOnly: false, trigger: 'changed', requests: 5 } }))
      expect(panel.textContent).toContain('已用 2 / 5')
      await h.selectOption(check()!, 'tools')
      await h.click('关闭模型能力')
      expect(h.confirmation()?.textContent).toContain('未保存')
      await h.decide('cancel')
      await h.click('自动验证')
      expect(panel.textContent).toContain('累计计数')
      expect(governance).toHaveBeenCalledTimes(2)
      await h.click('关闭自动验证')
      expect(governance).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'schedule', policy: null }))
      expect(check()).toBeNull()
      expect(h.mocks.test).not.toHaveBeenCalled()
    })

    it('edits an exact retained model only after saving the channel and confirms a real probe separately', async () => {
      const modes = { image: 'unknown', audio: 'unsupported', video: 'unsupported', tools: 'unknown', strictJson: 'unknown' }
      const current = {
        endpoint: 'ep_1234567890abcdef', protocol: 'openai-chat-completions', local: true, revision: 'saved',
        overrides: {}, automatic: modes, effective: modes,
        sources: Object.fromEntries(Object.keys(modes).map((item) => [item, 'protocol'])),
        evidence: [], observing: true, testing: false, spent: 0, contextSource: 'unknown',
      }
      const governance = vi.fn(async (input) => ({ ...current, overrides: input.overrides ?? current.overrides }))
      Object.assign(window.workbench, { governProviderModel: governance })
      await h.render({ initialTab: 'catalog' })
      const details = h.container.querySelector<HTMLButtonElement>('[aria-label="模型能力 · private-model"]')!
      expect(governance).not.toHaveBeenCalled()
      await act(async () => details.click())
      expect(governance).toHaveBeenCalledWith(expect.objectContaining({ action: 'inspect', provider: h.provider, model: 'private-model' }))
      const checkbox = [...h.container.querySelectorAll<HTMLInputElement>('.hbs-model-detail input[type="checkbox"]')].find((item) => item.parentElement?.textContent === 'PNG')!
      await act(async () => checkbox.click())
      expect(h.button('单项实测').disabled).toBe(true)
      await h.click('保存能力设置')
      expect(governance).toHaveBeenLastCalledWith(expect.objectContaining({
        action: 'save', model: 'private-model', revision: 'saved', overrides: { mediaTypes: ['image/jpeg', 'image/gif', 'image/webp'] },
      }))
      await h.click('单项实测')
      expect(h.confirmation()?.textContent).toContain('private-model')
      await h.decide('cancel')
      expect(governance).toHaveBeenCalledTimes(2)
      await h.click('单项实测')
      await h.decide('confirm')
      expect(governance).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'verify', provider: h.provider, model: 'private-model', item: 'tools' }))
    })
  })
})
