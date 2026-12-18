// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browserActivityText } from './BrowserControlActivityView'
import { useBrowserUserServices } from './BrowserUserServices'
import type { HbsBrowserEvent } from '@hongbaoshu/frontend-api/plugin'
const state = vi.hoisted(() => ({
  appAction: vi.fn(async () => null),
  request: vi.fn(),
  listener: undefined as ((event: HbsBrowserEvent) => void) | undefined,
  overlay: vi.fn(),
  restoreFocus: vi.fn(),
}))
vi.mock('./bridge', () => ({ appRequest: state.appAction, browserClient: { request: state.request, subscribe: (listener: (event: HbsBrowserEvent) => void) => { state.listener = listener; return () => { state.listener = undefined } } } }))
vi.mock('./environment', () => ({
  usePrototypeText: () => (value: string, params?: Record<string, string | number>) =>
    Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replaceAll(`{{${k}}}`, String(v)), value),
  useNativeSurfaceOverlay: state.overlay,
  useNativeSurfaceVisible: () => true,
  requestNativeSurfaceFocusRestore: state.restoreFocus,
}))
describe('BrowserUserServices', () => {
  let root: Root, element: HTMLDivElement
  function Fixture({ tabId = 'test', url = 'https://example.test', revision = 1, privatePage = false }: { tabId?: string; url?: string; revision?: number; privatePage?: boolean }) { const value = useBrowserUserServices({ target: { engine: 'embedded', tabId }, url, revision, visible: true, privatePage }); return <>{value.siteButton}{value.addressActions}{value.popup}</> }
  beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); state.appAction.mockReset().mockResolvedValue(null); state.request.mockReset(); state.overlay.mockReset(); state.restoreFocus.mockReset(); state.request.mockImplementation(async method => method === 'getTranslations' ? { records: [], settings: { language: '简体中文', instructions: '', automaticOrigins: [], automaticLanguages: [] } } : method === 'getSiteInfo' ? { url: 'https://example.test', origin: 'https://example.test', title: 'Example', security: 'unknown' } : { origin: 'https://example.test', language: 'en', documentRevision: 1, forms: [], accounts: [], cards: [], addresses: [], fields: [] }); element = document.createElement('div'); document.body.append(element); root = createRoot(element) })
  afterEach(async () => { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals() })
