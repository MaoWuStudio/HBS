// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HbsBrowserLanguagePacksState } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserLibraryState } from '@shared/browser/browserLibrary'
import { I18nProvider } from '@/i18n/I18nProvider'
import { BrowserLibrarySettings } from './BrowserLibrarySettings'
import { BrowserSettings } from './BrowserSettings'

vi.mock('./browserPresentationState', () => ({ showBrowserPage: vi.fn(async () => 'displayed') }))

describe('BrowserLanguagePacksSettings & BrowserSettings local NMT integration', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close(returnValue?: string) {
        if (returnValue !== undefined) this.returnValue = returnValue
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it('renders built-in Chinese-English bidirectional pack, installs single/bidirectional extension packs, and confirms uninstall', async () => {
    let packSnapshot: HbsBrowserLanguagePacksState = {
      runtimeReady: true,
      mirror: 'mozilla',
      mirrors: [{ id: 'mozilla', label: 'Mozilla 官方全球加速源（默认直连）', baseUrl: 'https://firefox-settings-attachments.cdn.mozilla.net/' }],
      packs: [
        {
          code: 'zh-Hans',
          label: '简体中文',
          nativeLabel: '简体中文',
          bundled: true,
          installedDirection: 'bidirectional',
          inboundBytes: 66_800_000,
          outboundBytes: 49_500_000,
          bidirectionalBytes: 116_300_000,
          status: 'installed',
        },
        {
          code: 'ja',
          label: '日语',
          nativeLabel: '日本語',
          bundled: false,
          installedDirection: 'none',
          inboundBytes: 67_000_000,
          outboundBytes: 47_300_000,
          bidirectionalBytes: 114_300_000,
          status: 'available',
        },
      ],
    }

    const translationRequest = vi.fn(async (req: Record<string, unknown>) => {
      if (req.method === 'languagePacks') return packSnapshot
      if (req.method === 'installLanguagePack') {
        packSnapshot = {
          ...packSnapshot,
          packs: packSnapshot.packs.map((p) => (
            p.code === req.code
              ? { ...p, installedDirection: req.direction as 'inbound' | 'bidirectional', status: 'installed' }
              : p
          )),
        }
        return packSnapshot
      }
      if (req.method === 'removeLanguagePack') {
        packSnapshot = {
          ...packSnapshot,
          packs: packSnapshot.packs.map((p) => (
            p.code === req.code
              ? { ...p, installedDirection: 'none', status: 'available' }
              : p
          )),
        }
        return packSnapshot
      }
      if (req.method === 'options') return { providers: [], skills: [] }
      return {
        records: [],
        settings: { engine: 'local-nmt', language: '简体中文', instructions: '', automaticOrigins: [], automaticLanguages: [], autoApplyCached: true },
      }
    })

    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getLocalePreference: async () => 'zh-CN',
        browserWorkbenchGetPreferences: async () => ({ retainSession: true, openLinksInPanel: true, allowedOrigins: [] }),
        browserWorkbenchLibraryRequest: async () => ({ downloadDirectory: 'F:/Downloads', downloads: [], history: [] }),
        onBrowserWorkbenchLibraryChanged: () => () => {},
        onBrowserLanguagePacksChanged: () => () => {},
        browserTranslationRequest: translationRequest,
      },
    })

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/?browserView=language-packs']}>
          <I18nProvider>
            <BrowserSettings />
          </I18nProvider>
        </MemoryRouter>,
      )
    })

    expect(container.textContent).toContain('简体中文 ↔ English')
    expect(container.textContent).toContain('双向就绪')
    expect(container.textContent).toContain('日语')

    const inboundBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('下载单向'))!
    await act(async () => inboundBtn.click())
    expect(translationRequest).toHaveBeenCalledWith({ method: 'installLanguagePack', code: 'ja', direction: 'inbound' })
    expect(container.textContent).toContain('单向已安装')
    expect(container.textContent).toContain('补齐双向')

    const upgradeBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('补齐双向'))!
    await act(async () => upgradeBtn.click())
    expect(translationRequest).toHaveBeenCalledWith({ method: 'installLanguagePack', code: 'ja', direction: 'bidirectional' })
    expect(container.textContent).toContain('双向已安装')

    const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="卸载 日语"]')!
    await act(async () => removeBtn.click())
    const dialog = container.querySelector<HTMLDialogElement>('dialog.hbs-browser-pack-confirm-dialog')!
    expect(dialog.hasAttribute('open')).toBe(true)
    await act(async () => {
      dialog.close('remove')
    })
    expect(translationRequest).toHaveBeenCalledWith({ method: 'removeLanguagePack', code: 'ja' })
  })

  it('toggles non-Windows display language auto-translation and clears failed records in translation settings', async () => {
    let currentSettings = {
      engine: 'local-nmt' as const,
      language: '简体中文',
      instructions: '',
      automaticOrigins: [] as string[],
      automaticLanguages: ['en'],
      autoTranslateNonSystemLanguage: false,
      autoApplyCached: true,
    }
    let currentRecords = [
      {
        id: 'ok-1',
        url: 'https://github.com/org/repo',
        title: 'Repo',
        sourceVersion: 'v1',
        language: '简体中文',
        instructions: '',
        createdAt: '2026-12-05T10:00:00Z',
        status: 'completed' as const,
        engine: 'local-nmt' as const,
        provider: 'local-nmt',
        model: 'bergamot-base',
        completed: 12,
        total: 12,
        paragraphs: [],
      },
      {
        id: 'fail-1',
        url: 'https://www.nexusmods.com/skyrim',
        title: 'OStim Shake',
        sourceVersion: 'v2',
        language: '简体中文',
        instructions: '',
        createdAt: '2026-10-27T12:30:55Z',
        status: 'failed' as const,
        engine: 'ai-model' as const,
        provider: 'anthropic',
        model: 'sonnet',
        completed: 0,
        total: 400,
        error: 'anthropic API is not configured or is missing credentials.',
        paragraphs: [],
      },
    ]

    const translationRequest = vi.fn(async (req: Record<string, unknown>) => {
      if (req.method === 'options') return { providers: [], skills: [] }
      if (req.method === 'settings') {
        currentSettings = req.settings as typeof currentSettings
      }
      if (req.method === 'clearFailed') {
        currentRecords = currentRecords.filter(r => r.status === 'completed')
      }
      return {
        systemDisplayLanguage: 'zh-Hans-CN',
        records: currentRecords,
        settings: currentSettings,
      }
    })

    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getLocalePreference: async () => 'zh-CN',
        browserWorkbenchGetPreferences: async () => ({ retainSession: true, openLinksInPanel: true, allowedOrigins: [] }),
        browserWorkbenchLibraryRequest: async () => ({ downloadDirectory: 'F:/Downloads', downloads: [], history: [] }),
        onBrowserWorkbenchLibraryChanged: () => () => {},
        onBrowserLanguagePacksChanged: () => () => {},
        browserTranslationRequest: translationRequest,
      },
    })

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/?browserView=translation']}>
          <I18nProvider>
            <BrowserSettings />
          </I18nProvider>
        </MemoryRouter>,
      )
    })

    expect(container.textContent).toContain('非 Windows 显示语言一律自动翻译')
    expect(container.textContent).toContain('简体中文')

    const nonSystemSwitch = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="非 Windows 显示语言一律自动翻译"]')!
    expect(nonSystemSwitch.getAttribute('aria-checked')).toBe('false')

    await act(async () => nonSystemSwitch.click())
    expect(currentSettings.autoTranslateNonSystemLanguage).toBe(true)
    expect(nonSystemSwitch.getAttribute('aria-checked')).toBe('true')
    expect(container.textContent).toContain('所有非 Windows 显示语言')

    const clearFailedBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '清理失败项')!
    await act(async () => clearFailedBtn.click())
    expect(translationRequest).toHaveBeenCalledWith({ method: 'clearFailed' })
    expect(container.textContent).not.toContain('OStim Shake')
    expect(container.textContent).toContain('Repo')
  })
})

