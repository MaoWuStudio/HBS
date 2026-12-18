// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentUsageMetrics, AgentUsageReadInput, AgentUsageSnapshot } from '@shared/agents/agentUsage'
import type { AssetInventoryEntry, SkillAsset } from '@shared/assets/assetContracts'
import { summarizeSkillMounts } from '@shared/assets/skillCatalog'
import type { ProviderQuotaReadInput, ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import { normBlocks } from '@/features/configuration/prototypeFormModel'
import { ConfigurationTemplate } from '@/frontends/default/templates/ConfigurationTemplate'
import { SkillPresentationPopoverProvider, SkillSlotPicker } from './components/SkillPresentationControls'
import { usePrototypeAgentOverview } from './prototypeAgentOverview'
import { usePrototypeAgentSkills } from './prototypeAgentSkills'
import { openUsageNotice } from './agentUsageNavigation'

const fixture = vi.hoisted(() => ({
  models: [],
  tip: vi.fn(),
  confirm: vi.fn(),
  notify: vi.fn(),
  navigate: vi.fn(),
  activate: vi.fn(),
  skillCatalogLoad: vi.fn(),
  skillCatalogUpdate: vi.fn(),
}))
vi.mock('./useSkillCatalog', () => ({ useSkillCatalog: fixture.skillCatalogLoad }))
vi.mock('./useAgentToolsText', () => ({
  useAgentToolsText: () => (text: string, params?: Record<string, string | number>) => (
    params ? text.replace(/\{\{(\w+)\}\}/gu, (_, key: string) => String(params[key] ?? '')) : text
  ),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => fixture.navigate }))
vi.mock('@hongbaoshu/frontend-api/experimental', () => ({ useHbsSessionActions: () => ({ activate: fixture.activate }) }))
vi.mock('@/features/extensions/ExtensionRegistry', () => ({
  useInstalledExtensions: () => ({ extensions: [
    { id: 'sec-id', enabled: true, packageId: 'hbs.secretary', contributes: { apps: [{ id: 'secretary' }] } },
    { id: 'ext-id', enabled: true, packageId: 'ext.example', contributes: { apps: [{ id: 'view' }] } },
  ] }),
  extensionAppPath: (id: string, app: string) => `/apps/${id}/${app}`,
}))
vi.mock('@/store', () => ({
  useWorkbenchStore: (select: (state: { availableModels: unknown[]; currentSessionId: string | null }) => unknown) => (
    select({ availableModels: fixture.models, currentSessionId: null })
  ),
}))
vi.mock('@/i18n/I18nProvider', () => ({ useI18n: () => ({ locale: 'zh-CN' }) }))
vi.mock('@/i18n/usePrototypeText', () => {
  const translate = (text: string, params: Record<string, string | number> = {}) => text.replace(/\{\{(\w+)\}\}/gu, (_, key: string) => String(params[key] ?? ''))
  return { usePrototypeText: () => translate }
})
vi.mock('@/components/ui/workbenchUi', () => ({ useWorkbenchUi: () => fixture }))

let root: Root, node: HTMLDivElement, changed: (provider: string) => void
let usage: AgentUsageSnapshot, quotas: ProviderQuotaSnapshot
const readQuotas = vi.fn<(input: ProviderQuotaReadInput) => Promise<ProviderQuotaSnapshot>>()
const readUsage = vi.fn<(input: AgentUsageReadInput) => Promise<AgentUsageSnapshot>>()
const clearUsage = vi.fn<() => Promise<void>>()
const metrics: AgentUsageMetrics = {
  totalTokens: 12000, measuredRequests: 1, unmeasuredRequests: 1, cachedInputTokens: 90000, cacheMeasuredInputTokens: 100000,
  inputTokens: 100000, outputTokens: 2000, cacheCreationInputTokens: null, cacheMeasuredRequests: 1, backgroundRequests: 1, operations: 2, retries: 1,
}
function choose(label: string, value: string) {
  return act(async () => {
    const select = node.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
function clickButton(label: string) {
  return act(async () => [...document.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === label || button.textContent === label)!.click())
}
function selectReceipt(index: number) {
  return act(async () => document.querySelectorAll<HTMLButtonElement>('button.hbs-usage-item')[index].click())
}
function Harness({ workspacePath = null, enabled = true }: { workspacePath?: string | null; enabled?: boolean }) {
  const overview = usePrototypeAgentOverview(workspacePath, enabled)
  return <><button onClick={overview.refresh}>Refresh overview</button><ConfigurationTemplate values={{ v: { isFormView: true, isAgent: true, setShowBody: true, ...overview.values, setBlocks: normBlocks(overview.blocks) } }} /></>
}
const mount = (workspacePath: string | null = null, enabled = true) => act(async () => root.render(<Harness workspacePath={workspacePath} enabled={enabled} />))

describe('agent overview presentation', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    fixture.tip.mockReset().mockReturnValue({})
    fixture.confirm.mockReset()
    fixture.notify.mockReset()
    fixture.navigate.mockReset()
    fixture.activate.mockReset()
    clearUsage.mockReset().mockResolvedValue(undefined)
    usage = { ...metrics, schemaVersion: 4, generatedAt: 1, workspacePath: null, since: 0, until: 2,
      days: [{ date: '2026-10-22', totalTokens: 12000, measuredRequests: 1, unmeasuredRequests: 0, active: true, backgroundRequests: 1, operations: 2 }, { date: '2026-10-23', totalTokens: null, measuredRequests: 0, unmeasuredRequests: 1, active: true, backgroundRequests: 0, operations: 0 }],
      peakSessionTokens: 12000, longestSessionDurationMs: 60000, sessionCount: 1, details: [],
      groups: {
        executor: [{ ...metrics, key: 'secretary' }], origin: [], packageId: [{ ...metrics, key: '' }, { ...metrics, key: 'hbs.example' }],
        trigger: [{ ...metrics, key: 'routine' }], mode: [{ ...metrics, key: 'background' }],
        provider: [{ ...metrics, key: 'openai' }], model: [{ ...metrics, key: 'openai-model', provider: 'openai', model: 'model-one' }],
        installationId: [], taskId: [], appId: [], operation: [], evidence: [], kind: [], measurement: [],
      },
      channels: [{ provider: 'openai', tokens: 12000, requests: 1 }], recent: { since: 0, requests: 2, topChannel: { provider: 'openai', requests: 1 }, topModel: { provider: 'openai', model: 'model-one', requests: 1 } } }
    quotas = { generatedAt: 1, channels: [
      { id: 'ds', provider: 'deepseek', name: 'DS', source: 'deepseek_balance', status: 'ready', observedAt: new Date(2026, 9, 23, 12).getTime(), checkedAt: 1, reading: { balances: [{ id: 'CNY', currency: 'CNY', amount: '18.37' }], windows: [] } },
      { id: 'g', provider: 'google', name: 'Google', source: 'google_web', status: 'ready', observedAt: new Date(2026, 9, 23, 11).getTime(), checkedAt: 1, reading: { balances: [{ id: 'USD', currency: 'USD', amount: '6.03' }], windows: [] } },
    ] }
    readQuotas.mockReset().mockImplementation(async () => quotas)
    readUsage.mockReset().mockImplementation(async () => usage)
    Object.defineProperty(window, 'workbench', { configurable: true, value: { readAgentUsage: readUsage, clearAgentUsage: clearUsage, readProviderQuotas: readQuotas, onProviderQuotasChanged: (listener: typeof changed) => { changed = listener; return () => {} } } })
    node = document.createElement('div'); document.body.append(node); root = createRoot(node)
  })
  afterEach(async () => { await act(async () => root.unmount()); node.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
  it('keeps historical usage searchable without offering maintenance reports or rules', async () => {
    const manageUsage = vi.fn().mockResolvedValue({ rules: [], incidents: [], balances: [] })
    Object.assign(window.workbench, { manageUsage })
    usage.groups.operation.push({ ...metrics, key: 'cache_maintenance' })
    usage.details.push({ ...metrics, rootRunId: 'old', runId: 'old', startedAt: 1, status: 'zero', mode: 'foreground',
      executor: 'system', origin: 'chat', kind: 'maintenance', operation: 'cache_maintenance', trigger: 'manual',
      evidence: 'observed', sessionId: 'original-chat' })
    await mount('E:/synthetic')
    expect(readUsage).toHaveBeenCalledOnce()
    expect(node.querySelector('.hbs-maintenance-usage')).toBeNull()
    expect(node.textContent).not.toMatch(/缓存维护与后续使用|预览维护汇总|维护专项/u)
    await clickButton('分析')
    await clickButton('缓存命中率')
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('历史缓存维护计入总用量')
    await clickButton('活动')
    await act(async () => node.querySelector<HTMLButtonElement>('button.hbs-overview-heat__cell')!.click())
    fixture.activate.mockResolvedValueOnce({ ok: true })
    await clickButton('打开会话')
    expect(fixture.activate).toHaveBeenCalledWith({ sessionId: 'original-chat' })
    await clickButton('关闭明细')
    await clickButton('筛选')
    await choose('操作', '=cache_maintenance')
    await clickButton('应用')
    expect(readUsage).toHaveBeenLastCalledWith(expect.objectContaining({
      workspacePath: 'E:/synthetic', operation: 'cache_maintenance',
    }))
    await clickButton('用量提醒与预算')
    const rules = document.querySelector('.hbs-usage-governance')!
    expect(rules.textContent).toContain('监测规则')
    expect(rules.textContent).not.toContain('新建规则')
    expect(rules.querySelector('form')).toBeNull()
  })

  it('keeps report exports numeric, stable across refresh, and separate from learning records', async () => {
    const group = { ...metrics, generated: 4, shown: 2, accepted: 1, partial: 1, sent: 1, eligible: 7, started: 7, edited: 0,
      dismissed: 0, switched: 1, expired: 0, disabled: 0, skipped: 0, stale: 0, budget: 0, denied: 0, empty: 0,
      filtered: 0, failed: 0, cancelled: 0, latencyMs: 7700, latencyCount: 4, estimatedInputTokens: 100000,
      estimatedRequests: 2, reasoningTokens: null, unsettled: 0, extra: 'malicious/path', privateDraft: 'secret words' }
    usage.predictions = { prediction_auto: group, prediction_profile: { ...group, accepted: 0 } }
    await mount('F:/example')
    await clickButton('预测')
    const panel = document.querySelector('.hbs-prediction-usage')!
    const rates = panel.querySelectorAll('.hbs-prediction-results dd')
    expect([...rates].map(row => [row.firstChild?.textContent?.trim(), row.querySelector('small')?.textContent]))
      .toEqual([['50%', '2 / 4'], ['50%', '1 / 2'], ['100%', '1 / 1']])
    await choose('预测类型', 'prediction_profile')
    expect(panel.textContent).not.toContain('采纳率')
    await clickButton('预览预测汇总')
    const content = document.querySelector('dialog pre')!.textContent!
    for (const word of ['malicious', 'secret', 'F:/example', 'one', 'privateDraft', 'generatedAt', 'rootRunId']) expect(content).not.toContain(word)
    expect(JSON.parse(content).predictions).toHaveLength(2)
    usage = { ...usage, predictions: { prediction_auto: { ...group, sent: 2 } } }
    await clickButton('Refresh overview')
    expect(document.querySelector('dialog pre')!.textContent).toBe(content)
    await clickButton('关闭')
    expect(document.querySelector('dialog')).toBeNull()
  })

  it('offers prediction limits separately from scheduled tasks and preserves the selected workspace', async () => {
    const manageUsage = vi.fn().mockResolvedValue({ rules: [], incidents: [], balances: [] })
    Object.assign(window.workbench, { manageUsage })
    await mount('F:/example')
    await clickButton('用量提醒与预算')
    await clickButton('新建规则')
    const change = (index: number, value: string) => act(async () => {
      const select = document.querySelectorAll<HTMLSelectElement>('.hbs-usage-editor select')[index]
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await change(0, 'tokens')
    await change(1, 'limit')
    expect(document.querySelector('.hbs-usage-editor option[value="cache_maintenance"]')).toBeNull()
    await change(2, 'prediction_manual')
    expect(document.querySelector('.hbs-usage-editor')?.textContent).toContain('全部输入未命中')
    await clickButton('保存规则')
    expect(manageUsage).toHaveBeenCalledWith({ action: 'save', policy: expect.objectContaining({
      action: 'limit', indicator: 'tokens', scope: { operation: 'prediction_manual', workspacePath: 'F:/example' },
    }) })
  })

  it('revalidates an opaque notice on arrival and restores the host time range and scope', async () => {
    const query = { since: 10000, until: 20000, provider: 'one', operation: 'discovery', workspacePath: 'F:/example' }
    const manageUsage = vi.fn().mockResolvedValue({ rules: [], incidents: [{ id: 'notice', observation: { query } }] })
    Object.assign(window.workbench, { manageUsage })
    openUsageNotice('notice')
    await mount()
    expect(readUsage.mock.calls.at(-1)?.[0]).toEqual(query)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('F:/example')
    await clickButton('关闭明细')
    await act(async () => openUsageNotice('expired'))
    expect(fixture.notify).toHaveBeenCalledWith('这段用量已清理或暂时不可用。', 'error')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('uses reminder-only presets and explicit task scope for a new budget', async () => {
    const manageUsage = vi.fn().mockResolvedValue({ rules: [], incidents: [], balances: [] })
    Object.assign(window.workbench, { manageUsage })
    await mount('F:/example')
    await clickButton('用量提醒与预算')
    await clickButton('新建规则')
    const selects = document.querySelectorAll<HTMLSelectElement>('.hbs-usage-editor select')
    expect(selects[1].value).toBe('observe')
    await act(async () => {
      selects[1].value = 'limit'
      selects[1].dispatchEvent(new Event('change', { bubbles: true }))
    })
    await clickButton('保存规则')
    expect(manageUsage).toHaveBeenCalledWith({ action: 'save', policy: expect.objectContaining({
      action: 'limit', scope: { executor: 'secretary', mode: 'background', operation: 'discovery', workspacePath: 'F:/example' },
    }) })
  })

  it('lets a user select a specific routine, including one of two with identical titles', async () => {
    const routines = [{ title: '订阅', key: 'one' }, { title: '订阅', key: 'two' }]
    const manageUsage = vi.fn().mockResolvedValue({ rules: [], incidents: [], balances: [], routines })
    Object.assign(window.workbench, { manageUsage })
    await mount()
    await clickButton('用量提醒与预算')
    await clickButton('新建规则')
    const change = (index: number, value: string) => act(async () => {
      const select = document.querySelectorAll<HTMLSelectElement>('.hbs-usage-editor select')[index]
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await change(1, 'limit')
    await change(2, 'routine')
    await change(3, 'two')
    await clickButton('保存规则')
    expect(manageUsage).toHaveBeenCalledWith({ action: 'save', policy: expect.objectContaining({
      action: 'limit', scope: { executor: 'secretary', mode: 'background', operation: 'routine', routineKey: 'two' },
    }) })
  })
  it('binds plugin budgets to the selected installation and task even when titles and task keys match', async () => {
    const manageUsage = vi.fn().mockResolvedValue({ rules: [], incidents: [], balances: [] })
    const tasks = ['one', 'two'].map(installationId => ({ installationId, id: 'summary', pluginTitle: '文章', title: '摘要' }))
    Object.assign(window.workbench, { manageUsage, extensionsBackgroundTasks: async () => ({ ok: true, value: tasks }) })
    await mount()
    await clickButton('用量提醒与预算')
    await clickButton('新建规则')
    const choose = (index: number, value: string) => act(async () => {
      const select = document.querySelectorAll<HTMLSelectElement>('.hbs-usage-editor select')[index]
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await choose(1, 'limit')
    await choose(2, 'plugin_task')
    await choose(3, JSON.stringify(['two', 'summary']))
    await clickButton('保存规则')
    expect(manageUsage).toHaveBeenCalledWith({ action: 'save', policy: expect.objectContaining({
      action: 'limit', scope: { executor: 'plugin', mode: 'background', operation: 'plugin_task', installationId: 'two', taskId: 'summary' },
    }) })
  })
  it('keeps one toolbar and an inert calendar while applying and clearing filters', async () => {
    await mount()
    const bar = node.querySelector('.hbs-usage-filters > .hbs-usage-bar')!
    const filter = bar.querySelector<HTMLButtonElement>('[aria-label="筛选"]')!
    expect(filter.dataset.hbsTooltip).toBeUndefined()
    expect(bar.querySelector<HTMLElement>('.hbs-usage-period')?.dataset.hbsTooltip).toBe('2026-10-22 — 2026-10-23')
    const grid = node.querySelector('.hbs-overview-heat')!
    const columns = grid.childElementCount
    let finish!: (value: AgentUsageSnapshot) => void
    readUsage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await clickButton('筛选')
    await choose('执行方', '=secretary')
    expect(readUsage).toHaveBeenCalledOnce()
    await clickButton('应用')
    expect(node.querySelector('.hbs-usage-filters')!.childElementCount).toBe(1)
    expect(bar.querySelector('.hbs-usage-count')?.textContent).toBe('1')
    expect(grid.childElementCount).toBe(columns)
    expect(grid.querySelector('button')).toBeNull()
    expect(node.textContent).not.toContain('12,000')
    await act(async () => finish({ ...usage, totalTokens: 8765 }))
    expect(grid.querySelectorAll('button')).toHaveLength(2)
    expect(node.textContent).toContain('8,765')
    expect(filter.dataset.hbsTooltip).toBe('执行方 · 秘书')
    expect(filter.getAttribute('aria-description')).toBe(filter.dataset.hbsTooltip)
    expect(bar.querySelector<HTMLButtonElement>('[aria-label="重置筛选"]')?.dataset.hbsTooltip).toBe('重置筛选')
    expect(bar.querySelector('[title],select[data-hbs-tooltip]')).toBeNull()
    await clickButton('筛选')
    const panel = bar.querySelector<HTMLElement>('[role="dialog"]')!
    expect(panel.style.position).toBe('fixed')
    expect(filter.dataset.hbsTooltip).toBeUndefined()
    expect(filter.getAttribute('aria-description')).toBe('执行方 · 秘书')
    await choose('插件', '=hbs.example')
    expect(bar.querySelector('.hbs-usage-count')?.textContent).toBe('1')
    await clickButton('移除筛选 插件')
    expect(bar.querySelector('.hbs-usage-count')?.textContent).toBe('1')
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(panel.isConnected).toBe(false)
    expect(document.activeElement).toBe(bar.querySelector('[aria-label="筛选"]'))
    const reads = readUsage.mock.calls.length
    await clickButton('重置筛选')
    expect(bar.querySelector('.hbs-usage-count')).toBeNull()
    expect(filter.hasAttribute('aria-description')).toBe(false)
    expect(filter.dataset.hbsTooltip).toBeUndefined()
    await clickButton('筛选')
    expect(bar.querySelector<HTMLSelectElement>('select[aria-label="执行方"]')?.value).toBe('')
    await clickButton('关闭筛选')
    expect(node.textContent).toContain('12,000')
    expect(readUsage.mock.calls).toHaveLength(reads)
  })

  it('keeps compound selections independent of account quota and rejects a late filtered reply', async () => {
    await mount()
    const quotaCalls = readQuotas.mock.calls.length
    await clickButton('筛选')
    await choose('工作区归属', 'unbound')
    await choose('执行方', '=secretary')
    await choose('运行方式', '=background')
    await choose('触发方式', '=routine')
    await choose('插件', '=')
    await clickButton('应用')
    expect(readUsage.mock.lastCall?.[0]).toMatchObject({ workspace: 'unbound', executor: 'secretary', mode: 'background', trigger: 'routine', packageId: '' })
    let finish!: (value: AgentUsageSnapshot) => void
    readUsage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await clickButton('筛选')
    await choose('插件', '=hbs.example')
    await clickButton('应用')
    readUsage.mockResolvedValueOnce({ ...usage, totalTokens: 8712 })
    await clickButton('筛选')
    await choose('模型', '=openai-model')
    await clickButton('应用')
    expect(readUsage.mock.lastCall?.[0]).toMatchObject({ workspace: 'unbound', executor: 'secretary', mode: 'background', trigger: 'routine', packageId: 'hbs.example', model: 'openai-model' })
    await act(async () => finish({ ...usage, totalTokens: 19373 }))
    expect(node.textContent).toContain('8,712')
    expect(node.textContent).not.toContain('19,373')
    await clickButton('重置筛选')
    expect(node.textContent).toContain('12,000')
    expect(readQuotas.mock.calls).toHaveLength(quotaCalls)
  })

  it('requires confirmation and never reuses a pre-clear read even after returning to another workspace', async () => {
    await mount()
    let finish!: (value: AgentUsageSnapshot) => void
    readUsage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await mount('F:/stale')
    await mount('F:/here')
    fixture.confirm.mockResolvedValueOnce(false)
    await clickButton('更多统计操作')
    await clickButton('清理使用统计')
    expect(clearUsage).not.toHaveBeenCalled()
    expect(node.textContent).toContain('12,000')
    fixture.confirm.mockResolvedValueOnce(true)
    const cleared = { ...usage, totalTokens: 0, days: [], groups: { ...usage.groups, provider: [], executor: [] }, measuredRequests: 0, unmeasuredRequests: 0, peakSessionTokens: null }
    readUsage.mockResolvedValue(cleared)
    await clickButton('更多统计操作')
    await clickButton('清理使用统计')
    expect(fixture.confirm.mock.lastCall?.[0].body).toContain('所有工作区和全部日期')
    expect(fixture.confirm.mock.lastCall?.[0].body).toContain('预测学习记录和画像也会保留')
    expect(fixture.confirm.mock.lastCall?.[0].body).not.toContain('缓存维护')
    expect(clearUsage).toHaveBeenCalledOnce()
    expect(node.textContent).toContain('当前范围没有已记录的活动')
    expect(node.textContent).toContain('¥18.37')
    await act(async () => finish({ ...usage, totalTokens: 67531 }))
    readUsage.mockImplementation(() => new Promise(() => {}))
    await mount('F:/stale')
    expect(node.textContent).not.toContain('67,531')
    await mount()
    expect(node.textContent).not.toContain('12,000')
  })

  it('does not discard previous usage if the host rejects a clear', async () => {
    await mount()
    fixture.confirm.mockResolvedValueOnce(true)
    clearUsage.mockRejectedValueOnce(new Error('database locked'))
    await clickButton('更多统计操作')
    await clickButton('清理使用统计')
    expect(fixture.notify).toHaveBeenCalledWith('database locked', 'error')
    expect(node.textContent).toContain('12,000')
  })

  it('opens a scoped day from a single tab stop, follows the run and returns without resurrecting deleted links', async () => {
    usage.details = [{ ...metrics, rootRunId: 'r1', runId: 'child', startedAt: 1, executor: 'secretary', origin: 'chat', trigger: 'routine', evidence: 'observed', kind: 'answer', status: 'completed', mode: 'background' }]
    await mount('F:/project')
    await choose('活动指标', 'backgroundRequests')
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-22', undefined, '后台请求 · 1')
    const buttons = node.querySelectorAll<HTMLButtonElement>('button.hbs-overview-heat__cell')
    expect([...buttons].map(button => button.tabIndex)).toEqual([-1, 0])
    await act(async () => {
      buttons[1].focus()
      buttons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    })
    expect(document.activeElement).toBe(buttons[0])
    await act(async () => buttons[0].click())
    expect(readUsage.mock.lastCall?.[0]).toMatchObject({ workspacePath: 'F:/project', date: '2026-10-22' })
    const dialog = document.querySelector('[aria-label="使用明细"]')!
    expect(dialog.textContent).toContain('无可用的会话关联')
    expect(dialog.textContent).not.toContain('打开秘书对话')
    await clickButton('查看关联执行')
    expect(readUsage.mock.lastCall?.[0]).toEqual({ workspacePath: 'F:/project', rootRunId: 'r1' })
    await clickButton('返回')
    expect(dialog.textContent).toContain('2026-10-22')
    await clickButton('关闭明细')
    expect(document.querySelector('[aria-label="使用明细"]')).toBeNull()
  })

  it('groups local progress checks and a measured output under the same plugin run', async () => {
    const detail = { ...metrics, rootRunId: 'run', installationId: 'install', taskId: 'video', startedAt: 1, executor: 'plugin', origin: 'plugin',
      trigger: 'plugin_event', evidence: 'observed', operation: 'plugin_task', status: 'completed', mode: 'background' } as const
    usage.details = [
      { ...detail, kind: 'operation', runId: 'poll', stepId: 'poll' },
      { ...detail, kind: 'modality', runId: 'submit', output: { durationMs: 8400, items: 1 } },
    ]
    await mount()
    await act(async () => node.querySelector<HTMLButtonElement>('button.hbs-overview-heat__cell')!.click())
    const dialog = document.querySelector('[aria-label="使用明细"]')!
    expect(dialog.textContent).toContain('插件任务运行 1 次 · 查询进度 1 次')
    await selectReceipt(1)
    expect(dialog.textContent).toContain('1 个结果 · 8.4 秒')
  })

  it('reports skipped, failed and adopted routes without counting an operation as a sampling request', async () => {
    const detail = { ...metrics, rootRunId: 'run', runId: 'evaluation', startedAt: 1, executor: 'secretary', origin: 'secretary',
      trigger: 'research', evidence: 'observed', operation: 'research_assess', status: 'completed', mode: 'background' } as const
    usage.details = [
      { ...detail, kind: 'operation', routeTrace: [
        { provider: 'a', model: 'same', attempts: 0, reason: 'no_credentials' },
        { provider: 'b', model: 'same', attempts: 2, reason: 'quota_wait', retryAt: 1751437710000 },
        { provider: 'c', model: 'backup', attempts: 1 },
      ] },
      { ...detail, kind: 'inference', provider: 'c', model: 'backup', totalTokens: null },
    ]
    await mount()
    await act(async () => node.querySelector<HTMLButtonElement>('button.hbs-overview-heat__cell')!.click())
    const items = document.querySelectorAll('.hbs-usage-item')
    const steps = document.querySelectorAll('.hbs-usage-receipt ol li')
    expect(steps[0].textContent).toContain('未采样 · 没有可用凭据')
    expect(steps[1].textContent).toContain('模型采样 2 次 · 额度尚未恢复 · 恢复时间')
    expect(steps[2].textContent).toContain('模型采样 1 次 · 已采用')
    expect(items[0].querySelector('.hbs-usage-metrics')).toBeNull()
    expect(items[1].textContent).toContain('— Token')
    await selectReceipt(1)
    expect(document.querySelector('.hbs-usage-receipt ol')).toBeNull()
  })

  it('separates local operations, zero and missing tokens, and reports paired coverage for each model', async () => {
    usage.partialCacheRequests = 1
    usage.cacheCreationInputTokens = 800
    usage.ordinaryInputTokens = 200
    usage.cacheWriteTokensByTtl = { '30m': 800, '12h': 0 }
    usage.days[0].totalTokens = 0
    usage.groups.model[0].cacheMeasuredRequests = 0
    usage.groups.model[0].cachedInputTokens = null
    await mount()
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-22', undefined, '0 tokens')
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-23', undefined, '有调用，Token 用量未完整上报')
    await choose('活动指标', 'operations')
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-22', undefined, '任务执行 · 2')
    await choose('活动指标', 'requests')
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-22', undefined, '模型请求 · 1')
    await clickButton('分析')
    await clickButton('查看数据表')
    await choose('分布维度', 'model')
    const coverage = node.querySelector('.hbs-usage-table')!
    const columns = [...coverage.querySelectorAll('thead th')].map(cell => cell.textContent)
    const totals = [...coverage.querySelectorAll('tfoot tr > *')].map(cell => cell.textContent)
    expect(totals[columns.indexOf('缓存部分上报')]).toBe('1')
    expect(totals[columns.indexOf('普通输入')]).toBe('200')
    expect(totals[columns.indexOf('缓存写入 · 30m')]).toBe('800')
    expect(totals[columns.indexOf('缓存写入 · 12h')]).toBe('0')
    expect(columns).not.toContain('缓存写入 · 5m')
    const table = node.querySelector('.hbs-usage-table')!
    expect(table.textContent).toContain('model-one · openai')
    expect(table.textContent).toContain('0 / 2')
    expect(table.querySelectorAll('tbody tr > *')[columns.indexOf('缓存命中率')].textContent).toBe('—')
  })

  it('opens verified Chat, secretary and installed plugin targets, without manufacturing a thread from a run id', async () => {
    const detail = { ...metrics, rootRunId: 'r1', runId: 'child', startedAt: 1, origin: 'chat', trigger: 'manual', evidence: 'observed', kind: 'answer', status: 'completed', mode: 'foreground' } as const
    usage.details = [
      { ...detail, executor: 'chat', sessionId: 'chat-id' },
      { ...detail, executor: 'secretary', sessionId: 'sec-one' },
      { ...detail, executor: 'secretary' },
      { ...detail, executor: 'plugin', installationId: 'ext-id', packageId: 'ext.example', appId: 'view' },
      { ...detail, executor: 'plugin', installationId: 'previous-install', packageId: 'ext.example', appId: 'view' },
    ]
    await mount()
    await act(async () => node.querySelector<HTMLButtonElement>('button.hbs-overview-heat__cell')!.click())
    fixture.activate.mockResolvedValueOnce({ ok: true })
    await clickButton('打开会话')
    expect(fixture.activate).toHaveBeenCalledWith({ sessionId: 'chat-id' })
    expect(fixture.navigate).toHaveBeenLastCalledWith('/', { state: { hbsSessionId: 'chat-id' } })
    await selectReceipt(1)
    await clickButton('打开秘书对话')
    expect(fixture.navigate).toHaveBeenLastCalledWith('/apps/sec-id/secretary?thread=sec-one')
    await selectReceipt(2)
    await clickButton('打开秘书')
    expect(fixture.navigate).toHaveBeenLastCalledWith('/apps/sec-id/secretary')
    await selectReceipt(3)
    await clickButton('打开插件')
    expect(fixture.navigate).toHaveBeenLastCalledWith('/apps/ext-id/view')
    await clickButton('下一组')
    expect(document.querySelector('.hbs-usage-drawer')!.textContent).toContain('原应用不可用')
  })

  it('shows the previous statistics and heatmap immediately after remount while checking for new usage', async () => {
    await mount()
    await act(async () => root.unmount()); root = createRoot(node)
    let finish!: (value: AgentUsageSnapshot) => void
    readUsage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await mount()
    expect(node.textContent).toContain('12,000')
    expect(node.querySelectorAll('button.hbs-overview-heat__cell')).toHaveLength(2)
    await act(async () => finish({ ...usage, totalTokens: 13000 }))
    expect(node.textContent).toContain('13,000')
  })

  it('shares an unfinished read across leaving and re-entering the overview', async () => {
    let finish!: (value: AgentUsageSnapshot) => void
    readUsage.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    await mount()
    await act(async () => root.unmount()); root = createRoot(node)
    await mount()
    expect(readUsage).toHaveBeenCalledOnce()
    await act(async () => finish(usage))
    expect(node.textContent).toContain('12,000')
  })

  it('never displays a different workspace snapshot and retains each scope on return', async () => {
    await mount()
    let finish!: (value: AgentUsageSnapshot) => void
    readUsage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await mount('F:/two')
    expect(node.textContent).not.toContain('12,000')
    await act(async () => finish({ ...usage, workspacePath: 'F:/two', totalTokens: 23000 }))
    expect(node.textContent).toContain('23,000')
    readUsage.mockImplementationOnce(() => new Promise(() => {}))
    await mount()
    expect(node.textContent).toContain('12,000')
    expect(node.textContent).not.toContain('23,000')
  })

  it('keeps the last valid result after refresh failure and recovers on the next refresh', async () => {
    await mount()
    readUsage.mockRejectedValueOnce(new Error('usage read failed'))
    await act(async () => node.querySelector<HTMLButtonElement>('button')!.click())
    expect(node.textContent).toContain('usage read failed')
    expect(node.textContent).toContain('12,000')
    readUsage.mockResolvedValueOnce({ ...usage, totalTokens: 14000 })
    await act(async () => node.querySelector<HTMLButtonElement>('button')!.click())
    expect(node.textContent).not.toContain('usage read failed')
    expect(node.textContent).toContain('14,000')
  })

  it('updates while active, pauses hidden polling and revalidates when the page becomes visible', async () => {
    vi.useFakeTimers()
    await mount()
    readUsage.mockResolvedValue({ ...usage, totalTokens: 15000 })
    await act(async () => { await vi.advanceTimersByTimeAsync(60000) })
    expect(node.textContent).toContain('15,000')
    expect(readUsage).toHaveBeenCalledTimes(2)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); window.dispatchEvent(new Event('focus')) })
    expect(readUsage).toHaveBeenCalledTimes(2)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(readUsage).toHaveBeenCalledTimes(3)
    await mount(null, false)
    await act(async () => { await vi.advanceTimersByTimeAsync(120000); window.dispatchEvent(new Event('focus')) })
    expect(readUsage).toHaveBeenCalledTimes(3)
    await mount()
    expect(readUsage).toHaveBeenCalledTimes(4)
  })

  it('does not let an old scope response replace the visible scope', async () => {
    let finish!: (value: AgentUsageSnapshot) => void
    readUsage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await mount('F:/old')
    readUsage.mockResolvedValueOnce({ ...usage, workspacePath: 'F:/new', totalTokens: 17000 })
    await mount('F:/new')
    await act(async () => finish({ ...usage, workspacePath: 'F:/old', totalTokens: 16000 }))
    expect(node.textContent).toContain('17,000')
    expect(node.textContent).not.toContain('16,000')
    readUsage.mockImplementationOnce(() => new Promise(() => {}))
    await mount('F:/old')
    expect(node.textContent).toContain('16,000')
  })

  it('does not reuse snapshots from a replaced preload bridge', async () => {
    await mount()
    await act(async () => root.unmount()); root = createRoot(node)
    Object.defineProperty(window, 'workbench', { configurable: true, value: { ...window.workbench } })
    readUsage.mockImplementationOnce(() => new Promise(() => {}))
    await mount()
    expect(node.textContent).not.toContain('12,000')
  })

  it('uses the agreed metric for the three displays and keeps unknown-usage activity visible', async () => {
    await mount()
    expect(node.textContent).toContain('单会话最高用量')
    await clickButton('已计量 Token')
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('输入（不含缓存读取）+ 输出')
    expect(node.textContent).toContain('部分请求未提供完整用量。')
    expect(node.textContent).toContain('90%')
    expect(node.textContent).toContain('2 天')
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-22', undefined, '12,000 tokens')
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-23', undefined, '有调用，Token 用量未完整上报')
    expect([...node.querySelectorAll('button')].some(button => button.textContent === '输出')).toBe(false)
  })

  it('keeps the existing timestamp presentation and refreshes one channel without hiding other values', async () => {
    await mount()
    const timestamp = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(quotas.channels[0].observedAt!)
    expect(node.textContent).toContain(`上次更新 ${timestamp}`)
    readQuotas.mockClear()
    quotas = { ...quotas, channels: quotas.channels.map(channel => ({ ...channel, refreshing: channel.provider === 'deepseek' })) }
    await act(async () => node.querySelector<HTMLButtonElement>('button[aria-label="刷新 DeepSeek 的额度"]')!.click())
    expect(readQuotas.mock.calls.map(([input]) => input)).toEqual([{ force: true, mode: 'background', provider: 'deepseek' }, { mode: 'cached' }])
    expect(node.textContent).toContain('¥18.37'); expect(node.textContent).toContain('$6.03')
    expect(node.textContent).toContain(`上次更新 ${timestamp}`)
    expect(node.querySelector<HTMLButtonElement>('button[aria-label="刷新 DeepSeek 的额度"]')!.disabled).toBe(true)
    expect(node.querySelector<HTMLButtonElement>('button[aria-label="刷新 Google 的额度"]')!.disabled).toBe(false)
    quotas = { ...quotas, channels: quotas.channels.map(channel => ({ ...channel, refreshing: false, ...(channel.provider === 'deepseek' ? { status: 'stale' as const, reason: 'network' as const } : {}) })) }
    await act(async () => changed('deepseek'))
    expect(node.textContent).toContain(`上次更新 ${timestamp}`)
    expect(node.textContent).toContain('¥18.37')
    expect(node.querySelector<HTMLButtonElement>('button[aria-label="刷新 DeepSeek 的额度"]')!.disabled).toBe(false)
  })

  it('keeps both DeepSeek currencies visible when refresh returns the zero balance first', async () => {
    const balances = [{ id: 'CNY', currency: 'CNY', amount: '90.10' }, { id: 'USD', currency: 'USD', amount: '0.00' }]
    quotas.channels[0].reading = { windows: [], balances }
    await mount()
    const summary = () => node.querySelector<HTMLButtonElement>('button[aria-label="刷新 DeepSeek 的额度"]')!.parentElement!.textContent
    expect(summary()).toContain('¥90.10')
    expect(summary()).toContain('$0.00')
    quotas = { ...quotas, channels: quotas.channels.map(channel => channel.provider === 'deepseek' ? { ...channel, reading: { windows: [], balances: [...balances].reverse() } } : channel) }
    await act(async () => node.querySelector<HTMLButtonElement>('button[aria-label="刷新 DeepSeek 的额度"]')!.click())
    await act(async () => changed('deepseek'))
    expect(summary()).toContain('¥90.10')
    expect(summary()).toContain('$0.00')
    await act(async () => node.querySelector<HTMLButtonElement>('button[aria-label="刷新 DeepSeek 的额度"]')!.click())
    expect(summary()).toContain('¥90.10')
  })

  it('retains daily, weekly and cumulative modes with the same unit and partial-coverage notice', async () => {
    await mount()
    await act(async () => [...node.querySelectorAll('button')].find(button => button.textContent === '每周')!.click())
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-22 — 2026-10-23', undefined, '12,000 tokens · 部分请求用量未知')
    await act(async () => [...node.querySelectorAll('button')].find(button => button.textContent === '累计')!.click())
    expect(fixture.tip).toHaveBeenCalledWith('截至 2026-10-23 累计', undefined, '12,000 tokens · 部分请求用量未知')
  })

  it('shows one bottom-filled column per week and a monotone cumulative total', async () => {
    usage.days = Array.from({ length: 21 }, (_, index) => ({ backgroundRequests: 0, operations: 0, date: `2026-10-${String(index + 5).padStart(2, '0')}`, totalTokens: index === 0 ? 7 : index === 7 ? 14 : index === 20 ? null : 0, measuredRequests: index === 0 || index === 7 ? 1 : 0, unmeasuredRequests: index === 20 ? 1 : 0, active: index === 0 || index === 7 || index === 20 }))
    usage.totalTokens = 21
    await mount()
    const select = (label: string) => act(async () => [...node.querySelectorAll('button')].find(button => button.textContent === label)!.click())
    const heights = () => [...node.querySelectorAll('.hbs-overview-heat__column')].map(column => [...column.children].filter(cell => (cell as HTMLElement).style.background === 'var(--accent)').length)
    await select('每周')
    expect(node.querySelectorAll('button.hbs-overview-heat__column')).toHaveLength(3)
    expect(heights()).toEqual([4, 7, 0])
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-05 — 2026-10-11', undefined, '7 tokens')
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-19 — 2026-10-25', undefined, '有调用，Token 用量未完整上报')
    await select('累计')
    expect(heights()).toEqual([3, 7, 7])
    expect(fixture.tip).toHaveBeenCalledWith('截至 2026-10-25 累计', undefined, '21 tokens · 部分请求用量未知')
  })

  it('reuses daily cells during quota refreshes for both the default and selected periods', async () => {
    const dailyTips = () => fixture.tip.mock.calls.filter(([label]) => /^\d{4}-\d{2}-\d{2}$/u.test(label))
    await mount('F:/project')
    expect(dailyTips()).toHaveLength(usage.days.length)
    fixture.tip.mockClear()
    await act(async () => changed('deepseek'))
    expect(readQuotas).toHaveBeenCalledTimes(2)
    expect(dailyTips()).toHaveLength(0)
    await clickButton('日期范围')
    await clickButton('近 7 天')
    expect(dailyTips()).toHaveLength(7)
    fixture.tip.mockClear()
    await act(async () => changed('deepseek'))
    expect(readQuotas).toHaveBeenCalledTimes(3)
    expect(dailyTips()).toHaveLength(0)
  })

  it('aligns all 364 days to calendar weeks without treating padding as activity', async () => {
    usage.days = Array.from({ length: 364 }, (_, index) => {
      const date = new Date(2026, 9, 23 - 363 + index)
      return { backgroundRequests: 0, operations: 0, date: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`, totalTokens: 1, measuredRequests: 1, unmeasuredRequests: 0, active: true }
    })
    await mount()
    expect(node.querySelectorAll('.hbs-overview-heat__column')).toHaveLength(53)
    expect(node.querySelectorAll('button.hbs-overview-heat__cell')).toHaveLength(364)
    expect(node.querySelectorAll('.hbs-overview-heat__cell[aria-hidden="true"]')).toHaveLength(7)
    await act(async () => [...node.querySelectorAll('button')].find(button => button.textContent === '每周')!.click())
    expect(fixture.tip).toHaveBeenCalledWith('2025-10-25 — 2025-10-26', undefined, '2 tokens')
    expect(fixture.tip).toHaveBeenCalledWith('2026-10-19 — 2026-10-23', undefined, '5 tokens')
    await act(async () => [...node.querySelectorAll('button')].find(button => button.textContent === '累计')!.click())
    expect(fixture.tip).toHaveBeenCalledWith('截至 2026-10-23 累计', undefined, '364 tokens')
  })

  it('ranks common models and providers in the same period as the chart, without reading on hover', async () => {
    usage.groups.provider = [{ ...metrics, key: 'openai', totalTokens: 11999 }, { ...metrics, key: 'small', measuredRequests: 0, unmeasuredRequests: 0, totalTokens: 1 }]
    await mount()
    const insights = node.querySelector('[aria-label="活动洞察"]')!
    expect(insights.textContent).toContain('常用通道openai100%')
    expect(insights.textContent).toContain('常用模型model-one · openai100%')
    expect(insights.textContent).not.toContain('已启用的扩展')
    expect(insights.textContent).not.toContain('用量不完整的请求')
    await clickButton('分析')
    await clickButton('Token')
    const distribution = node.querySelector('[aria-label="按渠道分布"]')!
    expect(distribution.textContent).not.toContain('model-one')
    expect(distribution.textContent).toContain('11,999')
    expect(readUsage).toHaveBeenCalledOnce()
    await act(async () => distribution.querySelector<HTMLButtonElement>('button')!.click())
    expect(readUsage).toHaveBeenCalledOnce()
    await clickButton('查看明细')
    expect(readUsage.mock.lastCall?.[0]).toEqual({ workspacePath: null, provider: 'openai', since: 0, until: 2 })
  })

  it('shares a sparse range summary across views, preserving filters while requesting details separately', async () => {
    await mount()
    await clickButton('日期范围')
    await clickButton('近 7 天')
    const input = readUsage.mock.lastCall![0]!
    expect(input.summaryOnly).toBe(true)
    expect(node.querySelectorAll('button.hbs-overview-heat__cell')).toHaveLength(7)
    const last = new Date(input.until!)
    last.setDate(last.getDate() - 7)
    expect(last.getTime()).toBe(input.since)
    await choose('渠道', '=openai')
    const calls = readUsage.mock.calls.length
    await clickButton('分析')
    await clickButton('预测')
    await clickButton('活动')
    expect(readUsage.mock.calls).toHaveLength(calls)
    expect(readQuotas).toHaveBeenCalledOnce()
    await act(async () => node.querySelector<HTMLButtonElement>('button.hbs-overview-heat__cell')!.click())
    const query = readUsage.mock.lastCall![0]!
    expect(query).toMatchObject({ provider: 'openai', since: input.since, until: input.until })
    expect(query.date).toBeDefined()
    expect(query.summaryOnly).toBeUndefined()
  })

  it('keeps the analysis view and sort but clears pinned groups across date and channel changes', async () => {
    await mount()
    await clickButton('分析')
    await choose('分布维度', 'model')
    await clickButton('命中率')
    await clickButton('查看数据表')
    await act(async () => node.querySelector<HTMLButtonElement>('.hbs-analysis-row')!.click())
    expect(node.querySelector('[aria-label="取消固定"]')).not.toBeNull()
    await clickButton('日期范围')
    await clickButton('近 30 天')
    expect(node.querySelector('[aria-label="取消固定"]')).toBeNull()
    await choose('渠道', '=openai')
    await clickButton('活动')
    await clickButton('分析')
    expect(node.querySelector<HTMLSelectElement>('[aria-label="分布维度"]')?.value).toBe('model')
    expect(node.querySelector('[aria-sort=descending]')?.textContent).toBe('缓存命中率')
    expect(node.querySelector<HTMLSelectElement>('select[aria-label="渠道"]')?.value).toBe('=openai')
  })

  it('uses inclusive custom dates, rejects a backwards range and fills inactive dates across gaps', async () => {
    usage.days[0].date = '2026-10-20'
    await mount()
    await clickButton('日期范围')
    const fields = node.querySelectorAll<HTMLInputElement>('.hbs-usage-date-panel input')
    fields[0].value = '2026-10-23'
    fields[1].value = '2026-10-20'
    await clickButton('应用')
    expect(node.querySelector('[role=alert]')?.textContent).toContain('请选择有效的起止日期')
    expect(readUsage).toHaveBeenCalledOnce()
    fields[0].value = '2026-10-20'
    fields[1].value = '2026-10-23'
    await clickButton('应用')
    expect(readUsage.mock.lastCall![0]).toMatchObject({
      since: new Date(2026, 9, 20).getTime(), until: new Date(2026, 9, 24).getTime(), summaryOnly: true,
    })
    expect(node.querySelectorAll('button.hbs-overview-heat__cell')).toHaveLength(4)
    expect(node.textContent).toContain('1 天最长连续天数')
  })

  it('preserves near-full cache-hit precision without rounding <100% ratios up to 100%', async () => {
    usage.cachedInputTokens = 99600
    usage.cacheMeasuredInputTokens = 100000
    await mount()
    expect(node.textContent).toContain('99.6%')
    expect(node.textContent).not.toContain('缓存命中率100%')

    await act(async () => root.unmount()); root = createRoot(node)
    usage.cachedInputTokens = 999960
    usage.cacheMeasuredInputTokens = 1000000
    await mount()
    expect(node.textContent).toContain('99.996%')
    expect(node.textContent).not.toContain('缓存命中率100%')

    await act(async () => root.unmount()); root = createRoot(node)
    usage.cachedInputTokens = 100000
    usage.cacheMeasuredInputTokens = 100000
    await mount()
    expect(node.textContent).toContain('100%')
  })
})

describe('agent skills presentation and controls', () => {
  beforeEach(() => {
    fixture.skillCatalogLoad.mockReset()
    fixture.skillCatalogUpdate.mockReset()
  })

  it('keeps slot search and focus in the picker during composition and returns to the trigger on Escape', async () => {
    const host = document.body.appendChild(document.createElement('div'))
    const skillRoot = createRoot(host)
    const change = vi.fn()
    const slots = ['alpha', 'beta'].map((id) => ({ id, name: id, kind: 'ui' as const, ownerId: 'p', ownerName: '插件', dead: false }))
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    try {
      await act(async () => skillRoot.render(
        <SkillPresentationPopoverProvider>
          <SkillSlotPicker id="pick" slots={slots} value={['alpha']} onChange={change} />
        </SkillPresentationPopoverProvider>,
      ))
      const trigger = host.querySelector('button')!
      await act(async () => { trigger.focus(); trigger.click() })
      const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
      expect(document.activeElement).toBe(input)
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'BET')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }))
      })
      const options = document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')
      expect(options).toHaveLength(1)
      await act(async () => options[0].click())
      expect(change).toHaveBeenCalledExactlyOnceWith(['alpha', 'beta'])
      await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      expect(document.activeElement).toBe(trigger)
      await act(async () => trigger.click())
      expect(document.querySelector<HTMLInputElement>('[role="dialog"] input')?.value).toBe('BET')
    } finally {
      await act(async () => skillRoot.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })

  it('populates only the open skill picker and retains ordering, duplicate mounts and mutation targets', async () => {
    const effective = ['First', 'Second'].map((name, i) => ({
      scope: 'profile',
      kind: 'skill',
      manifestPath: name,
      asset: { id: name, name, kind: 'skill', enabled: true, slots: i ? [] : ['one', 'one', 'removed'], entry: 'SKILL.md' },
    })) as AssetInventoryEntry<SkillAsset>[]
    const slots = ['one', 'two'].map((id) => ({ id, name: id, kind: 'ui' as const, ownerId: 'p', ownerName: 'Package', dead: false }))
    expect(summarizeSkillMounts(effective, slots)).toEqual({ slots: [{ slot: slots[0], count: 1 }], unmounted: 1, unavailable: 1 })
    fixture.skillCatalogLoad.mockReturnValue({
      effective,
      presentation: { slots, state: { tags: [{ id: 'tag', name: 'Tag' }], groupOverrides: {} } },
      update: fixture.skillCatalogUpdate,
    })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const skillRoot = createRoot(document.createElement('div'))
    let blocks: ReturnType<typeof normBlocks> = []
    const click = (fn?: (event: React.SyntheticEvent<HTMLElement>) => unknown) => (
      act(async () => { fn?.({} as React.SyntheticEvent<HTMLElement>) })
    )
    const rows = () => blocks.flatMap((block) => block.skills ?? []).filter((row) => !row.isHead)
    function Model({ enabled }: { enabled: boolean }) {
      blocks = normBlocks(usePrototypeAgentSkills(null, enabled).blocks)
      return <>{rows().map(row => <div key={String(row.name)}>{row.shortcutPicker}</div>)}</>
    }
    try {
      await act(async () => skillRoot.render(<Model enabled />))
      expect(rows().map((row) => row.name)).toEqual(['First', 'Second'])
      expect(rows().every(row => row.shortcutPicker && !row.catOptions?.length)).toBe(true)
      const shortcut = rows()[0]!.shortcutPicker as React.ReactElement<import('./components/CapabilityPickers').ShortcutProps>
      expect(shortcut.props.slots.map(s => s.name)).toEqual(['one', 'two'])
      expect(shortcut.props.selected).toEqual(['one', 'removed'])
      await act(async () => shortcut.props.change([...shortcut.props.selected, 'two']))
      expect(fixture.skillCatalogUpdate).toHaveBeenCalledWith({ action: 'set-skill', skillId: 'First', slots: ['one', 'removed', 'two'] })
      await click(rows()[1]!.catClick)
      expect(rows()[1]!.catOptions?.[0]?.name).toBe('Tag')
      expect(rows()[0]!.shortcutPicker).toBeTruthy()
      await act(async () => skillRoot.render(<Model enabled={false} />))
      expect(blocks).toEqual([])
    } finally {
      act(() => skillRoot.unmount())
      vi.unstubAllGlobals()
    }
  })

  it('keeps legacy explicit-only timing out of initial description tokens and routes changes to the per-surface editor', async () => {
    const effective: AssetInventoryEntry<SkillAsset>[] = [
      {
        scope: 'profile',
        kind: 'skill',
        manifestPath: 'global-skill',
        asset: {
          id: 'global-skill', name: 'Global Skill', kind: 'skill', schemaVersion: 1, version: '1.0.0',
          source: 'local', scope: 'global', enabled: true, exposureMode: 'global',
          description: 'Short global desc', slots: [], entry: 'SKILL.md',
        },
      },
      {
        scope: 'profile',
        kind: 'skill',
        manifestPath: 'explicit-skill',
        asset: {
          id: 'explicit-skill', name: 'Explicit Skill', kind: 'skill', schemaVersion: 1, version: '1.0.0',
          source: 'local', scope: 'global', enabled: true, exposureMode: 'explicit-only',
          description: 'Very long domain description '.repeat(40), slots: [], entry: 'SKILL.md',
        },
      },
    ]
    fixture.skillCatalogLoad.mockReturnValue({
      effective,
      presentation: { slots: [], state: { tags: [], groupOverrides: {} } },
      update: fixture.skillCatalogUpdate,
    })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const skillRoot = createRoot(document.createElement('div'))
    let blocks: ReturnType<typeof normBlocks> = []
    const click = (fn?: (event: React.SyntheticEvent<HTMLElement>) => unknown) => (
      act(async () => { fn?.({} as React.SyntheticEvent<HTMLElement>) })
    )
    const rows = () => blocks.flatMap((block) => block.skills ?? []).filter((row) => !row.isHead)
    let model!: ReturnType<typeof usePrototypeAgentSkills>
    function Model() {
      model = usePrototypeAgentSkills(null, true)
      blocks = normBlocks(model.blocks)
      return null
    }
    try {
      await act(async () => skillRoot.render(<Model />))
      const [globalRow, explicitRow] = rows()
      expect(explicitRow?.tokTitle).toContain('仅手动选用')
      expect(globalRow?.tokTitle).toContain('会话开始时提供简介')
      expect(blocks[0]?.readout).toContain('已启用 2 条')
      expect(blocks[0]?.readout).not.toMatch(/描述约 [1-9]\d{2,} tokens/u)

      fixture.skillCatalogUpdate.mockClear()
      await click(explicitRow?.acts?.find((actItem) => actItem.label === '适用工作面')?.click)
      expect(model.values.edCrumb).toContain('Explicit Skill')
      expect(model.values.edShowMeta).toBe(true)
      expect(model.values.edMetas?.map(field => field.label)).not.toContain('默认发现')
      expect(fixture.skillCatalogUpdate).not.toHaveBeenCalled()
    } finally {
      act(() => skillRoot.unmount())
      vi.unstubAllGlobals()
    }
  })

  it('ignores legacy localStorage method assets and persists edits through Main without writing back to the legacy key', async () => {
    const LEGACY_KEY = 'hongbaoshu.method-assets.v1'
    const legacyPayload = JSON.stringify([
      { id: 'legacy-only', name: 'Legacy Local Skill', description: 'From localStorage', enabled: true },
    ])
    window.localStorage.setItem(LEGACY_KEY, legacyPayload)
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    let mainEffective: AssetInventoryEntry<SkillAsset>[] = [{
      scope: 'profile',
      kind: 'skill',
      manifestPath: 'skills/main-skill/asset.json',
      asset: {
        id: 'main-skill', name: 'Main Skill', kind: 'skill', schemaVersion: 1, version: '1.0.0',
        source: 'local', scope: 'global', enabled: true, description: 'Owned by Main',
        slots: [], entry: 'SKILL.md', metadata: { body: '# Main body' },
      },
    }]
    const writeAssetManifest = vi.fn(async ({ asset }: { asset: SkillAsset }) => {
      mainEffective = [{ ...mainEffective[0]!, asset: { ...mainEffective[0]!.asset, ...asset } }]
      return { ok: true }
    })
    const refresh = vi.fn(async () => undefined)
    fixture.skillCatalogLoad.mockImplementation(() => ({
      effective: mainEffective,
      presentation: { slots: [], state: { tags: [], groupOverrides: {} } },
      update: fixture.skillCatalogUpdate,
      refresh,
    }))
    vi.stubGlobal('workbench', { writeAssetManifest })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

    const skillRoot = createRoot(document.createElement('div'))
    let model!: ReturnType<typeof usePrototypeAgentSkills>
    let blocks: ReturnType<typeof normBlocks> = []
    const click = (fn?: (event: React.SyntheticEvent<HTMLElement>) => unknown) => (
      act(async () => { fn?.({} as React.SyntheticEvent<HTMLElement>) })
    )
    const rows = () => blocks.flatMap((block) => block.skills ?? []).filter((row) => !row.isHead)
    function Host() {
      model = usePrototypeAgentSkills(null, true)
      blocks = normBlocks(model.blocks)
      return null
    }
    try {
      await act(async () => skillRoot.render(<Host />))
      expect(rows().map((row) => row.name)).toEqual(['Main Skill'])

      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', {
          key: LEGACY_KEY,
          oldValue: legacyPayload,
          newValue: JSON.stringify([{ id: 'legacy-sync', name: 'Synced Legacy Skill', enabled: true }]),
        }))
      })
      expect(rows().map((row) => row.name)).toEqual(['Main Skill'])
      expect(refresh).not.toHaveBeenCalled()

      await click(rows()[0]?.acts?.find((actItem) => actItem.label === '编辑')?.click)
      const nameField = model.values.edMetas?.find((field) => field.label === '名称')
      const nameInput = document.createElement('input')
      nameInput.value = 'Main Skill Updated'
      await act(async () => {
        nameField!.change!({ currentTarget: nameInput, target: nameInput } as unknown as React.ChangeEvent<HTMLInputElement>)
      })
      await click(model.values.edHeadActs?.find((actItem) => actItem.label === '保存')?.click)
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce())

      expect(writeAssetManifest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        scope: 'profile',
        workspacePath: null,
        asset: expect.objectContaining({ id: 'main-skill', name: 'Main Skill Updated' }),
      }))

      await act(async () => skillRoot.render(<Host />))
      expect(rows().map((row) => row.name)).toEqual(['Main Skill Updated'])

      await click(rows()[0]?.toggle)
      expect(fixture.skillCatalogUpdate).toHaveBeenCalledWith({ action: 'set-enabled', skillId: 'main-skill', enabled: false })
      expect(setItemSpy).not.toHaveBeenCalledWith(LEGACY_KEY, expect.anything())
      expect(window.localStorage.getItem(LEGACY_KEY)).toBe(legacyPayload)
    } finally {
      await act(async () => skillRoot.unmount())
      window.localStorage.clear()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })
})