it('shows unknown connection state honestly and closes the lightweight popup with Escape', async () => {
  await act(async () => root.render(<Fixture />)); await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="站点信息"]')!.click())
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('连接状态未知')
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('[role=dialog]')).toBeNull()
})
it('opens translation from a native-page context event while retaining navigation availability', async () => {
  await act(async () => root.render(<Fixture />)); await act(async () => state.listener?.({ type: 'context-menu', tabId: 'test', x: 10, y: 20, selection: false }))
  const menu = document.querySelector('[role=menu]')!; expect(menu).toBeTruthy(); expect([...menu.querySelectorAll('button')].find(button => button.textContent === '前进')?.disabled).toBe(true)
  await act(async () => ([...menu.querySelectorAll('button')].find(button => button.textContent === '翻译网页') as HTMLButtonElement).click())
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('网页翻译')
})
it('translates the current page when the default button finds that a cached translation is stale', async () => {
  const fallback = state.request.getMockImplementation()!
  const old = { id: 'old', url: 'https://example.test', language: '简体中文', status: 'completed' }
  const fresh = { ...old, id: 'fresh' }
  let translated = false
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getTranslations') return { ...await fallback(method, input), records: translated ? [old, fresh] : [old] }
    if (method === 'showTranslation' && input.id === old.id) throw new Error('browser_translation_source_changed')
    if (method === 'translatePage') { translated = true; return fresh }
    return fallback(method, input)
  })
  await act(async () => root.render(<Fixture />))
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="网页翻译"]')!.click())
  await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent === '译文')!.click())
  expect(state.request).toHaveBeenCalledWith('translatePage', { target: { engine: 'embedded', tabId: 'test' }, language: '简体中文', instructions: '' })
  expect(state.request).toHaveBeenCalledWith('showTranslation', { target: { engine: 'embedded', tabId: 'test' }, id: fresh.id })
  expect(document.querySelector('[role=alert]')).toBeNull()
})
it('does not show a late certificate response on a different page', async () => {
  let resolve!: (value: unknown) => void
  const fallback = state.request.getMockImplementation()!
  state.request.mockImplementation((method, input) => method === 'getSiteInfo' && input.target.tabId === 'test' ? new Promise(done => { resolve = done }) : fallback(method, input))
  await act(async () => root.render(<Fixture />))
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="站点信息"]')!.click())
  await act(async () => root.render(<Fixture tabId="different" url="https://other.test" />))
  await act(async () => resolve({ origin: 'https://old.test', security: 'secure' }))
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="站点信息"]')!.click())
  expect(document.querySelector('[role=dialog]')?.textContent).not.toContain('https://old.test')
})
it('routes nested extension menu entries through the owned Host action and keeps disabled entries inactive', async () => {
  await act(async () => root.render(<Fixture />))
  await act(async () => state.listener?.({ type: 'context-menu', tabId: 'test', x: 10, y: 20, selection: true, extensionItems: [{ id: 'parent', label: '扩展菜单', type: 'normal', enabled: true, checked: false, children: [{ id: 'disabled', label: '不可用操作', type: 'normal', enabled: false, checked: false }, { id: 'action', label: '处理选中文字', type: 'normal', enabled: true, checked: false }] }] }))
  const submenu = document.querySelector('details')!
  await act(async () => submenu.querySelector('summary')!.click())
  expect(submenu.open).toBe(true)
  const buttons = [...submenu.querySelectorAll('button')]
  expect(buttons[0].disabled).toBe(true)
  await act(async () => buttons[1].click())
  expect(state.request).toHaveBeenCalledWith('activateContextMenuItem', { tabId: 'test', itemId: 'action' })
  expect(document.querySelector('[role=menu]')).toBeNull()
})
it('offers an explicit private-page completion entry after manual fill without requiring an AI controller', async () => {
  await act(async () => root.render(<Fixture privatePage />))
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="账号与自动填充"]')!.click())
  const button = [...document.querySelectorAll('button')].find(button => button.textContent === '网页资料操作已完成')!
  await act(async () => button.click())
  expect(state.request).toHaveBeenCalledWith('finishPrivatePage', { target: { engine: 'embedded', tabId: 'test' } })
})

it('auto-applies cached translation on revisit and offers incremental delta re-translation for changed segments', async () => {
  const fallback = state.request.getMockImplementation()!
  const cached = { id: 'cached-1', url: 'https://example.test', language: '简体中文', status: 'completed', completed: 10, total: 10, createdAt: '2026-11-19T10:00:00Z', instructions: '', paragraphs: [] }
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getTranslations') return { records: [cached], settings: { language: '简体中文', instructions: '', automaticOrigins: [], automaticLanguages: [], autoApplyCached: true } }
    if (method === 'showTranslation') return { applied: 8, total: 10, unmatched: 2 }
    if (method === 'translatePage') return { ...cached, id: 'delta-1', status: 'running', completed: 8, total: 10 }
    return fallback(method, input)
  })
  await act(async () => root.render(<Fixture />))
  expect(state.request).toHaveBeenCalledWith('showTranslation', { target: { engine: 'embedded', tabId: 'test' }, id: 'cached-1' })

  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="网页翻译"]')!.click())
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('页面有 2 处新内容')

  const updateBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent === '补翻更新')!
  await act(async () => updateBtn.click())
  expect(state.request).toHaveBeenCalledWith('translatePage', {
    target: { engine: 'embedded', tabId: 'test' },
    language: '简体中文',
    instructions: '',
    previousId: 'cached-1',
  })
})

