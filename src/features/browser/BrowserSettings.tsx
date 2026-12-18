// SPDX-License-Identifier: MPL-2.0
import { SearchField } from '@/components/ui/SearchField'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ChevronDown, ExternalLink, FileEdit, Globe, Plus, Trash2, X } from 'lucide-react'
import type {
  HbsBrowserPreferences,
  HbsBrowserSearchEngine,
  HbsBrowserTranslationRecord,
  HbsBrowserTranslationSummary,
  HbsBrowserTranslationSettings,
  HbsBrowserTranslationState,
} from '@hongbaoshu/frontend-api/plugin'
import { isBrowserOsAuthCanceled } from '@shared/browser/browserUserServiceErrors'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { ConfiguredModelPicker } from '@/features/chat/models/ConfiguredModelPicker'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useWorkbenchStore } from '@/store'
import { BrowserLibrarySettings } from './BrowserLibrarySettings'
import { BrowserLanguagePacksSettings } from './BrowserLanguagePacksSettings'
import { acceptBrowserPageState } from './browserPageState'
import { showBrowserPage } from './browserPresentationState'
import { useBrowserServiceText as usePrototypeText } from './useBrowserServiceText'
import { BrowserImportDialog } from './BrowserImportDialog'
import './browserSettings.css'

type Options = { providers: { id: string; label: string; model: string }[]; skills: { id: string; name: string }[] }
type RecordFilter = 'all' | 'completed' | 'failed'

const TARGET_LANGUAGE_PRESETS = ['简体中文', '繁體中文', 'English', '日本語', '한국어', 'Français', 'Deutsch', 'Español', 'Русский'] as const

const SOURCE_LANGUAGE_OPTIONS = [
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'es', label: 'Español' },
  { code: 'ru', label: 'Русский' },
  { code: 'pt', label: 'Português' },
  { code: 'it', label: 'Italiano' },
  { code: 'nl', label: 'Nederlands' },
  { code: 'pl', label: 'Polski' },
  { code: 'tr', label: 'Türkçe' },
  { code: 'vi', label: 'Tiếng Việt' },
  { code: 'id', label: 'Bahasa Indonesia' },
  { code: 'uk', label: 'Українська' },
  { code: 'ar', label: 'العربية' },
  { code: 'cs', label: 'Čeština' },
  { code: 'zh', label: '中文' },
] as const

function sourceLangLabel(code: string): string {
  const normalized = code.trim().toLowerCase()
  return SOURCE_LANGUAGE_OPTIONS.find(item => item.code === normalized)?.label ?? code
}

function describeSystemDisplayLanguage(code: string | undefined): string {
  const normalized = (code || (typeof navigator !== 'undefined' ? navigator.language : '')).trim().toLowerCase().replace(/_/gu, '-')
  if (!normalized) return ''
  if (normalized.startsWith('zh')) {
    return /(?:^|-)(?:hant|tw|hk|mo)(?:-|$)/u.test(normalized) ? '繁體中文' : '简体中文'
  }
  const base = normalized.split('-')[0]
  return SOURCE_LANGUAGE_OPTIONS.find(item => item.code === base)?.label ?? code ?? ''
}

function normalizeOriginInput(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname || (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/u.test(parsed.hostname))) return null
    return parsed.origin
  } catch {
    return null
  }
}

