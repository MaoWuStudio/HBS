// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import type { ModelOption } from '@/store'
import { SessionPromptCache, useSessionPromptCache } from './SessionPromptCache'
import { ModelContextWindowSettings } from './ModelContextWindowSettings'
import { modelContextWindowControl } from './modelContextWindowPresentation'

const host = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn(), refresh: vi.fn(), catalog: vi.fn(), subscribe: () => () => {} }))
vi.mock('@hongbaoshu/frontend-api/experimental', () => ({ useHbsFrontendClient: () => ({ capabilities: { contextPolicyV1: host } }) }))
vi.mock('@/app/workbenchBridge', () => ({ refreshAvailableModels: host.refresh }))

describe('model capacity and compaction settings', () => {
  const model: ModelOption = { id: 'api_openai-codex::gpt-6-luna', modelId: 'gpt-6-luna', name: 'Luna', provider: 'openai-codex', providerId: 'openai-codex',
    channelName: 'Subscription', channelType: 'api', backendType: 'native_agent', available: true, endpointFingerprint: 'ep_0123456789abcdef',
    contextWindow: 258_400, contextWindowOptions: { defaultTokens: 272_000, defaultEffectiveTokens: 258_400, maximumTokens: 872_000 } }
  let container: HTMLDivElement, root: Root
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { updateConfig: host.save, readProviderModelCatalog: host.catalog })
    vi.clearAllMocks()
    host.save.mockResolvedValue({}); host.refresh.mockResolvedValue(undefined)
    host.read.mockResolvedValue({ ok: true, value: { modelCapacityTokens: 258_400, effectiveInputBudgetTokens: 258_400, autoCompactTriggerTokens: 244_800, automaticCompaction: true, inputBudgetTokens: null } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
  const render = (current = model, generating = false) => act(async () => {
    root.render(<ModelContextWindowSettings model={current} options={current.contextWindowOptions!}
      sessionId="session" generating={generating} maxHeight={480} onBack={() => {}} />)
  })
  const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent?.startsWith(name) || item.ariaLabel === name)!
  const click = (name: string) => act(async () => { button(name).click() })
  const edit = (value: string) => act(async () => {
    const input = container.querySelector('input')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const key = (key: string, isComposing = false) => act(async () => {
    container.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }))
  })
  const active = () => container.querySelector('[aria-pressed="true"]')?.textContent
  const titleValue = () => container.querySelector('.hbs-model-context-label strong:last-child')?.textContent

  it('shows the inclusive Grok 5 Beta price break only for direct xAI API keys', async () => {
    const beta: ModelOption = { ...model, providerId: 'xai_api', modelId: 'grok-5-beta', sourceKind: 'api',
      endpointFingerprint: fingerprintProviderEndpoint('https://api.x.ai/v1'),
      contextWindowOptions: { maximumTokens: 576_000, defaultTokens: 576_000 } }
    await render(beta)
    expect(titleValue()).toBe('576K')
    expect(container.textContent).toContain('1 / 0.10 / 3')
    expect(container.textContent).toContain('达到 256K')
    expect(container.textContent).toContain('2 / 0.20 / 6')
    await render({ ...beta, sourceKind: 'subscription' })
    expect(container.textContent).not.toContain('1 / 0.10 / 3')
    await render({ ...beta, endpointFingerprint: model.endpointFingerprint })
    expect(container.textContent).not.toContain('1 / 0.10 / 3')
  })

  it('shows the standard price boundary separately from the full window, including after selecting maximum', async () => {
    const options = { defaultTokens: 1_050_000, defaultEffectiveTokens: 997_500, maximumTokens: 1_050_000, longContextThresholdTokens: 272_000 }
    await render({ ...model, contextWindowOptions: options })
    expect(titleValue()).toBe('272K')
    expect(active()).toBe('默认')
    expect(button('最大').textContent).toBe('最大1.05M')
    expect(container.textContent).toContain('单次输入超过 272K')
    await render({ ...model, contextWindowOptions: { ...options, selection: { mode: 'maximum' } } })
    expect(titleValue()).toBe('1.05M')
    expect(button('默认').textContent).toBe('默认272K')
    expect(modelContextWindowControl({ ...model, contextWindowOptions: {
      defaultTokens: 240_000, maximumTokens: 240_000, longContextThresholdTokens: 200_000,
    } })).not.toBeNull()
  })

  it('offers a truthful maximum, saves the exact channel/model selection, and shows Host-confirmed capacity and compaction', async () => {
    await render()
    expect(titleValue()).toBe('272K')
    expect(active()).toBe('默认')
    expect(button('最大').textContent).toContain('872K')
    expect(button('最大').dataset.hbsTooltip).toContain('872,000 Token')
    expect(button('500K')).toBeDefined()
    expect(button('1M')).toBeUndefined()
    expect(container.textContent).toContain('244.8K')
    await click('最大')
    expect(host.save).toHaveBeenCalledWith({ provider: 'openai-codex', contextWindowOverride: { endpointFingerprint: model.endpointFingerprint, model: 'gpt-6-luna', value: { mode: 'maximum' } } })
    host.read.mockResolvedValue({ ok: true, value: { modelCapacityTokens: 828_400, effectiveInputBudgetTokens: 828_400, autoCompactTriggerTokens: 784_800, automaticCompaction: true, inputBudgetTokens: null } })
    await render({ ...model, contextWindowOptions: { ...model.contextWindowOptions, selection: { mode: 'maximum' } } }, true)
    expect(container.textContent).toContain('828.4K')
    expect(container.textContent).toContain('784.8K')
    expect(titleValue()).toBe('872K')
    expect(active()).toBe('最大')
    expect(container.textContent).toContain('当前回答继续使用原预算')
    await click('默认')
    expect(host.save).toHaveBeenLastCalledWith({ provider: 'openai-codex', contextWindowOverride: { endpointFingerprint: model.endpointFingerprint, model: 'gpt-6-luna', value: null } })
  })

  it('keeps unknown maximum unknown while allowing explicit custom windows and retaining errors for retry', async () => {
    await render({ ...model, contextWindowOptions: { ...model.contextWindowOptions, maximumTokens: undefined } })
    expect(button('最大')).toBeUndefined()
    expect(button('500K')).toBeUndefined()
    await click('自定义')
    const input = container.querySelector('input')!
    await edit('600000')
    host.save.mockRejectedValueOnce(new Error('storage unavailable'))
    await key('Enter')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('未保存')
    expect(input.value).toBe('600000')
    await click('应用')
    expect(host.save).toHaveBeenLastCalledWith(expect.objectContaining({ contextWindowOverride: expect.objectContaining({ value: { mode: 'custom', tokens: 600_000 } }) }))
    expect(container.querySelector('input')).toBeNull()
    expect(document.activeElement).toBe(button('自定义'))
  })

  it('shows independent conversation budgets and disabled automatic compaction truthfully', async () => {
    host.read.mockResolvedValue({ ok: true, value: { modelCapacityTokens: 828_400, effectiveInputBudgetTokens: 100_000, autoCompactTriggerTokens: 94_736, automaticCompaction: false, inputBudgetTokens: 100_000 } })
    await render()
    expect(container.textContent).toContain('下轮输入上限 · 会话预算100K')
    expect(container.textContent).toContain('模型可用828.4K')
    expect(container.textContent).toContain('自动压缩已关闭')
    expect(container.textContent?.match(/100K/gu)).toHaveLength(1)
  })

  it('separates equal follow modes, displays capacity once and trusts the Host trigger', async () => {
    const options = { defaultTokens: 1_050_000, maximumTokens: 1_050_000 }
    host.read.mockResolvedValue({ ok: true, value: { modelCapacityTokens: 997_500, effectiveInputBudgetTokens: 997_500,
      inputBudgetTokens: 997_500, automaticCompaction: true, autoCompactTriggerTokens: 944_333 } })
    await render({ ...model, contextWindowOptions: options })
    expect(container.textContent?.match(/1\.05M/gu)).toHaveLength(1)
    expect(container.textContent?.match(/997\.5K/gu)).toHaveLength(1)
    expect(container.textContent).toContain('自动压缩944.33K')
    expect(container.querySelector('dd:last-child [data-hbs-tooltip="944,333 Token"]')).not.toBeNull()
    expect([...container.querySelectorAll('button[aria-pressed]')].map(item => item.textContent)).toEqual(['默认', '最大', '500K', '1M', '自定义'])
    expect(button('默认').dataset.hbsTooltip).toContain('跟随模型默认值 · 1,050,000 Token')
    expect(button('最大').dataset.hbsTooltip).toContain('跟随模型最大值 · 1,050,000 Token')
    await click('最大')
    await render({ ...model, contextWindowOptions: { ...options, selection: { mode: 'maximum' } } })
    expect(active()).toBe('最大')
    await click('1M')
    expect(host.save).toHaveBeenLastCalledWith(expect.objectContaining({ contextWindowOverride: expect.objectContaining({ value: { mode: 'custom', tokens: 1_000_000 } }) }))
    expect(host.catalog).not.toHaveBeenCalled()
  })

  it('preserves unknown maximum selections without advertising unsupported presets or inventing a budget', async () => {
    host.read.mockResolvedValue({ ok: true, value: { automaticCompaction: false, effectiveInputBudgetTokens: null, modelCapacityTokens: null, autoCompactTriggerTokens: null } })
    await render({ ...model, contextWindowOptions: { selection: { mode: 'maximum' }, defaultTokens: 272_000 } })
    expect(titleValue()).toBe('—')
    expect(active()).toBeUndefined()
    expect(container.textContent).toContain('已选择最大')
    expect([...container.querySelectorAll('button[aria-pressed]')].map(item => item.textContent)).toEqual(['默认272K', '自定义'])
    expect(container.querySelector('dl')?.textContent).toBe('下轮输入上限—自动压缩—')
    expect(host.save).not.toHaveBeenCalled()
    await click('默认')
    expect(host.save).toHaveBeenCalledWith(expect.objectContaining({ contextWindowOverride: expect.objectContaining({ value: null }) }))
  })

  it('shows a clamped window without rewriting the saved value, validates custom input and respects IME and Escape', async () => {
    await render({ ...model, contextWindowOptions: { ...model.contextWindowOptions, selection: { mode: 'custom', tokens: 900_000 } } })
    expect(titleValue()).toBe('872K')
    expect(container.textContent).toContain('实际容量按模型报告的最大窗口计算')
    await click('自定义')
    const input = container.querySelector('input')!
    expect(input.value).toBe('900000')
    expect(input.max).toBe('872000')
    expect(document.activeElement).toBe(input)
    await key('Enter')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('872,000')
    await edit('0.5')
    await click('应用')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('正整数')
    await edit('403123')
    await key('Escape', true)
    await key('Enter', true)
    expect(container.querySelector('input')?.value).toBe('403123')
    await key('Escape')
    expect(document.activeElement).toBe(button('自定义'))
    expect(host.save).not.toHaveBeenCalled()
    await click('自定义')
    expect(container.querySelector('input')?.value).toBe('900000')
    await edit('403123')
    await key('Enter')
    expect(host.save).toHaveBeenCalledTimes(1)
  })

  it('only refreshes the catalog on demand, retries in place and preserves the pending draft', async () => {
    await render()
    const refresh = button('刷新模型信息')
    expect(refresh.closest('header')).not.toBeNull()
    expect(host.catalog).not.toHaveBeenCalled()
    await click('自定义')
    await edit('731244')
    host.catalog.mockResolvedValueOnce({ status: 'error' })
    await click('刷新模型信息')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('刷新失败')
    host.catalog.mockResolvedValueOnce({ status: 'ready' })
    await click('刷新模型信息')
    expect(button('刷新模型信息')).toBe(refresh)
    expect(host.catalog).toHaveBeenLastCalledWith({ provider: model.providerId, force: true })
    expect(host.refresh).toHaveBeenCalledWith(false)
    expect(container.querySelector('input')?.value).toBe('731244')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[role="status"]')?.textContent).toContain('已刷新')
    expect(host.save).not.toHaveBeenCalled()
  })

  it('discards a stale policy read and refresh result when the route changes', async () => {
    let read!: (value: unknown) => void, catalog!: (value: unknown) => void
    host.read.mockReturnValueOnce(new Promise(resolve => { read = resolve }))
    host.catalog.mockReturnValueOnce(new Promise(resolve => { catalog = resolve }))
    await render()
    await click('刷新模型信息')
    await render({ ...model, productRoute: 'other' })
    await act(async () => {
      read({ ok: true, value: { effectiveInputBudgetTokens: 100_000 } })
      catalog({ status: 'error' })
    })
    expect(container.textContent).toContain('258.4K')
    expect(container.textContent).not.toContain('100K')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(host.refresh).not.toHaveBeenCalled()
  })

  it('does not claim a committed setting was lost when only the catalog refresh fails', async () => {
    await render()
    host.refresh.mockRejectedValueOnce(new Error('IPC disconnected'))
    await click('500K')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('设置已保存')
    expect(host.save).toHaveBeenCalledTimes(1)
  })

  it('preserves legacy capacity semantics and reports a changed endpoint without updating the model list', async () => {
    await render({ ...model, modelVersion: 'v2', contextWindowOptions: { ...model.contextWindowOptions, selection: 500_000 } })
    expect(titleValue()).toBe('500K')
    expect(active()).toBe('自定义')
    expect(container.textContent).toContain('已保留原有的自定义可用容量')
    expect(host.save).not.toHaveBeenCalled()
    host.save.mockRejectedValueOnce(new Error('context_window_endpoint_changed'))
    await click('500K')
    expect(host.save).toHaveBeenCalledWith(expect.objectContaining({ contextWindowOverride: expect.objectContaining({
      endpointFingerprint: model.endpointFingerprint, modelVersion: 'v2', value: { mode: 'custom', tokens: 500_000 },
    }) }))
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('渠道地址已变化')
    expect(host.refresh).not.toHaveBeenCalled()
    expect(active()).toBe('自定义')
  })

  it('hides ordinary small models but preserves access to existing overrides and supports API/local channels', () => {
    expect(modelContextWindowControl({ ...model, contextWindowOptions: { defaultTokens: 128_000 } })).toBeNull()
    expect(modelContextWindowControl({ ...model, contextWindowOptions: { defaultTokens: 128_000, selection: 500_000 } })).not.toBeNull()
    expect(modelContextWindowControl({ ...model, sourceKind: 'api', contextWindowOptions: { defaultTokens: 256_000, maximumTokens: 1_050_000 } })).not.toBeNull()
    expect(modelContextWindowControl({ ...model, sourceKind: 'local' })).not.toBeNull()
    expect(modelContextWindowControl({ ...model, modelId: 'deepseek-v4-flash', contextWindow: undefined, contextWindowOptions: undefined })).not.toBeNull()
  })
})