it('opens an anchored autofill popover on focused sign-in inputs, skips new-password auto-pop, and forwards typed keys seamlessly', async () => {
  const fallback = state.request.getMockImplementation()!
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getAutofillSuggestions') {
      return {
        origin: 'https://example.test',
        language: 'en',
        documentRevision: 1,
        forms: [{ id: 'login-form', kind: 'account', origin: 'https://example.test', destinationOrigin: 'https://example.test', fields: ['username', 'password'], label: 'Sign in' }],
        accounts: [{ id: 'acc-1', origin: 'https://example.test', site: 'Example', alias: 'Work Account', username: 'user@example.test', updatedAt: '2026-11-19T10:00:00Z' }],
        cards: [],
        addresses: [],
        fields: ['username'],
      }
    }
    return fallback(method, input)
  })
  await act(async () => root.render(<Fixture />))

  // Sign-up new-password input should NOT auto-pop existing sign-in credentials unless explicitly requested.
  await act(async () => state.listener?.({ type: 'autofill-anchor', tabId: 'test', formId: 'login-form', kind: 'account', fieldName: 'new-pw', empty: true, isNewPassword: true, rect: { x: 40, y: 80, width: 220, height: 34 } }))
  expect(document.querySelector('[role=dialog]')).toBeNull()

  // Focusing an empty sign-in input opens the anchored autofill dropdown.
  await act(async () => state.listener?.({ type: 'autofill-anchor', tabId: 'test', formId: 'login-form', kind: 'account', fieldName: 'username', empty: true, rect: { x: 40, y: 80, width: 220, height: 34 } }))
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('Work Account')

  // Typing a printable character dismisses the dropdown and forwards the keystroke to the page.
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true })) })
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(state.request).toHaveBeenCalledWith('sendPageInput', {
    target: { engine: 'embedded', tabId: 'test' },
    documentRevision: 1,
    input: { type: 'text', text: 'a' },
  })
})

it('prefers completed AI translations over newer local NMT translations when revisiting a cached page', async () => {
  const fallback = state.request.getMockImplementation()!
  const aiCached = {
    id: 'ai-rec-1',
    url: 'https://example.test',
    language: '简体中文',
    status: 'completed',
    engine: 'ai-model',
    provider: 'openai',
    model: 'gpt-6-luna',
    completed: 5,
    total: 5,
    createdAt: '2026-12-05T09:00:00Z',
    instructions: '',
    paragraphs: [],
  }
  const nmtNewer = {
    ...aiCached,
    id: 'nmt-rec-2',
    engine: 'local-nmt',
    provider: 'local-nmt',
    model: 'bergamot-base',
    createdAt: '2026-12-05T10:00:00Z',
  }
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getTranslations') {
      return {
        records: [aiCached, nmtNewer],
        settings: { engine: 'local-nmt', language: '简体中文', instructions: '', automaticOrigins: [], automaticLanguages: [], autoApplyCached: true },
      }
    }
    if (method === 'showTranslation') return { applied: 5, total: 5, unmatched: 0 }
    return fallback(method, input)
  })

  await act(async () => root.render(<Fixture />))
  expect(state.request).toHaveBeenCalledWith('showTranslation', {
    target: { engine: 'embedded', tabId: 'test' },
    id: 'ai-rec-1',
  })
})