describe('BrowserLibrarySettings & BrowserSettings general preferences', () => {
  let container: HTMLDivElement
  let root: Root
  const request = vi.fn()
  const preferences = vi.fn()
  const changed = vi.fn()
  const data: BrowserLibraryState = { downloadDirectory: 'F:/Downloads', downloads: [], history: [{ id: 'visit', url: 'https://example.com/page', title: 'Example page', visitedAt: 1, sessionId: null, workspaceId: null }] }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    request.mockReset().mockImplementation(async () => data)
    preferences.mockReset().mockResolvedValue({ retainSession: true, openLinksInPanel: true, allowedOrigins: [], askBeforeDownload: true })
    changed.mockReset()
    Object.defineProperty(window, 'workbench', { configurable: true, value: { getLocalePreference: async () => 'zh-CN', browserWorkbenchLibraryRequest: request, onBrowserWorkbenchLibraryChanged: () => () => {}, browserWorkbenchSetPreferences: preferences } })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  async function renderLibrary(view: string) {
    await act(async () => root.render(<MemoryRouter><I18nProvider><BrowserLibrarySettings view={view} preferences={{ retainSession: true, openLinksInPanel: true, allowedOrigins: [] }} onPreferences={changed} /></I18nProvider></MemoryRouter>))
  }
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent === label)!

  it('keeps a labelled capsule switch and delegates destination selection to the native owner', async () => {
    await renderLibrary('general')
    expect(container.textContent).toContain('F:/Downloads')
    const toggle = container.querySelector<HTMLButtonElement>('[role=switch]')!
    expect(toggle.getAttribute('aria-label')).toBe('下载前询问保存位置')
    await act(async () => toggle.click())
    expect(preferences).toHaveBeenCalledWith({ askBeforeDownload: true })
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ askBeforeDownload: true }))
  })

  it('searches browsing history and requires a visible consequence confirmation before clearing it', async () => {
    await renderLibrary('history')
    expect(container.textContent).toContain('Example page')
    await act(async () => button('清空记录').click())
    expect(container.textContent).toContain('此操作无法撤销')
    expect(request).not.toHaveBeenCalledWith({ action: 'clear-history' })
    await act(async () => button('取消').click())
    expect(container.textContent).not.toContain('此操作无法撤销')
    await act(async () => button('清空记录').click())
    const confirm = container.querySelector<HTMLButtonElement>('[role=group] button:last-child')!
    await act(async () => confirm.click())
    expect(request).toHaveBeenCalledWith({ action: 'clear-history' })
    const search = container.querySelector<HTMLInputElement>('input')!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'missing'); search.dispatchEvent(new Event('input', { bubbles: true })) })
    expect(container.textContent).toContain('没有匹配的记录')
    const calls = request.mock.calls.length
    const clear = container.querySelector<HTMLButtonElement>('[role="search"] button[aria-label="清空输入"]')!
    await act(async () => { clear.focus(); clear.click() })
    expect(search.value).toBe('')
    expect(document.activeElement).toBe(search)
    expect(container.textContent).toContain('Example page')
    expect(request.mock.calls).toHaveLength(calls)
  })

  it('loads and saves independent preferences when translation history fails and model options are still pending', async () => {
    const configured = { retainSession: true, openLinksInPanel: true, allowedOrigins: [], askBeforeDownload: false }
    const getPreferences = vi.fn().mockResolvedValue(configured)
    const translation = vi.fn(input => input.method === 'options' ? new Promise(() => {}) : Promise.reject(new Error('unreadable translation history')))
    Object.assign(window.workbench, { browserWorkbenchGetPreferences: getPreferences, browserTranslationRequest: translation })
    preferences.mockImplementation(async update => ({ ...configured, ...update }))
    await act(async () => root.render(<MemoryRouter><I18nProvider><BrowserSettings /></I18nProvider></MemoryRouter>))
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="保留网站会话"]')!
    expect(toggle).not.toBeNull()
    await act(async () => toggle.click())
    expect(preferences).toHaveBeenCalledWith({ retainSession: false })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(translation.mock.calls.filter(([input]) => input.method === 'state')).toHaveLength(1)
    expect(container.textContent).not.toContain('unreadable translation history')
  })

  it('auto-saves translation settings, normalizes added site domains, and opens the proofread dialog', async () => {
    const configured = { retainSession: true, openLinksInPanel: true, allowedOrigins: [], askBeforeDownload: false }
    let currentSettings = { language: '简体中文', instructions: '', automaticOrigins: [] as string[], automaticLanguages: [] as string[], autoApplyCached: true }
    const records = [{
      id: 'rec-1',
      url: 'https://github.com/org/repo',
      title: 'Repo README',
      sourceVersion: 'v1',
      language: '简体中文',
      instructions: '',
      createdAt: '2026-11-19T12:00:00.000Z',
      status: 'completed' as const,
      completed: 1,
      total: 1,
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      paragraphs: [{ id: 'p1', source: 'Hello world', sourceHash: 'h1', text: '你好世界', translated: true }],
    }]
    const translation = vi.fn(async (input: { method: string; settings?: typeof currentSettings; text?: string }) => {
      if (input.method === 'options') return { providers: [{ id: 'openai-codex', label: 'OpenAI Codex (OAuth)', model: 'gpt-6-luna' }], skills: [] }
      if (input.method === 'getRecord') return structuredClone(records[0])
      if (input.method === 'edit') records[0].paragraphs[0].text = input.text!
      if (input.method === 'settings' && input.settings) currentSettings = input.settings
      return { records: records.map(({ paragraphs: _paragraphs, ...summary }) => summary), settings: currentSettings }
    })
    Object.assign(window.workbench, {
      browserWorkbenchGetPreferences: vi.fn().mockResolvedValue(configured),
      browserTranslationRequest: translation,
    })

    await act(async () => root.render(<MemoryRouter initialEntries={['/?browserView=translation']}><I18nProvider><BrowserSettings /></I18nProvider></MemoryRouter>))

    const autoApplyToggle = container.querySelector<HTMLButtonElement>('[aria-label="回访时自动显示本地译本"]')!
    expect(autoApplyToggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => autoApplyToggle.click())
    expect(currentSettings.autoApplyCached).toBe(false)

    const siteInput = container.querySelector<HTMLInputElement>('input[placeholder*="github.com"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(siteInput, 'docs.python.org')
      siteInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      siteInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(currentSettings.automaticOrigins).toEqual(['https://docs.python.org'])

    const proofreadBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('校对'))!
    await act(async () => proofreadBtn.click())
    expect(document.querySelector('[aria-label="校对与修订译文"]')?.textContent).toContain('Hello world')
    const editor = document.querySelector<HTMLTextAreaElement>('[aria-label="修订译文"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '人工校订')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === '保存修订')!.click())
    expect(translation.mock.calls.filter(([input]) => input.method === 'getRecord')).toHaveLength(2)
    expect(editor.value).toBe('人工校订')
  })

  it('updates default search engine and auto-fit wide pages preferences and suppresses OS auth cancellation errors', async () => {
    const basePreferences = {
      retainSession: true,
      openLinksInPanel: true,
      allowedOrigins: [],
      searchEngine: 'bing' as const,
      autoFitWidth: false,
      askBeforeDownload: false,
      requireOsAuthForAutofill: true,
    }
    const setPreferences = vi.fn(async (patch: Record<string, unknown>) => ({ ...basePreferences, ...patch }))
    Object.assign(window.workbench, {
      browserCompanionRequest: vi.fn(async () => null),
      browserWorkbenchGetPreferences: vi.fn(async () => ({ ...basePreferences })),
      browserWorkbenchSetPreferences: setPreferences,
      browserTranslationRequest: vi.fn(async ({ method }: { method: string }) =>
        method === 'options'
          ? { providers: [], skills: [] }
          : {
              records: [],
              settings: {
                engine: 'local-nmt',
                language: '简体中文',
                instructions: '',
                automaticOrigins: [],
                automaticLanguages: [],
              },
            },
      ),
    })

    await act(async () => root.render(<MemoryRouter><I18nProvider><BrowserSettings /></I18nProvider></MemoryRouter>))

    expect(container.textContent).not.toContain('Google 官方 Chrome DevTools 直连')
    expect(container.textContent).not.toContain('连接 Chrome / Edge 主力浏览器')

    const engineSelect = container.querySelector<HTMLSelectElement>('select.hbs-browser-select')!
    expect(engineSelect).toBeTruthy()
    expect(engineSelect.value).toBe('bing')
    expect([...engineSelect.options].map(option => option.value)).toEqual(['bing', 'google', 'baidu', 'duckduckgo'])

    await act(async () => {
      engineSelect.value = 'baidu'
      engineSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(setPreferences).toHaveBeenCalledWith({ searchEngine: 'baidu' })

    const autoFitSwitch = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="自动缩宽桌面宽页"]')!
    expect(autoFitSwitch).toBeTruthy()
    expect(autoFitSwitch.getAttribute('aria-checked')).toBe('false')

    await act(async () => autoFitSwitch.click())
    expect(setPreferences).toHaveBeenCalledWith({ autoFitWidth: true })

    setPreferences.mockRejectedValueOnce(new Error('browser_os_auth_canceled'))
    await act(async () => autoFitSwitch.click())
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })
})
