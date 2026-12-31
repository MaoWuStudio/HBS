// SPDX-License-Identifier: MPL-2.0
import { useChannelManagerHarness } from './test-support/channel-manager-harness'
import { act } from 'react'
import { describe, expect, it } from 'vitest'

describe('ProviderChannelManager — prompt cache preferences and eligibility', () => {
  const h = useChannelManagerHarness()
  const cacheSelect = () => h.container.querySelector<HTMLSelectElement>('select[aria-label^="缓存写入"],select[aria-label="Claude 缓存"]')
  const cacheOptions = () => [...(cacheSelect()?.options ?? [])].map(option => option.value)

  it('saves Meta retention independently and hides the field for other endpoints', async () => {
    h.provider = 'meta_muse'
    h.config = { ...h.config, baseUrl: 'https://api.meta.ai/v1', modelAllowlist: ['muse-ember-1.1'] }
    await h.render({ initialTab: 'info' })
    const retention = () => h.container.querySelector<HTMLSelectElement>('select[aria-label="缓存保留方式"]')
    expect(retention()?.value).toBe('default')
    expect(retention()?.getAttribute('aria-description')).toContain('Meta')
    await h.selectOption(retention()!, '24h')
    await h.click('保存')
    expect(h.mocks.save.mock.lastCall?.[0]).toMatchObject({ metaPromptCacheRetention: '24h' })
    expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('openaiPromptCacheRetention')
    await h.input('服务地址', 'https://relay.example/v1')
    expect(retention()).toBeNull()
  })

  it('keeps rates in a keyboard accessible hint and uses only local snapshots on open', async () => {
    h.provider = 'openai'
    h.config = { ...h.config, baseUrl: 'https://api.openai.com/v1', modelAllowlist: ['gpt-6.1-terra'] }
    await h.render({ initialTab: 'info' })
    expect(h.mocks.read).toHaveBeenCalledWith({ provider: h.provider, force: false, cachedOnly: true })
    expect(h.mocks.quotas).toHaveBeenCalledWith({ provider: h.provider, force: false, mode: 'cached' })
    await h.selectOption(cacheSelect()!, '12h_prefix')
    expect(cacheSelect()?.selectedOptions[0].textContent).toBe('前缀 12 小时 · 其余 30 分钟')
    expect(h.container.textContent).not.toContain('2.5×')
    const hint = h.container.querySelector<HTMLButtonElement>('button[aria-label="当前协议与缓存费率"]')!
    await act(async () => hint.focus())
    const tip = h.container.querySelector('[role="tooltip"]')!
    expect(tip.textContent).toContain('2.5×')
    expect(tip.textContent).toContain('1.25×')
    expect(tip.textContent).toContain('0.05×')
    await act(async () => { hint.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })) })
    expect(h.container.querySelector('[role="tooltip"]')).toBeNull()
    expect(cacheSelect()).toBeTruthy()
    expect(h.mocks.test).not.toHaveBeenCalled()
  })

  it.each([
    ['anthropic', 'https://api.anthropic.com', 'claude-opus-5-5', 'anthropicPromptCacheTtl'],
    ['openai', 'https://api.openai.com/v1', 'gpt-6-luna', 'openaiPromptCacheTtl'],
    ['google-vertex', 'https://aiplatform.googleapis.com/v1/projects/demo/locations/global/endpoints/openapi',
      'anthropic/claude-opus-5-5', 'anthropicPromptCacheTtl'],
  ] as const)('saves only the native %s caching preference without a connection test', async (id, baseUrl, modelId, field) => {
    h.provider = id
    h.config = { ...h.config, baseUrl, modelAllowlist: [modelId] }
    await h.render({ initialTab: 'info' })
    expect(cacheSelect()?.getAttribute('aria-label')).toBe(id === 'google-vertex' ? 'Claude 缓存' : '缓存写入')
    expect(h.container.textContent).not.toContain('允许缓存维护')
    expect(cacheOptions()).toEqual(id === 'openai' ? ['30m', '12h_prefix', '12h', 'off'] : ['5m', '1h', 'off'])
    expect(cacheSelect()?.getAttribute('aria-description')).toContain(id === 'google-vertex' ? 'Vertex AI' : '1.25×')
    expect(h.container.textContent).not.toContain('1.25×')
    await h.selectOption(cacheSelect()!, 'off')
    await h.click('取消编辑')
    expect(cacheSelect()?.value).toBe(id === 'openai' ? '30m' : '5m')
    await h.selectOption(cacheSelect()!, 'off')
    await h.click('保存')
    expect(h.mocks.save.mock.lastCall?.[0]).toMatchObject({ [field]: 'off' })
    expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('cacheMaintenanceEnabled')
    expect(cacheSelect()?.value).toBe('off')
    if (id === 'google-vertex') await h.click('编辑完整地址')
    await h.input('服务地址', 'https://relay.example/v1')
    expect(cacheSelect()).toBeNull()
    expect(h.mocks.test).not.toHaveBeenCalled()
  })

  it.each([
    ['openai', 'https://api.openai.com/v1', 'gpt-4o', {}],
    ['openai', 'https://api.openai.com/v1', 'gpt-6-luna', { authType: 'oauth' }],
    ['openai', 'https://api.openai.com/v1', 'gpt-6-luna', { protocolAdapterId: 'test:adapter' }],
    ['openai', 'https://api.openai.com/v1', 'gpt-6-luna', { protocolAdapterIdUnavailable: true }],
    ['openai', 'https://api.openai.com/v1', 'gpt-6-luna', { baseUrlUnavailable: true }],
    ['moonshotai', 'https://api.moonshot.cn/v1', 'kimi-k2.6', {}],
    ['moonshotai', 'https://api.moonshot.cn/v1', 'kimi-k2.6', { openaiProtocol: 'chat_completions' }],
    ['google-vertex', 'https://aiplatform.googleapis.com/v1/projects/demo/locations/global/endpoints/openapi', 'gemini-3-flash', {}],
    ['deepseek', 'https://api.deepseek.com', 'deepseek-flash', {}],
  ] as const)('omits cache settings on ineligible %s routes (%s, %s, %j)', async (id, baseUrl, modelId, extras) => {
    h.provider = id
    h.config = { ...h.config, baseUrl, modelAllowlist: [modelId], ...extras }
    await h.render({ initialTab: 'info' })
    expect(cacheSelect()).toBeNull()
    expect(h.container.textContent).not.toContain('允许缓存维护')
    expect(h.mocks.test).not.toHaveBeenCalled()
  })

  it('allows setup before model discovery and excludes Responses-only choices when saving a Chat channel', async () => {
    h.provider = 'openai'
    h.config = { baseUrl: 'https://api.openai.com/v1', apiKeys: [], legacyContextWindowOverridesPresent: false }
    await h.render({ fresh: true, initialTab: 'info' })
    expect(cacheOptions()).toEqual(['30m', '12h_prefix', '12h', 'off'])
    await h.selectOption(cacheSelect()!, 'off')
    const protocol = () => h.container.querySelector<HTMLOptionElement>('option[value="responses"]')!.closest('select')!
    await h.selectOption(protocol(), 'chat_completions')
    expect(cacheOptions()).toEqual(['30m', '12h_prefix', 'off'])
    expect(cacheSelect()?.value).toBe('30m')
    await h.selectOption(protocol(), 'responses')
    expect(cacheSelect()?.value).toBe('off')
    await h.selectOption(protocol(), 'chat_completions')
    await h.click('保存')
    expect(h.mocks.save.mock.lastCall?.[0]).toMatchObject({ openaiProtocol: 'chat_completions' })
    expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('openaiPromptCacheTtl')
  })

  it('previews the saved Chat preference when an unsaved Responses choice no longer applies', async () => {
    h.provider = 'openai'
    h.config = { ...h.config, baseUrl: 'https://api.openai.com/v1', modelAllowlist: ['gpt-6-luna'],
      modelPolicy: { disabled: true }, openaiPromptCacheTtl: '12h_prefix' }
    await h.render({ initialTab: 'info' })
    await h.selectOption(cacheSelect()!, 'off')
    await h.selectOption(h.container.querySelector<HTMLOptionElement>('option[value="responses"]')!.closest('select')!, 'chat_completions')
    expect(cacheSelect()?.value).toBe('12h_prefix')
    await h.click('保存')
    expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('openaiPromptCacheTtl')
    expect(cacheSelect()?.value).toBe('12h_prefix')
  })

  it('offers retention only for models with a choice, without applying new-generation write rates', async () => {
    h.provider = 'openai'
    h.config = { ...h.config, baseUrl: 'https://api.openai.com/v1', modelAllowlist: ['gpt-5.4', 'gpt-5.5', 'gpt-6.1-terra'] }
    await h.render({ initialTab: 'info' })
    const retention = () => h.container.querySelector<HTMLSelectElement>('select[aria-label="缓存保留方式"]')!
    expect([...retention().options].map(o => o.value)).toEqual(['default', 'in_memory', '24h'])
    expect(retention().getAttribute('aria-description')).not.toContain('1.25×')
    await h.selectOption(retention(), '24h')
    await h.click('保存')
    expect(h.mocks.save.mock.lastCall?.[0]).toMatchObject({ openaiPromptCacheRetention: '24h' })
    expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('openaiPromptCacheTtl')
    expect(retention().value).toBe('24h')
    expect(cacheSelect()?.value).toBe('30m')
    await h.input('服务地址', 'https://gateway.example/v1')
    expect(retention()).toBeNull()
  })

  it('separates hosted Kimi from existing paid Qwen4 writes on Bailian', async () => {
    h.provider = 'qwen'
    h.config = { ...h.config, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', qwenPromptCacheTtl: '1h',
      modelAllowlist: ['qwen4-max', 'kimi-k3', 'kimi-k3.1-pro'], modelProtocols: { 'kimi-k3': 'chat_completions' } }
    await h.render({ initialTab: 'info' })
    const fields = () => [...h.container.querySelectorAll<HTMLSelectElement>('.hbs-cache-protocols select')]
    expect(fields().map(select => select.value)).toEqual(['1h', 'default'])
    expect(fields()[1].getAttribute('aria-description')).toContain('百炼托管 Kimi')
    await h.selectOption(fields()[1], '5m')
    await h.click('保存')
    expect(h.mocks.save.mock.lastCall?.[0]).toMatchObject({ qwenKimiPromptCacheTtl: '5m' })
    expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('qwenPromptCacheTtl')
    expect(fields().map(select => select.value)).toEqual(['1h', '5m'])
  })

  it.each([
    ['google', 'https://generativelanguage.googleapis.com/v1beta/openai/', 'gemini-3-flash'],
    ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen4-max-preview'],
    ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'kimi-k3.1-pro-highspeed'],
    ['openai', 'https://api.openai.com/v1', 'gpt-5.5'],
  ])('hides cache controls when the only enabled model on %s is %s / %s', async (id, baseUrl, selected) => {
    h.provider = id
    h.config = { ...h.config, baseUrl, modelAllowlist: [selected] }
    await h.render({ initialTab: 'info' })
    expect(h.container.querySelector('.hbs-cache-protocols')).toBeNull()
  })

  it('edits cache lifetime on official OpenAI Responses routes and retains it across draft route changes', async () => {
    h.provider = 'openai'
    h.config = { ...h.config, baseUrl: 'https://api.openai.com/v1', modelAllowlist: ['gpt-6-luna'] }
    await h.render({ initialTab: 'info' })
    const ttl = () => h.container.querySelector<HTMLOptionElement>('option[value="12h_prefix"]')?.closest('select')
    const protocol = () => h.container.querySelector<HTMLOptionElement>('option[value="responses"]')!.closest('select')!
    expect(ttl()?.value).toBe('30m')
    expect(ttl()?.getAttribute('aria-description')).toContain('Responses')
    await h.selectOption(ttl()!, '12h')
    await h.click('取消编辑')
    expect(ttl()?.value).toBe('30m')
    await h.selectOption(ttl()!, '12h')
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, openaiPromptCacheTtl: '12h' }))
    await h.selectOption(protocol(), 'chat_completions')
    expect(cacheOptions()).toEqual(['30m', '12h_prefix', 'off'])
    expect(ttl()?.value).toBe('30m')
    await h.selectOption(protocol(), 'responses')
    expect(ttl()?.value).toBe('12h')
    await h.selectOption(protocol(), 'chat_completions')
    await h.selectOption(ttl()!, '30m')
    await h.selectOption(ttl()!, '12h_prefix')
    expect(ttl()?.querySelector('option[value="12h"]')).toBeNull()
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, openaiChatPromptCacheTtl: '12h_prefix' }))
    await h.selectOption(ttl()!, '30m')
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, openaiChatPromptCacheTtl: '30m' }))
    await h.selectOption(ttl()!, 'off')
    await h.click('保存')
    expect(h.mocks.save.mock.lastCall?.[0]).toMatchObject({ provider: h.provider, openaiChatPromptCacheTtl: 'off' })
    expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('openaiPromptCacheTtl')
    await h.selectOption(protocol(), 'responses')
    expect(ttl()?.value).toBe('12h')
    await h.input('服务地址', 'https://gateway.example/v1')
    expect(ttl()).toBeUndefined()
    await h.click('保存')
    expect(h.mocks.save.mock.lastCall?.[0]).not.toHaveProperty('openaiPromptCacheTtl')
    await h.input('服务地址', 'https://eu.api.openai.com/v1/')
    expect(ttl()?.value).toBe('12h')
    for (const tab of ['身份与凭据', '模型目录', '额度与账务']) {
      await h.click(tab)
      expect(ttl()).toBeUndefined()
    }
    await h.click('渠道信息')
    await h.selectOption(ttl()!, '12h_prefix')
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, openaiPromptCacheTtl: '12h_prefix' }))
    await h.selectOption(ttl()!, '30m')
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, openaiPromptCacheTtl: '30m' }))
  })

  it('enables full-session 12h when a chat_completions channel overrides a model to responses and shows Vertex 1h TTL with per-key endpoints', async () => {
    h.provider = 'openai'
    h.config = {
      ...h.config,
      baseUrl: 'https://api.openai.com/v1',
      openaiProtocol: 'chat_completions',
      openaiPromptCacheTtl: '12h_prefix',
      modelAllowlist: ['gpt-6-luna', 'gpt-6.2-sol'],
      modelProtocols: {},
    }
    await h.render({ initialTab: 'info' })
    const pureChatTtl = h.container.querySelector<HTMLOptionElement>('option[value="12h_prefix"]')?.closest('select')
    expect(pureChatTtl?.value).toBe('12h_prefix')
    expect(pureChatTtl?.querySelector('option[value="12h"]')).toBeNull()

    await act(async () => h.root.render(<></>))
    h.config = {
      ...h.config,
      modelProtocols: { 'gpt-6.2-sol': 'responses' },
    }
    await h.render({ initialTab: 'info' })
    const overrideTtl = h.container.querySelector<HTMLOptionElement>('option[value="12h_prefix"]')?.closest('select')
    expect(overrideTtl?.querySelector<HTMLOptionElement>('option[value="12h"]')?.disabled).toBe(false)
    expect(cacheOptions()).toContain('off')

    await act(async () => h.root.render(<></>))
    h.provider = 'google-vertex'
    h.config = {
      ...h.config,
      baseUrl: '',
      openaiProtocol: undefined,
      modelProtocols: undefined,
      modelAllowlist: ['anthropic/claude-opus-5-5'],
      activeApiKeyId: 'vertex-key-1',
      apiKeys: [{
        id: 'vertex-key-1',
        name: 'Vertex Key',
        configured: true,
        enabled: true,
        baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1/endpoints/openapi',
      }],
    }
    await h.render({ initialTab: 'info' })
    expect(cacheOptions()).toEqual(['5m', '1h', 'off'])
  })

  it.each([
    ['anthropic', 'https://api.anthropic.com', 'anthropicPromptCacheTtl'],
    ['moonshotai', 'https://api.moonshot.cn/v1', 'kimiPromptCacheTtl'],
  ] as const)('edits 5m/1h cache lifetime on official %s routes and hides it on custom gateways', async (id, baseUrl, key) => {
    h.provider = id
    h.config = { ...h.config, baseUrl, modelAllowlist: [id === 'moonshotai' ? 'kimi-k3' : 'claude-opus-5-5'] }
    await h.render({ initialTab: 'info' })
    const ttl = () => h.container.querySelector<HTMLOptionElement>('option[value="1h"]')?.closest('select')
    expect(ttl()?.value).toBe('5m')
    expect(ttl()?.getAttribute('aria-label')).toBe(id === 'moonshotai' ? '缓存写入 · Responses' : '缓存写入')
    expect(cacheOptions()).toEqual(id === 'moonshotai' ? ['5m', '1h'] : ['5m', '1h', 'off'])
    await act(async () => {
      const element = ttl()!
      element.value = '1h'
      element.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, [key]: '1h' }))
    await h.input('服务地址', 'https://gateway.example/v1')
    expect(ttl()).toBeUndefined()
  })

  it('enables and clears the additional Claude output budget on the official channel only', async () => {
    h.provider = 'anthropic'
    h.config = { ...h.config, modelAllowlist: ['claude-opus-5-6'], baseUrl: 'https://api.anthropic.com' }
    await h.render({ initialTab: 'info' })
    const label = 'Claude 原生续写额外令牌数（Beta）'
    const field = () => h.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
    expect(field()?.value).toBe('')
    expect(field()?.getAttribute('aria-description')).toContain('单独计费')
    for (const value of ['8192', '']) {
      await h.input(label, value)
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({
        provider: 'anthropic', anthropicResumptionTokens: value ? Number(value) : null,
      }))
      expect(field()?.value).toBe(value)
    }
    await h.input('服务地址', 'https://gateway.example/v1')
    expect(field()).toBeNull()
  })

  it('opts into Claude titles only on the official channel', async () => {
    h.provider = 'anthropic'
    h.config = { ...h.config, modelAllowlist: ['claude-opus-5-6'], baseUrl: 'https://api.anthropic.com' }
    await h.render({ initialTab: 'info' })
    const label = 'Claude 5.6 Thinking Titles'
    expect(h.button(label).getAttribute('aria-checked')).toBe('false')
    for (const enabled of [true, false]) {
      await h.click(label)
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, anthropicThinkingTitles: enabled }))
      expect(h.button(label).getAttribute('aria-checked')).toBe(String(enabled))
    }
    await h.input('服务地址', 'https://gateway.example/v1')
    expect(h.container.querySelector(`button[aria-label="${label}"]`)).toBeNull()
  })

  it('defaults Gemini writes to on and only submits explicit changes on the Developer API route', async () => {
    h.provider = 'google'
    h.config = { ...h.config, modelAllowlist: ['gemini-4-carbon'], baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/' }
    await h.render({ initialTab: 'info' })
    const label = '允许 Gemini 4 缓存写入'
    expect(h.button(label).getAttribute('aria-checked')).toBe('true')
    expect(h.button(label).getAttribute('aria-description')).toContain('2027')
    for (const enabled of [false, true]) {
      await h.click(label)
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, geminiCacheWritesEnabled: enabled }))
      expect(h.button(label).getAttribute('aria-checked')).toBe(String(enabled))
    }
    await h.input('服务地址', 'https://gateway.example/v1')
    expect(h.container.querySelector(`button[aria-label="${label}"]`)).toBeNull()
  })

  it('shows the Gemini preference for an enabled official key even if the channel is a gateway', async () => {
    h.provider = 'google'
    h.config = { ...h.config, modelAllowlist: ['gemini-4-carbon'], apiKeys: [{ ...h.config.apiKeys[0]!, baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }] }
    await h.render({ initialTab: 'info' })
    await h.click('允许 Gemini 4 缓存写入')
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, geminiCacheWritesEnabled: false }))
  })

  it('lets Qwen users opt in and switch back to the provider default', async () => {
    h.provider = 'qwen'
    h.config = { ...h.config, modelAllowlist: ['qwen4-max'], baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }
    await h.render({ initialTab: 'info' })
    const ttl = () => h.container.querySelector<HTMLOptionElement>('option[value="1h"]')?.closest('select')
    expect(ttl()?.value).toBe('default')
    for (const value of ['5m', '1h', 'default']) {
      await act(async () => {
        const select = ttl()!
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ qwenPromptCacheTtl: value }))
      expect(ttl()?.value).toBe(value)
    }
    await h.input('服务地址', 'https://gateway.example/v1')
    expect(ttl()).toBeUndefined()
  })

  it('offers Ark Flash Chat TTL without inheriting the Responses setting or enabling a relay', async () => {
    h.provider = 'volcengine'
    h.config = { ...h.config, modelAllowlist: ['kimi-k3-2-flash-261221'], baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      openaiProtocol: 'auto', kimiPromptCacheTtl: '1h' }
    await h.render({ initialTab: 'info' })
    const ttl = () => h.container.querySelector<HTMLOptionElement>('option[value="1h"]')?.closest('select')
    expect(ttl()?.value).toBe('5m')
    expect(ttl()?.closest('.hbs-channel__field')?.textContent).toContain('Chat')
    await h.selectOption(ttl()!, '1h')
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ kimiChatPromptCacheTtl: '1h' }))
    expect(h.mocks.save.mock.calls.at(-1)![0]).not.toHaveProperty('kimiPromptCacheTtl')
    await h.input('服务地址', 'https://gateway.example/v1')
    expect(ttl()).toBeUndefined()
  })

  it('shows the Kimi K3 Responses lifetime on auto after leaving a Messages endpoint', async () => {
    h.provider = 'moonshotai'
    h.config = { ...h.config, modelAllowlist: ['kimi-k3'], baseUrl: 'https://api.moonshot.cn/anthropic', openaiProtocol: 'auto', kimiPromptCacheTtl: '1h' }
    await h.render({ initialTab: 'info' })
    const select = h.container.querySelector<HTMLOptionElement>('option[value="1h"]')!.closest('select')!
    expect(select.value).toBe('1h')
  })

  it.each(['v1', 'anthropic', 'anthropic/v1'])('keeps Kimi Chat at its own default on /%s when Responses was extended', async (path) => {
    h.provider = 'moonshotai'
    h.config = { ...h.config, modelAllowlist: ['kimi-k3'], baseUrl: `https://api.moonshot.cn/${path}`, openaiProtocol: 'chat_completions', kimiPromptCacheTtl: '1h' }
    await h.render({ initialTab: 'info' })
    const select = h.container.querySelector<HTMLOptionElement>('option[value="1h"]')!.closest('select')!
    expect(select.value).toBe('5m')
    await h.selectOption(select, '1h')
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ kimiChatPromptCacheTtl: '1h' }))
    expect(h.mocks.save.mock.calls.at(-1)![0]).not.toHaveProperty('kimiPromptCacheTtl')
  })

  it('switches between all three Kimi cache lifetimes without inheriting long writes', async () => {
    h.provider = 'moonshotai'
    h.config = { ...h.config, baseUrl: 'https://api.moonshot.cn/v1', modelAllowlist: ['kimi-k3'],
      kimiPromptCacheTtl: '1h', kimiChatPromptCacheTtl: '1h' }
    await h.render({ initialTab: 'info' })
    const selectFor = (option: string) => h.container.querySelector<HTMLOptionElement>(`option[value="${option}"]`)!.closest('select')!
    const choose = async (option: string, value: string) => act(async () => {
      const select = selectFor(option)
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(selectFor('1h').value).toBe('1h')
    await choose('anthropic_messages', 'anthropic_messages')
    expect(selectFor('1h').value).toBe('5m')
    expect(selectFor('1h').closest('.hbs-channel__field')?.textContent).toContain('Messages')
    await h.click('保存')
    expect(h.mocks.save.mock.calls.at(-1)![0]).not.toHaveProperty('kimiMessagesPromptCacheTtl')
    for (const ttl of ['1h', '5m']) {
      await choose('1h', ttl)
      await h.click('保存')
      const update = h.mocks.save.mock.calls.at(-1)![0]
      expect(update.kimiMessagesPromptCacheTtl).toBe(ttl)
      expect(update).not.toHaveProperty('kimiChatPromptCacheTtl')
      expect(update).not.toHaveProperty('kimiPromptCacheTtl')
    }
    for (const protocol of ['chat_completions', 'responses']) {
      await choose('anthropic_messages', protocol)
      expect(selectFor('1h').value).toBe('1h')
    }
    await choose('anthropic_messages', 'anthropic_messages')
    expect(selectFor('1h').value).toBe('5m')
  })

  it.each([
    ['kimi-k3.1-pro', 'https://api.moonshot.ai/anthropic/v1', true],
    ['kimi-k3.1-pro-highspeed', 'https://api.moonshot.cn/v1', true],
    ['kimi-k2.6', 'https://api.moonshot.cn/v1', false],
    ['kimi-k3', 'https://gateway.example/anthropic', false],
  ] as const)('checks the Kimi Messages override on %s and credential endpoint %s', async (model, baseUrl, visible) => {
    h.provider = 'moonshotai'
    h.config = { ...h.config, baseUrl: 'https://gateway.example/v1', openaiProtocol: 'responses', modelAllowlist: [model],
      apiKeys: [{ ...h.config.apiKeys[0]!, baseUrl }], modelProtocols: { [model]: 'anthropic_messages' } }
    await h.render({ initialTab: 'info' })
    const fields = h.container.querySelectorAll('option[value="1h"]')
    expect(fields).toHaveLength(visible ? 1 : 0)
    if (visible) expect(fields[0]?.closest('.hbs-channel__field')?.textContent).toContain('Messages')
  })

  it.each(['manual', 'failover'] as const)('limits Kimi Messages settings to reachable credentials in %s mode', async (mode) => {
    h.provider = 'moonshotai'
    h.config = {
      ...h.config, openaiProtocol: 'anthropic_messages', keyRotationMode: mode, modelAllowlist: ['kimi-k3'],
      apiKeys: [h.config.apiKeys[0]!, { ...h.config.apiKeys[0]!, id: 'secondary', baseUrl: 'https://api.moonshot.cn/v1' }],
    }
    await h.render({ initialTab: 'info' })
    expect(h.container.querySelectorAll('option[value="1h"]')).toHaveLength(mode === 'manual' ? 0 : 1)
  })

  it('uses catalog defaults and per-model overrides to show the active Kimi protocols together', async () => {
    h.provider = 'moonshotai'
    h.config = { ...h.config, baseUrl: 'https://api.moonshot.cn/v1', modelAllowlist: undefined,
      modelProtocols: { 'kimi-k3': 'anthropic_messages', 'kimi-k3.1-pro-highspeed': 'chat_completions' } }
    h.mocks.read.mockResolvedValue({ ...h.catalog(['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed']),
      defaultModelIds: ['kimi-k3', 'kimi-k3.1-pro'] })
    await h.render({ initialTab: 'info' })
    const labels = [...h.container.querySelectorAll('option[value="1h"]')].map(option => option.closest('.hbs-channel__field')?.textContent)
    expect(labels).toEqual([expect.stringContaining('Responses'), expect.stringContaining('Messages')])
  })

  it.each([
    ['openai-codex', 'oauth'], ['openai', 'oauth'], ['gateway', 'api_key'],
  ] as const)('hides cache lifetime for %s with %s auth', async (id, authType) => {
    h.provider = id
    h.config = { ...h.config, baseUrl: 'https://api.openai.com/v1', openaiProtocol: 'responses', authType }
    await h.render({ initialTab: 'info' })
    expect(h.container.querySelector('option[value="12h"]')).toBeNull()
  })
})