it('shows missing language pack guidance with direct jump to language-packs settings and one-off AI translation', async () => {
  const fallback = state.request.getMockImplementation()!
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getTranslations') {
      return {
        records: [],
        settings: { engine: 'local-nmt', language: '简体中文', instructions: '', automaticOrigins: [], automaticLanguages: [], autoApplyCached: true },
      }
    }
    if (method === 'translatePage') {
      if (input.engineOverride === 'ai-model') {
        return {
          id: 'ai-oneoff-1',
          url: 'https://example.test',
          title: 'Example',
          sourceVersion: 'v1',
          language: '简体中文',
          instructions: '',
          createdAt: '2026-12-05T10:00:00Z',
          status: 'running',
          engine: 'ai-model',
          provider: 'openai',
          model: 'gpt-6-luna',
          completed: 0,
          total: 3,
          paragraphs: [],
        }
      }
      throw new Error('browser_translation_language_pack_missing:ja:日语:inbound')
    }
    return fallback(method, input)
  })

  await act(async () => root.render(<Fixture />))
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="网页翻译"]')!.click())
  await act(async () => [...document.querySelectorAll('button')].find(btn => btn.textContent === '译文')!.click())

  const dialog = document.querySelector('[role=dialog]')!
  expect(dialog.textContent).toContain('尚未安装「日语」语言包')

  const oneOffAiBtn = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === '本次用 AI 模型翻译')!
  await act(async () => oneOffAiBtn.click())
  expect(state.request).toHaveBeenCalledWith('translatePage', {
    target: { engine: 'embedded', tabId: 'test' },
    language: '简体中文',
    instructions: '',
    engineOverride: 'ai-model',
  })

  // Trigger missing pack again and click jump to settings -> language-packs
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="网页翻译"]')!.click())
  await act(async () => [...document.querySelectorAll('button')].find(btn => btn.textContent === '译文')!.click())
  const goDownloadBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent === '去设置下载语言包')!
  await act(async () => goDownloadBtn.click())
  expect(state.appAction).toHaveBeenCalledWith('workbench:action', {
    action: {
      type: 'open-browser-settings',
      section: 'language-packs',
      target: { engine: 'embedded', tabId: 'test' },
    },
  })
})

it('automatically translates pages not matching Windows system display language and skips pages matching system or target language', async () => {
  const fallback = state.request.getMockImplementation()!
  let detectedPageLang = 'en'
  const translateCalls: unknown[] = []
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getTranslations') {
      return {
        systemDisplayLanguage: 'zh-CN',
        records: [],
        settings: {
          engine: 'local-nmt',
          language: '简体中文',
          instructions: '',
          automaticOrigins: [],
          automaticLanguages: [],
          autoTranslateNonSystemLanguage: true,
          autoApplyCached: true,
        },
      }
    }
    if (method === 'getAutofillSuggestions') {
      return {
        origin: 'https://example.test',
        language: detectedPageLang,
        documentRevision: 1,
        forms: [],
        accounts: [],
        cards: [],
        addresses: [],
        fields: [],
      }
    }
    if (method === 'translatePage') {
      translateCalls.push(input)
      return {
        id: `auto-${translateCalls.length}`,
        url: 'https://example.test',
        title: 'Example',
        sourceVersion: 'v1',
        language: '简体中文',
        instructions: '',
        createdAt: '2026-12-05T10:00:00Z',
        status: 'running',
        engine: 'local-nmt',
        provider: 'local-nmt',
        model: 'bergamot-base',
        completed: 0,
        total: 2,
        paragraphs: [],
      }
    }
    return fallback(method, input)
  })

  // 1. Foreign (`en`) page on `zh-CN` Windows auto-translates once and ignores in-page revision bumps on the same URL.
  await act(async () => root.render(<Fixture url="https://example.test/en" revision={1} />))
  expect(translateCalls).toHaveLength(1)
  await act(async () => root.render(<Fixture url="https://example.test/en" revision={2} />))
  expect(translateCalls).toHaveLength(1)

  // 2. Chinese (`zh` / `zh-CN`) page on `zh-CN` Windows is NOT auto-translated.
  detectedPageLang = 'zh'
  await act(async () => root.render(<Fixture tabId="cn-tab" url="https://example.cn/home" revision={1} />))
  expect(translateCalls).toHaveLength(1)
})

