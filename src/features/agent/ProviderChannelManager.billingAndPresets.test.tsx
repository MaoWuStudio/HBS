// SPDX-License-Identifier: MPL-2.0
import { deferred, useChannelManagerHarness } from './test-support/channel-manager-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderConfigUpdate } from '@shared/contracts/providerConfig'
import type { ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import { OFFICIAL_API_PROVIDER_PRESETS } from '@shared/providers/providerDefaults'
import { providerRequestEndpointKey } from '@shared/providers/providerRequestMode'
import { providerReferenceIcon } from '@/features/content/referenceIconAssets'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { setProviderCustomIcon } from '@/components/brand/providerCustomIcons'

describe('ProviderChannelManager — billing, quotas, presets, and endpoints', () => {
  const h = useChannelManagerHarness()

  describe('OpenAI & Google billing and quota flows', () => {
    it('shows credit separately from rate-limited spend and exposes accessible billing key actions', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      h.mocks.openaiBilling.mockResolvedValue({ keyId: 'primary', revision: 'admin-revision', configured: true, maskedKey: 'sk-adm••••••••last' })
      h.mocks.openaiBillingWeb.mockResolvedValue({
        keyId: 'primary', revision: 'web-revision', connected: true, reading: false, paused: false,
        observation: { organizationId: 'org-demo', projectId: 'proj_demo', organizationName: 'Personal', currency: 'USD', amount: '198.96', observedAt: 100, expiresOn: '2026-12-07', expiringAmount: '198.96' },
      })
      h.mocks.quotas.mockResolvedValue({
        generatedAt: 100,
        channels: [{
          id: 'openai:billing:group', credentialIds: ['primary'], provider: 'openai', source: 'openai_costs', status: 'stale', reason: 'rate_limited', checkedAt: 100, observedAt: 100, nextRefreshAt: 600000,
          reading: { balances: [], windows: [], costs: { startTime: Date.UTC(2026, 10, 1), endTime: Date.UTC(2026, 10, 9), scope: 'organization', amounts: [{ currency: 'USD', amount: '0.03976475' }] } },
        }],
      })
      await h.render({ initialTab: 'quota' })
      expect(h.container.textContent).toContain('API 信用余额')
      expect(h.container.textContent).toContain('$198.96')
      expect(h.container.textContent).toContain('累计消费')
      expect(h.container.textContent).toContain('sk-adm••••••••last')
      expect(h.container.textContent).toContain('2026-12-07')
      expect(h.container.querySelectorAll('.hbs-channel__notice')).toHaveLength(0)
      expect(h.button('编辑账务密钥 · Primary').getAttribute('data-hbs-tooltip')).toBe('编辑账务密钥')
      await h.click('复制账务密钥 · Primary')
      expect(h.mocks.openaiBilling).toHaveBeenCalledWith({ action: 'copy', keyId: 'primary', revision: 'admin-revision' })
      expect(h.mocks.writeClipboard).not.toHaveBeenCalled()
      expect(h.button('已复制账务密钥 · Primary')).toBeDefined()
      await h.click('删除账务密钥 · Primary')
      expect(h.confirmation()?.textContent).toContain('聊天密钥会保留')
      expect(h.confirmation()?.textContent).not.toContain('sk-adm')
      await h.decide('cancel')
      expect(h.mocks.openaiBilling.mock.calls.filter(([request]) => request.action === 'remove')).toHaveLength(0)
      await h.click('删除账务密钥 · Primary')
      await h.decide('confirm')
      expect(h.mocks.openaiBilling).toHaveBeenCalledWith({ action: 'remove', keyId: 'primary', revision: 'admin-revision' })
      expect(h.container.textContent).toContain('$198.96')
    })

    it('requires association with the observed organization before publishing web credit as the linked balance', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      const observation = { organizationId: 'org-demo', projectId: 'proj_demo', currency: 'USD', amount: '198.96', observedAt: 100 }
      let webState: Record<string, unknown> = { keyId: 'primary', revision: 'web-revision', connected: false, paused: false, reading: false }
      h.mocks.openaiBillingWeb.mockImplementation(async (request) => {
        if (request.action === 'open') webState = { ...webState, candidate: observation }
        if (request.action === 'bind') webState = { ...webState, candidate: undefined, observation, connected: true }
        return webState
      })
      await h.render({ initialTab: 'quota' })
      await h.click('连接余额')
      expect(h.button('关联此组织余额')).toBeDefined()
      expect(h.mocks.openaiBillingWeb).toHaveBeenCalledWith({ action: 'open', keyId: 'primary', revision: 'web-revision' })
      await h.click('关联此组织余额')
      expect(h.mocks.openaiBillingWeb).toHaveBeenCalledWith({ action: 'bind', keyId: 'primary', revision: 'web-revision', organizationId: 'org-demo' })
      expect(h.container.textContent).toContain('$198.96')
      expect(h.button('刷新信用余额')).toBeDefined()
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it('keeps stale readings visible and copies only the displayed technical diagnostics without a new read', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      h.mocks.openaiBillingWeb.mockResolvedValue({
        keyId: 'primary', revision: 'current', connected: true, reading: false, paused: false,
        error: 'openai_balance_organization_changed',
        diagnostic: 'http=403; resource=xhr; origin=https://platform.openai.com/path?token=private | Authorization: secret',
        observation: { organizationId: 'org-demo', projectId: 'proj_demo', currency: 'USD', amount: '198.96', observedAt: 100 },
      })
      await h.render({ initialTab: 'quota' })
      expect(h.container.textContent).toContain('上次读数')
      expect(h.container.textContent).toContain('$198.96')
      expect(h.button('打开账单窗口').disabled).toBe(false)
      expect(h.container.textContent).not.toContain('http=403')
      const count = h.mocks.openaiBillingWeb.mock.calls.length
      await h.click('诊断详情')
      const message = h.container.querySelector('.hbs-billing-inspector code')!.textContent!
      expect(message).toContain('openai_balance_organization_changed')
      expect(message).toContain('origin=https://platform.openai.com')
      expect(message).not.toMatch(/private|org-demo|proj_demo|secret|198\.96|path/u)
      await h.click('复制错误详情')
      expect(h.mocks.writeClipboard).toHaveBeenCalledWith(message)
      expect(h.mocks.openaiBillingWeb).toHaveBeenCalledTimes(count)
    })

    it('distinguishes disconnecting a balance from signing out and restores focus on Escape', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      let state = {
        keyId: 'primary', revision: 'connected', connected: true, paused: false, reading: false,
        observation: { organizationId: 'org-demo', projectId: 'proj_demo', currency: 'USD', amount: '198.96', observedAt: 100 },
      }
      h.mocks.openaiBillingWeb.mockImplementation(async (request) => {
        if (request.action === 'disconnect') state = { ...state, paused: true, revision: 'paused' }
        return state
      })
      const close = vi.fn()
      await h.render({ initialTab: 'quota', onClose: close })
      const disconnect = h.button('断开余额读取')
      disconnect.focus()
      await h.click('断开余额读取')
      expect(h.confirmation()?.textContent).toContain('网页登录和上次余额会保留')
      expect(document.activeElement).toBe(h.confirmation()?.querySelector('[data-confirm-action="cancel"]'))
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      expect(h.confirmation()).toBeNull()
      expect(document.activeElement).toBe(disconnect)
      expect(close).not.toHaveBeenCalled()
      expect(h.mocks.openaiBillingWeb.mock.calls.every(([request]) => request.action === 'read')).toBe(true)
      await h.click('断开余额读取')
      await h.click('断开余额读取')
      await act(async () => h.emitQuotaChanged('openai'))
      await h.decide('confirm')
      await h.click('退出网页登录')
      expect(h.confirmation()?.textContent).toContain('上次余额与组织关联会保留')
      await h.decide('confirm')
      expect(h.mocks.openaiBillingWeb.mock.calls.map(([request]) => request).filter((request) => request.action !== 'read')).toEqual([
        { action: 'disconnect', keyId: 'primary', revision: 'connected' },
        { action: 'sign_out', keyId: 'primary', revision: 'paused' },
      ])
      expect(h.mocks.openaiBilling.mock.calls.every(([request]) => request.action === 'read')).toBe(true)
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it('withdraws pending billing actions if a newer revision arrives or the owner closes', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      const web = {
        keyId: 'primary', revision: 'web-a', connected: true, paused: false, reading: false,
        observation: { organizationId: 'org-demo', projectId: 'proj_demo', currency: 'USD', amount: '198.96', observedAt: 100 },
      }
      h.mocks.openaiBillingWeb.mockResolvedValue(web)
      h.mocks.openaiBilling.mockResolvedValue({ keyId: 'primary', revision: 'admin-a', configured: true })
      await h.render({ initialTab: 'quota' })
      await h.click('断开余额读取')
      expect(h.confirmation()).not.toBeNull()
      h.mocks.openaiBillingWeb.mockResolvedValue({ ...web, revision: 'web-b' })
      await act(async () => h.emitQuotaChanged('openai'))
      expect(h.confirmation()).toBeNull()
      await h.click('删除账务密钥 · Primary')
      expect(h.confirmation()).not.toBeNull()
      h.mocks.openaiBilling.mockResolvedValue({ keyId: 'primary', revision: 'admin-b', configured: true })
      await act(async () => h.emitQuotaChanged('openai'))
      expect(h.confirmation()).toBeNull()
      await h.click('删除账务密钥 · Primary')
      expect(h.confirmation()).not.toBeNull()
      await h.click('渠道信息')
      expect(h.confirmation()).toBeNull()
      expect(h.mocks.openaiBilling.mock.calls.every(([request]) => request.action === 'read')).toBe(true)
      expect(h.mocks.openaiBillingWeb.mock.calls.every(([request]) => request.action === 'read')).toBe(true)
    })

    it('ignores obsolete credential reads before and after removing a local authorization', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      const old = { keyId: 'primary', revision: 'before', configured: true }
      const latest = { ...old, revision: 'current' }
      const delayed = deferred<typeof old>()
      const stale = deferred<typeof latest>()
      h.mocks.openaiBilling.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(latest)
      await h.render({ initialTab: 'quota' })
      await act(async () => h.emitQuotaChanged('openai'))
      await act(async () => delayed.resolve(old))
      h.mocks.openaiBilling.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ ...latest, configured: false })
      await act(async () => h.emitQuotaChanged('openai'))
      await h.click('删除账务密钥 · Primary')
      await h.decide('confirm')
      expect(h.mocks.openaiBilling).toHaveBeenLastCalledWith({ action: 'remove', keyId: 'primary', revision: 'current' })
      await act(async () => stale.resolve(latest))
      expect(h.button('删除账务密钥 · Primary').disabled).toBe(true)
    })

    it('shows the web cooldown and updates background balances without polling or an extra refresh request', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-11-09T06:00:00Z'))
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      const state = {
        keyId: 'primary', revision: 'web-revision', connected: true, paused: false, reading: false,
        error: 'openai_balance_rate_limited', nextRefreshAt: Date.now() + 30 * 60_000, refreshAvailableAt: Date.now() + 30 * 60_000,
        observation: { organizationId: 'org-demo', projectId: 'proj_demo', currency: 'USD', amount: '198.96', observedAt: Date.now() },
      }
      h.mocks.openaiBillingWeb.mockImplementation(async () => state)
      await h.render({ initialTab: 'quota' })
      expect(h.container.textContent).toContain('网页暂时限流，保留上次余额')
      expect(h.button('刷新信用余额').disabled).toBe(true)
      expect(h.button('刷新信用余额').getAttribute('data-hbs-tooltip')).toContain('后可刷新信用余额')
      await h.click('刷新信用余额')
      expect(h.mocks.openaiBillingWeb.mock.calls.every(([request]) => request.action === 'read')).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000) })
      expect(h.button('刷新信用余额').disabled).toBe(false)
      expect(h.button('刷新信用余额').getAttribute('data-hbs-tooltip')).toContain('每 15 分钟自动更新')
      expect(h.mocks.openaiBillingWeb.mock.calls.every(([request]) => request.action === 'read')).toBe(true)
      state.error = ''
      state.observation = { ...state.observation, amount: '190', observedAt: Date.now() }
      await act(async () => h.emitQuotaChanged('openai'))
      expect(h.container.textContent).toContain('$190')
      expect(h.container.textContent).not.toContain('网页暂时限流')
    })

    it('configures separate OpenAI billing access, keeps its secret out of provider updates, and shows scoped costs', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      h.mocks.quotas.mockResolvedValue({ generatedAt: 100, channels: [{ id: 'openai:key:primary', provider: 'openai', name: 'Primary', source: 'openai_costs', status: 'connection_required', reason: 'openai_billing_not_connected', checkedAt: 100 }] })
      await h.render({ initialTab: 'quota' })
      expect(h.container.textContent).toContain('Admin API key')
      await h.click('余额 / 账单 ↗')
      expect(h.mocks.openAuthorization).toHaveBeenLastCalledWith({ url: 'https://platform.openai.com/settings/organization/billing/overview' })
      await h.click('用量明细 ↗')
      expect(h.mocks.openAuthorization).toHaveBeenLastCalledWith({ url: 'https://platform.openai.com/usage' })
      await h.click('编辑账务密钥 · Primary')
      expect(h.mocks.openaiBilling).toHaveBeenCalledWith({ action: 'read', keyId: 'primary' })
      expect(h.button('保存并查询').disabled).toBe(true)
      await h.input('Admin API key', 'synthetic-admin')
      const scope = h.container.querySelector<HTMLSelectElement>('select[aria-label="统计范围"]')!
      await h.selectOption(scope, 'project')
      await h.input('项目 ID', 'proj_demo')
      h.mocks.quotas.mockResolvedValue({
        generatedAt: 100,
        channels: [{
          id: 'openai:key:primary', provider: 'openai', name: 'Primary', source: 'openai_costs', status: 'ready', checkedAt: 100, observedAt: 100,
          reading: { balances: [], windows: [], costs: { startTime: Date.UTC(2026, 10, 1), endTime: Date.UTC(2026, 10, 9), scope: 'project', projectId: 'proj_demo', amounts: [{ currency: 'USD', amount: '12.34' }] } },
        }],
      })
      await h.click('保存并查询')
      expect(h.mocks.openaiBilling).toHaveBeenCalledWith({ action: 'save', keyId: 'primary', revision: 'first', adminKey: 'synthetic-admin', projectId: 'proj_demo' })
      expect(h.mocks.save).not.toHaveBeenCalled()
      expect(h.container.textContent).toContain('累计消费 · 指定项目')
      expect(h.container.textContent).toContain('$12.34')
      expect(h.container.textContent).not.toContain('账户余额')
      expect(h.container.textContent).not.toContain('synthetic-admin')
    })

    it('preserves blank saved billing credentials and confirms leaving unsaved billing changes', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      h.mocks.openaiBilling.mockResolvedValue({ keyId: 'primary', revision: 'saved', configured: true, projectId: 'proj_saved' })
      const close = vi.fn()
      await h.render({ initialTab: 'quota', onClose: close })
      await h.click('编辑账务密钥 · Primary')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="Admin API key"]')?.value).toBe('')
      await h.input('项目 ID', 'proj_changed')
      await h.click('返回渠道管理')
      await h.decide('cancel')
      expect(h.container.querySelector('[aria-label="Admin API key"]')).not.toBeNull()
      await h.click('关闭')
      await h.decide('cancel')
      expect(close).not.toHaveBeenCalled()
      await h.click('保存并查询')
      expect(h.mocks.openaiBilling).toHaveBeenCalledWith({ action: 'save', keyId: 'primary', revision: 'saved', projectId: 'proj_changed' })
      await h.click('编辑账务密钥 · Primary')
      const calls = h.mocks.openaiBilling.mock.calls.length
      await h.click('移除账务授权')
      await h.decide('cancel')
      expect(h.mocks.openaiBilling).toHaveBeenCalledTimes(calls)
      await h.click('移除账务授权')
      expect(h.confirmation()?.textContent).toContain('聊天密钥会保留')
      await h.decide('confirm')
      expect(h.mocks.openaiBilling).toHaveBeenCalledWith({ action: 'remove', keyId: 'primary', revision: 'saved' })
    })

    it('keeps a failed billing save editable without displaying private error bodies', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      await h.render({ initialTab: 'quota' })
      await h.click('编辑账务密钥 · Primary')
      await h.input('Admin API key', 'synthetic-admin')
      h.mocks.openaiBilling.mockRejectedValueOnce(new Error('private-upstream-body synthetic-admin'))
      await h.click('保存并查询')
      expect(h.container.textContent).toContain('账务设置保存失败，原有授权已保留。')
      expect(h.container.textContent).not.toContain('private-upstream-body')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="Admin API key"]')?.value).toBe('synthetic-admin')
    })

    it('preserves the latest billing draft until reload is approved and prevents closing during save', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      const close = vi.fn()
      const saveRequest = deferred<unknown>()
      await h.render({ initialTab: 'quota', onClose: close })
      await h.click('编辑账务密钥 · Primary')
      await h.input('Admin API key', 'synthetic-draft')
      h.mocks.openaiBilling.mockReturnValueOnce(saveRequest.promise)
      await h.click('保存并查询')
      await h.click('关闭')
      await h.click('返回渠道管理')
      expect(close).not.toHaveBeenCalled()
      expect(h.confirmation()).toBeNull()
      await act(async () => saveRequest.reject(new Error('openai_billing_settings_changed')))
      const calls = h.mocks.openaiBilling.mock.calls.length
      await h.click('重新载入')
      expect(h.confirmation()?.textContent).toContain('放弃未保存的账务设置')
      expect(h.confirmation()?.textContent).not.toContain('synthetic-draft')
      await h.decide('cancel')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="Admin API key"]')?.value).toBe('synthetic-draft')
      await h.click('重新载入')
      await h.input('Admin API key', 'synthetic-edit')
      expect(h.confirmation()).toBeNull()
      expect(h.mocks.openaiBilling).toHaveBeenCalledTimes(calls)
      await h.click('重新载入')
      await h.decide('confirm')
      expect(h.mocks.openaiBilling).toHaveBeenCalledTimes(calls + 1)
      expect(h.mocks.openaiBilling).toHaveBeenLastCalledWith({ action: 'read', keyId: 'primary' })
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="Admin API key"]')?.value).toBe('')
    })

    it('requires both decisions to leave an edited channel with a dirty billing draft', async () => {
      h.provider = 'openai'
      h.config.baseUrl = 'https://api.openai.com/v1'
      const close = vi.fn()
      await h.render({ initialTab: 'info', onClose: close })
      await h.input('渠道名称', 'New title')
      await h.click('额度与账务')
      await h.click('编辑账务密钥 · Primary')
      await h.input('Admin API key', 'draft')
      await h.click('关闭')
      await h.input('Admin API key', 'another-draft')
      expect(h.confirmation()).toBeNull()
      await h.click('关闭')
      await h.click('关闭')
      expect(h.confirmation()?.textContent).toContain('放弃未保存的账务设置')
      await h.decide('confirm')
      expect(h.confirmation()?.textContent).toContain('放弃未保存的渠道设置')
      await h.decide('cancel')
      expect(close).not.toHaveBeenCalled()
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="Admin API key"]')?.value).toBe('another-draft')
      await h.click('关闭')
      await h.decide('confirm')
      await h.decide('confirm')
      expect(close).toHaveBeenCalledOnce()
      expect(h.mocks.save).not.toHaveBeenCalled()
      expect(h.mocks.openaiBilling.mock.calls.every(([request]) => request.action === 'read')).toBe(true)
    })

    it('keeps quota integration details on the quota page and one visible unsaved indicator', async () => {
      h.provider = 'google-vertex'
      h.mocks.quotas.mockResolvedValue({ generatedAt: 100, channels: [{ id: 'google-vertex:key:primary', provider: h.provider, name: 'Primary', source: 'none', status: 'not_integrated', reason: 'not_integrated', checkedAt: 100 }] })
      await h.render()
      expect(h.container.textContent).not.toContain('尚未接入')
      await act(async () => h.container.querySelector<HTMLButtonElement>('.hbs-channel__member-main')!.click())
      expect(h.container.textContent).not.toContain('尚未接入')
      await h.click('返回渠道管理')
      await h.click('额度与账务')
      expect(h.container.textContent).toContain('此通道的额度查询尚未接入。')
      await h.click('渠道信息'); await h.input('渠道名称', 'Vertex draft')
      expect(h.container.textContent?.match(/未保存的修改/g)).toHaveLength(1)
      expect(h.container.querySelector('details')).toBeNull()
      expect(h.container.textContent).not.toContain('配置帮助')
    })

    it('retains the observed balance when a key is only paused in an unsaved routing draft', async () => {
      await h.render({ initialTab: 'credentials' })
      await act(async () => h.container.querySelector<HTMLInputElement>('input[value="failover"]')!.click())
      await h.click('启用 Primary')
      const member = h.container.querySelector('.hbs-channel__member')!
      expect(member.textContent).toContain('已停用')
      expect(member.textContent).toContain('$29.50')
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it('shows one Google account for its bound keys, unbound status for the others, and updates after a page capture', async () => {
      h.provider = 'google'
      h.config = {
        ...h.config,
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        apiKeys: [
          { id: 'primary', name: 'Primary', enabled: true, configured: true },
          { id: 'backup', name: 'Backup', enabled: true, configured: true },
          { id: 'unbound', name: 'Unbound', enabled: true, configured: true },
          { id: 'paused', name: 'Paused', enabled: false, configured: true },
        ],
      }
      let amount = '11.17'
      h.mocks.quotas.mockImplementation(async (): Promise<ProviderQuotaSnapshot> => ({
        generatedAt: 100,
        channels: [
          { id: 'google:billing:account', provider: 'google', name: 'Billing account', credentialIds: ['primary', 'backup'], source: 'google_web', status: 'ready', checkedAt: 100, observedAt: 100, reading: { windows: [], balances: [{ id: 'prepaid', currency: 'USD', amount }] } },
          { id: 'google:unbound', provider: 'google', name: 'Unbound', credentialIds: ['unbound'], source: 'none', status: 'connection_required', reason: 'google_billing_not_connected', checkedAt: 100 },
          { id: 'another:billing:account', provider: 'another', name: 'Billing account', credentialIds: ['unbound', 'paused'], source: 'google_web', status: 'ready', checkedAt: 100, reading: { windows: [], balances: [{ id: 'prepaid', currency: 'USD', amount: '999' }] } },
        ],
      }))
      await h.render()
      const member = (name: string) => [...h.container.querySelectorAll<HTMLElement>('.hbs-channel__member')].find((row) => row.querySelector('strong')?.textContent === name)!
      expect(member('Primary').textContent).toContain('$11.17')
      expect(member('Backup').textContent).toContain('$11.17')
      expect(member('Unbound').textContent).toContain('待连接账单')
      expect(member('Paused').textContent).not.toContain('$')
      expect(h.container.textContent).not.toContain('999')
      amount = '10.00'
      await act(async () => h.emitQuotaChanged('google'))
      expect(member('Primary').textContent).toContain('$10.00')
      expect(h.mocks.quotas).toHaveBeenLastCalledWith({ force: false, provider: 'google', mode: 'cached' })
      await act(async () => member('Primary').querySelector<HTMLButtonElement>('[aria-label="编辑密钥 · Primary"]')!.click())
      await h.input('密钥内容', 'replacement')
      expect(member('Primary').textContent).not.toContain('$10.00')
      expect(member('Backup').textContent).toContain('$10.00')
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.click('＋ 添加密钥')
      expect([...h.container.querySelectorAll('.hbs-channel__member')].at(-1)?.textContent).not.toContain('$10.00')
    })

    it('refreshes a single key catalog independently of Google billing authorization', async () => {
      h.provider = 'google'
      await h.render({ initialTab: 'info' })
      expect(h.container.querySelectorAll('[role="tab"]')).toHaveLength(4)
      const infoButtons = [...h.container.querySelectorAll('#channel-panel button:not([role=switch], .hbs-field-info)')].map(item => item.textContent?.trim())
      expect(infoButtons).toEqual([])
      expect(h.button('测试连接').closest('.hbs-channel__footer')).not.toBeNull()
      await h.click('测试连接'); await h.click('模型目录'); await h.click('刷新模型')
      expect(h.mocks.read).toHaveBeenLastCalledWith({ provider: 'google', force: true })
      expect(h.mocks.save).not.toHaveBeenCalled(); expect(h.mocks.login).not.toHaveBeenCalled(); expect(h.mocks.billing).not.toHaveBeenCalled()
      await h.click('额度与账务'); await h.click('管理账务')
      expect(h.mocks.billing).toHaveBeenCalledOnce()
      expect(h.container.textContent).not.toContain('读数可用')
    })
  })

  describe('channel presets, endpoints, local channels, and request settings', () => {
    it('keeps the selected preset while awaiting approval and drops a removed destination', async () => {
      const onPreset = vi.fn()
      const presets = [{ id: h.provider, name: 'This one' }, { id: 'other', name: 'Another' }]
      await h.render({ fresh: true, presets, onPreset })
      await h.input('渠道名称', 'Draft label')
      const select = () => h.container.querySelector<HTMLSelectElement>('select[aria-label="服务商"]')!
      const switchPreset = async () => { await act(async () => {
        select().value = 'other'
        select().dispatchEvent(new Event('change', { bubbles: true }))
      }) }
      await switchPreset()
      expect(select().value).toBe(h.provider)
      await h.decide('cancel')
      expect(select().value).toBe(h.provider)
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="渠道名称"]')?.value).toBe('Draft label')
      await switchPreset()
      await h.render({ fresh: true, presets: presets.slice(0, 1), onPreset })
      expect(select()).toBeNull()
      expect(h.confirmation()).toBeNull()
      expect(onPreset).not.toHaveBeenCalled()
      await h.render({ fresh: true, presets, onPreset })
      await switchPreset(); await h.decide('confirm')
      expect(onPreset).toHaveBeenCalledOnce()
      expect(onPreset).toHaveBeenCalledWith('other')
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it('does not replace an invalid saved endpoint with a preset during a metadata-only save', async () => {
      h.provider = 'openai'
      h.config = { ...h.config, baseUrl: undefined, baseUrlUnavailable: true }
      await h.render({ initialTab: 'info' })
      const address = () => h.container.querySelector<HTMLInputElement>('[aria-label="服务地址"]')!
      const mode = () => h.container.querySelector<HTMLSelectElement>('[aria-label="请求方式"]')!
      expect(address().value).toBe('')
      expect(mode().disabled).toBe(true)
      expect(h.container.textContent).toContain('已保存的服务地址无效')
      await h.input('渠道名称', 'Renamed while endpoint unavailable')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[0]?.[0]).not.toHaveProperty('baseUrl')
      expect(h.mocks.save.mock.calls[0]?.[0]).not.toHaveProperty('requestMode')
      await h.input('服务地址', 'https://')
      expect(mode().disabled).toBe(true)
      await h.input('服务地址', 'https://selected.example/v1')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[1]?.[0]).toMatchObject({ baseUrl: 'https://selected.example/v1' })
    })

    it.each([undefined, 'https://key-route.example/v1'])('checks the effective key route before clearing a named channel address (%s)', async (keyEndpoint) => {
      h.provider = 'named-relay'
      h.config.apiKeys = h.config.apiKeys.map((key) => ({ ...key, baseUrl: keyEndpoint }))
      await h.render({ initialTab: 'info' })
      await h.input('服务地址', '')
      await h.click('保存')
      if (keyEndpoint) {
        expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ provider: h.provider, baseUrl: '' }))
      } else {
        expect(h.mocks.save).not.toHaveBeenCalled()
        expect(h.container.textContent).toContain('请填写渠道服务地址，或为启用的密钥设置凭据服务地址。')
      }
    })

    it.each([
      ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
      ['moonshotai', 'https://api.moonshot.cn/v1'],
      ['zhipuai', 'https://open.bigmodel.cn/api/paas/v4'],
      ['minimax', 'https://api.minimax.cn/anthropic'],
      ...OFFICIAL_API_PROVIDER_PRESETS.filter((item) => item.defaultEndpoint
        && !['qwen', 'moonshotai', 'zhipuai', 'minimax'].includes(item.id)).map((item): [string, string] => [item.id, item.defaultEndpoint]),
    ])('prefills and saves the official %s endpoint', async (id, endpoint) => {
      h.provider = id
      h.config = { apiKeys: [], legacyContextWindowOverridesPresent: false }
      await h.render({ fresh: true, initialTab: 'info' })
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="服务地址"]')?.value).toBe(endpoint)
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ provider: id, baseUrl: endpoint }))
    })

    it('updates the connection button in place and links a credential failure back to the editor', async () => {
      await h.render({ initialTab: 'info' })
      const trigger = h.button('测试连接')
      const pending = deferred<{ success: boolean; message: string; checkedAt: number }>()
      h.mocks.test.mockReturnValueOnce(pending.promise)
      await h.click('测试连接')
      expect(trigger.textContent).toBe('正在测试…')
      expect(trigger.disabled).toBe(true)
      await act(async () => pending.resolve({ success: true, message: 'Connection succeeded.', checkedAt: 100 }))
      expect(trigger.textContent).toBe('连接成功')
      expect(trigger.querySelector('svg.lucide-check')).not.toBeNull()
      h.mocks.test.mockRejectedValueOnce(new Error('401 invalid_api_key'))
      await h.click('连接成功')
      expect(trigger.textContent).toBe('重试连接')
      expect(h.container.querySelector('[role="alert"]')?.textContent).toBe('401 invalid_api_key')
      await h.click('检查凭据')
      expect(document.activeElement).toBe(h.button('身份与凭据'))
      expect(h.mocks.test).toHaveBeenCalledTimes(2)
      await h.click('渠道信息')
      await h.input('服务地址', 'https://other.example/v1')
      expect(h.button('测试连接').disabled).toBe(false)
      expect(h.container.querySelector('[role="alert"]')).toBeNull()
    })

    it('keeps an unknown error readable and copyable without guessing at a repair', async () => {
      const message = 'Unknown provider response · request 7396'
      h.mocks.test.mockResolvedValueOnce({ success: false, message, checkedAt: 100 })
      await h.render({ initialTab: 'info' })
      await h.click('测试连接')
      expect(h.container.querySelector('[role="alert"]')?.textContent).toBe(message)
      expect(h.container.textContent).not.toMatch(/检查凭据|检查服务地址/u)
      await h.click('复制错误详情')
      expect(h.mocks.writeClipboard).toHaveBeenCalledWith(message)
      expect(h.mocks.test).toHaveBeenCalledTimes(1)
      await h.click('重试连接')
      expect(h.button('连接成功')).toBeDefined()
      expect(h.container.querySelector('[role="alert"]')).toBeNull()
      expect(h.mocks.test).toHaveBeenCalledTimes(2)
    })

    it.each([false, true])('saves and refreshes an empty-key local channel through the r55 manager (fresh=%s)', async (fresh) => {
      h.config = { displayName: 'Local service', baseUrl: 'http://localhost:11434/v1', authType: 'api_key', apiKeys: [], legacyContextWindowOverridesPresent: false }
      h.mocks.quotas.mockResolvedValue({ generatedAt: 100, channels: [] })
      const onSaved = vi.fn()
      await h.render({ fresh, initialTab: 'info', onSaved })
      await h.input('渠道名称', 'My local service')
      expect(h.container.querySelector('input[type="password"]')).toBeNull()
      await h.click('测试连接')
      expect(h.mocks.test).toHaveBeenLastCalledWith({ provider: h.provider, force: true, draft: { baseUrl: 'http://localhost:11434/v1' } })
      await h.click('模型目录')
      await h.click('刷新模型')
      expect(h.mocks.read).toHaveBeenLastCalledWith(fresh
        ? { provider: h.provider, force: true, draft: { baseUrl: 'http://localhost:11434/v1' } }
        : { provider: h.provider, force: true })
      expect(h.container.textContent).toContain(fresh ? 'preview-model' : 'saved-model')
      expect(h.mocks.save).not.toHaveBeenCalled()

      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledOnce()
      const update = h.mocks.save.mock.calls[0][0] as ProviderConfigUpdate
      expect(update).toMatchObject({ provider: h.provider, displayName: 'My local service', baseUrl: 'http://localhost:11434/v1', authType: 'api_key' })
      for (const field of ['apiKey', 'apiKeyMutations', 'apiKeyOrder', 'deletedApiKeyIds', 'activeApiKeyId', 'oauthAccounts', 'activeOAuthCredentialId']) expect(update).not.toHaveProperty(field)
      expect(onSaved).toHaveBeenCalledWith(h.provider, expect.objectContaining({ apiKeys: [], baseUrl: 'http://localhost:11434/v1' }))
      expect(h.config.apiKeys).toEqual([])

      await h.click('刷新模型')
      expect(h.mocks.read).toHaveBeenLastCalledWith({ provider: h.provider, force: true })
      expect(h.container.textContent).toContain('saved-model')
      expect(h.container.textContent).not.toContain('preview-model')
      expect(h.mocks.save).toHaveBeenCalledOnce()
      expect(h.mocks.login).not.toHaveBeenCalled()
    })

    it.each(['anthropic', 'local-keyed'])('retains the configured key for a local %s channel', async (providerId) => {
      h.provider = providerId
      h.config.baseUrl = 'http://localhost:8082'
      h.config.authType = 'api_key'
      await h.render({ initialTab: 'info' })
      await h.input('服务地址', 'http://127.0.0.1:8082')
      await h.click('测试连接')
      expect(h.mocks.test).toHaveBeenLastCalledWith({ provider: h.provider, force: true, draft: { baseUrl: 'http://127.0.0.1:8082', keyId: 'primary' } })
      await h.click('模型目录')
      await h.click('刷新模型')
      expect(h.mocks.read).toHaveBeenLastCalledWith({ provider: h.provider, force: true, draft: { baseUrl: 'http://127.0.0.1:8082', keyId: 'primary' } })
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ provider: h.provider, authType: 'api_key', baseUrl: 'http://127.0.0.1:8082' }))
      expect(h.mocks.save.mock.calls.at(-1)?.[0]).not.toHaveProperty('apiKeyMutations')
      expect(h.config).toMatchObject({ activeApiKeyId: 'primary', apiKeys: [{ id: 'primary', configured: true }] })
      expect(h.mocks.login).not.toHaveBeenCalled()
    })

    it('adds a mainstream channel from an empty draft with the preset endpoint and default request mode', async () => {
      h.provider = 'deepseek'
      h.config = { apiKeys: [], legacyContextWindowOverridesPresent: false }
      await h.render({ fresh: true, presets: [{ id: h.provider, name: 'DeepSeek' }], name: 'DeepSeek' })
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="服务地址"]')?.value).toBe('https://api.deepseek.com')
      expect(h.container.querySelector<HTMLSelectElement>('select[aria-label="请求方式"]')?.value).toBe('streaming')
      await h.click('身份与凭据')
      await h.click('＋ 添加密钥')
      await h.input('密钥内容', 'draft-secret')
      await h.click('添加到草稿')
      await h.click('渠道信息')
      await h.click('测试连接')
      const request = { provider: h.provider, force: true, draft: { baseUrl: 'https://api.deepseek.com', apiKey: 'draft-secret' } }
      expect(h.mocks.test).toHaveBeenLastCalledWith(request)
      await h.click('选择模型')
      expect(h.mocks.read).toHaveBeenLastCalledWith(request)
      expect(h.container.textContent).toContain('preview-model')
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({
        provider: h.provider,
        displayName: 'DeepSeek',
        baseUrl: request.draft.baseUrl,
        apiKeyMutations: [expect.objectContaining({ action: 'replace', apiKey: 'draft-secret' })],
      }))
      expect(h.mocks.save.mock.calls[0][0]).not.toHaveProperty('compatibility')
    })

    it('supports keyboard arrow navigation and roving tabindex across the 4 channel tabs', async () => {
      await h.render({ initialTab: 'info' })
      const tablist = h.container.querySelector<HTMLDivElement>('[role="tablist"]')!
      const tabs = () => [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      expect(tabs().map((item) => item.textContent)).toEqual(['渠道信息', '身份与凭据', '模型目录', '额度与账务'])
      expect(tabs().map((item) => item.tabIndex)).toEqual([0, -1, -1, -1])
      await act(async () => { tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
      expect(tabs().map((item) => item.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'false'])
      expect(document.activeElement).toBe(tabs()[1])
      await act(async () => { tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
      expect(tabs().map((item) => item.getAttribute('aria-selected'))).toEqual(['false', 'false', 'false', 'true'])
      expect(document.activeElement).toBe(tabs()[3])
    })

    it('keeps the initial dialog anchor, per-tab scroll positions, draft, and catalog pagination while navigating', async () => {
      h.mocks.read.mockResolvedValue(h.catalog(Array.from({ length: 140 }, (_, i) => `version-${i}`)))
      await h.render({ initialTab: 'info' })
      const panel = () => h.container.querySelector<HTMLElement>('#channel-panel')!
      const dialog = h.container.querySelector<HTMLElement>('.hbs-channel')!
      const top = dialog.style.getPropertyValue('--channel-top')
      expect(top).toBeTruthy()
      expect(dialog.querySelector('.hbs-channel__header')?.contains(h.button('启用渠道'))).toBe(true)
      await h.input('渠道名称', 'Unsaved draft')
      panel().scrollTop = 30
      await h.click('模型目录')
      expect(panel().scrollTop).toBe(0)
      const list = () => h.container.querySelector<HTMLElement>('.prototype-api-models__list')!
      const filter = () => h.container.querySelector<HTMLInputElement>('.prototype-api-models__search input')!
      await h.input(filter().getAttribute('aria-label')!, 'version')
      await h.click('下一页')
      list().scrollTop = 85
      panel().scrollTop = 60
      await h.click('身份与凭据')
      panel().scrollTop = 110
      await act(async () => h.container.querySelector<HTMLButtonElement>('.hbs-channel__member-main')!.click())
      expect(panel().scrollTop).toBe(0)
      await h.click('返回渠道管理')
      expect(panel().scrollTop).toBe(110)
      await h.click('渠道信息')
      expect(panel().scrollTop).toBe(30)
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="渠道名称"]')?.value).toBe('Unsaved draft')
      await h.click('模型目录')
      expect(filter().value).toBe('version')
      expect(h.container.querySelector('.prototype-api-models__pager')?.textContent).toContain('2 / 2')
      expect(panel().scrollTop).toBe(60)
      expect(list().scrollTop).toBe(85)
      await h.click('上一页')
      expect(list().scrollTop).toBe(0)
      expect(dialog.style.getPropertyValue('--channel-top')).toBe(top)
      expect(h.mocks.test).not.toHaveBeenCalled()
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it('previews only affected references when disabling, including explicit task and tier bindings', async () => {
      const target = { provider: h.provider, modelId: 'saved-model' }
      const getAuxiliaryRouting = vi.fn().mockResolvedValue({
        settings: {
          default: { mode: 'original' }, groups: [], modelTiers: { fast: target },
          tasks: {
            dream: { mode: 'original' }, research: { mode: 'original' }, discovery: { mode: 'original' },
            compaction: { mode: 'original' }, prediction: { mode: 'model', target },
          },
          routes: [{ capability: 'text.generate', taskId: 'summary', mode: 'model', target }],
        },
        modalities: { 'image.generate': { provider: h.provider }, 'video.generate': { provider: 'unrelated' } },
      })
      const loadAgentProfiles = vi.fn().mockResolvedValue([{ backendType: 'native_agent', apiProvider: h.provider, name: 'Test persona' }])
      Object.assign(window.workbench, { getAuxiliaryRouting, loadAgentProfiles })
      await h.render({ initialTab: 'info' })
      expect(getAuxiliaryRouting).not.toHaveBeenCalled()
      await h.click('启用渠道')
      const notice = h.container.querySelector('.hbs-channel__notice')
      for (const item of ['Test persona', 'summary', '输入预测', '快速', '图像生成']) expect(notice?.textContent).toContain(item)
      expect(notice?.textContent).not.toContain('视频生成')
      expect(h.mocks.test).not.toHaveBeenCalled()
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it.each([
      ['google', 'https://generativelanguage.googleapis.com/v1beta'],
      ['google-vertex', 'https://aiplatform.googleapis.com/v1/projects/demo/locations/global/endpoints/openapi'],
    ])('saves the Gemini protocol independently of the request mode on %s', async (id, baseUrl) => {
      h.provider = id
      h.config = { ...h.config, baseUrl }
      await h.render({ initialTab: 'info' })
      const select = () => h.container.querySelector('option[value="google_interactions"]')!.closest('select')!
      expect([...select().options].map(option => option.value)).toEqual(['auto', 'google_interactions', 'google_generate_content'])
      for (const openaiProtocol of ['google_generate_content', 'google_interactions', 'auto']) {
        await h.selectOption(select(), openaiProtocol)
        await h.click('保存')
        expect(h.mocks.save.mock.calls.at(-1)?.[0]).toMatchObject({ provider: id, openaiProtocol })
        expect(select().value).toBe(openaiProtocol)
      }
    })

    it.each([
      ['openai', 'https://api.openai.com/v1'],
      ['google', 'https://generativelanguage.googleapis.com/v1beta'],
      ['google-vertex', 'https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1/endpoints/openapi'],
    ])('saves and clears an output override on %s API channels', async (id, baseUrl) => {
      h.provider = id
      h.config = { ...h.config, baseUrl }
      await h.render({ initialTab: 'info' })
      const field = h.container.querySelector<HTMLInputElement>('input[aria-label="最大输出令牌数"]')!
      expect(field.value).toBe('')
      expect(field.placeholder).toBe('按模型自动')
      expect(field.getAttribute('min')).toBe('1')
      await h.input('最大输出令牌数', '0')
      await h.click('保存')
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.input('最大输出令牌数', '24000')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[0]?.[0]).toMatchObject({ provider: id, maxTokens: 24_000 })
      await h.input('最大输出令牌数', '')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[1]?.[0]).toMatchObject({ provider: id, maxTokens: null })
    })

    it('keeps unverified subscription limits opt-in with keyboard-accessible help in the same row', async () => {
      h.provider = 'openai-codex'
      h.config = { ...h.config, authType: 'oauth', apiKeys: [] }
      await h.render({ initialTab: 'info' })
      const limit = h.container.querySelector<HTMLInputElement>('input[aria-label="最大输出令牌数"]')!
      expect(limit.closest('details')).toBeNull()
      expect(limit.getAttribute('aria-description')).toContain('尚未验证')
      const hint = limit.closest('.hbs-channel__field')!.querySelector<HTMLButtonElement>('button')!
      await act(async () => hint.focus())
      expect(h.container.querySelector('[role="tooltip"]')?.textContent).toContain('尚未验证')
      expect(limit.value).toBe('')
      await h.input('最大输出令牌数', '456')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ maxTokens: 456 }))
    })

    it('keeps an unreadable request mode untouched until the user chooses its replacement', async () => {
      h.config = { ...h.config, requestModesByEndpoint: {}, requestModeIssues: { invalidEndpointKeys: [providerRequestEndpointKey(h.provider, h.config.baseUrl)] } }
      await h.render({ initialTab: 'info' })
      const mode = () => h.container.querySelector<HTMLSelectElement>('[aria-label="请求方式"]')!
      expect(mode().value).toBe('')
      expect(mode().disabled).toBe(false)
      await h.input('渠道名称', 'Renamed')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[0]?.[0]).not.toHaveProperty('requestMode')
      expect(mode().value).toBe('')
      await h.selectOption(mode(), 'streaming')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[1]?.[0]).toMatchObject({ requestMode: 'streaming' })
    })

    it('saves request mode for the active endpoint and restores its choice after visiting another endpoint', async () => {
      await h.render({ initialTab: 'info' })
      const select = () => h.container.querySelector<HTMLSelectElement>('[aria-label="请求方式"]')!
      expect(select().value).toBe('streaming')
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select(), 'non_streaming')
        select().dispatchEvent(new Event('change', { bubbles: true }))
      })
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'https://saved.example/v1', requestMode: 'non_streaming' }))
      await h.input('服务地址', 'https://other.example/v1')
      expect(select().value).toBe('streaming')
      await h.click('保存')
      await h.input('服务地址', 'https://saved.example/v1')
      expect(select().value).toBe('non_streaming')
      await h.click('保存')
      expect(h.config.requestModesByEndpoint).toHaveProperty(providerRequestEndpointKey(h.provider, h.config.baseUrl), 'non_streaming')
    })

    it('omits an immutable streaming selector and lets the user repair an invalid saved preference', async () => {
      h.provider = 'openai-codex'; h.config = { ...h.config, authType: 'oauth' }
      await h.render({ initialTab: 'info' })
      expect(h.container.querySelector('[aria-label="请求方式"]')).toBeNull()
      expect(h.container.querySelector('[aria-label="API 协议"]')).toBeNull()
      await h.remountRoot()
      h.config.requestModesByEndpoint = { [providerRequestEndpointKey(h.provider, h.config.baseUrl)]: 'non_streaming' }
      await h.render({ initialTab: 'info' })
      const mode = h.container.querySelector<HTMLSelectElement>('select[aria-label="请求方式"]')!
      expect(mode.value).toBe('')
      await h.selectOption(mode, 'streaming')
      expect(h.container.querySelector('[aria-label="请求方式"]')).toBeNull()
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ requestMode: 'streaming' }))
    })

    it('resolves official brand icons for all 14 presets including GLM, Kimi, Xiaomi MiMo, Qwen, and Vertex AI', () => {
      const resolved = Object.fromEntries(
        OFFICIAL_API_PROVIDER_PRESETS.map(preset => [preset.id, providerReferenceIcon(preset.id)?.key]),
      )
      expect(resolved).toEqual({
        deepseek: 'deepseek',
        openai: 'openai',
        anthropic: 'anthropic',
        google: 'gemini',
        xai: 'xai',
        qwen: 'qwen',
        moonshotai: 'kimi',
        zhipuai: 'zhipu',
        minimax: 'minimax',
        volcengine: 'volcengine',
        tencent_hunyuan: 'hunyuan',
        xiaomi_mimo: 'xiaomimimo',
        meta_muse: 'meta',
        'google-vertex': 'vertexai',
      })
    })

    it('replaces the channel avatar on click with automatic proportional scaling and restores the default icon', async () => {
      const drawImage = vi.fn()
      const clearRect = vi.fn()
      const fakeDataUrl = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='
      const bitmapClose = vi.fn()
      vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 800, height: 400, close: bitmapClose }))
      const originalCreateElement = document.createElement.bind(document)
      const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
        if (tagName.toLowerCase() === 'canvas') {
          const canvas = originalCreateElement('canvas')
          Object.defineProperty(canvas, 'getContext', {
            value: () => ({ imageSmoothingEnabled: false, imageSmoothingQuality: 'low', clearRect, drawImage }),
          })
          Object.defineProperty(canvas, 'toDataURL', {
            value: () => fakeDataUrl,
          })
          return canvas
        }
        return originalCreateElement(tagName, options)
      }) as typeof document.createElement)

      try {
        await h.render({ initialTab: 'info' })
        const trigger = h.container.querySelector<HTMLButtonElement>('button[aria-label="上传渠道图标"]')!
        expect(trigger).not.toBeNull()
        const fileInput = h.container.querySelector<HTMLInputElement>('input.hbs-channel__file-input[type="file"]')!
        const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => undefined)
        await act(async () => { trigger.click() })
        expect(clickSpy).toHaveBeenCalledOnce()

        const file = new File([new Uint8Array([1, 2, 3])], 'vendor-logo.png', { type: 'image/png' })
        Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] })
        await act(async () => {
          fileInput.dispatchEvent(new Event('change', { bubbles: true }))
        })

        // 800x400 downscaled proportionally into 256x256 centered square: drawWidth=256, drawHeight=128, offsetX=0, offsetY=64
        expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 64, 256, 128)
        expect(bitmapClose).toHaveBeenCalledOnce()
        expect(h.container.querySelector<HTMLImageElement>('.hbs-channel__mark img')?.getAttribute('src')).toBe(fakeDataUrl)

        await h.click('保存')
        expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ customIcon: fakeDataUrl }))

        await act(async () => {
          setProviderCustomIcon(h.provider, { customIcon: fakeDataUrl, displayName: 'My channel' })
        })
        await h.renderRaw(<ProviderIcon provider={`${h.provider} My channel`} variant="color" size={18} />)
        expect(h.container.querySelector('img')?.getAttribute('src')).toBe(fakeDataUrl)

        await h.render({ initialTab: 'info' })
        await h.click('恢复默认图标')
        expect(h.container.querySelector<HTMLImageElement>('.hbs-channel__mark img')).toBeNull()
        await h.click('保存')
        expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ customIcon: null }))
      } finally {
        await act(async () => { setProviderCustomIcon(h.provider, null) })
        createElementSpy.mockRestore()
        vi.unstubAllGlobals()
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
      }
    })
  })
})