describe('session prompt cache settings', () => {
  const model: ModelOption = { id: 'api_openai::gpt-6.1-terra', providerId: 'openai', provider: 'openai', channelName: 'OpenAI',
    name: 'Terra', modelId: 'gpt-6.1-terra', channelType: 'api', backendType: 'native_agent', available: true }
  const sessionHost = { readSessionPromptCache: vi.fn(), updateSessionPromptCache: vi.fn(), updateConfig: vi.fn() }
  const initial = { ok: true, value: { revision: 'A', protocol: 'openai-responses', choices: ['30m', '12h_prefix', '12h', 'off'], override: null, channelDefault: '30m' } }
  let root: Root, node: HTMLDivElement
  let notify: (id: string) => void
  let configChanged: () => void
  function View({ sessionId, current }: { sessionId: string | null; current: ModelOption }) {
    const control = useSessionPromptCache(true, sessionId, current)
    return control && <SessionPromptCache control={control} />
  }
  const open = (id: string | null, current = model) => act(async () => root.render(<View sessionId={id} current={current}/>))
  const select = () => node.querySelector('select')!
  const choose = (value: string) => act(async () => {
    select().value = value
    select().dispatchEvent(new Event('change', { bubbles: true }))
  })
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { ...sessionHost,
      onSessionPromptCacheChanged: (cb: typeof notify) => { notify = cb; return () => {} },
      onAgentConfigurationChanged: (cb: typeof configChanged) => { configChanged = cb; return () => {} },
    })
    vi.resetAllMocks()
    sessionHost.readSessionPromptCache.mockResolvedValue(initial)
    node = document.createElement('div')
    document.body.append(node)
    root = createRoot(node)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    node.remove()
    vi.unstubAllGlobals()
  })
  it('only writes the current session and resets to the channel via null', async () => {
    await open('main')
    expect(select().value).toBe('')
    sessionHost.updateSessionPromptCache.mockResolvedValueOnce({ ok: true, value: { ...initial.value, override: 'off', revision: 'B' } })
    await choose('off')
    expect(select().value).toBe('off')
    expect(sessionHost.updateSessionPromptCache).toHaveBeenCalledWith({
      sessionId: 'main', model: model.modelId, provider: model.providerId, expectedRevision: 'A', value: 'off',
    })
    sessionHost.updateSessionPromptCache.mockResolvedValueOnce(initial)
    await choose('')
    expect(sessionHost.updateSessionPromptCache).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 'B', value: null }))
    expect(sessionHost.updateConfig).not.toHaveBeenCalled()
    await open(null)
    expect(select()).toBeNull()
  })
  it('keeps following the channel distinct from fixing the same duration, with rates only in the focusable hint', async () => {
    await open('main')
    expect(node.querySelector('label')?.textContent).toBe('缓存写入')
    expect(node.textContent).toContain('仅本会话')
    expect(select().ariaLabel).toBe('本会话缓存')
    expect([...select().options].map(item => item.value)).toEqual(['', '30m', '12h_prefix', '12h', 'off'])
    expect(node.textContent).not.toContain('×')
    const hint = node.querySelector<HTMLButtonElement>('[aria-label="当前协议与缓存费率"]')!
    await act(async () => hint.focus())
    expect(node.querySelector('[role="tooltip"]')?.textContent).toContain('Responses')
    await act(async () => hint.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(node.querySelector('[role="tooltip"]')).toBeNull()
    sessionHost.updateSessionPromptCache.mockResolvedValueOnce({ ok: true, value: { ...initial.value, override: '30m', revision: 'B' } })
    await choose('30m')
    expect(select().value).toBe('30m')
    expect(sessionHost.updateSessionPromptCache).toHaveBeenLastCalledWith(expect.objectContaining({ value: '30m' }))
    expect(sessionHost.updateConfig).not.toHaveBeenCalled()
  })
  it('rejects stale replies after a route or protocol change, and hides empty controls', async () => {
    let resolve!: (value: unknown) => void
    sessionHost.readSessionPromptCache.mockReturnValueOnce(new Promise(done => { resolve = done }))
    await open('main')
    await open('main', { ...model, endpointFingerprint: 'ep_new' })
    await act(async () => resolve({ ok: true, value: { ...initial.value, override: 'off' } }))
    expect(select().value).toBe('')
    sessionHost.updateSessionPromptCache.mockReturnValueOnce(new Promise(done => { resolve = done }))
    await choose('12h')
    sessionHost.readSessionPromptCache.mockResolvedValueOnce({ ok: true, value: { ...initial.value, protocol: 'openai-chat-completions', choices: ['30m', '12h_prefix'] } })
    await act(async () => configChanged())
    await act(async () => resolve({ ok: true, value: { ...initial.value, override: '12h' } }))
    expect([...select().options].map(item => item.value)).toEqual(['', '30m', '12h_prefix'])
    expect(select().value).toBe('')
    sessionHost.readSessionPromptCache.mockResolvedValueOnce({ ok: true, value: { ...initial.value, choices: [] } })
    await act(async () => configChanged())
    expect(node.childElementCount).toBe(0)
  })
  it('discards late responses, refreshes mirrored sessions, and never replays a conflicting edit', async () => {
    let resolve!: (value: unknown) => void
    sessionHost.readSessionPromptCache.mockReturnValueOnce(new Promise(done => { resolve = done }))
    await open('main')
    await open('side')
    await act(async () => resolve({ ok: true, value: { ...initial.value, override: '12h' } }))
    expect(select().value).toBe('')
    sessionHost.readSessionPromptCache.mockResolvedValueOnce({ ok: true, value: { ...initial.value, override: 'off' } })
    await act(async () => notify('main'))
    expect(select().value).toBe('')
    await act(async () => notify('side'))
    expect(select().value).toBe('off')
    sessionHost.updateSessionPromptCache.mockResolvedValueOnce({ ok: false, error: { code: 'conflict' } })
    await choose('12h')
    expect(select().value).toBe('')
    expect(node.querySelector('[role="alert"]')).not.toBeNull()
    expect(sessionHost.updateSessionPromptCache).toHaveBeenCalledTimes(1)
    sessionHost.readSessionPromptCache.mockResolvedValueOnce({ ok: true, value: null })
    await act(async () => notify('side'))
    expect(select()).toBeNull()
  })

  it.each([
    ['google', 'gemini-4-carbon', 'google-generate-content', ['allow', 'no_write'], 'no_write', '不写入新缓存', '2027'],
    ['qwen', 'kimi-k3', 'openai-responses', ['default', '5m', '1h'], '5m', '显式 5 分钟', '百炼托管'],
    ['qwen', 'qwen4-max', 'openai-chat-completions', ['default', '5m', '1h'], '1h', '显式 1 小时', '1.25×'],
    ['openai', 'gpt-5.4', 'openai-responses', ['default', 'in_memory', '24h'], '24h', '最长 24 小时', '不另收'],
  ] as const)('reflects the host choices and the correct rate scope for %s/%s', async (provider, modelId, protocol, choices, value, label, hint) => {
    const view = { revision: 'A', protocol, choices, override: null, channelDefault: choices[0] }
    sessionHost.readSessionPromptCache.mockResolvedValue({ ok: true, value: view })
    sessionHost.updateSessionPromptCache.mockResolvedValue({ ok: true, value: { ...view, override: value } })
    await open('a', { ...model, provider, providerId: provider, modelId })
    expect([...select().options].map(item => item.value)).toEqual(['', ...choices])
    await choose(value)
    expect(select().selectedOptions[0].textContent).toBe(label)
    expect(select().getAttribute('aria-description')).toContain(hint)
    expect(node.textContent).not.toContain(hint)
    expect(sessionHost.updateSessionPromptCache).toHaveBeenCalledWith({ sessionId: 'a', provider, model: modelId, expectedRevision: 'A', value })
    expect(sessionHost.updateConfig).not.toHaveBeenCalled()
  })
})
