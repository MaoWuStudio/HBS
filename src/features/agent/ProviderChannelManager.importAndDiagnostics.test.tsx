// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { deferred, useChannelManagerHarness } from './test-support/channel-manager-harness'
import { parseChannelImport } from './channelImport'
import { channelDiagnosis } from './channelDiagnosis'

const baseUrl = 'https://relay.example/api/v1'
const apiKey = 'sk-local-only-test-token'
const link = (fields: Record<string, string>) => 'ccswitch://v1/import?' + new URLSearchParams({ resource: 'provider', app: 'codex', name: 'Relay', ...fields })

describe('local channel import formats', () => {
  it.each([
    `API 地址：${baseUrl}\nAPI 密钥：${apiKey}`,
    `Base URL: ${baseUrl}, API Key: ${apiKey}`,
    `${baseUrl}\n${apiKey}`,
    `export OPENAI_BASE_URL="${baseUrl}"\nexport OPENAI_API_KEY='${apiKey}'`,
    `$env:OPENAI_BASE_URL = "${baseUrl}"\n$env:OPENAI_API_KEY = "${apiKey}"`,
    JSON.stringify({ baseUrl, apiKey }),
  ])('recognizes an address and literal credential without guessing a protocol (%#)', raw => {
    expect(parseChannelImport(raw)).toEqual({ value: { name: 'relay.example', baseUrl, apiKey, protocol: 'auto' } })
  })

  it('imports a Claude configuration while ignoring hooks and unrelated settings', () => {
    const raw = JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: apiKey, ANTHROPIC_MODEL: 'claude', OTHER: 'private' },
      hooks: { command: 'ignore' } })
    expect(parseChannelImport(raw)).toEqual({ value: { name: 'relay.example', baseUrl, apiKey, protocol: 'anthropic_messages', model: 'claude' } })
  })

  it('selects the configured Codex provider without resolving env_key or copying the wrong bearer token', () => {
    const raw = `model_provider = "relay"
model = "example"
[model_providers.other]
base_url = "https://other.example"
experimental_bearer_token = "do-not-use"
[model_providers.relay]
name = "My relay"
wire_api = "responses"
env_key = "OPENAI_API_KEY"
base_url = "${baseUrl}"`
    expect(parseChannelImport(raw)).toEqual({ value: { name: 'My relay', baseUrl, protocol: 'responses', model: 'example' } })
    expect(parseChannelImport(raw.slice(raw.indexOf('[model_providers')))).toEqual({ error: 'multiple' })
  })

  it('extracts a cURL endpoint, model and authorization header without importing the request or executing anything', () => {
    const raw = [`curl -X POST '${baseUrl}/chat/completions'`, `-H "Authorization: Bearer ${apiKey}"`,
      `--data-raw '{"model":"my-model","messages":[{"content":"https://other.example"}]}'`].join(' \\\n')
    expect(parseChannelImport(raw)).toEqual({ value: { name: 'relay.example', baseUrl, apiKey, protocol: 'chat_completions', model: 'my-model' } })
    expect(parseChannelImport(`curl ${baseUrl}/messages -H 'x-api-key: $KEY'`)).toMatchObject({ value: { baseUrl, protocol: 'anthropic_messages', apiKey: undefined } })
    expect(parseChannelImport(`curl https://example.test/v1beta/models/demo:generateContent?key=${apiKey}`))
      .toEqual({ value: { baseUrl: 'https://example.test/v1beta', protocol: 'google_generate_content', name: 'example.test', model: 'demo', apiKey } })
  })

  it('imports only provider fields from a local CC Switch link', () => {
    expect(parseChannelImport(link({ apiKey, endpoint: baseUrl, apiFormat: 'openai_chat', usageScript: 'ignored', enabled: 'true' })))
      .toEqual({ value: { name: 'Relay', baseUrl, apiKey, protocol: 'chat_completions' } })
    const config = btoa(JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: apiKey, ANTHROPIC_BASE_URL: baseUrl } }))
    expect(parseChannelImport(link({ app: 'claude', config }))).toMatchObject({ value: { baseUrl, apiKey, protocol: 'anthropic_messages' } })
    expect(parseChannelImport(link({ endpoint: 'https://other.example', config }))).toEqual({ error: 'multiple' })
  })

  it('does not combine credentials with an overridden destination or silently choose a conflicting token', () => {
    for (const config of [
      { baseUrl, apiKey, env: { baseUrl: 'https://other.example' } },
      { env: { baseUrl, apiKey }, apiKey: 'other' },
      { baseUrl, apiKey, env: { OPENAI_BASE_URL: 'https://other.example' } },
      { model_providers: { relay: { base_url: baseUrl, experimental_bearer_token: apiKey, api_key: 'other' } } },
    ]) expect(parseChannelImport(JSON.stringify(config))).toEqual({ error: 'multiple' })
    expect(parseChannelImport(JSON.stringify({ baseUrl, apiKey, env: { baseUrl } }))).toMatchObject({ value: { baseUrl, apiKey } })
  })

  it('imports curl catalog examples without duplicating the suffix or rewriting explicit gateway bases', () => {
    const curl = `curl --url="${baseUrl}/models" --header="Authorization: Bearer ${apiKey}"`
    expect(parseChannelImport(curl)).toMatchObject({ value: { baseUrl, apiKey, protocol: 'auto' } })
    expect(parseChannelImport(`curl '${baseUrl}/responses' -H'Authorization: Bearer ${apiKey}' -d'{"model":"demo"}'`))
      .toMatchObject({ value: { baseUrl, apiKey, model: 'demo', protocol: 'responses' } })
    expect(parseChannelImport(JSON.stringify({ baseUrl: baseUrl + '/models', apiKey })))
      .toMatchObject({ value: { baseUrl: baseUrl + '/models', apiKey } })
  })

  it.each([
    null, '{ "apiKey": "' + apiKey, apiKey, `${baseUrl}\nhttps://other.test\n${apiKey}`,
    `OPENAI_BASE_URL=${baseUrl}\nANTHROPIC_AUTH_TOKEN=${apiKey}`,
    `Base URL: ${baseUrl}\nkey: ${apiKey}\nkey: different`, `https://user:${apiKey}@relay.example`,
    JSON.stringify({ baseUrl: 'file:///local', apiKey }), `https://relay.test?token=${apiKey}`,
    link({ endpoint: baseUrl, apiKey, configUrl: 'https://external.test' }),
    link({ endpoint: baseUrl, apiKey, resource: 'mcp' }), link({ endpoint: baseUrl, apiKey, apiFormat: 'unknown' }),
    link({ endpoint: baseUrl + '/messages', apiKey }), link({ endpoint: baseUrl, apiKey, name: apiKey }),
  ])('reports a safe error for invalid or ambiguous input (%#)', raw => {
    const result = parseChannelImport(raw)
    expect(result).toHaveProperty('error')
    expect(JSON.stringify(result)).not.toContain(apiKey)
  })
})