export function BrowserSettings() {
  const text = usePrototypeText()
  const [importOpen, setImportOpen] = useState(false)
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const requested = params.get('browserView') ?? 'general'
  const view = ['general', 'downloads', 'history', 'translation', 'language-packs'].includes(requested) ? requested : 'general'

  const searchEngineSelectId = useId()
  const targetLangId = useId()
  const skillSelectId = useId()
  const instructionsId = useId()
  const addSiteInputId = useId()
  const addLangSelectId = useId()

  const availableModels = useWorkbenchStore(s => s.availableModels)
  const selectedSessionModel = useWorkbenchStore(s => s.selectedModel)

  const [state, setState] = useState<HbsBrowserTranslationState | null>(null)
  const [settings, setSettings] = useState<HbsBrowserTranslationSettings | null>(null)
  const [instructionsDraft, setInstructionsDraft] = useState('')
  const [instructionsOpen, setInstructionsOpen] = useState(false)
  const [customTargetLang, setCustomTargetLang] = useState(false)
  const [siteInput, setSiteInput] = useState('')
  const [siteInputError, setSiteInputError] = useState('')
  const [options, setOptions] = useState<Options>({ providers: [], skills: [] })
  const [preferences, setPreferences] = useState<HbsBrowserPreferences | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [recordFilter, setRecordFilter] = useState<RecordFilter>('all')
  const [proofreadId, setProofreadId] = useState<string | null>(null)
  const [proofreadQuery, setProofreadQuery] = useState('')
  const [preferenceError, setPreferenceError] = useState('')
  const [translationError, setTranslationError] = useState('')
  const [optionsError, setOptionsError] = useState('')
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [modelPickerAnchor, setModelPickerAnchor] = useState<HTMLElement | null>(null)
  const proofreadDialogRef = useRef<HTMLElement | null>(null)

  useNativeSurfaceOverlay(Boolean(proofreadId), () => [proofreadDialogRef.current])

  const refresh = useCallback(async () => {
    const value = await window.workbench.browserTranslationRequest({ method: 'state' })
    if (value && 'records' in value) {
      setState(value)
      setSettings(value.settings)
    }
  }, [])

  useEffect(() => {
    let active = true
    void window.workbench.browserWorkbenchGetPreferences?.().then(
      value => { if (active) setPreferences(value) },
      err => { if (active) setPreferenceError(String(err)) },
    )
    void window.workbench.browserTranslationRequest?.({ method: 'state' }).then(
      value => {
        if (active && value && 'records' in value) {
          setState(value)
          setSettings(value.settings)
          setInstructionsDraft(value.settings.instructions)
          setCustomTargetLang(!TARGET_LANGUAGE_PRESETS.includes(value.settings.language as typeof TARGET_LANGUAGE_PRESETS[number]))
        }
      },
      err => { if (active) setTranslationError(String(err)) },
    )
    void window.workbench.browserTranslationRequest?.({ method: 'options' }).then(
      value => { if (active && value && 'providers' in value) setOptions(value) },
      err => { if (active) setOptionsError(String(err)) },
    )
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!state?.records.some(row => row.status === 'running')) return
    const timer = setInterval(() => { void refresh().catch(err => setError(String(err))) }, 1000)
    return () => clearInterval(timer)
  }, [state, refresh])

  const run = async (operation: () => Promise<unknown>, refreshTranslation = true) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await operation()
      if (refreshTranslation) await refresh()
    } catch (err) {
      if (!isBrowserOsAuthCanceled(err)) setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const commitSettings = async (next: HbsBrowserTranslationSettings) => {
    setSettings(next)
    setError('')
    try {
      const updated = await window.workbench.browserTranslationRequest({ method: 'settings', settings: next })
      if (updated && 'records' in updated) {
        setState(updated)
        setSettings(updated.settings)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const openTranslatedPage = async (url: string) => {
    setError('')
    try {
      let next = await window.workbench.browserWorkbenchCreateTab(url.startsWith('file:') ? {} : { url })
      if (url.startsWith('file:') && next.activeTabId) next = await window.workbench.browserWorkbenchOpen({ tabId: next.activeTabId, url })
      acceptBrowserPageState(next)
      if (next.activeTabId) {
        await showBrowserPage({ engine: 'embedded', tabId: next.activeTabId })
        navigate('/chat')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const [detail, setDetail] = useState<HbsBrowserTranslationRecord | null>(null)
  const [detailRevision, setDetailRevision] = useState(0)
  useEffect(() => {
    let active = true
    if (proofreadId) void window.workbench.browserTranslationRequest({ method: 'getRecord', id: proofreadId }).then(row => {
      if (!active) return
      if (row && 'paragraphs' in row) setDetail(row)
      else setProofreadId(null)
    }).catch(err => { if (active) { setError(String(err)); setProofreadId(null) } })
    return () => { active = false }
  }, [proofreadId, detailRevision])
  const proofreadRecord = detail?.id === proofreadId ? detail : null
  const preferenceNotice = view === 'general' && preferences?.unavailable?.length
    ? text('部分浏览器设置无法读取。其他设置仍可使用，原有数据已保留。')
    : undefined
  const statusLabel = (row: HbsBrowserTranslationSummary) => text(({ running: '翻译中', completed: '已完成', cancelled: '已取消', failed: '失败', interrupted: '已中断' })[row.status])

  const explicitSelection = settings?.provider
    ? { provider: settings.provider, model: settings.model ?? '' }
    : undefined
  const matchedExplicitModel = explicitSelection
    ? availableModels.find(m => m.providerId === explicitSelection.provider && (!explicitSelection.model || m.modelId === explicitSelection.model))
    : undefined
  const activeModelSummary = explicitSelection
    ? (matchedExplicitModel?.name ?? ([options.providers.find(p => p.id === explicitSelection.provider)?.label ?? explicitSelection.provider, explicitSelection.model].filter(Boolean).join(' · ')))
    : selectedSessionModel
      ? `${text('跟随当前会话模型')} (${selectedSessionModel})`
      : text('跟随当前会话模型')

  const filteredRecords = useMemo(() => {
    const list = (state?.records ?? []).slice().reverse()
    return list.filter(row => {
      if (recordFilter === 'completed' && row.status !== 'completed') return false
      if (recordFilter === 'failed' && !['failed', 'cancelled', 'interrupted'].includes(row.status)) return false
      if (!query.trim()) return true
      return `${row.title} ${row.url} ${row.language} ${row.model ?? ''} ${row.instructions}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    })
  }, [state?.records, recordFilter, query])

  const hasFailedRecords = Boolean(state?.records.some(row => ['failed', 'cancelled', 'interrupted'].includes(row.status)))

  return (
    <section className="hbs-browser-settings-shell">
      {importOpen && (
        <BrowserImportDialog
          onClose={() => setImportOpen(false)}
        />
      )}
      <header className="hbs-browser-settings-topbar">
        <h2>{text('浏览器与翻译')}</h2>
      </header>

      <div className="hbs-browser-settings">
        <nav className="hbs-browser-segmented-nav" aria-label={text('浏览器设置')}>
          {([
            ['general', '常规'],
            ['translation', '网页翻译'],
            ['language-packs', '语言包'],
            ['downloads', '下载记录'],
            ['history', '历史记录'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={view === id}
              onClick={() => {
                const next = new URLSearchParams(params)
                next.set('browserView', id)
                setParams(next, { replace: true })
              }}
            >
              {text(label)}
            </button>
          ))}
        </nav>

        {view === 'general' && preferences && (
          <div className="hbs-browser-group">
            <div className="hbs-browser-group-head">
              <span className="hbs-browser-group-title">{text('常规')}</span>
            </div>
            <div className="hbs-browser-settings-list">
              <div className="hbs-browser-settings-row"><div><strong>{text('导入浏览器数据')}</strong>
                <small>{text('从 Microsoft Edge、Google Chrome 导入密码、登录 Cookie、浏览记录或 CSV 密码文件')}</small></div>
                <button type="button" className="hbs-browser-outline-btn" onClick={() => setImportOpen(true)}>{text('导入数据…')}</button></div>
              <div className="hbs-browser-settings-row">
                <div>
                  <label htmlFor={searchEngineSelectId} className="hbs-browser-row-label">{text('默认搜索引擎')}</label>
                  <small>{text('地址栏输入关键词与未指定引擎的网页搜索默认使用此服务')}</small>
                </div>
                <ThemedSelect
                  id={searchEngineSelectId}
                  className="hbs-browser-select"
                  value={preferences.searchEngine ?? 'bing'}
                  disabled={busy}
                  onChange={event => {
                    const searchEngine = event.target.value as HbsBrowserSearchEngine
                    void run(async () => setPreferences(await window.workbench.browserWorkbenchSetPreferences({ searchEngine })), false)
                  }}
                >
                  <option value="bing">Bing</option>
                  <option value="google">Google</option>
                  <option value="baidu">{text('百度')}</option>
                  <option value="duckduckgo">DuckDuckGo</option>
                </ThemedSelect>
              </div>
              <div className="hbs-browser-settings-row">
                <div>
                  <strong>{text('自动缩宽桌面宽页')}</strong>
                  <small>{text('默认关闭并以 100% 原生比例渲染响应式网页；开启后将超出面板宽度的桌面页面等比缩小')}</small>
                </div>
                <button
                  type="button"
                  className="hbs-browser-switch"
                  role="switch"
                  aria-label={text('自动缩宽桌面宽页')}
                  aria-checked={Boolean(preferences.autoFitWidth)}
                  disabled={busy}
                  onClick={() => {
                    const autoFitWidth = !preferences.autoFitWidth
                    void run(async () => setPreferences(await window.workbench.browserWorkbenchSetPreferences({ autoFitWidth })), false)
                  }}
                />
              </div>
              <div className="hbs-browser-settings-row">
                <div>
                  <strong>{text('保留网站会话')}</strong>
                  <small>{text('在本机保留登录状态与 Cookie，网站过期后仍需重新登录')}</small>
                </div>
                <button
                  type="button"
                  className="hbs-browser-switch"
                  role="switch"
                  aria-label={text('保留网站会话')}
                  aria-checked={preferences.retainSession}
                  disabled={busy}
                  onClick={() => {
                    const retainSession = !preferences.retainSession
                    void run(async () => setPreferences(await window.workbench.browserWorkbenchSetPreferences({ retainSession })), false)
                  }}
                />
              </div>
              <div className="hbs-browser-settings-row">
                <div>
                  <strong>{text('在工作面板打开链接')}</strong>
                </div>
                <button
                  type="button"
                  className="hbs-browser-switch"
                  role="switch"
                  aria-label={text('在工作面板打开链接')}
                  aria-checked={preferences.openLinksInPanel}
                  disabled={busy}
                  onClick={() => {
                    const openLinksInPanel = !preferences.openLinksInPanel
                    void run(async () => setPreferences(await window.workbench.browserWorkbenchSetPreferences({ openLinksInPanel })), false)
                  }}
                />
              </div>
            </div>
          </div>
        )}

        <BrowserLibrarySettings view={view} preferences={preferences} onPreferences={setPreferences} />

        {view === 'language-packs' && <BrowserLanguagePacksSettings />}

        {view === 'translation' && (
          <div className="hbs-browser-translation-pane">
            {settings && (
              <>
                <div className="hbs-browser-group">
                  <div className="hbs-browser-group-head">
                    <span className="hbs-browser-group-title">{text('翻译偏好')}</span>
                  </div>
                  <div className="hbs-browser-settings-list">
                    <div className="hbs-browser-settings-row hbs-browser-reading-prefs">
                      <span className="hbs-browser-row-label" id="browser-translation-display">{text('译文显示方式')}</span>
                      <div role="group" aria-labelledby="browser-translation-display" className="hbs-browser-mini-pills">
                        {(['replace', 'bilingual'] as const).map(mode => <button key={mode} type="button"
                          aria-pressed={(settings.displayMode ?? 'replace') === mode}
                          onClick={() => { void commitSettings({ ...settings, displayMode: mode }) }}>
                          {text(mode === 'replace' ? '译文' : '双语对照')}
                        </button>)}
                      </div>
                    </div>
                    <div className="hbs-browser-settings-row">
                      <span className="hbs-browser-row-label">{text('悬停查看原文')}</span>
                      <button type="button" className="hbs-browser-switch" role="switch" aria-label={text('悬停查看原文')} aria-checked={Boolean(settings.hoverShowOriginal)} onClick={() => { void commitSettings({ ...settings, hoverShowOriginal: !settings.hoverShowOriginal }) }}><span /></button>
                    </div>
                    <div className="hbs-browser-settings-row">
                      <div>
                        <label htmlFor={targetLangId} className="hbs-browser-row-label">{text('默认目标语言')}</label>
                      </div>
                      <div className="hbs-browser-row-controls">
                        {!customTargetLang ? (
                          <ThemedSelect
                            id={targetLangId}
                            className="hbs-browser-select"
                            value={TARGET_LANGUAGE_PRESETS.includes(settings.language as typeof TARGET_LANGUAGE_PRESETS[number]) ? settings.language : '__custom__'}
                            onChange={event => {
                              if (event.target.value === '__custom__') {
                                setCustomTargetLang(true)
                                return
                              }
                              void commitSettings({ ...settings, language: event.target.value })
                            }}
                          >
                            {TARGET_LANGUAGE_PRESETS.map(lang => <option key={lang} value={lang}>{lang}</option>)}
                            <option value="__custom__">{text('其他语言…')}</option>
                          </ThemedSelect>
                        ) : (
                          <div className="hbs-browser-inline-custom-lang">
                            <input
                              id={targetLangId}
                              value={settings.language}
                              onChange={event => setSettings({ ...settings, language: event.target.value })}
                              onBlur={() => {
                                if (settings.language.trim()) void commitSettings({ ...settings, language: settings.language.trim() })
                              }}
                              onKeyDown={event => {
                                if (event.key === 'Enter' && !event.nativeEvent.isComposing && settings.language.trim()) {
                                  void commitSettings({ ...settings, language: settings.language.trim() })
                                }
                              }}
                            />
                            <button
                              type="button"
                              onClick={() => {
                                setCustomTargetLang(false)
                                if (!TARGET_LANGUAGE_PRESETS.includes(settings.language as typeof TARGET_LANGUAGE_PRESETS[number])) {
                                  void commitSettings({ ...settings, language: '简体中文' })
                                }
                              }}
                            >
                              {text('返回')}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="hbs-browser-settings-row">
                      <div>
                        <strong>{text('翻译方式')}</strong>
                        <small>
                          {(settings.engine ?? (settings.provider ? 'ai-model' : 'local-nmt')) === 'local-nmt'
                            ? text('默认在本机离线翻译，不消耗模型额度，已随包内置中英双向')
                            : text('调用已配置的 AI 模型进行语境化翻译，按渠道计费')}
                        </small>
                      </div>
                      <div className="hbs-browser-row-controls">
                        <div className="hbs-browser-mini-pills" role="group" aria-label={text('翻译方式')}>
                          <button
                            type="button"
                            aria-pressed={(settings.engine ?? (settings.provider ? 'ai-model' : 'local-nmt')) === 'local-nmt'}
                            onClick={() => { void commitSettings({ ...settings, engine: 'local-nmt' }) }}
                          >
                            {text('本地离线（免费）')}
                          </button>
                          <button
                            type="button"
                            aria-pressed={(settings.engine ?? (settings.provider ? 'ai-model' : 'local-nmt')) === 'ai-model'}
                            onClick={() => { void commitSettings({ ...settings, engine: 'ai-model' }) }}
                          >
                            {text('AI 模型')}
                          </button>
                        </div>
                      </div>
                    </div>

                    {(settings.engine ?? (settings.provider ? 'ai-model' : 'local-nmt')) === 'local-nmt' ? (
                      <div className="hbs-browser-settings-row">
                        <div>
                          <strong>{text('离线语言包')}</strong>
                          <small>{text('中英双向已就绪；阅读日、韩、法、德、俄等其他语种网页可按需下载扩展包')}</small>
                        </div>
                        <button
                          type="button"
                          className="hbs-browser-outline-btn"
                          onClick={() => {
                            const next = new URLSearchParams(params)
                            next.set('browserView', 'language-packs')
                            setParams(next, { replace: true })
                          }}
                        >
                          {text('管理语言包')}
                        </button>
                      </div>
                    ) : (
                      <div className="hbs-browser-settings-row">
                        <div>
                          <strong>{text('翻译模型')}</strong>
                        </div>
                        <div className="hbs-browser-row-controls">
                          {availableModels.length > 0 ? (
                            <button
                              type="button"
                              className="hbs-browser-model-trigger"
                              aria-expanded={Boolean(modelPickerAnchor)}
                              onClick={event => setModelPickerAnchor(current => current ? null : event.currentTarget)}
                            >
                              {explicitSelection && <ProviderIcon provider={explicitSelection.provider} model={explicitSelection.model} size={14} />}
                              <span className="hbs-browser-model-trigger-text">{activeModelSummary}</span>
                              <ChevronDown size={13} aria-hidden="true" />
                            </button>
                          ) : (
                            <ThemedSelect
                              aria-label={text('翻译模型')}
                              className="hbs-browser-select"
                              value={settings.provider ?? ''}
                              onChange={event => {
                                const provider = event.target.value
                                const next: HbsBrowserTranslationSettings = {
                                  ...settings,
                                  engine: 'ai-model',
                                  ...(provider ? { provider, model: options.providers.find(row => row.id === provider)?.model ?? '' } : { provider: undefined, model: undefined }),
                                }
                                void commitSettings(next)
                              }}
                            >
                              <option value="">{text('跟随当前会话模型')}</option>
                              {options.providers.map(row => <option key={row.id} value={row.id}>{row.label}{row.model ? ` · ${row.model}` : ''}</option>)}
                            </ThemedSelect>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="hbs-browser-settings-row">
                      <div>
                        <strong>{text('回访时自动显示本地译本')}</strong>
                        <small>{text('重新打开已翻译过的网页时直接加载本地缓存译本（同网页优先展示 AI 译本），可随时切回原文')}</small>
                      </div>
                      <button
                        type="button"
                        className="hbs-browser-switch"
                        role="switch"
                        aria-label={text('回访时自动显示本地译本')}
                        aria-checked={settings.autoApplyCached !== false}
                        disabled={busy}
                        onClick={() => { void commitSettings({ ...settings, autoApplyCached: settings.autoApplyCached === false }) }}
                      />
                    </div>

                    {(settings.engine ?? (settings.provider ? 'ai-model' : 'local-nmt')) === 'ai-model' && (
                      <div className="hbs-browser-settings-row is-stackable">
                        <div className="hbs-browser-settings-row-top">
                          <div>
                            <label htmlFor={skillSelectId} className="hbs-browser-row-label">{text('翻译技能')}</label>
                            {!instructionsOpen && settings.instructions.trim() && (
                              <small className="hbs-browser-instructions-preview">{settings.instructions}</small>
                            )}
                          </div>
                          <div className="hbs-browser-row-controls">
                            <ThemedSelect
                              id={skillSelectId}
                              className="hbs-browser-select"
                              value={settings.skillId ?? ''}
                              onChange={event => {
                                const skillId = event.target.value
                                void commitSettings({ ...settings, ...(skillId ? { skillId } : { skillId: undefined }) })
                              }}
                            >
                              <option value="">{text('内置翻译')}</option>
                              {options.skills.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
                            </ThemedSelect>
                            <button
                              type="button"
                              className="hbs-browser-outline-btn"
                              aria-expanded={instructionsOpen}
                              aria-controls={instructionsId}
                              onClick={() => setInstructionsOpen(open => !open)}
                            >
                              {text('编辑要求')}
                            </button>
                          </div>
                        </div>
                        {instructionsOpen && (
                          <div id={instructionsId} className="hbs-browser-instructions-box">
                            <textarea
                              aria-label={text('默认翻译要求')}
                              value={instructionsDraft}
                              placeholder={text('补充术语表、语气或保留不译的内容（失焦自动保存）')}
                              onChange={event => setInstructionsDraft(event.target.value)}
                              onBlur={() => {
                                if (instructionsDraft !== settings.instructions) {
                                  void commitSettings({ ...settings, instructions: instructionsDraft })
                                }
                              }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div className="hbs-browser-group">
                  <div className="hbs-browser-group-head">
                    <span className="hbs-browser-group-title">{text('自动翻译规则')}</span>
                  </div>
                  <div className="hbs-browser-settings-list">
                    <div className="hbs-browser-settings-row">
                      <div>
                        <strong>{text('非 Windows 显示语言一律自动翻译')}</strong>
                        <small>
                          {describeSystemDisplayLanguage(state?.systemDisplayLanguage)
                            ? text('检测到网页非当前系统显示语言（{{lang}}）时自动翻译为默认目标语言', { lang: describeSystemDisplayLanguage(state?.systemDisplayLanguage) })
                            : text('检测到网页非当前系统显示语言时自动翻译为默认目标语言')}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="hbs-browser-switch"
                        role="switch"
                        aria-label={text('非 Windows 显示语言一律自动翻译')}
                        aria-checked={settings.autoTranslateNonSystemLanguage === true}
                        disabled={busy}
                        onClick={() => {
                          void commitSettings({ ...settings, autoTranslateNonSystemLanguage: settings.autoTranslateNonSystemLanguage !== true })
                        }}
                      />
                    </div>

                    <div className="hbs-browser-settings-row is-stackable">
                      <div className="hbs-browser-settings-row-top">
                        <div>
                          <label htmlFor={addLangSelectId} className="hbs-browser-row-label">{text('自动翻译的语言')}</label>
                          <small>{text('检测到网页为这些语言时自动翻译为默认目标语言')}</small>
                        </div>
                        <ThemedSelect
                          id={addLangSelectId}
                          className="hbs-browser-select is-compact"
                          value=""
                          onChange={event => {
                            const code = event.target.value
                            if (!code) return
                            if (code === '__non_system__') {
                              void commitSettings({ ...settings, autoTranslateNonSystemLanguage: true })
                              return
                            }
                            if (settings.automaticLanguages.includes(code)) return
                            void commitSettings({ ...settings, automaticLanguages: [...settings.automaticLanguages, code] })
                          }}
                        >
                          <option value="">＋ {text('添加语言')}</option>
                          {settings.autoTranslateNonSystemLanguage !== true && (
                            <option value="__non_system__">{text('非 Windows 显示语言一律自动翻译')}</option>
                          )}
                          {SOURCE_LANGUAGE_OPTIONS.filter(opt => !settings.automaticLanguages.includes(opt.code)).map(opt => (
                            <option key={opt.code} value={opt.code}>{opt.label} ({opt.code})</option>
                          ))}
                        </ThemedSelect>
                      </div>
                      {(settings.autoTranslateNonSystemLanguage === true || settings.automaticLanguages.length > 0) && (
                        <div className="hbs-browser-chip-list">
                          {settings.autoTranslateNonSystemLanguage === true && (
                            <span className="hbs-browser-chip">
                              <span>{text('所有非 Windows 显示语言')}</span>
                              <button
                                type="button"
                                aria-label={`${text('删除')} ${text('所有非 Windows 显示语言')}`}
                                onClick={() => {
                                  void commitSettings({ ...settings, autoTranslateNonSystemLanguage: false })
                                }}
                              >
                                <X size={12} />
                              </button>
                            </span>
                          )}
                          {settings.automaticLanguages.map(code => (
                            <span key={code} className="hbs-browser-chip">
                              <span>{sourceLangLabel(code)}</span>
                              <button
                                type="button"
                                aria-label={`${text('删除')} ${sourceLangLabel(code)}`}
                                onClick={() => {
                                  void commitSettings({ ...settings, automaticLanguages: settings.automaticLanguages.filter(item => item !== code) })
                                }}
                              >
                                <X size={12} />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="hbs-browser-settings-row is-stackable">
                      <div className="hbs-browser-settings-row-top">
                        <div>
                          <label htmlFor={addSiteInputId} className="hbs-browser-row-label">{text('自动翻译的网站')}</label>
                          <small>{text('打开这些来源的页面时自动翻译')}</small>
                        </div>
                      </div>
                      <form
                        className="hbs-browser-inline-add"
                        onSubmit={event => {
                          event.preventDefault()
                          const origin = normalizeOriginInput(siteInput)
                          if (!origin) {
                            setSiteInputError(text('保存的资料格式不正确，请检查输入。'))
                            return
                          }
                          setSiteInputError('')
                          setSiteInput('')
                          if (!settings.automaticOrigins.includes(origin)) {
                            void commitSettings({ ...settings, automaticOrigins: [...settings.automaticOrigins, origin] })
                          }
                        }}
                      >
                        <input
                          id={addSiteInputId}
                          value={siteInput}
                          spellCheck={false}
                          autoCorrect="off"
                          autoCapitalize="none"
                          placeholder={text('输入域名或网址，如 github.com')}
                          onChange={event => { setSiteInput(event.target.value); if (siteInputError) setSiteInputError('') }}
                        />
                        <button type="submit" className="hbs-browser-outline-btn" disabled={!siteInput.trim()}>
                          <Plus size={13} aria-hidden="true" />
                          {text('添加网站')}
                        </button>
                      </form>
                      {siteInputError && <small role="alert" className="hbs-browser-inline-error">{siteInputError}</small>}
                      {settings.automaticOrigins.length > 0 && (
                        <div className="hbs-browser-chip-list">
                          {settings.automaticOrigins.map(origin => (
                            <span key={origin} className="hbs-browser-chip">
                              <Globe size={11} aria-hidden="true" />
                              <span>{origin.replace(/^https?:\/\//u, '')}</span>
                              <button
                                type="button"
                                aria-label={`${text('删除')} ${origin}`}
                                onClick={() => {
                                  void commitSettings({ ...settings, automaticOrigins: settings.automaticOrigins.filter(item => item !== origin) })
                                }}
                              >
                                <X size={12} />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </>
            )}

            <div className="hbs-browser-group">
              <div className="hbs-browser-group-head">
                <span className="hbs-browser-group-title">{text('本地译本库')}</span>
                <div className="hbs-browser-group-actions">
                  <div className="hbs-browser-mini-pills">
                    {([
                      ['all', '全部'],
                      ['completed', '已缓存'],
                      ['failed', '失败'],
                    ] as const).map(([id, label]) => (
                      <button key={id} type="button" aria-pressed={recordFilter === id} onClick={() => setRecordFilter(id)}>
                        {text(label)}
                      </button>
                    ))}
                  </div>
                  {hasFailedRecords && (
                    <button
                      type="button"
                      className="hbs-browser-outline-btn"
                      disabled={busy}
                      onClick={() => { void run(() => window.workbench.browserTranslationRequest({ method: 'clearFailed' })) }}
                    >
                      {text('清理失败项')}
                    </button>
                  )}
                </div>
              </div>

              <div role="search" className="hbs-browser-settings-bar">
                <SearchField
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="none"
                  aria-label={text('搜索翻译记录')}
                  value={query}
                  onValueChange={setQuery}
                  placeholder={text('搜索网页、语言、模型或翻译要求')}
                />
              </div>

              <div className="hbs-browser-settings-list">
                {filteredRecords.map(row => (
                  <div className="hbs-browser-settings-row" key={row.id}>
                    <div className="hbs-browser-record-main">
                      <div className="hbs-browser-record-title-line">
                        <strong>{row.title || row.url}</strong>
                        <span className={`hbs-browser-status-badge is-${row.status}`}>
                          {row.language} · {statusLabel(row)} · {row.completed}/{row.total}
                        </span>
                      </div>
                      <small className="hbs-browser-record-meta">
                        {[
                          (() => { try { return new URL(row.url).hostname } catch { return row.url } })(),
                          new Date(row.createdAt).toLocaleString(),
                          (row.engine === 'local-nmt' || row.provider === 'local-nmt')
                            ? text(row.backend === 'native-sidecar' ? '本地离线 · 原生加速' : row.backend === 'wasm-worker' ? '本地离线 · WASM' : '本地离线')
                            : [row.provider, row.model].filter(Boolean).join(' · '),
                        ].filter(Boolean).join(' · ')}
                      </small>
                      {row.error && <small role="alert" className="hbs-browser-record-error">{row.error}</small>}
                    </div>
                    <div className="hbs-browser-library-actions">
                      {/^https?:/u.test(row.url) && (
                        <button type="button" className="hbs-browser-outline-btn" onClick={() => { void openTranslatedPage(row.url) }}>
                          <ExternalLink size={12} aria-hidden="true" />
                          {text('打开')}
                        </button>
                      )}
                      {row.status === 'completed' && (
                        <button type="button" className="hbs-browser-outline-btn" onClick={() => { setProofreadId(row.id); setProofreadQuery(''); setEdits({}) }}>
                          <FileEdit size={12} aria-hidden="true" />
                          {text('校对')}
                        </button>
                      )}
                      {row.status === 'running' ? (
                        <button type="button" className="hbs-browser-outline-btn" disabled={busy} onClick={() => { void run(() => window.workbench.browserTranslationRequest({ method: 'cancel', id: row.id })) }}>
                          {text('停止')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="hbs-browser-icon-btn"
                          aria-label={`${text('删除')} ${row.title || row.url}`}
                          disabled={busy}
                          onClick={() => {
                            void run(async () => {
                              await window.workbench.browserTranslationRequest({ method: 'remove', id: row.id })
                              if (proofreadId === row.id) setProofreadId(null)
                            })
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
                {!filteredRecords.length && (
                  <p className="hbs-browser-settings-empty">{text(query || recordFilter !== 'all' ? '没有匹配的记录' : '暂无翻译记录')}</p>
                )}
              </div>
            </div>
          </div>
        )}

        {preferenceNotice && <p role="status" className="hbs-browser-settings-error">{preferenceNotice}</p>}
        {[error, ...(view === 'translation' ? [translationError, optionsError, state?.settingsIssue] : [preferenceError])]
          .filter(Boolean)
          .map((message, index) => (
            <p key={index} role="alert" className="hbs-browser-settings-error">{message}</p>
          ))}
      </div>

      {modelPickerAnchor && settings && (
        <ConfiguredModelPicker
          anchor={modelPickerAnchor}
          selection={explicitSelection}
          onClose={() => setModelPickerAnchor(null)}
          onPick={picked => {
            setModelPickerAnchor(null)
            if (!picked) {
              void commitSettings({ ...settings, engine: 'ai-model', provider: undefined, model: undefined })
            } else {
              void commitSettings({ ...settings, engine: 'ai-model', provider: picked.providerId, model: picked.modelId })
            }
          }}
        />
      )}

      {proofreadRecord && (
        <div
          className="hbs-browser-settings-backdrop"
          onKeyDown={event => { if (event.key === 'Escape' && !busy) setProofreadId(null) }}
        >
          <section
            ref={proofreadDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={text('校对与修订译文')}
            className="hbs-browser-settings-dialog is-wide"
          >
            <header>
              <div className="hbs-browser-proofread-head">
                <h3>{proofreadRecord.title || proofreadRecord.url}</h3>
                <small>
                  {[
                    proofreadRecord.language,
                    proofreadRecord.backend === 'native-sidecar' ? text('本地离线 · 原生加速') : proofreadRecord.backend === 'wasm-worker' ? text('本地离线 · WASM') : proofreadRecord.model,
                    `${proofreadRecord.paragraphs.length} 段`,
                    proofreadRecord.usage ? `Token ${proofreadRecord.usage.inputTokens} / ${proofreadRecord.usage.outputTokens}` : '',
                  ].filter(Boolean).join(' · ')}
                </small>
              </div>
              <button type="button" className="hbs-browser-icon-btn" aria-label={text('关闭')} onClick={() => setProofreadId(null)}>
                <X size={15} />
              </button>
            </header>
            <div role="search" className="hbs-browser-proofread-toolbar">
              <SearchField
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="none"
                aria-label={text('搜索翻译记录')}
                value={proofreadQuery}
                onValueChange={setProofreadQuery}
                placeholder={text('搜索网页、语言或翻译要求')}
              />
            </div>
            <div className="hbs-browser-proofread-list">
              {proofreadRecord.paragraphs
                .filter(p => !proofreadQuery.trim() || `${p.source} ${p.text}`.toLocaleLowerCase().includes(proofreadQuery.trim().toLocaleLowerCase()))
                .map(paragraph => {
                  const currentValue = edits[paragraph.id] ?? paragraph.text
                  const dirty = edits[paragraph.id] !== undefined && edits[paragraph.id] !== paragraph.text
                  return (
                    <div key={paragraph.id} className="hbs-browser-proofread-item">
                      <div className="hbs-browser-proofread-source">
                        <span className="hbs-browser-proofread-tag">{text('原文')}</span>
                        <p>{paragraph.source}</p>
                      </div>
                      <div className="hbs-browser-proofread-target">
                        <div className="hbs-browser-proofread-target-head">
                          <span className="hbs-browser-proofread-tag">{text('译文')}</span>
                          {paragraph.edited && <span className="hbs-browser-edited-pill">{text('已人工修订')}</span>}
                          {dirty && (
                            <button
                              type="button"
                              className="is-primary hbs-browser-save-segment-btn"
                              disabled={busy}
                              onClick={() => {
                                void run(async () => {
                                  await window.workbench.browserTranslationRequest({
                                    method: 'edit',
                                    id: proofreadRecord.id,
                                    paragraphId: paragraph.id,
                                    text: currentValue,
                                  })
                                  setDetailRevision(revision => revision + 1)
                                  setEdits(current => {
                                    const next = { ...current }
                                    delete next[paragraph.id]
                                    return next
                                  })
                                })
                              }}
                            >
                              {text('保存修订')}
                            </button>
                          )}
                        </div>
                        <textarea
                          aria-label={text('修订译文')}
                          rows={Math.min(5, Math.max(2, Math.ceil((currentValue.length || 20) / 42)))}
                          value={currentValue}
                          onChange={event => setEdits(current => ({ ...current, [paragraph.id]: event.target.value }))}
                        />
                      </div>
                    </div>
                  )
                })}
            </div>
            <footer>
              <span />
              <button type="button" onClick={() => setProofreadId(null)}>{text('关闭')}</button>
            </footer>
          </section>
        </div>
      )}
    </section>
  )
}
