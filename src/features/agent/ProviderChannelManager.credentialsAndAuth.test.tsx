// SPDX-License-Identifier: MPL-2.0
import {
  SERVICE_ACCOUNT_JSON,
  deferred,
  useChannelManagerHarness,
} from './test-support/channel-manager-harness'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderConfigUpdate } from '@shared/contracts/providerConfig'
import type { ProviderConnectionTestResult } from '@shared/providers/providerModelCatalog'
import type { ProviderOAuthLoginResult } from '@shared/providers/providerOAuth'
import { useWorkbenchStore } from '@/store'

describe('ProviderChannelManager — credentials, Vertex service accounts, and OAuth', () => {
  const h = useChannelManagerHarness()

  describe('API keys, rotation pool, and Vertex service accounts', () => {
    it('never tests or saves a plan key against a metered address', async () => {
      h.provider = 'qwen_token_plan'
      h.config.baseUrl = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
      await h.render()
      await h.click('渠道信息')
      await h.input('服务地址', 'https://dashscope.aliyuncs.com/compatible-mode/v1')
      await h.click('测试连接')
      expect(h.mocks.test).not.toHaveBeenCalled()
      await h.click('保存')
      expect(h.mocks.save).not.toHaveBeenCalled()
      expect(h.container.textContent).toContain('服务地址与订阅套餐不匹配')
    })

    it('edits the shared quota label only on a direct Token Plan endpoint', async () => {
      h.config.baseUrl = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
      await h.render()
      await h.click('编辑密钥 · Primary')
      await h.input('Token Plan 额度组（可选）', ' seat one ')
      await h.click('保存密钥')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({
        apiKeyMutations: [expect.objectContaining({ action: 'preserve', id: 'primary', quotaGroup: 'seat one' })],
      }))
    })

    it('shows a saved key hint and copies through Host while editing still preserves an empty secret', async () => {
      h.config.apiKeys[0].maskedKey = 'sk-abc••••••••wxyz'
      await h.render()
      expect(h.container.textContent).toContain('sk-abc••••••••wxyz')
      expect(h.container.querySelectorAll('.hbs-channel__key-actions button')).toHaveLength(3)
      expect(h.button('编辑密钥 · Primary').getAttribute('data-hbs-tooltip')).toBe('编辑密钥')
      await h.click('复制密钥 · Primary')
      expect(h.mocks.copySavedKey).toHaveBeenCalledExactlyOnceWith({ provider: h.provider, keyId: 'primary' })
      expect(h.mocks.writeClipboard).not.toHaveBeenCalled()
      expect(h.button('已复制 · Primary')).toBeDefined()
      await h.click('编辑密钥 · Primary')
      expect(h.container.textContent).not.toContain('Token Plan')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="密钥内容"]')?.value).toBe('')
      await h.input('密钥名称', 'Renamed')
      await h.click('保存密钥')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ apiKeyMutations: [expect.objectContaining({ action: 'preserve', id: 'primary', name: 'Renamed' })] }))
      expect(JSON.stringify(h.mocks.save.mock.calls)).not.toContain('sk-abc')
    })

    it('copies a pending replacement instead of the saved value and reports failed stored-key copies', async () => {
      const addToast = vi.spyOn(useWorkbenchStore.getState(), 'addToast')
      try {
        h.mocks.copySavedKey.mockRejectedValueOnce(new Error('clipboard unavailable'))
        await h.render()
        await h.click('复制密钥 · Primary')
        expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: '复制 API 密钥失败' }))
        expect(h.button('复制密钥 · Primary')).toBeDefined()
        await h.click('编辑密钥 · Primary')
        await h.input('密钥内容', 'sk-replacement-secret-5678')
        expect(h.container.querySelector('.hbs-channel__member-main')?.textContent).toContain('sk-rep••••••••5678')
        await h.click('复制密钥 · Primary')
        expect(h.mocks.writeClipboard).toHaveBeenCalledExactlyOnceWith('sk-replacement-secret-5678')
        expect(h.mocks.copySavedKey).toHaveBeenCalledTimes(1)
        await h.click('取消')
        expect(h.container.querySelector('input[type="password"]')).toBeNull()
        expect(h.mocks.save).not.toHaveBeenCalled()
      } finally {
        addToast.mockRestore()
      }
    })

    it('confirms removal, allows cancelling the draft, and deletes only on save', async () => {
      await h.render()
      await h.click('删除密钥 · Primary')
      expect(h.confirmation()?.textContent).toContain('保存后')
      await h.decide('cancel')
      expect(h.container.querySelectorAll('.hbs-channel__member')).toHaveLength(1)
      await h.click('删除密钥 · Primary')
      await h.decide('confirm')
      expect(h.container.querySelectorAll('.hbs-channel__member')).toHaveLength(0)
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.click('取消编辑')
      expect(h.container.querySelectorAll('.hbs-channel__member')).toHaveLength(1)
      await h.click('删除密钥 · Primary')
      await h.decide('confirm')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ deletedApiKeyIds: ['primary'], apiKeyMutations: [] }))
    })

    it('cancels an old removal on reorder and deletes the named draft only once on retry', async () => {
      h.config = { ...h.config, keyRotationMode: 'failover', apiKeys: [...h.config.apiKeys, { id: 'backup', name: 'Backup', enabled: true, configured: true }] }
      await h.render()
      await h.click('删除密钥 · Primary')
      expect(h.confirmation()?.textContent).toContain('Primary')
      await h.click('上移 Backup')
      expect(h.confirmation()).toBeNull()
      expect(h.container.querySelectorAll('.hbs-channel__member')).toHaveLength(2)
      await h.click('删除密钥 · Primary')
      await h.click('删除密钥 · Primary')
      await h.decide('confirm')
      expect(h.container.querySelector('.hbs-channel__member')?.textContent).toContain('Backup')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledOnce()
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ deletedApiKeyIds: ['primary'], apiKeyOrder: ['backup'] }))
    })

    it('keeps the credential address editable after clearing its only destination', async () => {
      h.provider = 'named-relay'
      h.config.baseUrl = ''
      h.config.apiKeys = h.config.apiKeys.map((key) => ({ ...key, baseUrl: 'https://old.example/v1' }))
      await h.render({ initialTab: 'credentials' })
      await h.click('编辑密钥 · Primary')
      await h.input('凭据服务地址', '')
      await h.click('保存密钥')
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.input('凭据服务地址', 'https://chosen.example/v1')
      await h.click('保存密钥')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({
        apiKeyMutations: [expect.objectContaining({ id: 'primary', baseUrl: 'https://chosen.example/v1' })],
      }))
    })

    it('keeps an unavailable credential state visible and saves unrelated provider edits without credential intent', async () => {
      h.config = { ...h.config, apiKeys: [], apiKeysUnavailable: true }
      h.mocks.refreshAvailableModels.mockRejectedValueOnce(new Error('model refresh unavailable'))
      const onSaved = vi.fn()
      await h.render({ onSaved })
      expect(h.container.textContent).toContain('暂时无法读取凭据状态。')
      expect(h.container.textContent).not.toContain('尚未添加密钥。')
      await h.click('渠道信息')
      await h.input('渠道名称', 'Renamed while offline')
      await h.click('保存')
      const update = h.mocks.save.mock.calls[0]?.[0]
      expect(update).toMatchObject({ displayName: 'Renamed while offline' })
      expect(update).not.toHaveProperty('apiKeyMutations')
      expect(update).not.toHaveProperty('activeApiKeyId')
      expect(onSaved).toHaveBeenCalledWith(h.provider, expect.objectContaining({ displayName: 'Renamed while offline', apiKeysUnavailable: true }))
      expect(h.container.querySelector('[role="alert"]')).toBeNull()
    })

    it('keeps a slow credential test attached to the credential that was tested', async () => {
      h.config.apiKeys = [...h.config.apiKeys, { id: 'second', name: 'Second', enabled: true, configured: true }]
      const first = deferred<ProviderConnectionTestResult>()
      h.mocks.test.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ success: false, message: 'Rejected', checkedAt: 200 })
      await h.render({ initialTab: 'credentials' })
      await h.click('编辑密钥 · Primary')
      await h.click('测试连接')
      await h.click('编辑密钥 · Second')
      expect(h.button('测试连接').disabled).toBe(false)
      await act(async () => first.resolve({ success: true, modelCount: 2, message: 'Read catalog', checkedAt: 100 }))
      expect(h.container.textContent).not.toContain('已读取模型目录')
      await h.click('测试连接')
      expect(h.button('重试连接')).toBeDefined()
      expect(h.container.querySelector('[role="alert"]')?.textContent).toBe('Rejected')
      await h.click('编辑密钥 · Primary')
      expect(h.container.textContent).toContain('已读取模型目录')
    })

    it('protects a changed credential draft when the channel dialog is dismissed', async () => {
      const close = vi.fn()
      await h.render({ fresh: true, initialTab: 'credentials', onClose: close })
      await h.click('＋ 添加密钥')
      await h.input('密钥内容', 'unsaved-fixture')
      await h.click('关闭')
      expect(h.confirmation()?.textContent).toContain('放弃未保存的渠道设置？')
      expect(h.confirmation()?.textContent).not.toContain('unsaved-fixture')
      await h.decide('cancel')
      expect(close).not.toHaveBeenCalled()
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="密钥内容"]')?.value).toBe('unsaved-fixture')
      await h.click('关闭')
      await h.decide('confirm')
      expect(close).toHaveBeenCalledOnce()
    })

    it('saves a standalone Doubao Voice key without offering a chat protocol, endpoint override or chat probe', async () => {
      h.provider = 'doubao_voice'
      h.config = { displayName: '豆包语音', apiKeys: [], legacyContextWindowOverridesPresent: false }
      await h.render({ fresh: true, initialTab: 'info' })
      expect(h.container.textContent).toContain('豆包语音控制台')
      expect(h.container.textContent).not.toContain('测试连接')
      expect(h.container.querySelector('input[aria-label="服务地址"]')).toBeNull()
      await h.click('身份与凭据')
      await h.click('＋ 添加密钥')
      expect(h.container.textContent).toContain('获取密钥')
      await h.input('密钥内容', 'speech-only-fixture')
      await h.click('添加到草稿')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'doubao_voice', baseUrl: 'https://openspeech.bytedance.com/api/v3',
        apiKeyMutations: [expect.objectContaining({ apiKey: 'speech-only-fixture' })],
        modelPolicy: expect.objectContaining({ selection: { preset: 'recommended' } }),
      }))
    })

    it('imports a Vertex service account into the secret write intent and fills its Cloud project endpoint', async () => {
      h.provider = 'google-vertex'
      h.config = { displayName: 'Vertex AI', apiKeys: [], legacyContextWindowOverridesPresent: false }
      await h.render({ fresh: true, initialTab: 'credentials' })
      await h.click('＋ 添加密钥')
      const contents = SERVICE_ACCOUNT_JSON
      expect(h.container.querySelector<HTMLInputElement>('input[type="file"]')?.hidden).toBe(true)
      const importButton = h.button('导入服务账号 JSON')
      const revealButton = h.button('显示密钥')
      expect(h.container.querySelectorAll('button[aria-label="导入服务账号 JSON"]')).toHaveLength(1)
      expect(importButton.closest('.hbs-channel__secret')?.contains(revealButton)).toBe(true)
      expect(importButton.compareDocumentPosition(revealButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const pickerClick = vi.spyOn(h.container.querySelector<HTMLInputElement>('input[type="file"]')!, 'click')
      await h.click('导入服务账号 JSON')
      expect(pickerClick).toHaveBeenCalledOnce()
      await h.importJson(contents)
      expect(h.container.textContent).toContain('service-account.json')
      await h.click('添加到草稿')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'google-vertex',
        baseUrl: 'https://aiplatform.googleapis.com/v1/projects/my-cloud-project/locations/global/endpoints/openapi',
        apiKeyMutations: [expect.objectContaining({ action: 'replace', apiKey: contents })],
      }))
      expect(h.container.textContent).not.toContain(contents)
      expect(h.container.querySelector('[aria-label="密钥内容"]')).toBeNull()
    })

    it('keeps credential visibility inside the field and resets it when changing identities', async () => {
      h.config.apiKeys.push({ id: 'backup', name: 'Backup', enabled: true, configured: true })
      await h.render()
      await h.click('编辑密钥 · Primary')
      await h.input('密钥内容', 'draft-secret')
      const field = () => h.container.querySelector<HTMLInputElement>('[aria-label="密钥内容"]')!
      expect(field().type).toBe('password')
      expect(field().parentElement?.contains(h.button('显示密钥'))).toBe(true)
      await h.click('显示密钥')
      expect(field().type).toBe('text')
      expect(h.button('隐藏密钥').getAttribute('aria-pressed')).toBe('true')
      const backup = [...h.container.querySelectorAll('.hbs-channel__member')].find((row) => row.textContent?.includes('Backup'))!
      await act(async () => backup.querySelector<HTMLButtonElement>('[aria-label="编辑密钥 · Backup"]')!.click())
      expect(field().type).toBe('password')
      expect(field().value).toBe('')
      await h.click('保存密钥')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({
        apiKeyMutations: [
          expect.objectContaining({ id: 'primary', action: 'replace', apiKey: 'draft-secret' }),
          expect.objectContaining({ id: 'backup', action: 'preserve' }),
        ],
      }))
    })

    it('rejects incomplete JSON without overwriting the credential and clears the error on correction', async () => {
      h.provider = 'google-vertex'
      await h.render()
      await h.click('编辑密钥 · Primary')
      await h.input('密钥内容', 'existing-draft-key')
      await h.importJson(JSON.stringify({ type: 'service_account', private_key: 'do-not-echo-this' }))
      expect(h.container.querySelector('[role="alert"]')?.textContent).toContain('完整私钥文件')
      expect(h.container.textContent).not.toContain('do-not-echo-this')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="密钥内容"]')?.value).toBe('existing-draft-key')
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.input('密钥内容', 'corrected-key')
      expect(h.container.querySelector('[role="alert"]')).toBeNull()
      await h.click('保存密钥')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ apiKeyMutations: [expect.objectContaining({ apiKey: 'corrected-key' })] }))
    })

    it('keeps a chosen regional project when importing another service account', async () => {
      h.provider = 'google-vertex'
      const regional = 'https://europe-west4-aiplatform.googleapis.com/v1/projects/authorized-project/locations/europe-west4/endpoints/openapi'
      h.config.baseUrl = regional
      await h.render(); await h.click('编辑密钥 · Primary'); await h.click('显示密钥')
      await h.importJson(SERVICE_ACCOUNT_JSON)
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="密钥内容"]')?.type).toBe('password')
      await h.click('测试连接')
      expect(h.mocks.test).toHaveBeenLastCalledWith({ provider: h.provider, force: true, draft: { baseUrl: regional, apiKey: SERVICE_ACCOUNT_JSON } })
      await h.click('渠道信息')
      expect(h.container.querySelector('.hbs-channel__project')?.textContent).toBe('authorized-project / europe-west4')
      await h.click('编辑完整地址')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="服务地址"]')?.value).toBe(regional)
    })

    it('copies and edits the exact official Vertex URL, cancels locally, and calls out a changed project before saving', async () => {
      h.provider = 'google-vertex'
      const url = 'https://aiplatform.googleapis.com/v1beta1/projects/old-project/locations/global/endpoints/openapi/'
      const next = url.replace('old-project', 'new-project')
      h.config.baseUrl = url
      const onClose = vi.fn()
      await h.render({ initialTab: 'info', onClose })
      expect(h.container.querySelector('.hbs-channel__project')?.textContent).toBe('old-project / global')
      expect(h.container.querySelector('input[aria-label="服务地址"]')).toBeNull()
      await h.click('复制完整地址')
      expect(h.mocks.writeClipboard).toHaveBeenCalledWith(url)
      await h.input('渠道名称', 'New channel name')
      await h.click('编辑完整地址')
      const field = () => h.container.querySelector<HTMLInputElement>('input[aria-label="服务地址"]')!
      expect(field().value).toBe(url)
      expect(document.activeElement).toBe(field())
      await h.input('服务地址', next)
      const warning = () => h.container.querySelector('.hbs-channel__project-changes')?.textContent
      expect(warning()).toBe('项目将从 old-project 改为 new-project，扣费归属可能改变。')
      await act(async () => { field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })) })
      expect(field().value).toBe(next)
      await act(async () => { field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(warning()).toBeUndefined()
      expect(document.activeElement).toBe(h.button('编辑完整地址'))
      expect(onClose).not.toHaveBeenCalled()
      await h.click('编辑完整地址')
      expect(field().value).toBe(url)
      await h.input('服务地址', next)
      await act(async () => { field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
      expect(h.container.querySelector('.hbs-channel__project')?.textContent).toBe('new-project / global')
      await h.click('身份与凭据')
      expect(warning()).toContain('old-project')
      expect(h.mocks.test).not.toHaveBeenCalled()
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: next, displayName: 'New channel name' }))
      expect(warning()).toBeUndefined()
    })

    it.each([
      'https://gateway.example/v1/projects/sample/locations/global/endpoints/openapi',
      'https://aiplatform.googleapis.com/v1/projects/sample/locations/eu/endpoints/openapi',
      'https://aiplatform.googleapis.com/v1/projects/sample/locations/global/endpoints/openapi?custom=1',
    ])('leaves unrecognized Vertex addresses intact and editable (%s)', async baseUrl => {
      h.provider = 'google-vertex'
      h.config.baseUrl = baseUrl
      await h.render({ initialTab: 'info' })
      expect(h.container.querySelector('.hbs-channel__project')).toBeNull()
      expect(h.container.querySelector<HTMLInputElement>('input[aria-label="服务地址"]')?.value).toBe(baseUrl)
      await h.input('渠道名称', 'Keep address')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ baseUrl }))
      expect(h.mocks.test).not.toHaveBeenCalled()
    })

    it('opens the endpoint on a project error without overwriting the full draft', async () => {
      h.provider = 'google-vertex'
      h.config.baseUrl = 'https://aiplatform.googleapis.com/v1/projects/sample/locations/global/endpoints/openapi'
      h.mocks.test.mockRejectedValueOnce(new Error('google_vertex_endpoint_invalid'))
      await h.render({ initialTab: 'info' })
      await h.click('测试连接')
      await h.click('检查服务地址')
      const input = h.container.querySelector<HTMLInputElement>('input[aria-label="服务地址"]')!
      expect(input.value).toBe(h.config.baseUrl)
      expect(document.activeElement).toBe(input)
      expect(h.mocks.test).toHaveBeenCalledTimes(1)
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it('warns on a credential-specific Vertex project change without guessing a shared project', async () => {
      h.provider = 'google-vertex'
      const url = 'https://aiplatform.googleapis.com/v1/projects/default/locations/global/endpoints/openapi'
      h.config.baseUrl = url
      h.config.apiKeys[0]!.baseUrl = url.replace('default', 'old-project')
      await h.render({ initialTab: 'info' })
      expect(h.container.querySelector('.hbs-channel__project')).toBeNull()
      await h.click('身份与凭据')
      await h.click('编辑密钥 · Primary')
      await h.input('凭据服务地址', url.replace('default', 'new-project'))
      expect(h.container.querySelector('.hbs-channel__card .hbs-channel__project-changes')?.textContent)
        .toBe('Primary · 项目将从 old-project 改为 new-project，扣费归属可能改变。')
      expect(h.mocks.save).not.toHaveBeenCalled()
      await h.click('取消')
      expect(h.container.querySelector('.hbs-channel__project-changes')).toBeNull()
    })

    it.each(['manual edit', 'cancel'])('does not apply a late JSON import after %s', async (action) => {
      h.provider = 'google-vertex'
      h.config = { displayName: 'Vertex AI', apiKeys: [], legacyContextWindowOverridesPresent: false }
      await h.render({ fresh: true, initialTab: 'credentials' })
      await h.click('＋ 添加密钥')
      const reading = deferred<string>()
      await h.importJson(reading.promise)
      expect(h.button('添加到草稿').disabled).toBe(true)
      if (action === 'manual edit') await h.input('密钥内容', 'newer-key')
      else {
        await h.click('取消')
        await h.click('＋ 添加密钥')
      }
      await act(async () => reading.resolve(SERVICE_ACCOUNT_JSON))
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="密钥内容"]')?.value).toBe(action === 'manual edit' ? 'newer-key' : '')
      expect(h.container.textContent).not.toContain('service-account.json')
      await h.click('渠道信息')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="服务地址"]')?.value).toBe('')
      expect(h.mocks.save).not.toHaveBeenCalled()
    })

    it.each(['api_key', 'oauth'] as const)('uses ordered preference and leaves round-robin identity to runtime metadata (%s)', async (authType) => {
      const members = [{ id: 'backup', name: 'Backup', enabled: true }, { id: 'primary', name: 'Primary', enabled: true }]
      h.config = {
        ...h.config,
        authType,
        keyRotationMode: 'failover',
        ...(authType === 'oauth'
          ? { apiKeys: [], oauthAccounts: members, activeOAuthCredentialId: 'primary' }
          : { apiKeys: members.map((member) => ({ ...member, configured: true as const })), activeApiKeyId: 'primary' }),
      }
      if (authType === 'oauth') h.provider = 'openai-codex'
      await h.render()
      const badgeOwner = () => h.container.querySelector('.hbs-channel__member .hbs-channel__badge')?.closest('.hbs-channel__member')?.querySelector('strong')?.textContent
      expect(badgeOwner()).toBe('Backup')
      await act(async () => [...h.container.querySelectorAll<HTMLButtonElement>('.hbs-channel__member-main')].find((row) => row.textContent?.includes('Primary'))!.click())
      await h.click('优先使用')
      await h.click('返回渠道管理')
      expect(badgeOwner()).toBe('Primary')
      await h.click('保存')
      const update = h.mocks.save.mock.calls.at(-1)![0] as ProviderConfigUpdate
      expect(authType === 'oauth' ? update.oauthAccounts?.map((account) => account.id) : update.apiKeyOrder).toEqual(['primary', 'backup'])
      expect(authType === 'oauth' ? update.activeOAuthCredentialId : update.activeApiKeyId).toBeUndefined()
      expect(authType === 'oauth' ? h.config.activeOAuthCredentialId : h.config.activeApiKeyId).toBe('primary')
      await h.click('上移 Backup')
      expect(badgeOwner()).toBe('Backup')
      await act(async () => h.container.querySelector<HTMLInputElement>('input[value="round_robin"]')!.click())
      expect(badgeOwner()).toBeUndefined()
      await act(async () => [...h.container.querySelectorAll<HTMLButtonElement>('.hbs-channel__member-main')].find((row) => row.textContent?.includes('Primary'))!.click())
      const labels = [...h.container.querySelectorAll('button')].map((button) => button.textContent?.trim())
      expect(labels).not.toContain('当前选择')
      expect(labels).not.toContain('优先使用')
      expect(labels).not.toContain('固定使用')
      await h.click('返回渠道管理')
      await act(async () => h.container.querySelector<HTMLInputElement>('input[value="manual"]')!.click())
      expect(badgeOwner()).toBe('Primary')
      expect(h.container.querySelector('.hbs-channel__member .hbs-channel__badge')?.textContent).toBe('固定')
    })

    it('saves keys against the saved endpoint while retaining connection and strategy drafts', async () => {
      await h.render({ initialTab: 'info' })
      await h.input('渠道名称', 'Draft name')
      await h.input('服务地址', 'https://draft.example/v1')
      await h.click('身份与凭据')
      await h.click('＋ 添加密钥')
      await act(async () => h.container.querySelector<HTMLInputElement>('input[value="round_robin"]')!.click())
      await h.input('密钥内容', 'new-secret')
      await h.click('保存密钥')
      const update = h.mocks.save.mock.calls[0][0]
      expect(update).toEqual(expect.objectContaining({
        provider: h.provider,
        activeApiKeyId: 'primary',
        apiKeyMutations: [expect.objectContaining({ action: 'preserve', id: 'primary' }), expect.objectContaining({ action: 'replace', apiKey: 'new-secret' })],
      }))
      for (const field of ['baseUrl', 'displayName', 'keyRotationMode', 'credentialPool', 'modelAllowlist', 'modelAllowlistMode']) expect(update).not.toHaveProperty(field)
      expect(h.config.baseUrl).toBe('https://saved.example/v1')
      expect(h.config.displayName).toBe('My channel')
      expect(h.config.keyRotationMode).toBe('manual')
      await h.click('渠道信息')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="服务地址"]')?.value).toBe('https://draft.example/v1')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="渠道名称"]')?.value).toBe('Draft name')
      await h.click('身份与凭据')
      expect(h.container.querySelector<HTMLInputElement>('input[value="round_robin"]')?.checked).toBe(true)
      await h.click('取消编辑')
      expect(h.container.querySelectorAll('.hbs-channel__member')).toHaveLength(2)
      expect(h.config.apiKeys).toHaveLength(2)
    })

    it('omits an empty active key when the final key is removed', async () => {
      await h.render()
      await act(async () => h.container.querySelector<HTMLButtonElement>('.hbs-channel__member-main')!.click())
      await h.click('移除')
      await h.decide('confirm')
      h.mocks.save.mockResolvedValueOnce({ ...h.config, apiKeys: [], activeApiKeyId: undefined })
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ apiKeyMutations: [], deletedApiKeyIds: ['primary'] }))
      expect(h.mocks.save.mock.calls[0][0]).not.toHaveProperty('activeApiKeyId')
    })

    it('saves empty OAuth settings without an empty active identity and cancels a blank new key harmlessly', async () => {
      await h.render()
      await h.click('＋ 添加密钥')
      await h.click('取消')
      expect(h.mocks.save).not.toHaveBeenCalled()
      expect(h.container.querySelectorAll('.hbs-channel__member')).toHaveLength(1)
      await h.remountRoot()
      h.provider = 'openai-codex'
      h.config = { ...h.config, authType: 'oauth', apiKeys: [], oauthAccounts: [], activeApiKeyId: undefined }
      await h.render({ initialTab: 'info' })
      await h.input('渠道名称', 'Empty subscription')
      await h.click('保存')
      expect(h.mocks.save.mock.calls[0][0]).not.toHaveProperty('activeOAuthCredentialId')
      expect(h.mocks.save.mock.calls[0][0]).not.toHaveProperty('oauthAccounts')
      expect(h.mocks.save.mock.calls[0][0]).toEqual(expect.objectContaining({ displayName: 'Empty subscription' }))
    })

    it('keeps credentials on a new channel in the draft until the channel is saved', async () => {
      h.config = { apiKeys: [], baseUrl: 'https://draft-relay.example/v1', legacyContextWindowOverridesPresent: false }
      await h.render({ fresh: true, initialTab: 'credentials' })
      await h.click('＋ 添加密钥')
      await h.input('密钥内容', 'new-secret')
      await h.click('添加到草稿')
      expect(h.mocks.save).not.toHaveBeenCalled()
      expect(h.container.querySelector('.hbs-channel__member-state')).toBeNull()
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenCalledWith(expect.objectContaining({ apiKeyMutations: [expect.objectContaining({ action: 'replace', apiKey: 'new-secret' })] }))
    })

    it('adds a key without changing the fixed choice and reports duplicate credentials', async () => {
      await h.render()
      await h.click('＋ 添加密钥')
      await h.input('密钥名称', 'Backup')
      await h.input('密钥内容', 'second-secret')
      expect([...h.container.querySelectorAll('.hbs-channel__member')].at(-1)?.querySelector('.hbs-channel__member-state')).toBeNull()
      h.mocks.save.mockRejectedValueOnce(new Error('config_api_key_duplicate_credential'))
      await h.click('保存密钥')
      expect(h.container.querySelector('[role="alert"]')?.textContent).toContain('重复密钥')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="密钥内容"]')?.value).toBe('second-secret')
      await h.click('保存密钥')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({
        activeApiKeyId: 'primary',
        apiKeyOrder: ['primary', expect.any(String)],
        apiKeyMutations: [expect.objectContaining({ action: 'preserve', id: 'primary' }), expect.objectContaining({ action: 'replace', apiKey: 'second-secret', name: 'Backup' })],
      }))
      expect(h.config.activeApiKeyId).toBe('primary')
      expect(h.mocks.login).not.toHaveBeenCalled()
    })

    it('clears stale quota while replacing a key and keeps the actual connection failure', async () => {
      await h.render()
      expect(h.container.textContent).toContain('$29.50')
      await h.click('编辑密钥 · Primary'); await h.input('密钥内容', 'replacement')
      expect(h.container.textContent).not.toContain('$29.50')
      expect(h.container.querySelector('.hbs-channel__member-state')).toBeNull()
      h.mocks.test.mockResolvedValueOnce({ success: false, message: '401 invalid_api_key', checkedAt: 200 })
      await h.click('测试连接')
      const status = h.button('重试连接')
      expect(h.container.querySelector('[role="alert"]')?.textContent).toBe('401 invalid_api_key')
      expect(status?.getAttribute('aria-description')).toBe('401 invalid_api_key')
      expect(h.mocks.test).toHaveBeenLastCalledWith(expect.objectContaining({ draft: { baseUrl: h.config.baseUrl, apiKey: 'replacement' } }))
      expect(h.mocks.login).not.toHaveBeenCalled(); expect(h.mocks.save).not.toHaveBeenCalled()
      await h.click('额度与账务')
      expect(h.container.textContent).not.toContain('$29.50')
      await h.click('取消编辑')
      expect(h.container.textContent).toContain('$29.50')
    })

    it('cancels the key name and replacement together without changing the fixed selection', async () => {
      await h.render()
      await h.click('编辑密钥 · Primary')
      await h.input('密钥名称', 'Uncommitted')
      await h.input('密钥内容', 'unsaved-secret')
      await h.click('取消')
      expect(h.container.textContent).toContain('Primary')
      expect(h.container.textContent).not.toContain('Uncommitted')
      expect(h.container.textContent).toContain('$29.50')
      expect(h.container.querySelector('input[type="password"]')).toBeNull()
      expect(h.mocks.save).not.toHaveBeenCalled()
      expect(h.config.activeApiKeyId).toBe('primary')
    })

    it('saves explicit ordering and only a user-chosen real currency threshold', async () => {
      h.config.apiKeys.push({ id: 'backup', name: 'Backup', enabled: true, configured: true })
      await h.render({ initialTab: 'credentials' })
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="剩余百分比阈值"]')).toBeNull()
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="USD 余额阈值"]')?.value).toBe('')
      const radio = h.container.querySelector<HTMLInputElement>('input[value="failover"]')!
      await act(async () => radio.click())
      await h.click('上移 Backup')
      await h.click('启用 Primary')
      await h.input('USD 余额阈值', '2.5')
      await h.click('保存')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({
        keyRotationMode: 'failover',
        apiKeyOrder: ['backup', 'primary'],
        credentialPool: { lowQuotaAvoidance: true, thresholdPercent: 5, balanceThresholds: { USD: 2.5 } },
        apiKeyMutations: [expect.objectContaining({ id: 'backup', enabled: true }), expect.objectContaining({ id: 'primary', enabled: false })],
      }))
    })

    it('always displays credentials and usage strategy stacked together in the credentials tab, even with a single key', async () => {
      await h.render()
      const member = h.container.querySelector('.hbs-channel__member')!
      const radiogroup = h.container.querySelector('[role="radiogroup"]')!
      expect(member).not.toBeNull()
      expect(radiogroup).not.toBeNull()
      expect(member.compareDocumentPosition(radiogroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(h.container.querySelector<HTMLSelectElement>('select[aria-label="固定为"]')?.value).toBe('primary')
      expect(h.container.querySelector('[aria-label="低额度避让"]')).not.toBeNull()
    })

    it('binds per-credential Vertex project endpoints across multi-account JSON imports and Cloud API Keys', async () => {
      h.provider = 'google-vertex'
      const channelEndpoint = 'https://aiplatform.googleapis.com/v1/projects/example-channel-one/locations/global/endpoints/openapi'
      const cloudKeyEndpoint = 'https://aiplatform.googleapis.com/v1/projects/cloud-key-project/locations/global/endpoints/openapi'
      const importedSaEndpoint = 'https://aiplatform.googleapis.com/v1/projects/my-cloud-project/locations/global/endpoints/openapi'
      h.config = {
        displayName: 'Google Vertex AI',
        baseUrl: channelEndpoint,
        authType: 'api_key',
        activeApiKeyId: 'sa-2',
        keyRotationMode: 'manual',
        apiKeys: [
          { id: 'sa-1', name: 'Primary Vertex JSON', enabled: true, configured: true, serviceAccountProjectId: 'example-channel-one' },
          { id: 'sa-2', name: 'Secondary Vertex JSON', enabled: true, configured: true, serviceAccountProjectId: 'example-channel-two' },
          { id: 'cloud-1', name: 'HBS Vertex AI Cloud', enabled: true, configured: true },
        ],
        legacyContextWindowOverridesPresent: false,
      }
      h.mocks.quotas.mockResolvedValue({ generatedAt: 100, channels: [] })
      await h.render()

      const memberRow = (name: string) => [...h.container.querySelectorAll<HTMLElement>('.hbs-channel__member')]
        .find((row) => row.querySelector('strong')?.textContent === name)!
      expect(memberRow('Primary Vertex JSON').textContent).toContain('example-channel-one')
      expect(memberRow('Secondary Vertex JSON').textContent).toContain('example-channel-two')

      await h.click('编辑密钥 · HBS Vertex AI Cloud')
      await h.input('凭据服务地址', cloudKeyEndpoint)
      await h.click('测试连接')
      expect(h.mocks.test).toHaveBeenLastCalledWith({ provider: 'google-vertex', force: true, draft: { baseUrl: cloudKeyEndpoint, keyId: 'cloud-1' } })
      await h.click('保存密钥')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({
        provider: 'google-vertex',
        apiKeyMutations: expect.arrayContaining([expect.objectContaining({ id: 'cloud-1', action: 'preserve', baseUrl: cloudKeyEndpoint })]),
      }))
      expect(h.config.baseUrl).toBe(channelEndpoint)
      expect(memberRow('HBS Vertex AI Cloud').textContent).toContain('cloud-key-project')

      await h.click('＋ 添加密钥')
      await h.input('密钥名称', 'Imported SA')
      await h.importJson(SERVICE_ACCOUNT_JSON)
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="凭据服务地址"]')?.value).toBe(importedSaEndpoint)
      await h.click('测试连接')
      expect(h.mocks.test).toHaveBeenLastCalledWith({ provider: 'google-vertex', force: true, draft: { baseUrl: importedSaEndpoint, apiKey: SERVICE_ACCOUNT_JSON } })
      await h.click('保存密钥')
      expect(h.mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({
        provider: 'google-vertex',
        apiKeyMutations: expect.arrayContaining([expect.objectContaining({ name: 'Imported SA', action: 'replace', apiKey: SERVICE_ACCOUNT_JSON, baseUrl: importedSaEndpoint })]),
      }))
      await h.click('渠道信息')
      expect(h.container.querySelector<HTMLInputElement>('[aria-label="服务地址"]')?.value).toBe(channelEndpoint)
    })

    it('imports Google Vertex service account JSON via drag-and-drop onto credential editor card', async () => {
      h.provider = 'google-vertex'
      h.config = {
        displayName: 'Google Vertex AI',
        baseUrl: 'https://aiplatform.googleapis.com/v1beta1/projects/default-proj/locations/global/publishers/google',
        apiKeys: [{ id: 'primary', name: 'Primary', enabled: true, configured: true }],
        activeApiKeyId: 'primary',
        keyRotationMode: 'manual',
        modelAllowlist: [],
        legacyContextWindowOverridesPresent: false,
      }
      h.mocks.quotas.mockResolvedValue({ generatedAt: 100, channels: [] })
      await h.render()
      await h.click('＋ 添加密钥')

      const editorCard = [...h.container.querySelectorAll<HTMLElement>('.hbs-channel__card')].find((card) =>
        card.querySelector('[aria-label="服务账号 JSON 文件"]'),
      )!
      expect(editorCard).toBeDefined()

      const droppedFile = new File([SERVICE_ACCOUNT_JSON], 'vertex-sa.json', { type: 'application/json' })
      Object.defineProperty(droppedFile, 'text', { value: async () => SERVICE_ACCOUNT_JSON })

      await act(async () => {
        const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(dropEvent, 'dataTransfer', { value: { types: ['Files'], files: [droppedFile] } })
        editorCard.dispatchEvent(dropEvent)
      })

      await vi.waitFor(() => {
        expect(h.container.querySelector<HTMLInputElement>('[aria-label="凭据服务地址"]')?.value).toBe(
          'https://aiplatform.googleapis.com/v1/projects/my-cloud-project/locations/global/endpoints/openapi',
        )
      })
    })
  })

  describe('OAuth login and device-code authorization', () => {
    it.each(['browser', 'device_code'] as const)('adds OAuth accounts through %s and removes only the requested identity, preserving other draft edits', async (method) => {
      h.provider = 'openai-codex'
      h.config = {
        ...h.config,
        authType: 'oauth',
        apiKeys: [],
        oauthConfigured: true,
        oauthAccounts: [{ id: 'main', name: 'Main', enabled: true, accountId: 'main@example.test' }, { id: 'paused', name: 'Paused', enabled: false }],
        activeOAuthCredentialId: 'main',
      }
      h.mocks.login.mockImplementationOnce(async () => {
        h.config = { ...h.config, oauthAccounts: [...h.config.oauthAccounts!, { id: 'new', name: 'New', enabled: true }] }
        return { success: true, message: 'Done' }
      })
      await h.render()
      await h.click('渠道信息')
      await h.input('渠道名称', 'Unsaved name')
      await h.click('身份与凭据')
      await h.click(method === 'browser' ? '＋ 添加账号' : '设备码登录')
      expect(h.mocks.login).toHaveBeenCalledExactlyOnceWith('openai-codex', { method, operationId: expect.any(String) })
      expect(h.container.textContent).toContain('Main')
      expect(h.container.textContent).toContain('Paused')
      expect(h.container.textContent).toContain('New')
      expect(h.container.textContent).toContain('Unsaved name')
      expect(h.container.querySelector('input[type="password"]')).toBeNull()
      h.mocks.remove.mockImplementationOnce(async () => {
        h.config = { ...h.config, oauthAccounts: h.config.oauthAccounts!.filter((account) => account.id !== 'new') }
        return h.config
      })
      const newRow = [...h.container.querySelectorAll<HTMLButtonElement>('.hbs-channel__member-main')].find((element) => element.textContent?.includes('New'))!
      await act(async () => newRow.click())
      await h.click('移除')
      expect(h.mocks.remove).toHaveBeenCalledExactlyOnceWith('openai-codex', 'new')
      expect(h.container.textContent).toContain('Main')
      expect(h.container.textContent).toContain('Paused')
      expect(h.config.activeOAuthCredentialId).toBe('main')
    })

    it('offers device code after a blocked browser callback without silently retrying', async () => {
      h.provider = 'openai-codex'
      h.config = { ...h.config, authType: 'oauth', apiKeys: [] }
      h.mocks.login.mockResolvedValueOnce({ success: false, errorCode: 'callback_unavailable', message: 'listen EACCES 127.0.0.1:1455' })
      const pending = deferred<ProviderOAuthLoginResult>()
      h.mocks.login.mockReturnValueOnce(pending.promise)
      await h.render()
      await h.click('＋ 添加账号')
      expect(h.mocks.login).toHaveBeenCalledOnce()
      expect(h.mocks.login.mock.calls[0]).toEqual(['openai-codex', { method: 'browser', operationId: expect.any(String) }])
      expect(h.container.textContent).toContain('浏览器登录无法接收本机授权回调')
      expect(h.container.textContent).toContain('listen EACCES')
      await h.click('改用设备码登录')
      expect(h.mocks.login).toHaveBeenCalledTimes(2)
      expect(h.mocks.login.mock.calls[1]).toEqual(['openai-codex', { method: 'device_code', operationId: expect.any(String) }])
      expect(h.mocks.login.mock.calls[1][1].operationId).not.toBe(h.mocks.login.mock.calls[0][1].operationId)
      expect(h.button('取消登录').disabled).toBe(false)
      await h.click('取消登录')
      await act(async () => pending.resolve({ success: false, cancelled: true, message: 'Cancelled' }))
    })

    it('shows only the current device code and keeps copy, reopen, and cancel usable during login', async () => {
      h.provider = 'openai-codex'
      h.config = { ...h.config, authType: 'oauth', apiKeys: [] }
      const pending = deferred<ProviderOAuthLoginResult>()
      const copied = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: copied }, configurable: true })
      h.mocks.login.mockReturnValue(pending.promise)
      await h.render()
      await h.click('设备码登录')
      const operationId = h.mocks.login.mock.calls[0][1].operationId
      const notice = { provider: 'openai-codex' as const, operationId, userCode: 'TEST-ABCD', verificationUri: 'https://auth.openai.com/codex/device', expiresAt: Date.now() + 60_000 }
      await act(async () => {
        h.emitDeviceCodeNotice({ ...notice, operationId: 'old-operation', userCode: 'STALE-CODE' })
        h.emitDeviceCodeNotice({ ...notice, provider: 'xai', userCode: 'OTHER-CODE' })
      })
      expect(h.container.textContent).not.toContain('STALE-CODE')
      expect(h.container.textContent).not.toContain('OTHER-CODE')
      await act(async () => h.emitDeviceCodeNotice(notice))
      expect(h.container.textContent).toContain('TEST-ABCD')
      expect(h.container.textContent).toContain(notice.verificationUri)
      expect(h.container.textContent).toContain('ChatGPT 安全设置')
      expect(h.button('复制设备码').disabled).toBe(false)
      await h.click('复制设备码')
      expect(copied).toHaveBeenCalledWith('TEST-ABCD')
      expect(h.container.textContent).toContain('已复制')
      await h.click('打开授权网页')
      expect(h.mocks.openAuthorization).toHaveBeenCalledWith({ url: notice.verificationUri })
      await h.click('取消登录')
      expect(h.mocks.cancelLogin).toHaveBeenCalledWith('openai-codex', operationId)
      expect(h.container.textContent).not.toContain('TEST-ABCD')
      expect(h.container.textContent).toContain('已取消登录。')
      await act(async () => h.emitDeviceCodeNotice(notice))
      expect(h.container.textContent).not.toContain('TEST-ABCD')
      await act(async () => pending.resolve({ success: true, message: 'Late success' }))
      expect(h.container.textContent).toContain('已取消登录。')
      expect(window.workbench.loadConfig).not.toHaveBeenCalled()
    })

    it.each(['close', 'Escape'])('lets the user dismiss a pending Grok login via %s without accepting a late result', async how => {
      h.provider = 'xai'
      h.config = { ...h.config, authType: 'oauth', apiKeys: [] }
      const pending = deferred<ProviderOAuthLoginResult>()
      const onClose = vi.fn(), onSaved = vi.fn()
      h.mocks.login.mockReturnValue(pending.promise)
      await h.render({ onClose, onSaved })
      await h.click('＋ 添加账号')
      const { operationId } = h.mocks.login.mock.calls[0][1]
      expect(h.container.textContent).not.toContain('正在保存')
      expect(h.button('取消登录').closest('.hbs-channel__footer')).not.toBeNull()
      expect(document.activeElement).toBe(h.button('取消登录'))
      if (how === 'close') await h.click('关闭')
      else await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(onClose).toHaveBeenCalledOnce()
      expect(h.mocks.cancelLogin).toHaveBeenCalledWith('xai', operationId)
      await act(async () => pending.resolve({ success: true, message: 'Late success' }))
      expect(onSaved).not.toHaveBeenCalled()
      expect(window.workbench.loadConfig).not.toHaveBeenCalled()
    })

    it('clears expired device codes and stops their pending authorization', async () => {
      h.provider = 'openai-codex'
      h.config = { ...h.config, authType: 'oauth', apiKeys: [] }
      const pending = deferred<ProviderOAuthLoginResult>()
      h.mocks.login.mockReturnValue(pending.promise)
      await h.render()
      vi.useFakeTimers()
      await h.click('设备码登录')
      const operationId = h.mocks.login.mock.calls[0][1].operationId
      await act(async () => h.emitDeviceCodeNotice({ provider: 'openai-codex', operationId, userCode: 'EXPIRING', verificationUri: 'https://auth.openai.com/codex/device', expiresAt: Date.now() + 1000 }))
      await act(async () => vi.advanceTimersByTime(1000))
      expect(h.container.textContent).not.toContain('EXPIRING')
      expect(h.container.textContent).toContain('设备码已过期')
      expect(h.mocks.cancelLogin).toHaveBeenCalledWith('openai-codex', operationId)
      await act(async () => pending.resolve({ success: false, cancelled: true, message: 'Cancelled' }))
    })

    it('cancels a closing surface and ignores its late authorization completion', async () => {
      h.provider = 'openai-codex'
      h.config = { ...h.config, authType: 'oauth', apiKeys: [] }
      const pending = deferred<ProviderOAuthLoginResult>()
      const onSaved = vi.fn()
      h.mocks.login.mockReturnValue(pending.promise)
      await h.render({ onSaved })
      await h.click('设备码登录')
      const operationId = h.mocks.login.mock.calls[0][1].operationId
      await h.renderRaw(null)
      expect(h.mocks.cancelLogin).toHaveBeenCalledWith('openai-codex', operationId)
      await act(async () => pending.resolve({ success: true, message: 'Late success' }))
      expect(onSaved).not.toHaveBeenCalled()
      expect(window.workbench.loadConfig).not.toHaveBeenCalled()
    })

    it('keeps xAI device authorization on the same correlated display and cancellation flow', async () => {
      h.provider = 'xai'
      h.config = { ...h.config, authType: 'oauth', apiKeys: [] }
      const pending = deferred<ProviderOAuthLoginResult>()
      h.mocks.login.mockReturnValue(pending.promise)
      await h.render()
      await h.click('＋ 添加账号')
      const operationId = h.mocks.login.mock.calls[0][1].operationId
      expect(h.mocks.login.mock.calls[0]).toEqual(['xai', { operationId }])
      await act(async () => h.emitDeviceCodeNotice({ provider: 'xai', operationId, userCode: 'XAI-TEST', verificationUri: 'https://accounts.x.ai/device', verificationUriComplete: 'https://accounts.x.ai/device?user_code=XAI-TEST', expiresAt: Date.now() + 60_000 }))
      expect(h.container.textContent).toContain('XAI-TEST')
      expect(h.container.textContent).not.toContain('OpenAI 授权网页')
      await h.click('打开授权网页')
      expect(h.mocks.openAuthorization).toHaveBeenCalledWith({ url: 'https://accounts.x.ai/device?user_code=XAI-TEST' })
      await h.click('取消登录')
      await act(async () => pending.resolve({ success: false, cancelled: true, message: 'Cancelled' }))
    })
  })
})