it('shows streamed address-bar progress, changes reading mode without inference and loads one history detail', async () => {
  const fallback = state.request.getMockImplementation()!
  const row = { id: 'stream', url: 'https://example.test', title: 'Article', language: '简体中文', instructions: '', createdAt: '', engine: 'local-nmt', backend: 'native-sidecar', status: 'running', completed: 0, total: 4 }
  let settings = { engine: 'local-nmt', language: '简体中文', instructions: '', automaticOrigins: [], automaticLanguages: [], displayMode: 'replace', hoverShowOriginal: false, autoApplyCached: true }
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getTranslations') return { records: [row], settings }
    if (method === 'setTranslationSettings') { settings = input; return settings }
    if (method === 'showTranslation') return { applied: row.completed, total: 4, unmatched: 4-row.completed }
    if (method === 'watchTranslation') return false
    if (method === 'getTranslationRecord') return { ...row, paragraphs: [{ id: 'p', source: 'Hello', text: '你好' }] }
    return fallback(method, input)
  })
  await act(async () => root.render(<Fixture />))
  await act(async () => state.listener?.({ type: 'translation-delta', id: 'stream', url: row.url, completed: 2, total: 4, status: 'running', backend: 'native-sidecar', deltaParagraphs: [] }))
  expect(element.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('2')
  row.status = 'completed'; row.completed = 4
  await act(async () => state.listener?.({ type: 'translations' }))
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="网页翻译"]')!.click())
  const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent === name)!
  await act(async () => button('双语对照').click())
  expect(settings.displayMode).toBe('bilingual')
  expect(document.querySelector('[role=dialog]')).toBeNull()
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="网页翻译"]')!.click())
  expect(button('双语对照').getAttribute('aria-pressed')).toBe('true')
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('本地离线 · 原生加速')
  await act(async () => document.querySelector<HTMLInputElement>('input[role=switch]')!.click())
  expect(settings.hoverShowOriginal).toBe(true)
  expect(state.request.mock.calls.some(([name]) => name === 'translatePage')).toBe(false)
  expect(state.request.mock.calls.some(([name]) => name === 'getTranslationRecord')).toBe(false)
  await act(async () => button('历史记录').click())
  await act(async () => document.querySelector<HTMLButtonElement>('.hbs-browser-record')!.click())
  const details = [...document.querySelectorAll('details')].find(node => node.textContent?.includes('本次记录'))!
  await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')) })
  expect(state.request).toHaveBeenCalledWith('getTranslationRecord', { id: 'stream' })
  expect(details.textContent).toContain('你好')
})

it('closes the autofill popover before awaiting fillAutofill and ignores OS auth cancellation quietly', async () => {
  const fallback = state.request.getMockImplementation()!
  let rejectFill!: (err: Error) => void
  state.request.mockImplementation((method, input) => {
    if (method === 'getAutofillSuggestions') {
      return Promise.resolve({
        origin: 'https://example.test',
        language: 'en',
        documentRevision: 1,
        forms: [{ id: 'login-form', kind: 'account', origin: 'https://example.test', destinationOrigin: 'https://example.test', fields: ['username', 'password'], label: 'Sign in' }],
        accounts: [{ id: 'acc-1', origin: 'https://example.test', site: 'Example', alias: 'Main Account', username: 'alice@example.test', updatedAt: '2026-12-10T10:00:00Z' }],
        cards: [],
        addresses: [],
        fields: ['username'],
      })
    }
    if (method === 'fillAutofill') {
      return new Promise((_, reject) => {
        rejectFill = reject
      })
    }
    return fallback(method, input)
  })

  await act(async () => root.render(<Fixture />))
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="账号与自动填充"]')!.click())
  const accountBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('Main Account'))!
  expect(accountBtn).toBeTruthy()

  await act(async () => accountBtn.click())
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(state.request).toHaveBeenCalledWith('fillAutofill', {
    target: { engine: 'embedded', tabId: 'test' },
    documentRevision: 1,
    formId: 'login-form',
    reference: { kind: 'account', id: 'acc-1' },
  })

  await act(async () => {
    rejectFill(new Error('browser_os_auth_canceled'))
    await Promise.resolve()
  })
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(document.querySelector('[role=alert]')).toBeNull()
})

