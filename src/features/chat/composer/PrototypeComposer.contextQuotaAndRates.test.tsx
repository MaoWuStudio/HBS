// SPDX-License-Identifier: MPL-2.0
import {
  deferred,
  identityQuota,
  quotaSnapshot,
  requestUsage,
  routedMessage,
  useComposerHarness,
} from './test-support/composer-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import { normalizeProviderMessageMetadata, type ProviderUsageMetadata } from '@shared/providers/messageMetadata'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { createDefaultRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { parseAuxiliarySettings, type AuxiliarySettings } from '@shared/providers/auxiliaryRouting'
import type { ConfigurableReasoningTier } from '@shared/runtime/reasoningRuntime'
import { createTranslator } from '@shared/i18n/core'
import { translateSourceText } from '@shared/i18n/sourceText'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import * as budget from '../context/chatInputContextBudget'
import { useWorkbenchStore } from '@/store'
import { mergeMessageMeta } from '@/hooks/streamParser'

describe('PrototypeComposer — context usage, cache rates, quotas, and rate limits', () => {
  const h = useComposerHarness()

  describe('context ring, occupancy meter, cache breakdown, and history accounting', () => {
    it.each(['zh-CN', 'en-US'] as const)('shows session cumulative average cache hit rate and latest request breakdown (%s)', async (language) => {
      h.locale.value = language
      h.locale.translateKeys = true
      h.setContextUsage(21_400)
      const reply = useWorkbenchStore.getState().messages[0]
      useWorkbenchStore.setState({
        messages: [
          {
            ...reply,
            meta: {
              ...reply.meta,
              providerDispatchRecord: { source: 'openai_responses', stage: 'request', estimatedPromptTokens: 21_058 },
              providerUsage: {
                ...requestUsage,
                scope: 'turn',
                requestSequence: 2,
                requests: [
                  { requestSequence: 2, inputTokens: 20_000, cacheReadInputTokens: 18_480 },
                  { requestSequence: 1, inputTokens: 100_000, cacheReadInputTokens: 0 },
                ],
              },
            },
          },
          { id: 'next-prompt', role: 'user', content: 'Next question', timestamp: 2 },
        ],
      })
      await h.render()
      await h.click(h.container.querySelector('[data-composer-chip="ctx"]')!.getAttribute('aria-label')!)
      const panel = h.quotaPopup()
      const chinese = language === 'zh-CN'
      const label = chinese ? '用量明细' : 'Usage details'
      const summary = panel.querySelector('.ctx-meter-meta')!
      expect(summary.firstElementChild?.textContent).toContain(label)
      expect(summary.lastElementChild?.textContent).toBe(chinese ? '缓存命中率 15.4%' : 'Cache hit rate 15.4%')
      expect(panel.querySelector('.ctx-tick')).toBeNull()
      expect(panel.textContent).not.toContain(chinese ? '自动压缩阈值' : 'Auto-compact at')
      await h.click(label, panel)
      const detail = panel.querySelector('.ctx-cache-detail')!
      expect(Array.from(detail.querySelectorAll('h4'), (el) => el.textContent)).toEqual(
        chinese ? ['本会话累计', '最近一次模型请求'] : ['Session total', 'Last model request'],
      )
      expect(Array.from(detail.querySelectorAll('dt'), (el) => el.textContent)).toEqual(
        chinese
          ? ['缓存读取', '输入总量', '缓存命中率', '缓存读取', '输入总量']
          : ['Cache read', 'Total input', 'Cache hit rate', 'Cache read', 'Total input'],
      )
      expect(Array.from(detail.querySelectorAll('dd'), (el) => el.textContent)).toEqual([
        '18,480 tokens', '120,000 tokens', '92.4%', '18,480 tokens', '20,000 tokens',
      ])
    })

    it('keeps missing request cache measurements distinct from zero and preserves cumulative totals across turns', async () => {
      h.setContextUsage(21_400)
      const reply = useWorkbenchStore.getState().messages[0]
      await h.render()
      await h.click(h.container.querySelector('[data-composer-chip="ctx"]')!.getAttribute('aria-label')!)
      const rate = () => h.quotaPopup().querySelector('.ctx-cache-rate b')?.textContent
      async function report(usage: Partial<ProviderUsageMetadata>) {
        await act(async () => useWorkbenchStore.setState({ messages: [{ ...reply, meta: { ...reply.meta, providerUsage: { ...requestUsage, ...usage } } }] }))
      }
      expect(rate()).toBe('—')
      await report({ inputTokens: 20_000, cacheReadInputTokens: 0 })
      expect(rate()).toBe('0%')
      await report({ scope: 'operation', cumulative: { inputTokens: 100_000, cacheReadInputTokens: 90_000 } })
      expect(rate()).toBe('—')
      await report({ scope: 'operation', last: { inputTokens: 20_000, cacheReadInputTokens: 20_000 } })
      expect(rate()).toBe('100%')
      await report({
        scope: 'turn',
        requestSequence: 2,
        requests: [
          { requestSequence: 1, inputTokens: 1_000, cacheReadInputTokens: 900 },
          { requestSequence: 2, inputTokens: 20_000 },
        ],
      })
      expect(rate()).toBe('90%')
      await h.click('用量明细', h.quotaPopup())
      expect(Array.from(h.quotaPopup().querySelectorAll('.ctx-cache-detail dd'), (el) => el.textContent)).toEqual([
        '900 tokens', '1,000 tokens', '—', '未提供', '20,000 tokens',
      ])
      await report({ inputTokens: 0, cacheReadInputTokens: 0 })
      expect(rate()).toBe('—')
      await report({ inputTokens: 10, cacheReadInputTokens: 11 })
      expect(rate()).toBe('—')
      await report({ inputTokens: 1_000, cacheReadInputTokens: 300, cacheMeasuredInputTokens: 600 })
      expect(rate()).toBe('50%')
      expect(Array.from(h.quotaPopup().querySelectorAll('.ctx-cache-detail dd'), (el) => el.textContent)).toEqual([
        '300 tokens', '600 tokens', '50%', '300 tokens', '600 / 1,000 tokens',
      ])
      await report({ inputTokens: 1_000, cacheReadInputTokens: 924 })
      expect(rate()).toBe('92.4%')
      await act(async () => useWorkbenchStore.setState((state) => ({
        messages: [...state.messages, { id: 'new-reply', role: 'assistant', content: '', timestamp: 3 }],
      })))
      expect(rate()).toBe('92.4%')
      expect(Array.from(h.quotaPopup().querySelectorAll('.ctx-cache-detail h4'), (el) => el.textContent)).toEqual(['本会话累计'])
    })

    it('accumulates across multiple turns and merges persisted prefix stats when older history is unloaded', async () => {
      h.setContextUsage(21_400)
      const reply = useWorkbenchStore.getState().messages[0]
      const readSessionCacheUsage = vi.fn().mockResolvedValue({
        sessionId: h.sessionId,
        historyRevision: 5,
        cachedInputTokens: 80_000,
        cacheMeasuredInputTokens: 100_000,
        hasAssistantMessage: true,
        latest: { inputTokens: 50_000, cacheReadInputTokens: 45_000 },
      })
      Object.assign(window.workbench, { readSessionCacheUsage })
      useWorkbenchStore.setState({
        messages: [
          { id: 'tail-u1', role: 'user', content: 'Turn 2', timestamp: 2 },
          { ...reply, id: 'tail-a1', meta: { ...reply.meta, providerUsage: { ...requestUsage, inputTokens: 20_000, cacheReadInputTokens: 10_000 } } },
          { id: 'tail-u2', role: 'user', content: 'Turn 3', timestamp: 3 },
          { ...reply, id: 'tail-a2', meta: { ...reply.meta, providerUsage: { ...requestUsage, inputTokens: 80_000, cacheReadInputTokens: 60_000 } } },
        ],
        messageHistoryBySession: { [h.sessionId]: { hasMore: true, loading: false, historyRevision: 5 } },
      })
      await h.render()
      await h.click(h.container.querySelector('[data-composer-chip="ctx"]')!.getAttribute('aria-label')!)
      await vi.waitFor(() => expect(h.quotaPopup().querySelector('.ctx-cache-rate b')?.textContent).toBe('75%'))
      expect(readSessionCacheUsage).toHaveBeenCalledExactlyOnceWith({ sessionId: h.sessionId, beforeMessageId: 'tail-u1' })
      await h.click('用量明细', h.quotaPopup())
      expect(Array.from(h.quotaPopup().querySelectorAll('.ctx-cache-detail dd'), (el) => el.textContent)).toEqual([
        '150,000 tokens', '200,000 tokens', '75%', '60,000 tokens', '80,000 tokens',
      ])
    })

    it.each([
      [0, '0%'], [231_100, '49%'], [237_500, '50%'], [475_000, '100%'], [570_000, '120%'],
    ])('uses the same observed total for the context ring and occupancy meter at %s tokens', async (used, label) => {
      h.setContextUsage(used)
      await h.render()
      const trigger = h.container.querySelector<HTMLButtonElement>('[aria-label^="上下文占用："]')!
      const arcs = Array.from(trigger.querySelectorAll<SVGCircleElement>('circle[stroke-dasharray]'))
      const expectedPercent = Math.min(100, used / 475_000 * 100)
      const ringTotalPercent = arcs.reduce((sum, arc) => sum + Number(arc.getAttribute('stroke-dasharray')!.split(' ')[0]) / Number(arc.getAttribute('pathLength')) * 100, 0)
      expect(ringTotalPercent).toBeCloseTo(expectedPercent, 6)
      await h.click(trigger.getAttribute('aria-label')!)
      const meter = h.quotaPopup().querySelector<HTMLElement>('[role="meter"]')!
      expect(Number(meter.getAttribute('aria-valuenow'))).toBeCloseTo(expectedPercent, 6)
      expect(parseFloat((meter.firstElementChild as HTMLElement).style.width)).toBeCloseTo(expectedPercent, 6)
      expect(meter.getAttribute('aria-valuetext')).toContain(`(${label})`)
      if (used > 0) {
        const meterSegments = Array.from(meter.querySelectorAll<HTMLElement>('.ctx-segments > i'))
        expect(arcs.map((arc) => arc.getAttribute('stroke'))).toEqual(meterSegments.map((seg) => seg.style.background))
        let expectedOffset = 0
        arcs.forEach((arc, index) => {
          const pathLength = Number(arc.getAttribute('pathLength'))
          const length = Number(arc.getAttribute('stroke-dasharray')!.split(' ')[0])
          expect(Number(arc.getAttribute('stroke-dashoffset') ?? '0')).toBeCloseTo(-expectedOffset, 6)
          expect(length / pathLength * 100).toBeCloseTo(expectedPercent * parseFloat(meterSegments[index].style.width) / 100, 6)
          expectedOffset += length
        })
      }
    })

    it('renders composer-bar telemetry next to the existing controls and reacts to the current session estimate', async () => {
      h.setContextUsage(237_500)
      const { plugin, publish } = await h.renderPluginCommands([])
      const withWidgets: InstalledExtension = {
        ...plugin,
        contributes: {
          ...plugin.contributes,
          widgets: [
            { id: 'tokens', label: 'Tokens', placement: 'composer-bar', variant: 'ring', hostBinding: 'session.context-usage' },
            { id: 'rail', label: 'Rail only', placement: 'activity-bar', value: 'Private rail label' },
          ],
        },
      }
      await act(async () => publish({ extensions: [withWidgets] }))
      const slot = h.container.querySelector('.hbs-composer-widget-controls')!
      expect(slot.nextElementSibling?.classList.contains('hbs-composer-extra-controls')).toBe(true)
      const value = () => slot.querySelector('[data-extension-widget-value]')?.textContent
      expect(value()).toBe('50%')
      expect(slot.textContent).not.toContain('Rail only')
      expect(slot.querySelector('iframe')).toBeNull()
      await act(async () => h.setContextUsage(95_000))
      expect(value()).toBe('20%')
      await act(async () => publish({ extensions: [{ ...withWidgets, enabled: false }] }))
      expect(slot.childElementCount).toBe(0)
      expect(h.container.querySelector('[data-composer-chip="ctx"]')).not.toBeNull()
    })

    it.each(['zh-CN', 'en-US'] as const)('updates the meter and category counts in place when a receipt replaces the estimate (%s)', async (language) => {
      h.locale.value = language
      h.locale.translateKeys = true
      h.setContextUsage(100, 'Locally estimated history. '.repeat(1_000))
      const withReceipt = useWorkbenchStore.getState().messages
      useWorkbenchStore.setState({
        messages: withReceipt.map((message) => (message.role !== 'assistant' ? message : { ...message, meta: { ...message.meta, contextAccounting: undefined } })),
      })
      await h.render()
      const trigger = h.container.querySelector<HTMLButtonElement>('[data-composer-chip="ctx"]')!
      await h.click(trigger.getAttribute('aria-label')!)
      const popup = h.quotaPopup()
      const meter = popup.querySelector<HTMLElement>('[role="meter"]')!
      expect(Number(meter.getAttribute('aria-valuenow'))).toBeCloseTo(6000 / 475_000 * 100, 6)
      await act(async () => popup.querySelector<HTMLButtonElement>('button')!.click())
      const rowTotal = () => Array.from(popup.querySelectorAll('.ctx-table tbody tr'), (row) =>
        Number(row.querySelector('td')!.textContent!.replaceAll(',', ''))).reduce((sum, count) => sum + count, 0)
      expect(rowTotal()).toBe(6000)
      await act(async () => useWorkbenchStore.setState({ messages: withReceipt }))
      expect(Number(meter.getAttribute('aria-valuenow'))).toBeCloseTo(100 / 475_000 * 100, 6)
      expect(rowTotal()).toBe(100)
      expect(popup.querySelector('.ctx-estimate-note, .ctx-hatch')).toBeNull()
      expect(Array.from(popup.querySelectorAll<HTMLElement>('.ctx-segments > i'))
        .reduce((sum, segment) => sum + parseFloat(segment.style.width), 0)).toBeCloseTo(100)
    })

    it('keeps the latest measured context during tool requests, including smaller and zero receipts', async () => {
      h.setContextUsage(0)
      const message = useWorkbenchStore.getState().messages[0]
      const { contextAccounting } = normalizeProviderMessageMetadata(message.meta)!
      const identity = { ...contextAccounting, assistantDeltaCoverage: 'unbounded_tool_loop' }
      const request = { ...identity, stage: 'request', anchorTokens: undefined, estimatedPromptTokens: 8_000 }
      const receipt = (anchorTokens: number) => ({ ...identity, stage: 'usage', tokenCountSource: 'provider_usage', anchorTokens })
      const update = (accounting: unknown) => act(async () => {
        useWorkbenchStore.setState(({ messages }) => ({
          messages: [{ ...message, isComplete: false, meta: mergeMessageMeta(messages[0].meta, { contextAccounting: accounting }) }],
        }))
      })
      useWorkbenchStore.setState({ messages: [{ ...message, isComplete: false, meta: { ...message.meta, contextAccounting: request } }] })
      await h.render()
      const trigger = h.container.querySelector<HTMLButtonElement>('[data-composer-chip="ctx"]')!
      await h.click(trigger.getAttribute('aria-label')!)
      const meter = h.quotaPopup().querySelector<HTMLElement>('[role="meter"]')!
      const tokens = () => Number(meter.getAttribute('aria-valuenow')) * 475_000 / 100
      expect(tokens()).toBeCloseTo(8_000)
      for (const used of [7_800, 6_300, 0]) {
        await update(receipt(used))
        expect(tokens()).toBeCloseTo(used)
        await update(request)
        expect(tokens()).toBeCloseTo(used)
      }
      await update({ ...request, compacted: true })
      expect(tokens()).toBeCloseTo(8_000)
    })

    it('does not present an unknown context capacity as measured zero usage', async () => {
      h.setContextUsage(231_100, 'Completed response', false)
      await h.render()
      const trigger = h.container.querySelector<HTMLButtonElement>('[data-composer-chip="ctx"]')!
      expect(trigger.getAttribute('aria-label')).toContain('231.1k / 未知')
      await h.click(trigger.getAttribute('aria-label')!)
      expect(h.quotaPopup().textContent).toContain('231.1k / 未知')
      expect(h.quotaPopup().querySelector('[role="meter"]')).toBeNull()
    })

    it.each(['main', 'side'] as const)('ends the %s context ring with compaction and the ledger', async draftScope => {
      const id = draftScope === 'side' ? 'side-session' : h.sessionId
      Object.assign(window.workbench, {
        getRuntimeContextLedger: async () => ({ contextPolicy: createDefaultRuntimeContextPolicy() }),
        getSessionMetadata: async () => ({}),
      })
      await h.render({ draftScope, sessionId: id })
      const ring = h.container.querySelector<HTMLButtonElement>('[aria-label^="上下文占用："]')!
      await act(async () => ring.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const panel = h.quotaPopup()
      expect(panel.lastElementChild?.tagName).toBe('FOOTER')
      expect(panel.lastElementChild?.textContent).toContain('压缩模型')
      expect(panel.lastElementChild?.textContent).toContain('上下文账本')
      expect(panel.textContent).not.toMatch(/缓存维护|预测依据与复核/u)
      for (const label of ['用量明细', '账户额度']) {
        await h.click(label, panel)
        expect(panel.querySelector(`[aria-label="${label}"]`)?.getAttribute('aria-expanded')).toBe('true')
      }
      expect(h.mocks.send).not.toHaveBeenCalled()
    })

    it('reuses history accounting on streaming text chunks and refreshes it on anchor changes and settlement', async () => {
      const original = budget.createChatInputContextBudgetPreparer
      const prepare = vi.fn(original())
      vi.spyOn(budget, 'createChatInputContextBudgetPreparer').mockReturnValue(prepare)
      const prefix = { id: 'u', role: 'user' as const, content: 'question', isComplete: true, timestamp: 1 }
      const tail = { id: 'a', role: 'assistant' as const, content: 'a', isComplete: false, timestamp: 2 }
      useWorkbenchStore.setState({ messages: [prefix, tail] })
      await h.render()
      expect(prepare).toHaveBeenCalled()
      prepare.mockClear()
      h.composerRenders.mockClear()
      for (const content of ['ab', 'abc']) {
        await act(async () => useWorkbenchStore.setState({ messages: [prefix, { ...tail, content, segments: [{ type: 'tool', toolCallId: 'already-settled' }, { type: 'text', content }] }] }))
      }
      await act(async () => useWorkbenchStore.setState({
        messages: [prefix, {
          ...tail,
          thinking: 'review',
          toolCalls: [{ id: 'tool', name: 'read', arguments: {}, status: 'running' }],
          meta: { providerRecovery: { status: 'retrying', attempt: 2 } },
        }],
      }))
      expect(h.composerRenders).not.toHaveBeenCalled()
      expect(prepare).not.toHaveBeenCalled()
      await act(async () => useWorkbenchStore.setState({ messages: [prefix, { ...tail, meta: { contextAccounting: { stage: 'usage' } } }] }))
      expect(prepare).toHaveBeenCalledTimes(1)
      await act(async () => useWorkbenchStore.setState({ messages: [prefix, { ...tail, content: 'completed text', isComplete: true }] }))
      expect(prepare.mock.lastCall?.[0].messages.at(-1)?.content).toBe('completed text')
    })
  })

  describe('API rate limits and provider dashboard observations', () => {
    it('opens measured rate limits separately from account and local usage, with independent image readings', async () => {
      const readSessionRateLimits = vi.fn().mockResolvedValue({
        chat: {
          source: 'http', provider: 'channel-a', model: 'model-a', observedAt: 1,
          buckets: [{ metric: 'TPM', limit: 200_000, remaining: 148_000 }, { metric: 'RPM', remaining: 0, limit: 1000 }],
        },
        image: { source: 'http', provider: 'image-channel', model: 'image-model', observedAt: 2, buckets: [{ metric: 'IPM', limit: 12 }] },
      })
      Object.assign(window.workbench, { readSessionRateLimits })
      h.setContextUsage(62_700)
      await h.render()
      expect(readSessionRateLimits).not.toHaveBeenCalled()
      await act(async () => h.container.querySelector<HTMLButtonElement>('[data-composer-chip="ctx"]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const panel = h.quotaPopup()
      expect(readSessionRateLimits).toHaveBeenCalledWith(h.sessionId)
      expect(panel.textContent).toContain('每分钟 Token 已用 26%')
      expect(panel.querySelector('[aria-label="账户额度"]')?.getAttribute('aria-expanded')).toBe('false')
      await h.click('了解 API 速率限制', panel)
      expect(panel.querySelector('[role="tooltip"]')?.textContent).toContain('RPM')
      expect(panel.querySelector('[aria-label="API 速率限制"]')?.getAttribute('aria-expanded')).toBe('false')
      await h.click('API 速率限制', panel)
      const tables = panel.querySelectorAll('table')
      expect(tables).toHaveLength(2)
      for (const metric of ['TPM', 'RPM', 'IPM', 'RPD', 'TPD']) expect(tables[0].textContent).toContain(metric)
      expect(tables[0].textContent).toContain('1,000 / 1,000')
      expect(tables[1].textContent).toContain('— / 12')
      expect(panel.textContent).toContain('image-model')
      await h.click('用量明细', panel)
      expect(panel.querySelector('.ctx-hatch')).toBeNull()
      expect(panel.querySelector('[aria-label="本地估算差额说明"]')).toBeNull()
      expect(panel.textContent).toContain('占整个窗口')
    })

    it('shows a completed WebSocket response without rate readings separately from a session awaiting observations', async () => {
      const readSessionRateLimits = vi.fn().mockResolvedValue({})
      let notify: ((id: string) => void) | undefined
      Object.assign(window.workbench, {
        readSessionRateLimits,
        onSessionRateLimitsChanged: (listener: (id: string) => void) => { notify = listener; return () => { notify = undefined } },
      })
      await h.render()
      await act(async () => h.container.querySelector<HTMLButtonElement>('[data-composer-chip="ctx"]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const panel = h.quotaPopup()
      expect(panel.textContent).toContain('未提供读数')
      readSessionRateLimits.mockResolvedValue({ chat: { source: 'websocket', provider: 'channel-a', model: 'model-a', observedAt: 1234, buckets: [] } })
      await act(async () => { notify?.(h.sessionId) })
      expect(panel.textContent).toContain('本次响应无读数')
      await h.click('API 速率限制', panel)
      expect(panel.textContent).toContain('WebSocket 响应')
      expect(panel.querySelector('tbody tr td')?.textContent).toBe('未提供')
    })

    it.each(['google', 'google-vertex'] as const)('keeps project observations and local throughput distinct for %s', async (provider) => {
      const model = 'gemini-3.8-flash'
      const endpointFingerprint = fingerprintProviderEndpoint(
        provider === 'google'
          ? 'https://generativelanguage.googleapis.com/v1beta'
          : 'https://aiplatform.googleapis.com/v1/projects/fixture/locations/global/endpoints/openapi',
      )
      useWorkbenchStore.setState((state) => ({ availableModels: state.availableModels.map((m) => ({ ...m, modelId: model, providerId: provider, endpointFingerprint })) }))
      const route = { provider, model, endpointFingerprint, credentialId: 'chat' }
      const read = vi.fn().mockResolvedValue({
        local: { ...route, requests: 2, inputTokens: 10, incomplete: false },
        dashboard: provider === 'google'
          ? { ...route, status: 'ready', tpm: { display: '10 / 3M' }, rpm: { display: '2 / 2K' }, rpd: { display: '3 / 100K' }, checkedAt: 1000 }
          : { ...route, status: 'authorization_required' },
      })
      Object.assign(window.workbench, { readSessionRateLimits: read })
      await h.render()
      await act(async () => h.container.querySelector<HTMLButtonElement>('[data-composer-chip="ctx"]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const panel = h.quotaPopup()
      await h.click('API 速率限制', panel)
      expect(read).toHaveBeenCalledWith(h.sessionId, model)
      expect(panel.textContent).toContain('10 输入 Token · 2 次请求')
      if (provider === 'google') {
        expect(panel.textContent).toContain('近 28 天峰值')
        expect(panel.textContent).toContain('10 / 3M')
        expect(panel.textContent).toContain('3 / 100K')
        expect(panel.textContent).toContain('网页读取于')
        expect(panel.textContent).not.toContain('官方观测时间')
      } else {
        expect(panel.textContent).toContain('当前凭据无权读取 Cloud Monitoring 项目用量')
      }
    })

    it('displays dashboard usage and the official time of each metric independently of an empty WebSocket response', async () => {
      const endpointFingerprint = fingerprintProviderEndpoint('https://api.openai.com/v1')
      useWorkbenchStore.setState((state) => ({ availableModels: state.availableModels.map((m) => ({ ...m, providerId: 'openai', modelId: 'gpt-6-luna', endpointFingerprint })) }))
      const route = { provider: 'openai', model: 'gpt-6-luna', endpointFingerprint, credentialId: 'chat' }
      const read = vi.fn().mockResolvedValue({
        chat: { ...route, source: 'websocket', observedAt: 999999, buckets: [] },
        dashboard: { ...route, status: 'ready', tpm: { usage: 153, limit: 10000000, observedAt: 100000 }, rpm: { usage: 1, limit: 10000, observedAt: 102000 } },
      })
      Object.assign(window.workbench, { readSessionRateLimits: read })
      await h.render()
      await act(async () => h.container.querySelector<HTMLButtonElement>('[data-composer-chip="ctx"]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const panel = h.quotaPopup()
      await h.click('API 速率限制', panel)
      expect(read).toHaveBeenCalledWith(h.sessionId, 'gpt-6-luna')
      const rows = panel.querySelectorAll('table[aria-label="OpenAI 速率观测"] tbody tr')
      expect(rows[0]?.textContent).toContain('153 / 10,000,000')
      expect(rows[1]?.textContent).toContain('1 / 10,000')
      expect([...rows].map((row) => row.querySelector('time')?.dateTime)).toEqual([new Date(100000).toISOString(), new Date(102000).toISOString()])
      expect(panel.textContent).toContain('用量 / 上限')
      expect(panel.textContent).not.toContain('本次响应无读数')
    })

    it.each(['http', 'websocket'] as const)('fills missing OpenAI minute rates from the current %s response with per-metric provenance', async (source) => {
      const endpointFingerprint = fingerprintProviderEndpoint('https://api.openai.com/v1')
      const route = { provider: 'openai', model: 'gpt-6-luna', endpointFingerprint, credentialId: 'current-key' }
      useWorkbenchStore.setState((state) => ({
        availableModels: state.availableModels.map((m) => ({ ...m, providerId: route.provider, modelId: route.model, endpointFingerprint })),
        messages: [routedMessage('previous-response', 'old-key', 'fixed', 'openai')],
      }))
      const response = { ...route, source, observedAt: 543_000, buckets: [{ metric: 'TPM', limit: 65, remaining: 25 }, { metric: 'RPM', limit: 0, remaining: 0 }] }
      const read = vi.fn().mockResolvedValue({ dashboard: { ...route, status: 'authorization_required', accessIssue: 'http_403', checkedAt: 9_000 }, chat: response })
      let notify: ((id: string) => void) | undefined
      Object.assign(window.workbench, {
        readSessionRateLimits: read,
        onSessionRateLimitsChanged: (listener: (id: string) => void) => { notify = listener; return () => { notify = undefined } },
      })
      await h.render()
      await act(async () => h.container.querySelector<HTMLButtonElement>('[data-composer-chip="ctx"]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const panel = h.quotaPopup()
      const summary = panel.querySelector('.ctx-rate-heading .ctx-summary')!
      const sourceLabel = source === 'http' ? 'HTTP 响应' : 'WebSocket 响应'
      expect(summary.textContent).toContain('TPM 40 / 65')
      expect(summary.textContent).toContain(sourceLabel)
      expect(summary.querySelector('time')?.dateTime).toBe(new Date(response.observedAt).toISOString())
      await h.click('API 速率限制', panel)
      const rows = () => [...panel.querySelectorAll('table[aria-label="OpenAI 速率观测"] tbody tr')]
      expect(rows().map((row) => row.querySelector('td')?.textContent)).toEqual(['40 / 65', '0 / 0'])
      expect(rows().every((row) => row.textContent?.includes(sourceLabel))).toBe(true)
      expect(rows().map((row) => row.querySelector('time')?.dateTime)).toEqual(Array(2).fill(new Date(response.observedAt).toISOString()))
      expect(panel.textContent).toContain('用量看板拒绝访问（HTTP 403）')

      const previous = { usage: 8, limit: 50, observedAt: 8_000 }
      read.mockResolvedValue({ dashboard: { ...route, status: 'unavailable', tpm: previous, rpm: previous }, chat: { ...response, buckets: [response.buckets[0]] } })
      await act(async () => { notify?.(h.sessionId) })
      expect(rows()[0]?.textContent).toContain('40 / 65')
      expect(rows()[0]?.textContent).toContain(sourceLabel)
      expect(rows()[1]?.textContent).toContain('上次官方看板')
      expect(rows()[1]?.querySelector('time')?.dateTime).toBe(new Date(previous.observedAt).toISOString())

      read.mockResolvedValue({ dashboard: { ...route, status: 'ready', tpm: { limit: 50 } }, chat: response })
      await act(async () => { notify?.(h.sessionId) })
      expect(rows()[0]?.textContent).toContain('40 / 65')
      expect(rows()[0]?.textContent).toContain(sourceLabel)

      const official = { usage: 0, observedAt: 0 }
      read.mockResolvedValue({
        dashboard: { ...route, status: 'ready', tpm: {}, rpm: official },
        chat: { ...response, buckets: [{ metric: 'TPM', remaining: 19 }, { metric: 'RPM', remaining: 1, limit: 100 }] },
      })
      await act(async () => { notify?.(h.sessionId) })
      expect(rows()[0]?.textContent).toContain('剩余 19')
      expect(rows()[0]?.textContent).toContain(sourceLabel)
      expect(rows()[1]?.textContent).toContain('0 / —')
      expect(rows()[1]?.textContent).toContain('官方看板')
      expect(rows()[1]?.querySelector('time')?.dateTime).toBe(new Date(0).toISOString())
      await h.click('API 速率限制', panel)
      expect(summary.textContent).toContain('RPM 0 / —')
      expect(summary.textContent).toContain('官方看板')
      expect(summary.querySelector('time')?.dateTime).toBe(new Date(0).toISOString())

      read.mockResolvedValue({ dashboard: { ...route, status: 'ready' }, chat: { ...response, buckets: [{ metric: 'RPM', limit: 99 }] } })
      await act(async () => { notify?.(h.sessionId) })
      expect(summary.textContent).toContain('RPM — / 99')
      for (const mismatch of [{ credentialId: 'old-key' }, { credentialId: undefined }, { endpointFingerprint: 'another-endpoint' }, { provider: 'other-channel' }, { model: 'another-model' }]) {
        read.mockResolvedValue({ dashboard: { ...route, status: 'ready' }, chat: { ...response, ...mismatch } })
        await act(async () => { notify?.(h.sessionId) })
        expect(summary.textContent).toBe('看板未提供此模型读数')
      }
      await h.click('API 速率限制', panel)
      expect(rows().map((row) => row.querySelector('td')?.textContent)).toEqual(['— / —', '— / —'])
      expect(rows().every((row) => !row.querySelector('time'))).toBe(true)

      await act(async () => useWorkbenchStore.setState({ messages: [routedMessage('active-response', route.credentialId, 'fixed', 'openai')] }))
      read.mockResolvedValue({ chat: { ...response, buckets: [...response.buckets, { metric: 'IPM', limit: 321 }] } })
      await act(async () => { notify?.(h.sessionId) })
      expect(rows()[0]?.textContent).toContain(sourceLabel)
      expect(panel.textContent).toContain('— / 321')
      await h.click('API 速率限制', panel)
      expect(summary.textContent).toContain('TPM 40 / 65')
      expect(summary.textContent).toContain(sourceLabel)
      expect(summary.querySelector('time')?.dateTime).toBe(new Date(response.observedAt).toISOString())
    })

    it.each([
      ['deepseek', 'deepseek-v4-pro', 'https://api.deepseek.com', 'api', true],
      ['deepseek', 'deepseek-v4-pro', 'https://relay.example/v1', 'api', false],
      ['openai-codex', 'gpt-test', 'https://chatgpt.com', 'subscription', false],
    ] as const)('keeps provider limits scoped to the selected channel at %s %s %s', async (providerId, modelId, endpoint, sourceKind, concurrency) => {
      useWorkbenchStore.setState((state) => ({
        availableModels: state.availableModels.map((m) => ({ ...m, providerId, modelId, sourceKind, endpointFingerprint: fingerprintProviderEndpoint(endpoint) })),
      }))
      await h.render()
      await act(async () => h.container.querySelector<HTMLButtonElement>('[data-composer-chip="ctx"]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const panel = h.quotaPopup()
      if (sourceKind === 'subscription') {
        expect(panel.querySelector('[aria-label="API 速率限制"]')).toBeNull()
        expect(panel.querySelector('[aria-label="账户额度"]')).not.toBeNull()
      } else {
        await h.click('API 速率限制', panel)
        expect(panel.textContent?.includes('官方默认并发上限')).toBe(concurrency)
        expect(panel.textContent).toContain(concurrency ? '500' : 'TPM')
        expect(panel.textContent).toContain(concurrency ? '账号当前并发未提供读数' : '未提供')
      }
    })
  })

  describe('account quotas, credential routing identity, and compaction settings', () => {
    it('edits the same session summary override as settings without persisting an inherited model into reasoning', async () => {
      const policy = { ...createDefaultRuntimeContextPolicy(), compaction: { enabled: true,
        summaryModel: { backendType: 'native_agent', apiProvider: 'other', model: 'remote', auxiliary: true } } }
      let settings = parseAuxiliarySettings({
        groups: [], tasks: { compaction: { mode: 'model', target: { provider: 'other', modelId: 'remote' } } },
      })
      let metadata: Record<string, unknown> = {}
      Object.assign(window.workbench, {
        getRuntimeContextLedger: async () => ({ contextPolicy: policy }),
        getSessionMetadata: async () => metadata,
        patchSessionState: async ({ patch }: { patch: { set: Record<string, unknown> } }) => {
          metadata = { ...metadata, ...patch.set }
          return { metadata }
        },
        getAuxiliaryRouting: async () => ({ settings, models: [] }),
        setAuxiliaryRouting: async (next: AuxiliarySettings, expected: AuxiliarySettings) => {
          expect(expected).toEqual(settings)
          settings = next
          return { settings, models: [] }
        },
      })
      await h.render()
      await act(async () => h.container.querySelector<HTMLElement>('[aria-label^="上下文占用："]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      await act(async () => h.quotaPopup().querySelector<HTMLButtonElement>('[aria-label="压缩设置"]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const picker = document.querySelector('[data-configured-model-picker]')!
      const click = (prefix: string) => act(async () => [...picker.querySelectorAll<HTMLElement>('button,[role=option]')]
        .find(item => item.textContent?.startsWith(prefix))!.click())
      expect(h.quotaPopup().textContent).toContain('remote')
      await click('推理强度')
      await click('模型默认')
      expect(metadata.runtimeContextPolicyOverride).toMatchObject({ compaction: { summaryReasoning: 'default' } })
      expect(metadata.runtimeContextPolicyOverride).not.toHaveProperty('compaction.summaryModel')
      await click('模型')
      await click('跟随会话模型')
      expect(settings.scopes?.['session:' + h.sessionId]?.compaction).toEqual({ mode: 'session' })
      expect(h.quotaPopup().textContent).toContain('跟随会话模型')
      await click('模型')
      await act(async () => picker.querySelector<HTMLElement>('[role=option]')!.click())
      expect(settings.scopes?.['session:' + h.sessionId]).toBeUndefined()
      expect(h.quotaPopup().textContent).toContain('remote')
      expect(h.mocks.select).not.toHaveBeenCalled()
    })

    it('selects a configured compaction model by channel without switching the answering model and can restore inheritance', async () => {
      const policy = { ...createDefaultRuntimeContextPolicy(), compaction: { enabled: true, summaryPrompt: 'Keep this instruction.' } }
      let metadata: Record<string, unknown> = { untouched: true }
      const persist = vi.fn(async ({ patch }) => { metadata = { ...metadata, ...patch.set }; return { metadata } })
      persist.mockRejectedValueOnce(new Error('summary-save-failed'))
      Object.assign(window.workbench, {
        getRuntimeContextLedger: vi.fn(async () => ({ contextPolicy: metadata.runtimeContextPolicyOverride ?? policy })),
        getSessionMetadata: vi.fn(async () => metadata),
        patchSessionState: persist,
      })
      useWorkbenchStore.setState((state) => ({
        availableModels: [...state.availableModels, { ...state.availableModels[0], id: 'other:model-a', providerId: 'other', channelName: 'Other channel', name: 'Other Model A' }],
        modelCatalog: [{ ...state.availableModels[0], id: 'hidden', name: 'Hidden unselected model' }],
      }))
      await h.render()
      await act(async () => h.container.querySelector<HTMLElement>('[aria-label^="上下文占用："]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      await act(async () => h.quotaPopup().querySelector<HTMLButtonElement>('[aria-label="压缩设置"]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      const picker = document.querySelector('[data-configured-model-picker]')!
      expect(picker.textContent).toContain('压缩设置')
      expect(picker.querySelector('[aria-label="返回"]')).toBeNull()
      const openModel = async () => { await act(async () => [...picker.querySelectorAll('button')].find((item) => item.textContent?.startsWith('模型'))!.click()) }
      await openModel()
      expect(picker.textContent).not.toContain('Hidden unselected model')
      await act(async () => [...picker.querySelectorAll('button')].find((item) => item.textContent?.includes('Other channel'))!.click())
      await act(async () => picker.querySelector<HTMLElement>('[role="option"]')!.click())
      expect(h.quotaPopup().textContent).toContain('summary-save-failed')
      expect(metadata).not.toHaveProperty('runtimeContextPolicyOverride')
      await openModel()
      await act(async () => picker.querySelector<HTMLElement>('[role="option"]')!.click())
      expect(persist).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: h.sessionId,
        patch: { set: { runtimeContextPolicyOverride: expect.objectContaining({ compaction: { ...policy.compaction, summaryModel: { backendType: 'native_agent', apiProvider: 'other', model: 'model-a' } } }) } },
      }))
      expect(h.mocks.select).not.toHaveBeenCalled()
      expect(useWorkbenchStore.getState().selectedModel).toBe('native::model-a')
      expect(metadata.untouched).toBe(true)
      expect(h.quotaPopup().textContent).toContain('Other Model A')
      await openModel()
      await act(async () => picker.querySelector<HTMLElement>('[aria-label="返回"]')!.click())
      await act(async () => document.querySelector<HTMLElement>('[data-configured-model-picker] [role="option"]')!.click())
      expect((metadata.runtimeContextPolicyOverride as typeof policy).compaction).toEqual(policy.compaction)
      await act(async () => [...picker.querySelectorAll('button')].find((item) => item.textContent?.startsWith('推理强度'))!.click())
      await act(async () => [...picker.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === '模型默认')!.click())
      expect((metadata.runtimeContextPolicyOverride as { compaction: { summaryReasoning: string } }).compaction.summaryReasoning).toBe('default')
      expect(h.mocks.select).not.toHaveBeenCalled()
    })

    it.each([
      { language: 'zh-CN' as const, provider: 'openai', model: 'gpt-6-sol', tiers: ['low', 'mid', 'high', 'xhigh', 'max'], expected: ['关闭', '低', '中', '高', '极高', '最大'] },
      { language: 'en-US' as const, provider: 'openai', model: 'gpt-6-sol', tiers: ['low', 'mid', 'high', 'xhigh', 'max'], expected: ['Off', 'Low', 'Medium', 'High', 'Extra High', 'Max'] },
      { language: 'en-US' as const, provider: 'openai', model: 'gpt-6-astra', tiers: ['low', 'mid', 'high', 'xhigh', 'max'], expected: null },
      { language: 'zh-CN' as const, provider: 'anthropic', model: 'claude-opus-5-5', tiers: ['low', 'high'], expected: null },
      { language: 'en-US' as const, provider: 'deepseek', model: 'deepseek-pro', tiers: ['low', 'high'], expected: ['Off', 'Low', 'High'] },
      { language: 'zh-CN' as const, provider: 'moonshotai', model: 'kimi-k2.6', tiers: ['high'], expected: ['关闭', '开启思考'] },
      { language: 'en-US' as const, provider: 'minimax', model: 'MiniMax-M3', tiers: ['high'], expected: ['Off', 'Thinking on'] },
    ])('keeps compaction reasoning aligned with $model in $language and hides help until focused', async ({ language, provider, model, tiers, expected }) => {
      h.locale.value = language
      h.locale.translateKeys = true
      const text = (source: string) => translateSourceText(source, createTranslator(language))
      const policy = createDefaultRuntimeContextPolicy()
      let metadata: Record<string, unknown> = {}
      const persist = vi.fn(async ({ patch }) => { metadata = { ...metadata, ...patch.set }; return { metadata } })
      Object.assign(window.workbench, {
        getRuntimeContextLedger: vi.fn(async () => ({ contextPolicy: metadata.runtimeContextPolicyOverride ?? policy })),
        getSessionMetadata: vi.fn(async () => metadata),
        patchSessionState: persist,
      })
      useWorkbenchStore.setState((state) => ({
        thinkingTier: 'high',
        availableModels: state.availableModels.map((item) => ({
          ...item, provider, providerId: provider, modelId: model,
          endpointFingerprint: fingerprintProviderEndpoint(provider === 'openai' ? 'https://eu.api.openai.com/v1' : `https://api.${provider}.com`),
          reasoningCapability: { source: 'provider_metadata', supportedTiers: tiers as ConfigurableReasoningTier[] },
        })),
      }))
      await h.render({}, true)
      await h.click(text('模型与推理设置'))
      const menu = document.querySelector('[data-screen-label="模型选择器"]')!
      const openReasoning = async (scope: ParentNode) => { await act(async () => [...scope.querySelectorAll('button')].find((item) => item.textContent?.startsWith(text('推理强度')))!.click()) }
      const options = (scope: ParentNode) => [...scope.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      const visibleChoice = (button: HTMLButtonElement) => ({ name: button.textContent, disabled: button.disabled, title: button.title })
      await openReasoning(menu)
      const sessionChoices = options(menu).map(visibleChoice)
      if (expected) expect(sessionChoices.map((item) => item.name)).toEqual(expected)
      else expect(sessionChoices[0]).toMatchObject({ name: createTranslator(language)('thinking.alwaysOnLabel'), disabled: true })
      await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
      await act(async () => h.container.querySelector<HTMLElement>(language === 'zh-CN' ? '[aria-label^="上下文占用："]' : '[aria-label^="Context usage"]')!.click())
      await act(async () => { await vi.dynamicImportSettled() })
      await h.click(text('压缩设置'), h.quotaPopup())
      const picker = document.querySelector('[data-configured-model-picker]')!
      expect(picker.textContent).toContain(`${text('推理强度')}${text('跟随会话')}`)
      expect(picker.textContent).not.toContain('·')
      const help = picker.querySelector<HTMLButtonElement>(`[aria-label="${text('关于压缩设置')}"]`)!
      expect(picker.textContent).not.toContain(help.dataset.hbsTooltip)
      expect(document.querySelector('[role="tooltip"]')).toBeNull()
      await act(async () => { help.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); help.focus(); await new Promise((resolve) => setTimeout(resolve, 0)) })
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(help.dataset.hbsTooltip)
      await act(async () => help.blur())
      expect(document.querySelector('[role="tooltip"]')).toBeNull()
      expect(persist).not.toHaveBeenCalled()
      await openReasoning(picker)
      expect(options(picker).slice(2).map(visibleChoice)).toEqual(sessionChoices)
      expect(options(picker).filter((item) => item.getAttribute('aria-selected') === 'true').map((item) => item.textContent)).toEqual([text('跟随会话')])
      const pickedTier = tiers.includes('low') ? 'low' : 'high'
      const pickedLabel = pickedTier === 'low' ? text('低') : createTranslator(language)('thinking.onLabel')
      await act(async () => options(picker).find((item) => item.textContent === pickedLabel)!.click())
      expect((metadata.runtimeContextPolicyOverride as typeof policy).compaction?.summaryReasoning).toBe(pickedTier)
      expect(useWorkbenchStore.getState().thinkingTier).toBe('high')
      expect(picker.textContent).toContain(`${text('推理强度')}${pickedLabel}`)
      await openReasoning(picker)
      await act(async () => options(picker).find((item) => item.textContent === text('跟随会话'))!.click())
      expect((metadata.runtimeContextPolicyOverride as typeof policy).compaction?.summaryReasoning).toBe('inherit')
    })

    it('shows the actual round-robin identity from current messages rather than the configured preference', async () => {
      const loadConfig = vi.fn().mockResolvedValue({ providers: { 'channel-a': { activeApiKeyId: 'preferred' } } })
      Object.assign(window.workbench, { loadConfig })
      h.mocks.quotas.mockResolvedValueOnce(identityQuota(['preferred', 'Configured preference'], ['actual', 'Actual task key']))
      useWorkbenchStore.setState({ messages: [routedMessage('old', 'preferred', 'fixed'), { ...routedMessage('current', 'actual', 'round_robin'), isComplete: false }] })
      await h.render({ generating: true })
      await h.openQuota()
      expect(h.quotaPopup().textContent).toContain('当前身份')
      expect(h.quotaPopup().textContent).toContain('Actual task key')
      expect(h.quotaPopup().textContent).not.toContain('Configured preference')
      expect(h.quotaPopup().querySelector('[data-provider-routing-reason]')).toBeNull()
      expect(loadConfig).not.toHaveBeenCalled()
    })

    it('shows only the latest necessary routing reason and clears historical switch text on sticky requests', async () => {
      h.mocks.quotas.mockResolvedValue(identityQuota(['backup', 'Actual backup']))
      useWorkbenchStore.setState({ messages: [routedMessage('request-1', 'backup', 'low_quota')] })
      await h.render()
      await h.openQuota()
      expect(h.quotaPopup().querySelector('[data-provider-routing-reason]')?.textContent).toBe('低额度避让')
      await act(async () => useWorkbenchStore.setState((state) => ({ messages: [...state.messages, routedMessage('request-2', 'backup', 'sticky')] })))
      expect(h.quotaPopup().textContent).toContain('Actual backup')
      expect(h.quotaPopup().querySelector('[data-provider-routing-reason]')).toBeNull()
      await act(async () => useWorkbenchStore.setState((state) => ({ messages: [...state.messages, routedMessage('request-3', 'backup', 'failover')] })))
      expect(h.quotaPopup().querySelectorAll('[data-provider-routing-reason]')).toHaveLength(1)
      expect(h.quotaPopup().querySelector('[data-provider-routing-reason]')?.textContent).toBe('请求失败后接替')
      await act(async () => useWorkbenchStore.setState((state) => ({ messages: [...state.messages, routedMessage('request-4', 'backup', 'all_low')] })))
      expect(h.quotaPopup().querySelector('[data-provider-routing-reason]')?.textContent).toBe('全部额度偏低，继续使用')
      expect(h.quotaPopup().textContent).not.toContain('请求失败后接替')
      expect(h.mocks.quotas).toHaveBeenCalledOnce()
    })

    it('uses the bound side conversation and clears identity when the conversation or provider changes', async () => {
      h.mocks.quotas.mockResolvedValue(identityQuota(['main-key', 'Main identity'], ['side-key', 'Side identity']))
      useWorkbenchStore.setState({ messages: [routedMessage('main', 'main-key', 'preferred')], messagesBySession: { side: [routedMessage('side', 'side-key', 'round_robin')] } })
      await h.render({ sessionId: 'side', draftScope: 'side' })
      await h.openQuota()
      expect(h.quotaPopup().textContent).toContain('最近使用身份')
      expect(h.quotaPopup().textContent).toContain('Side identity')
      expect(h.quotaPopup().textContent).not.toContain('Main identity')
      await h.render({ sessionId: 'empty-side', draftScope: 'side' })
      await h.openQuota()
      expect(h.quotaPopup().textContent).not.toContain('使用身份')
      await h.render()
      await h.openQuota()
      expect(h.quotaPopup().textContent).toContain('Main identity')
      await act(async () => useWorkbenchStore.setState((state) => ({ messages: [...state.messages, routedMessage('other-provider', 'other-key', 'fixed', 'channel-b')] })))
      expect(h.quotaPopup().textContent).not.toContain('Main identity')
      expect(h.quotaPopup().textContent).not.toContain('使用身份')
    })

    it('shows the actual credential ID while its quota/name is unknown, without inventing a preference', async () => {
      useWorkbenchStore.setState({ messages: [routedMessage('request', 'host-issued-identity', 'fixed')] })
      await h.render()
      await h.openQuota()
      expect(h.quotaPopup().textContent).toContain('host-issued-identity')
      expect(h.quotaPopup().querySelector('[data-provider-routing-reason]')).toBeNull()
    })

    it('does not relabel the preceding completed request as the identity of a new request awaiting routing', async () => {
      useWorkbenchStore.setState({ messages: [routedMessage('completed', 'previous-key', 'failover'), { id: 'starting', role: 'assistant', content: '', timestamp: 2, isComplete: false }] })
      await h.render({ generating: true })
      await h.openQuota()
      expect(h.quotaPopup().textContent).toContain('最近使用身份')
      expect(h.quotaPopup().textContent).not.toContain('当前身份')
      expect(h.quotaPopup().querySelector('[data-provider-routing-reason]')).toBeNull()
    })

    it.each([undefined, 'failed-key'])('shows unavailable without guessing a current identity (credential %s)', async (credentialId) => {
      h.mocks.quotas.mockResolvedValue(identityQuota(['preferred', 'Preferred identity'], ['failed-key', 'Actually attempted']))
      const unavailable = normalizeProviderMessageMetadata({ providerCredentialRouting: { provider: 'channel-a', reason: 'unavailable', ...(credentialId ? { credentialId } : {}) } })
      useWorkbenchStore.setState({ messages: [routedMessage('previous', 'preferred', 'fixed'), { id: 'waiting', role: 'assistant', content: '', timestamp: 2, isComplete: false, meta: unavailable }] })
      await h.render({ generating: true })
      await h.openQuota()
      expect(h.quotaPopup().querySelector('[data-provider-routing-reason="unavailable"]')?.textContent).toBe('暂无可用身份，等待恢复')
      expect(h.quotaPopup().textContent).not.toContain('Preferred identity')
      expect(h.quotaPopup().textContent).not.toContain('当前身份')
      expect(h.quotaPopup().textContent).not.toContain('最近使用身份')
      if (credentialId) {
        expect(h.quotaPopup().textContent).toContain('最近尝试身份')
        expect(h.quotaPopup().textContent).toContain('Actually attempted')
      } else {
        expect(h.quotaPopup().textContent).not.toContain('最近尝试身份')
        expect(h.quotaPopup().textContent).not.toContain('Actually attempted')
        expect(h.quotaPopup().textContent).not.toContain('undefined')
      }
    })

    it('reads the current channel only when the context popup opens and shows money, resets, credits, and observation time', async () => {
      const pending = deferred<ProviderQuotaSnapshot>()
      h.mocks.quotas.mockReturnValueOnce(pending.promise)
      await h.render()
      expect(h.mocks.quotas).not.toHaveBeenCalled()
      await h.openQuota()
      expect(h.mocks.quotas).toHaveBeenLastCalledWith({ provider: 'channel-a', force: false, mode: 'background' })
      expect(h.quotaPopup().textContent).toContain('正在读取额度…')
      const snapshot = quotaSnapshot()
      snapshot.channels.push({ id: 'codex', provider: 'channel-a', name: 'subscription', source: 'codex_usage', status: 'ready', checkedAt: 1, observedAt: 1, reading: { windows: [{ id: 'weekly', durationSeconds: 604800, usedPercent: 37, resetsAt: 1789981200000 }], balances: [{ id: 'extra_credits', unit: 'credits', amount: '0' }] } })
      await act(async () => pending.resolve(snapshot))
      expect(h.quotaPopup().textContent).toContain('¥19.38')
      expect(h.quotaPopup().textContent).toContain('每周额度')
      expect(h.quotaPopup().textContent).toContain('剩余 63%')
      expect(h.quotaPopup().querySelector('[role="progressbar"]')).toBeNull()
      expect(h.quotaPopup().textContent).not.toContain('subscription')
      expect(h.quotaPopup().textContent).not.toContain('当前通道')
      expect(h.quotaPopup().textContent).toContain('重置')
      expect(h.quotaPopup().textContent).toContain('0 点数')
      expect(h.quotaPopup().textContent).not.toContain('$0')
      expect(h.quotaPopup().textContent).toContain('上次更新')
      expect(h.quotaPopup().textContent).not.toContain('正在读取额度…')
      h.locale.value = 'en-US'
      await h.render()
      expect(h.quotaPopup().textContent).toContain('Weekly allowance')
      expect(h.quotaPopup().textContent).toContain('63% remaining')
      expect(h.quotaPopup().textContent).toContain('0 credits')
      expect(h.mocks.quotas).toHaveBeenCalledOnce()
    })

    it('clears old quota data when the model channel or account catalog changes and ignores late reads', async () => {
      h.mocks.quotas.mockResolvedValueOnce(quotaSnapshot())
      await h.render()
      await h.openQuota()
      const old = deferred<ProviderQuotaSnapshot>()
      const next = deferred<ProviderQuotaSnapshot>()
      h.mocks.quotas.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
      await h.refreshQuota()
      const original = useWorkbenchStore.getState().availableModels[0]
      await act(async () => useWorkbenchStore.setState({ selectedModel: 'native::model-b', availableModels: [original, { ...original, id: 'native::model-b', modelId: 'model-b', name: 'Model B', providerId: 'channel-b', channelName: 'Provider B' }] }))
      expect(h.mocks.quotas).toHaveBeenLastCalledWith({ force: false, provider: 'channel-b', mode: 'background' })
      expect(h.quotaPopup().textContent).not.toContain('19.38')
      expect(h.quotaPopup().textContent).toContain('正在读取额度…')
      await act(async () => next.resolve(quotaSnapshot('channel-b', '8.00')))
      await act(async () => old.resolve(quotaSnapshot('channel-a', '999.00')))
      expect(h.quotaPopup().textContent).toContain('¥8.00')
      expect(h.quotaPopup().textContent).not.toContain('999.00')
      const account = deferred<ProviderQuotaSnapshot>()
      h.mocks.quotas.mockReturnValueOnce(account.promise)
      await act(async () => useWorkbenchStore.setState({ availableModels: [...useWorkbenchStore.getState().availableModels] }))
      expect(h.quotaPopup().textContent).toContain('正在读取额度…')
      expect(h.quotaPopup().textContent).not.toContain('¥8.00')
      await act(async () => account.resolve(quotaSnapshot('channel-b', '2.00')))
      expect(h.quotaPopup().textContent).toContain('¥2.00')
    })

    it('shows a retryable quota failure and keeps an unavailable response explicit', async () => {
      h.mocks.quotas.mockRejectedValueOnce(new Error('offline'))
      await h.render()
      await h.openQuota()
      expect(h.quotaPopup().textContent).toContain('额度暂时刷新失败。')
      h.mocks.quotas.mockResolvedValueOnce(quotaSnapshot('channel-a', '0.00'))
      await h.refreshQuota()
      expect(h.mocks.quotas).toHaveBeenLastCalledWith({ force: true, provider: 'channel-a', mode: 'background' })
      expect(h.quotaPopup().textContent).toContain('¥0.00')
      expect(h.quotaPopup().textContent).not.toContain('额度暂时刷新失败。')
      h.mocks.quotas.mockResolvedValueOnce({ generatedAt: 2, channels: [] })
      await h.refreshQuota()
      expect(h.quotaPopup().textContent).toContain('本次响应未提供额度数据。')
      expect(h.quotaPopup().textContent).not.toContain('¥0.00')
    })

    it('explains Gemini billing integration instead of inventing an authorization failure or empty balance', async () => {
      const original = useWorkbenchStore.getState().availableModels[0]
      useWorkbenchStore.setState({ availableModels: [{ ...original, providerId: 'google', channelName: 'Gemini API' }] })
      const openWebsite = vi.fn().mockResolvedValue(undefined)
      Object.assign(window.workbench, { browserWorkbenchOpenExternalLink: openWebsite })
      h.mocks.quotas.mockResolvedValueOnce({ generatedAt: 1, channels: [{ id: 'google:key', provider: 'google', name: 'Gemini API', source: 'none', status: 'not_integrated', reason: 'google_billing_authorization', checkedAt: 1, billingUrl: 'https://aistudio.google.com/billing' }] })
      await h.render()
      await h.openQuota()
      expect(h.quotaPopup().textContent).toContain('Gemini 余额自动读取尚未接入')
      expect(h.quotaPopup().textContent).not.toContain('需要额外授权')
      expect(h.quotaPopup().textContent).not.toContain('$0')
      await h.click('官网账单', h.quotaPopup())
      expect(openWebsite).toHaveBeenCalledWith({ url: 'https://aistudio.google.com/billing' })
      expect(h.mocks.quotas).toHaveBeenCalledOnce()
    })

    it('keeps API balance composition collapsed until opened without inventing a usage percentage', async () => {
      const snapshot = quotaSnapshot()
      snapshot.channels[0].reading!.balances[0] = { id: 'CNY', currency: 'CNY', amount: '19.38', granted: '0.00', paid: '19.38' }
      h.mocks.quotas.mockResolvedValueOnce(snapshot)
      await h.render()
      await h.openQuota()
      const detail = h.quotaPopup().querySelector('details')!
      expect(detail.open).toBe(false)
      expect(detail.querySelector('summary')?.textContent).toContain('¥19.38')
      expect(h.quotaPopup().querySelector('[role="progressbar"]')).toBeNull()
      expect(h.quotaPopup().textContent).not.toContain('当前通道')
      await h.click('账户余额 · 额度详情', h.quotaPopup())
      expect(detail.open).toBe(true)
      expect(detail.textContent).toContain('赠送余额 ¥0.00 · 充值余额 ¥19.38')
    })
  })
})