describe('channel import and offline guidance', () => {
  const h = useChannelManagerHarness()
  async function paste(value: string) {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => value } })
    await act(async () => { h.container.querySelector('dialog[open]')!.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
  }

  it('previews a masked key, fills an isolated custom draft and only saves via the existing credential mutation', async () => {
    h.provider = 'openai'
    h.config = { apiKeys: [], legacyContextWindowOverridesPresent: false }
    await h.render({ fresh: true, presets: [{ id: 'openai', name: 'OpenAI' }, { id: 'custom', name: '自定义' }] })
    await h.click('导入配置')
    await paste(link({ endpoint: baseUrl, apiKey, model: 'a-model' }))
    expect(h.container.querySelector('dialog')?.textContent).toContain(baseUrl)
    expect(h.container.innerHTML).not.toContain(apiKey)
    await h.click('填入渠道')
    expect(h.container.querySelector<HTMLInputElement>('[aria-label="服务地址"]')?.value).toBe(baseUrl)
    expect(h.container.querySelector<HTMLSelectElement>('select[aria-label="服务商"]')?.value).toBe('custom')
    expect(h.mocks.read).not.toHaveBeenCalled()
    expect(h.mocks.save).not.toHaveBeenCalled()
    expect(h.mocks.test).not.toHaveBeenCalled()
    await h.click('测试连接')
    expect(h.mocks.test).toHaveBeenCalledWith({ provider: 'custom', force: true, draft: { apiKey, baseUrl, openaiProtocol: 'responses' } })
    await h.click('保存')
    expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'new-channel', displayName: 'Relay', baseUrl, model: 'a-model', openaiProtocol: 'responses',
      apiKeyMutations: [expect.objectContaining({ action: 'replace', apiKey })],
    }))
  })

  it('preserves unsaved edits on cancellation and does not apply a late clipboard read over a newer paste', async () => {
    const late = deferred<string>()
    Object.defineProperty(navigator.clipboard, 'readText', { configurable: true, value: vi.fn(() => late.promise) })
    await h.render({ fresh: true })
    await h.input('渠道名称', 'Original draft')
    await h.click('导入配置')
    await h.click('从剪贴板粘贴')
    await paste(`${baseUrl} ${apiKey}`)
    await act(async () => late.resolve('https://stale.test'))
    expect(h.container.querySelector('dialog')?.textContent).toContain(baseUrl)
    expect(h.button('替换草稿').disabled).toBe(false)
    await paste(`{"apiKey":"${apiKey}"`)
    expect(h.button('替换草稿').disabled).toBe(true)
    expect(h.container.innerHTML).not.toContain(apiKey)
    await h.click('取消')
    expect(h.container.querySelector<HTMLInputElement>('[aria-label="渠道名称"]')?.value).toBe('Original draft')
    expect(h.mocks.save).not.toHaveBeenCalled()
  })

  it('leaves existing channels untouched and diagnoses the current failure without probing again', async () => {
    await h.render({ initialTab: 'info' })
    expect(h.container.textContent).not.toContain('导入配置')
    h.mocks.test.mockResolvedValueOnce({ success: false, message: 'Models API 404', checkedAt: 10 })
    await h.click('测试连接')
    expect(h.container.textContent).toContain('重复填写 /v1')
    await h.click('检查服务地址')
    await h.input('服务地址', baseUrl)
    expect(h.container.textContent).not.toContain('重复填写 /v1')
    expect(h.mocks.test).toHaveBeenCalledTimes(1)
  })

  it('imports a Codex file without a key after denied clipboard access and opens the credential page', async () => {
    await h.render({ fresh: true })
    await h.click('导入配置')
    await h.click('从剪贴板粘贴')
    expect(h.container.textContent).toContain('请在这个窗口直接粘贴配置')
    const file = new File([], 'config.toml')
    Object.defineProperty(file, 'text', { value: async () => `[model_providers.relay]\nbase_url = "${baseUrl}"\nenv_key = "MY_SECRET"` })
    const input = h.container.querySelector<HTMLInputElement>('dialog input[type="file"]')!
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file] })
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(h.container.textContent).toContain('未找到可用密钥')
    await h.click('填入渠道')
    expect(h.button('身份与凭据').getAttribute('aria-selected')).toBe('true')
    expect(h.container.textContent).toContain('尚未添加密钥')
    expect(h.mocks.test).not.toHaveBeenCalled()
    expect(h.mocks.save).not.toHaveBeenCalled()
  })

  it('explains a tool verification failure and skips expired evidence without running another test', async () => {
    const modes = { image: 'unknown', audio: 'unknown', video: 'unknown', tools: 'unknown', strictJson: 'unknown' }
    const governance = vi.fn().mockResolvedValue({
      endpoint: 'ep_1234567890abcdef', protocol: 'openai-chat-completions', local: false, revision: 'saved',
      overrides: {}, automatic: modes, effective: modes, sources: Object.fromEntries(Object.keys(modes).map(k => [k, 'protocol'])),
      observing: true, testing: false, spent: 0, contextSource: 'unknown',
      evidence: [
        { item: 'tools', source: 'manual', status: 'inconclusive', reason: 'receipt_mismatch', observedAt: 100 },
        { item: 'inference', source: 'manual', status: 'temporary', reason: 'billing', observedAt: 50, expired: true },
      ],
    })
    Object.assign(window.workbench, { governProviderModel: governance })
    await h.render({ initialTab: 'catalog' })
    await h.click('模型能力 · private-model')
    expect(h.container.textContent).toContain('将工具结果传回模型')
    expect(h.container.textContent).not.toContain('密钥的消费上限')
    expect(governance).toHaveBeenCalledTimes(1)
  })

  it('shows catalog advice without changing protocol or testing a model', async () => {
    h.mocks.read.mockResolvedValue({ ...h.catalog([]), status: 'error', reason: 'HTTP 429' })
    await h.render({ initialTab: 'catalog' })
    expect(h.container.textContent).toContain('请求受到限流')
    expect(h.mocks.test).not.toHaveBeenCalled()
    expect(h.mocks.save).not.toHaveBeenCalled()
  })

  it.each([
    ['401 invalid_api_key', 'auth'], ['HTTP 403', 'permission'], ['No API key is configured.', 'missing'],
    ['status=403', 'permission'], ['Forbidden: authentication succeeded but insufficient privileges', 'permission'],
    ['HTTP 429, check billing or wait', 'limited'], ['authentication', 'auth'], ['billing', 'balance'],
    ['429 insufficient_quota', 'balance'], ['model_not_found', 'model'], ['Gemini API 503', 'upstream'],
    ['getaddrinfo ENOTFOUND', 'dns'], ['ERR_CERT_AUTHORITY_INVALID', 'tls'], ['ECONNREFUSED', 'refused'],
    ['fetch failed', 'network'], ['receipt_mismatch', 'tools'], ['request 401', undefined], ['unknown', undefined],
  ])('offers guidance only for recognizable failures (%s)', (message, advice) => expect(channelDiagnosis(message)).toBe(advice))
})