it('refreshes same-origin autofill suggestions once and retries fillAutofill on browser_document_changed and browser_autofill_form_changed', async () => {
  const fallback = state.request.getMockImplementation()!
  let suggestionCalls = 0
  let fillCalls = 0
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getAutofillSuggestions') {
      suggestionCalls += 1
      return {
        origin: 'https://example.test',
        language: 'en',
        documentRevision: suggestionCalls === 1 ? 1 : 2,
        forms: [{ id: suggestionCalls === 1 ? 'login-form-v1' : 'login-form-v2', kind: 'account', origin: 'https://example.test', destinationOrigin: 'https://example.test', fields: ['username', 'password'], label: 'Sign in' }],
        accounts: [{ id: 'acc-1', origin: 'https://example.test', site: 'Example', alias: 'Main Account', username: 'alice@example.test', updatedAt: '2026-12-10T10:00:00Z' }],
        cards: [],
        addresses: [],
        fields: ['username'],
      }
    }
    if (method === 'fillAutofill') {
      fillCalls += 1
      if (fillCalls === 1) throw new Error('browser_autofill_form_changed')
      return { filled: ['username', 'password'] }
    }
    return fallback(method, input)
  })

  await act(async () => root.render(<Fixture />))
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="账号与自动填充"]')!.click())
  const accountBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('Main Account'))!
  await act(async () => accountBtn.click())

  expect(suggestionCalls).toBe(2)
  expect(fillCalls).toBe(2)
  expect(state.request).toHaveBeenCalledWith('fillAutofill', {
    target: { engine: 'embedded', tabId: 'test' },
    documentRevision: 1,
    formId: 'login-form-v1',
    reference: { kind: 'account', id: 'acc-1' },
  })
  expect(state.request).toHaveBeenCalledWith('fillAutofill', {
    target: { engine: 'embedded', tabId: 'test' },
    documentRevision: 2,
    formId: 'login-form-v2',
    reference: { kind: 'account', id: 'acc-1' },
  })
  expect(document.querySelector('[role=alert]')).toBeNull()
})

it('refuses to retry fillAutofill when the page navigated to a different origin after browser_document_changed', async () => {
  const fallback = state.request.getMockImplementation()!
  let suggestionCalls = 0
  let fillCalls = 0
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getAutofillSuggestions') {
      suggestionCalls += 1
      return {
        origin: suggestionCalls === 1 ? 'https://example.test' : 'https://other.test',
        language: 'en',
        documentRevision: suggestionCalls,
        forms: [{ id: 'login-form', kind: 'account', origin: suggestionCalls === 1 ? 'https://example.test' : 'https://other.test', destinationOrigin: suggestionCalls === 1 ? 'https://example.test' : 'https://other.test', fields: ['username', 'password'], label: 'Sign in' }],
        accounts: [{ id: 'acc-1', origin: 'https://example.test', site: 'Example', alias: 'Main Account', username: 'alice@example.test', updatedAt: '2026-12-10T10:00:00Z' }],
        cards: [],
        addresses: [],
        fields: ['username'],
      }
    }
    if (method === 'fillAutofill') {
      fillCalls += 1
      throw new Error('browser_document_changed')
    }
    return fallback(method, input)
  })

  await act(async () => root.render(<Fixture />))
  await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="账号与自动填充"]')!.click())
  const accountBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('Main Account'))!
  await act(async () => accountBtn.click())

  expect(suggestionCalls).toBe(2)
  expect(fillCalls).toBe(1)
  expect(document.querySelector('[role=alert]')?.textContent).toContain('browser_document_changed')
})

it('shows an empty-state card with management shortcut when explicitly clicking the in-page key icon with no saved credentials', async () => {
  const fallback = state.request.getMockImplementation()!
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getAutofillSuggestions') {
      return {
        origin: 'https://example.test',
        language: 'en',
        documentRevision: 1,
        forms: [{ id: 'login-form', kind: 'account', origin: 'https://example.test', destinationOrigin: 'https://example.test', fields: ['username', 'password'], label: 'Sign in' }],
        accounts: [],
        cards: [],
        addresses: [],
        fields: ['username'],
      }
    }
    return fallback(method, input)
  })

  await act(async () => root.render(<Fixture />))
  await act(async () => state.listener?.({ type: 'autofill-anchor', tabId: 'test', formId: 'login-form', kind: 'account', fieldName: 'username', empty: true, explicit: true, rect: { x: 40, y: 80, width: 220, height: 34 } }))

  const dialog = document.querySelector('[role=dialog]')!
  expect(dialog).toBeTruthy()
  expect(dialog.textContent).toContain('当前站点暂无已保存凭据')
  const manageBtn = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === '管理密码与自动填充')!
  expect(manageBtn).toBeTruthy()
  await act(async () => manageBtn.click())
  expect(state.appAction).toHaveBeenCalledWith('workbench:action', {
    action: {
      type: 'open-browser-settings',
      section: 'autofill',
      target: { engine: 'embedded', tabId: 'test' },
    },
  })
})

