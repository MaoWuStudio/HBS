// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  agentUsageDimensions,
  type AgentUsageDetail,
  type AgentUsageGroup,
  type AgentUsageMetrics,
  type AgentUsageSnapshot,
  type PredictionUsageSummary,
} from '@shared/agents/agentUsage'
import type { ModelCapabilitySnapshot, ModelGovernanceRequest } from '@shared/providers/providerModelGovernance'
import { WorkbenchUiContext, type WorkbenchUi } from '@/components/ui/workbenchUi'
import { AgentUsageAnalysis, useAnalysisView } from './AgentUsageBreakdown'
import { AgentUsageDetails } from './AgentUsageDetails'
import { usageFormatting } from './agentUsagePresentation'
import { PredictionUsagePanel } from './PredictionUsagePanel'
import { UsageGovernancePanel } from './UsageGovernancePanel'

vi.mock('@/i18n/I18nProvider', () => ({ useI18n: () => ({ locale: 'zh-CN', t: (value: string) => value }) }))
vi.mock('@/features/workbench/nativeSurfaceVisibility', () => ({ useNativeSurfaceOverlay: vi.fn() }))

describe('agent usage details and prediction outcomes', () => {
  const format = usageFormatting('zh-CN', (name, params) => name.replace(/\{\{(\w+)\}\}/gu, (_, k) => String(params?.[k])), [])
  const usage: AgentUsageMetrics = {
    totalTokens: 0, measuredRequests: 1, unmeasuredRequests: 0, cachedInputTokens: 0, cacheMeasuredInputTokens: 34,
    inputTokens: 34, outputTokens: 0, cacheCreationInputTokens: null, cacheMeasuredRequests: 1,
    backgroundRequests: 0, operations: 0, retries: 0,
  }
  const prediction: PredictionUsageSummary = {
    ...usage, operations: 6, generated: 4, shown: 2, accepted: 1, partial: 1, sent: 1, eligible: 6, started: 6,
    edited: 0, dismissed: 0, switched: 1, expired: 0, disabled: 0, skipped: 0, stale: 0, budget: 0, denied: 0,
    empty: 0, filtered: 0, failed: 0, cancelled: 2, latencyMs: 7700, latencyCount: 4, estimatedInputTokens: 100000,
    estimatedRequests: 2, reasoningTokens: null, unsettled: 0, measuredRequests: 6, totalTokens: 203,
  }
  function snapshot(): AgentUsageSnapshot {
    return {
      ...usage, schemaVersion: 4, generatedAt: 1, workspacePath: null, since: 0, until: 2, days: [],
      peakSessionTokens: null, longestSessionDurationMs: null, sessionCount: 0, details: [],
      groups: {
        executor: [], origin: [], packageId: [], trigger: [], mode: [], provider: [], model: [],
        installationId: [], taskId: [], appId: [], operation: [], evidence: [], kind: [], measurement: [],
      },
      channels: [], recent: { since: 0, requests: 0, topModel: null, topChannel: null },
    }
  }
  function record(overrides: Partial<AgentUsageDetail> = {}): AgentUsageDetail {
    return {
      ...usage, rootRunId: 'root', runId: 'run', startedAt: 1, origin: 'chat', trigger: 'manual', evidence: 'observed',
      kind: 'answer', status: 'completed', mode: 'foreground', executor: 'chat', ...overrides,
    }
  }

  let root: Root, node: HTMLDivElement
  const openDetails = vi.fn()
  const readAgentUsage = vi.fn()
  const buttons = () => [...document.querySelectorAll('button')]
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.hbs-usage-item')]
  const click = (label: string) => act(async () => buttons().find(b => b.getAttribute('aria-label') === label || b.textContent === label)!.click())
  const drawer = (base: AgentUsageSnapshot) => act(async () => {
    readAgentUsage.mockResolvedValue(base)
    root.render(<AgentUsageDetails base={base} query={{ since: 0, until: 2, operation: 'prediction_auto' }} format={format} close={vi.fn()} />)
  })
  const predictions = (base: AgentUsageSnapshot) => act(async () => {
    root.render(<PredictionUsagePanel format={format} snapshot={base} onDetails={openDetails} setSelected={vi.fn()} />)
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { readAgentUsage })
    readAgentUsage.mockReset()
    openDetails.mockReset()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    node = document.createElement('div')
    document.body.appendChild(node)
    root = createRoot(node)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    node.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('prediction outcomes, attempts and receipts', () => {
    it('has one empty status and does not imply rejection when only model attempts match', async () => {
      const source = snapshot()
      await predictions(source)
      expect(node.querySelector('[role=status]')?.textContent).toBe('当前范围没有预测记录。')
      expect(node.querySelector('dl,select,details')).toBeNull()
      source.predictions = { prediction_auto: { ...prediction, operations: 0, generated: 0, shown: 0, accepted: 0, sent: 0 } }
      await predictions(source)
      expect(node.textContent).toContain('当前范围仅有模型请求记录')
      expect(node.textContent).not.toMatch(/采纳率|明确拒绝|每次采纳/u)
      expect(node.textContent).toContain('模型请求6')
      await click('查看明细')
      expect(openDetails).toHaveBeenCalledWith('prediction_auto')
    })

    it('keeps aggregate effects separate from actual attempts, incomplete measurements and profile synthesis', async () => {
      const source = snapshot()
      source.predictions = { prediction_manual: { ...prediction, retries: 2, unmeasuredRequests: 1 } }
      await predictions(source)
      expect(node.querySelector('.hbs-prediction-results')?.textContent).toContain('采纳率50%1 / 2')
      expect(node.textContent).toContain('模型请求7')
      expect(node.textContent).toContain('已计量 6 / 7 次请求')
      expect(node.textContent).toContain('每次采纳 Token—')
      expect(node.textContent).toContain('部分采纳1')
      expect(node.textContent).not.toContain('明确拒绝')
      expect(node.textContent).toContain('已取消2')
      source.predictions = { prediction_manual: prediction }
      await predictions(source)
      expect(node.textContent).toContain('每次采纳 Token203')
      source.predictions = { prediction_profile: prediction }
      await predictions(source)
      expect(node.textContent).not.toMatch(/采纳|发送|交互记录/u)
      expect(node.textContent).toContain('画像整理')
      await click('查看明细')
      expect(openDetails).toHaveBeenCalledWith('prediction_profile')
    })

    it('shows a reason for operations without sampling, with no implied token usage', async () => {
      await predictions({ ...snapshot(), predictions: { prediction_auto: {
        ...prediction, measuredRequests: 0, generated: 0, partial: 0, switched: 0, denied: 3, budget: 1,
      } } })
      expect(node.textContent).toContain('当前范围没有模型请求。')
      expect(node.textContent).not.toContain('已计量 Token')
      expect([...node.querySelectorAll('.hbs-prediction-frequency dt')].map(el => el.textContent)).toEqual(['未获许可', '已取消', '预算不足'])
    })
  })

  describe('fixed usage inspector', () => {
    it('shows an empty period for a week between sparse observations without reading a different scope', async () => {
      const base = snapshot()
      base.days = [{ date: '2026-12-15', active: true, measuredRequests: 1, unmeasuredRequests: 0, backgroundRequests: 0, operations: 0, totalTokens: 42 }]
      await act(async () => root.render(<AgentUsageDetails base={base} query={{ since: 0, until: 2 }} format={format}
        selection={{ start: '2026-12-01', end: '2026-12-07' }} close={vi.fn()} />))
      expect(document.querySelector('.hbs-usage-content [role=status]')?.textContent).toBe('无活动')
      expect(readAgentUsage).not.toHaveBeenCalled()
    })

    it('reuses one receipt, supports collisions, and restores selection and scroll after related runs', async () => {
      const base = snapshot()
      base.details = Array.from({ length: 7 }, (_, i) => record({ outputTokens: i }))
      await drawer(base)
      expect(rows()).toHaveLength(4)
      await click('下一组')
      await act(async () => rows()[1].click())
      expect(rows()[1].getAttribute('aria-pressed')).toBe('true')
      expect(document.querySelectorAll('.hbs-usage-receipt')).toHaveLength(1)
      expect(document.querySelector('.hbs-usage-receipt')?.textContent).toContain('输出5')
      const content = document.querySelector('.hbs-usage-content')!
      content.scrollTop = 83
      await click('查看关联执行')
      expect(readAgentUsage.mock.lastCall?.[0]).toEqual({ rootRunId: 'root' })
      await click('返回')
      expect(rows()).toHaveLength(3)
      expect(document.querySelector('.hbs-usage-receipt')?.textContent).toContain('输出5')
      expect(content.scrollTop).toBe(83)
      await click('上一组')
      expect(rows()[0].getAttribute('aria-pressed')).toBe('true')
      const pager = document.querySelector<HTMLInputElement>('input[aria-label="页码"]')!
      const jump = (page: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pager, page)
        pager.dispatchEvent(new Event('input', { bubbles: true }))
        pager.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      await jump('3')
      expect(rows()).toHaveLength(4)
      await jump('2')
      expect(rows()).toHaveLength(3)
      expect(document.querySelector('.hbs-usage-receipt')?.textContent).toContain('输出4')
    })

    it('shows paired reads on each side of a reasoning switch, including a measured zero', async () => {
      const base = snapshot()
      base.details = [record({ cachedInputTokens: 0, cacheMeasuredInputTokens: 1000, cacheMeasuredRequests: 1,
        reasoningTierChange: { from: 'mid', to: 'high', previousCacheMeasuredInputTokens: 2000, previousCacheReadInputTokens: 1800 },
      })]
      await drawer(base)
      const text = document.querySelector('.hbs-usage-receipt')!.textContent
      expect(text).toContain('推理档位中 → 高')
      expect(text).toContain('切档前缓存读取1,800')
      expect(text).toContain('切档前命中率90%')
      expect(text).toContain('切档后缓存读取0')
      expect(text).toContain('切档后命中率0%')
    })

    it('preserves the paired denominator when net usage is missing, suppresses repeated unknowns, and retains zeros', async () => {
      const base = snapshot()
      base.details = [record({ measuredRequests: 0, unmeasuredRequests: 1, totalTokens: null, executor: 'unknown',
        origin: 'unknown', trigger: 'unknown', mode: 'unknown', outputTokens: null,
        prediction: { events: [], estimatedInputTokens: 45, reasoningTokens: 0 },
      })]
      base.predictions = { prediction_auto: prediction }
      base.cacheWriteTokensByTtl = { '30m': 0 }
      await drawer(base)
      const receipt = document.querySelector('.hbs-usage-receipt')!
      expect(receipt.textContent).not.toContain('未知')
      expect(receipt.textContent).toContain('未提供完整 Token 用量')
      expect(receipt.textContent).toContain('缓存命中率0%')
      expect(receipt.textContent).toContain('推理 Token0')
      await click('更多用量指标')
      const panel = document.querySelector('.hbs-usage-extra')!
      expect(panel.textContent).toContain('缓存写入 · 30m0')
      expect(panel.textContent).toContain('预估输入合计100,000')
      expect(readAgentUsage).toHaveBeenCalledOnce()
    })
  })
})

describe('automatic verification from the usage drawer', () => {
  const format = usageFormatting('zh-CN', source => source, [])
  const confirm = vi.fn<WorkbenchUi['confirm']>()
  const govern = vi.fn<(request: ModelGovernanceRequest) => Promise<ModelCapabilitySnapshot>>()
  const modes = { image: 'unknown', audio: 'unsupported', video: 'unsupported', tools: 'unknown', strictJson: 'unknown' } as const
  const governanceSnapshot: ModelCapabilitySnapshot = {
    endpoint: 'ep_local_sample', protocol: 'test', local: false, account: 'a', revision: 'rev-a',
    overrides: {}, automatic: modes, effective: modes, contextSource: 'unknown',
    sources: { image: 'protocol', audio: 'protocol', video: 'protocol', tools: 'protocol', strictJson: 'protocol' },
    evidence: [], observing: true, testing: false, spent: 0,
  }
  const keys = ['a', 'b'].map(id => ({ id, name: 'Key ' + id, enabled: true }))
  let root: Root, host: HTMLDivElement

  function button(label: string): HTMLButtonElement {
    const match = [...document.querySelectorAll('button')].find(b =>
      !b.closest('[hidden],[inert]') && (b.getAttribute('aria-label') === label || b.textContent === label))
    if (!match) throw new Error('Missing button ' + label)
    return match
  }
  const click = (label: string) => act(async () => {
    const target = button(label)
    target.focus()
    target.click()
  })
  const escape = () => act(async () => {
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape', cancelable: true }))
  })
  function select(label: string) {
    return document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
  }
  const change = (label: string, value: string) => act(async () => {
    const target = select(label)
    target.value = value
    target.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const limit = (value: string) => act(async () => {
    const target = document.querySelector<HTMLInputElement>('input[aria-label="累计请求上限"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(target, value)
    target.dispatchEvent(new Event('input', { bubbles: true }))
  })

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    govern.mockReset().mockResolvedValue(governanceSnapshot)
    confirm.mockReset().mockResolvedValue(false)
    vi.stubGlobal('workbench', {
      manageUsage: async () => ({ rules: [], incidents: [], balances: [] }),
      loadConfig: async () => ({ providers: {
        cloud: { displayName: 'Cloud', defaultModel: 'one', apiKeys: keys },
        oauth: { displayName: 'Login', defaultModel: 'two', authType: 'oauth', oauthAccounts: keys },
      } }),
      governProviderModel: govern,
    })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await act(async () => root.render(
      <WorkbenchUiContext.Provider value={{ confirm, tip: vi.fn(), notify: vi.fn() }}>
        <UsageGovernancePanel format={format} providers={[]} base={null} query={{}} />
      </WorkbenchUiContext.Provider>,
    ))
    await click('用量提醒与预算')
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  it('keeps the drawer, target and scroll, and opens the full model editor only on request', async () => {
    const drawer = document.querySelector('.hbs-usage-drawer')!
    const list = drawer.querySelector('.hbs-usage-content')!
    const target = JSON.stringify(['oauth', 'two'])
    await change('验证目标', target)
    list.scrollTop = 208
    const origin = button('验证与限额')
    await click('验证与限额')
    expect(document.querySelector('.hbs-usage-drawer')).toBe(drawer)
    expect(drawer.getAttribute('aria-label')).toBe('验证与限额')
    expect(document.activeElement).toBe(button('自动验证'))
    expect(drawer.querySelector('.hbs-model-detail')).toBeNull()
    expect(govern).toHaveBeenCalledWith({ action: 'inspect', provider: 'oauth', model: 'two' })
    expect(select('凭据').value).toBe('a')
    await click('模型能力与实测')
    expect(drawer.querySelector('.hbs-model-detail')?.textContent).toContain('单项实测')
    await escape()
    expect(drawer.querySelector('.hbs-model-detail')).toBeNull()
    expect(document.activeElement).toBe(button('模型能力与实测'))
    await escape()
    expect(document.activeElement).toBe(origin)
    expect(list.scrollTop).toBe(208)
    expect(select('验证目标').value).toBe(target)
    await escape()
    expect(document.querySelector('.hbs-usage-drawer')).toBeNull()
    expect(document.activeElement).toBe(button('用量提醒与预算'))
    expect(govern).toHaveBeenCalledOnce()
  })

  it('discards a modified plan only after consent and does not leak it to another target', async () => {
    govern.mockResolvedValueOnce({ ...governanceSnapshot, local: true })
    await click('验证与限额')
    await click('自动验证')
    await limit('6')
    expect(button('保存并启用').disabled).toBe(false)
    await escape()
    expect(confirm).toHaveBeenCalledOnce()
    expect(document.querySelector<HTMLInputElement>('[aria-label="累计请求上限"]')?.value).toBe('6')
    confirm.mockResolvedValueOnce(true)
    await click('返回用量提醒与预算')
    await change('验证目标', JSON.stringify(['oauth', 'two']))
    await click('验证与限额')
    expect(govern.mock.calls.map(([request]) => [request.action, request.provider, request.model]))
      .toEqual([['inspect', 'cloud', 'one'], ['inspect', 'oauth', 'two']])
    expect(button('自动验证').getAttribute('aria-checked')).toBe('false')
    expect(document.querySelector('[aria-label="累计请求上限"]')).toBeNull()
  })

  it('ignores stale credential reads, leaves missing policies unknown on failure and can retry inspection', async () => {
    let finish!: (value: ModelCapabilitySnapshot) => void
    govern.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockRejectedValueOnce(new Error('provider_credentials_unavailable'))
      .mockResolvedValueOnce({ ...governanceSnapshot, account: 'b', policy: { item: 'inference', requests: 7, trigger: 'added', localOnly: false }, spent: 3 })
    await click('验证与限额')
    expect(document.querySelector('.hbs-model-plan')).toBeNull()
    await change('凭据', 'b')
    await act(async () => finish(governanceSnapshot))
    expect(document.body.textContent).toContain('缺少可用凭据')
    expect(document.querySelector('.hbs-model-plan')).toBeNull()
    await click('刷新')
    expect(govern).toHaveBeenLastCalledWith({ action: 'inspect', provider: 'cloud', model: 'one', keyId: 'b' })
    expect(select('凭据').value).toBe('b')
    expect(button('自动验证').getAttribute('aria-checked')).toBe('true')
    expect(document.body.textContent).toContain('已用 3 / 7')
    await click('自动验证')
    expect(document.body.textContent).toContain('累计计数')
    await click('取消')
    expect(govern.mock.calls.every(([input]) => input.action === 'inspect')).toBe(true)
  })

  it('binds paid consent to the inspected credential, draft and revision without issuing a probe', async () => {
    const next = { ...governanceSnapshot, account: 'b', revision: 'rev-b' }
    govern.mockImplementation(async input => input.keyId === 'b'
      ? { ...next, policy: input.action === 'schedule' ? input.policy ?? undefined : undefined }
      : governanceSnapshot)
    await click('验证与限额')
    await change('凭据', 'b')
    await click('自动验证')
    expect(select('凭据').disabled).toBe(true)
    expect(button('模型能力与实测').disabled).toBe(true)
    await limit('10')
    expect(button('保存并启用').disabled).toBe(true)
    await click('仅限本机')
    expect(document.body.textContent).toContain('工具调用需预留 2 次请求')
    await limit('1.2')
    expect(button('保存并启用').disabled).toBe(true)
    await limit('8')
    await change('触发条件', 'added')
    await escape()
    expect(confirm.mock.calls.at(-1)?.[0].title).toBe('未保存的修改')
    let finish!: (answer: boolean) => void
    confirm.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await click('保存并启用')
    const decision = confirm.mock.calls.at(-1)?.[0]
    expect(decision?.body).toContain('Key b')
    expect(decision?.body).toContain('可能计费')
    await change('自动验证项目', 'inference')
    expect(decision?.signal?.aborted).toBe(true)
    await act(async () => finish(true))
    expect(govern).toHaveBeenCalledTimes(2)
    confirm.mockResolvedValueOnce(true)
    await click('保存并启用')
    expect(govern).toHaveBeenLastCalledWith({ action: 'schedule', provider: 'cloud', model: 'one', keyId: 'b', revision: 'rev-b',
      policy: { item: 'inference', localOnly: false, requests: 8, trigger: 'added' } })
    expect(govern).toHaveBeenCalledTimes(3)
    expect(select('凭据').disabled).toBe(false)
    expect(document.body.textContent).toContain('已用 0 / 8')
  })
})

describe('usage analysis breakdown', () => {
  const format = usageFormatting('en-US', (source, params) =>
    source.replace(/\{\{(\w+)\}\}/gu, (_, key: string) => String(params?.[key])), [])

  function fixture(): AgentUsageSnapshot {
    const metrics: AgentUsageMetrics = {
      measuredRequests: 1, unmeasuredRequests: 4, totalTokens: 0, operations: 0, retries: 1, backgroundRequests: 2,
      inputTokens: 1000, outputTokens: 0, cachedInputTokens: 400, cacheMeasuredInputTokens: 1000, cacheMeasuredRequests: 3,
      ordinaryInputTokens: 0, cacheCreationInputTokens: 300, cacheWriteTokensByTtl: { '30m': 300, '12h': 0 }, partialCacheRequests: 2,
    }
    const partial: AgentUsageGroup = { ...metrics, key: 'partial', measuredRequests: 0, unmeasuredRequests: 2,
      totalTokens: null, inputTokens: 600, outputTokens: null, cachedInputTokens: 0, cacheMeasuredInputTokens: 600,
      cacheMeasuredRequests: 2, ordinaryInputTokens: undefined }
    const complete: AgentUsageGroup = { ...metrics, key: 'complete', inputTokens: 400, cacheMeasuredInputTokens: 400,
      cacheMeasuredRequests: 1, unmeasuredRequests: 0, retries: 0, backgroundRequests: 0, partialCacheRequests: undefined,
      cacheWriteTokensByTtl: undefined, cacheCreationInputTokens: null }
    const missing: AgentUsageGroup = { ...partial, key: '', cacheMeasuredRequests: 0, inputTokens: null, cachedInputTokens: null,
      cacheMeasuredInputTokens: null, backgroundRequests: 0, retries: 0, partialCacheRequests: undefined,
      cacheWriteTokensByTtl: undefined, cacheCreationInputTokens: null }
    return { ...metrics, generatedAt: 0, schemaVersion: 4, workspacePath: null, since: 1, until: 1000,
      days: [{ date: '2026-12-16', totalTokens: 0, measuredRequests: 1, unmeasuredRequests: 4, operations: 0, active: true, backgroundRequests: 2 }],
      details: [], peakSessionTokens: 0, longestSessionDurationMs: 1200, sessionCount: 1, channels: [],
      recent: { since: 1, requests: 5, topChannel: null, topModel: null },
      groups: {
        provider: [partial, complete, missing], executor: [{ ...metrics, key: 'secretary' }],
        model: [{ ...complete, provider: 'complete', model: 'same' }, { ...partial, provider: 'partial', model: 'same' }],
        operation: [], kind: [], origin: [], trigger: [], mode: [], packageId: [], installationId: [], appId: [],
        taskId: [], measurement: [], evidence: [],
      },
    }
  }

  let snapshot: AgentUsageSnapshot, root: Root, node: HTMLDivElement, toolbar: HTMLDivElement
  const details = vi.fn()
  const clipboard = vi.fn()
  function Harness() {
    const view = useAnalysisView()
    return (
      <WorkbenchUiContext.Provider value={{ confirm: vi.fn(), tip: vi.fn(), notify: vi.fn() }}>
        <AgentUsageAnalysis view={view} format={format} snapshot={snapshot} toolbar={toolbar} onDetails={details} />
      </WorkbenchUiContext.Provider>
    )
  }
  const render = async () => {
    await act(async () => root.render(<Harness />))
  }
  const buttons = () => [...node.querySelectorAll<HTMLButtonElement>('.hbs-analysis-row')]
  const button = (name: string) => document.querySelector<HTMLButtonElement>('button[aria-label="' + name + '"]')!
  const summary = () => node.querySelector('.hbs-analysis-summary')!
  const metric = async (label: string) => act(async () => {
    const options = [...node.querySelectorAll<HTMLButtonElement>('.hbs-analysis-metrics > button')]
    options.find(item => item.textContent === label)!.click()
  })
  const select = async (label: string, value: string) => act(async () => {
    const picker = document.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!
    picker.value = value
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const press = async (key: string) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
  const point = async (index: number, type: 'pointerover' | 'pointerout') => act(async () => {
    buttons()[index].dispatchEvent(new MouseEvent(type, { bubbles: true }))
  })

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('navigator', { clipboard: { writeText: clipboard } })
    details.mockReset()
    clipboard.mockReset().mockResolvedValue(undefined)
    node = document.createElement('div')
    toolbar = document.createElement('div')
    document.body.append(toolbar, node)
    root = createRoot(node)
    snapshot = fixture()
    await render()
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    node.remove()
    toolbar.remove()
    vi.unstubAllGlobals()
  })

  it('uses paired-input weighting, separates coverage and keeps zero, missing and near-full rates distinct', async () => {
    expect(summary().textContent).toContain('已计量请求1 / 5')
    expect(summary().textContent).toContain('可配对请求3 / 5')
    expect(summary().textContent).toContain('缓存命中率40%')
    await metric('命中率')
    expect(node.querySelector('.hbs-analysis-total strong')?.textContent).toBe('40%')
    expect(buttons().map(item => item.textContent)).toEqual(['complete100%', 'partial0%', '未归属—'])
    await metric('Token')
    expect(buttons().map(item => item.textContent)).toEqual(['complete0', 'partial—', '未归属—'])
    snapshot = { ...snapshot, cacheMeasuredInputTokens: 1000000, cachedInputTokens: 999960 }
    await render()
    expect(summary().textContent).toContain('99.996%')
  })

  it('previews in one fixed inspector, pins opaque empty keys and only requests a drilldown on explicit action', async () => {
    const fixed = summary()
    await point(0, 'pointerover')
    expect(fixed.textContent).toContain('partial')
    await point(0, 'pointerout')
    expect(fixed.textContent).toContain('合计')
    await act(async () => buttons()[1].click())
    await point(2, 'pointerover')
    await metric('重试')
    expect(summary()).toBe(fixed)
    expect(buttons().find(item => item.ariaPressed === 'true')?.textContent).toContain('未归属')
    expect(fixed.textContent).toContain('未归属')
    expect(node.querySelector('details')).toBeNull()
    expect(details).not.toHaveBeenCalled()
    await act(async () => button('查看明细').click())
    expect(details).toHaveBeenLastCalledWith('provider', '')
    await act(async () => buttons()[2].click())
    expect(fixed.textContent).toContain('合计')
    await act(async () => button('查看明细').click())
    expect(details).toHaveBeenLastCalledWith()
  })

  it('keeps all grouping and activity metrics available, with keyboard navigation and Escape', async () => {
    expect(toolbar.querySelectorAll('option')).toHaveLength(agentUsageDimensions.length)
    await act(async () => buttons()[0].focus())
    await press('ArrowDown')
    expect(document.activeElement).toBe(buttons()[1])
    expect(summary().textContent).toContain('未归属')
    await press('End')
    await act(async () => buttons().at(-1)!.click())
    expect(summary().textContent).toContain('complete')
    await press('Escape')
    expect(summary().textContent).toContain('合计')
    expect(document.activeElement?.textContent).toBe('请求')
    await select('分布维度', 'executor')
    expect(buttons()[0].textContent).toBe('秘书5')
    await select('更多指标', 'backgroundRequests')
    expect(buttons()[0].textContent).toBe('秘书2')
    await select('更多指标', 'operations')
    expect(buttons()[0].textContent).toBe('秘书0')
    await select('分布维度', 'installationId')
    expect(node.querySelector('[role="status"]')?.textContent).toContain('当前范围没有已记录的活动')
  })

  it('separates historical maintenance reads from aggregate shares and clears a pin when changing dimensions', async () => {
    const legacy = { ...snapshot.groups.provider[1], key: 'cache_maintenance', cachedInputTokens: 5000 }
    snapshot = { ...snapshot, groups: { ...snapshot.groups, operation: [legacy, snapshot.groups.provider[0]] } }
    await render()
    await select('分布维度', 'operation')
    await select('更多指标', 'cachedInputTokens')
    expect(buttons()[0].textContent).toContain('5,000')
    expect(buttons()[0].dataset.hbsTooltip).not.toContain('占比')
    await act(async () => buttons()[0].click())
    expect(summary().textContent).toContain('历史缓存维护')
    await select('分布维度', 'provider')
    expect(summary().textContent).toContain('合计')
    expect(button('取消固定')).toBeNull()
    expect(buttons()[0].dataset.hbsTooltip).toContain('占比 100%')
  })

  it('retains pin, matching model IDs, reported TTL details, and copies only the ID, never a composite group key', async () => {
    await select('分布维度', 'model')
    await act(async () => buttons()[0].click())
    await act(async () => button('查看数据表').click())
    const table = node.querySelector('table')!
    expect(table.textContent).toContain('same · partial')
    expect(table.textContent).toContain('same · complete')
    expect(summary().textContent).toContain('same · partial')
    const names = [...table.querySelectorAll('thead th')].map(cell => cell.textContent)
    const totals = [...table.querySelectorAll('tfoot > tr > *')].map(cell => cell.textContent)
    expect(totals[names.indexOf('缓存部分上报')]).toBe('2')
    expect(totals[names.indexOf('普通输入')]).toBe('0')
    expect(totals[names.indexOf('缓存写入 · 30m')]).toBe('300')
    expect(totals[names.indexOf('缓存写入 · 12h')]).toBe('0')
    expect(names).not.toContain('缓存写入 · 5m')
    await act(async () => button('复制标识').click())
    expect(clipboard).toHaveBeenCalledWith('same')
    await act(async () => table.querySelectorAll('tbody tr')[1].querySelector('td')!.click())
    await act(async () => button('查看明细').click())
    expect(details).toHaveBeenCalledWith('model', 'complete')
    await act(async () => button('查看图表').click())
    expect(buttons().at(-1)?.ariaPressed).toBe('true')
  })
})