it('keeps HBS inspection in the page context menu without a Chrome DevTools entry', async () => {
  await act(async () => root.render(<Fixture />))
  await act(async () => state.listener?.({ type: 'context-menu', tabId: 'test', x: 10, y: 20, selection: false }))
  const menu = document.querySelector('[role=menu]')!
  expect(menu.textContent).not.toContain('DevTools')
  const inspect = [...menu.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === '检查')!
  await act(async () => inspect.click())
  expect(state.request).toHaveBeenCalledWith('captureContextMenu', { tabId: 'test', purpose: 'reference' })
})

it('focuses field-autofill for keyboard capture and dismisses cleanly on IME, paste, and OS window blur', async () => {
  const fallback = state.request.getMockImplementation()!
  state.request.mockImplementation(async (method, input) => {
    if (method === 'getAutofillSuggestions') {
      return {
        origin: 'https://example.test',
        language: 'en',
        documentRevision: 1,
        forms: [{ id: 'login-form', kind: 'account', origin: 'https://example.test', destinationOrigin: 'https://example.test', fields: ['username'], label: 'Sign in' }],
        accounts: [{ id: 'acc-1', origin: 'https://example.test', site: 'Example', alias: 'Work Account', username: 'user@example.test', updatedAt: '2026-11-19T10:00:00Z' }],
        cards: [],
        addresses: [],
        fields: ['username'],
      }
    }
    return fallback(method, input)
  })
  await act(async () => root.render(<Fixture />))

  // IME Process key dismisses field-autofill and restores native page focus.
  await act(async () => state.listener?.({ type: 'autofill-anchor', tabId: 'test', formId: 'login-form', kind: 'account', fieldName: 'username-ime', empty: true, rect: { x: 40, y: 80, width: 220, height: 34 } }))
  const dialog = document.querySelector('[role=dialog]')!
  expect(dialog).toBeTruthy()
  expect(document.activeElement).toBe(dialog)
  expect(state.overlay).toHaveBeenLastCalledWith(true, { focusFrame: true })
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', bubbles: true })) })
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(state.restoreFocus).toHaveBeenCalledTimes(1)

  // Ctrl+V paste chord dismisses field-autofill and restores native page focus.
  state.restoreFocus.mockClear()
  await act(async () => state.listener?.({ type: 'autofill-anchor', tabId: 'test', formId: 'login-form', kind: 'account', fieldName: 'username-paste', empty: true, rect: { x: 40, y: 80, width: 220, height: 34 } }))
  expect(document.querySelector('[role=dialog]')).toBeTruthy()
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true })) })
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(state.restoreFocus).toHaveBeenCalledTimes(1)

  // Window blur (e.g. Windows Security Passkey dialog) dismisses field-autofill without stealing focus.
  state.restoreFocus.mockClear()
  await act(async () => state.listener?.({ type: 'autofill-anchor', tabId: 'test', formId: 'login-form', kind: 'account', fieldName: 'username-blur', empty: true, rect: { x: 40, y: 80, width: 220, height: 34 } }))
  expect(document.querySelector('[role=dialog]')).toBeTruthy()
  await act(async () => { window.dispatchEvent(new Event('blur')) })
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(state.restoreFocus).not.toHaveBeenCalled()
})
})

describe('BrowserControlActivityView', () => {
  it('keeps an uncertain operation distinct from a completed one in the installed browser toolbar', () => {
    expect(browserActivityText({ action: 'click', status: 'unknown', startedAt: 1 }, text => text)).toContain('结果待确认')
    expect(browserActivityText({ action: 'click', status: 'completed', startedAt: 1 }, text => text)).toContain('已完成')
  })
})
