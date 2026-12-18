// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CreditCard, Globe, KeyRound, Languages, MapPin, RotateCw, X } from 'lucide-react'
import type {
  HbsBrowserAutofillSuggestions,
  HbsBrowserBounds,
  HbsBrowserExtensionContextMenuItem,
  HbsBrowserPageTarget,
  HbsBrowserSiteInfo,
  HbsBrowserTranslationDisplayReceipt,
  HbsBrowserTranslationEngine,
  HbsBrowserTranslationRecord,
  HbsBrowserTranslationSummary,
  HbsBrowserTranslationSettings,
  HbsBrowserTranslationState,
} from '@hongbaoshu/frontend-api/plugin'
import { appRequest, browserClient } from './bridge'
import { requestNativeSurfaceFocusRestore, useNativeSurfaceOverlay, useNativeSurfaceVisible, usePrototypeText } from './environment'
import './BrowserUserServices.css'

const QUICK_LANGUAGES = ['简体中文', '繁體中文', 'English', '日本語', '한국어'] as const

const SOURCE_LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  en: 'English',
  'en-us': 'English',
  'en-gb': 'English',
  ja: '日本語',
  'ja-jp': '日本語',
  ko: '한국어',
  'ko-kr': '한국어',
  zh: '中文',
  'zh-cn': '简体中文',
  'zh-hans': '简体中文',
  'zh-tw': '繁體中文',
  'zh-hk': '繁體中文',
  'zh-hant': '繁體中文',
  fr: 'Français',
  de: 'Deutsch',
  es: 'Español',
  ru: 'Русский',
  pt: 'Português',
  it: 'Italiano',
  nl: 'Nederlands',
  pl: 'Polski',
  tr: 'Türkçe',
  vi: 'Tiếng Việt',
  id: 'Bahasa Indonesia',
  uk: 'Українська',
  ar: 'العربية',
  cs: 'Čeština',
}

function describeLanguageCode(code: string): string {
  const normalized = code.trim().toLowerCase()
  return SOURCE_LANGUAGE_LABELS[normalized] ?? SOURCE_LANGUAGE_LABELS[normalized.split('-')[0]] ?? code
}

export function isAiTranslationRecord(row: Pick<HbsBrowserTranslationRecord, 'engine' | 'provider'>): boolean {
  return row.engine === 'ai-model' || (row.engine !== 'local-nmt' && row.provider !== 'local-nmt')
}

export function pickPreferredCompletedTranslation(
  records: readonly HbsBrowserTranslationSummary[],
  url: string | null,
  preferredLanguage: string,
): HbsBrowserTranslationSummary | undefined {
  if (!url) return undefined
  const completedForUrl = records.filter(row => row.url === url && row.status === 'completed')
  if (!completedForUrl.length) return undefined
  const newestFirst = [...completedForUrl].reverse()
  return newestFirst.find(row => row.language === preferredLanguage && isAiTranslationRecord(row))
    ?? newestFirst.find(row => row.language === preferredLanguage)
    ?? newestFirst.find(row => isAiTranslationRecord(row))
    ?? newestFirst[0]
}

export type MissingLanguagePackPrompt =
  | { kind: 'missing-pack'; packCode: string; packLabel: string; requiredDirection: string; targetLanguage: string }
  | { kind: 'unsupported'; langHint: string; targetLanguage: string }

export function parseMissingLanguagePackError(rawError: unknown, targetLanguage: string): MissingLanguagePackPrompt | null {
  const message = rawError instanceof Error ? rawError.message : String(rawError ?? '')
  const packMatch = /browser_translation_language_pack_missing:([^:]+):([^:]+):([a-z]+)/u.exec(message)
  if (packMatch) {
    return {
      kind: 'missing-pack',
      packCode: packMatch[1],
      packLabel: packMatch[2],
      requiredDirection: packMatch[3],
      targetLanguage,
    }
  }
  const unsupportedMatch = /browser_translation_local_language_unsupported:(.+)$/u.exec(message)
  if (unsupportedMatch) {
    return {
      kind: 'unsupported',
      langHint: unsupportedMatch[1],
      targetLanguage,
    }
  }
  return null
}

const LANGUAGE_LABEL_FAMILIES: Readonly<Record<string, string>> = {
  '简体中文': 'zh-hans',
  '繁體中文': 'zh-hant',
  '繁体中文': 'zh-hant',
  '中文': 'zh',
  chinese: 'zh',
  english: 'en',
  '英语': 'en',
  '英文': 'en',
  '日本語': 'ja',
  '日语': 'ja',
  '日文': 'ja',
  japanese: 'ja',
  '한국어': 'ko',
  '韩语': 'ko',
  '韩文': 'ko',
  korean: 'ko',
  'français': 'fr',
  '法语': 'fr',
  french: 'fr',
  deutsch: 'de',
  '德语': 'de',
  german: 'de',
  'español': 'es',
  '西班牙语': 'es',
  spanish: 'es',
  'русский': 'ru',
  '俄语': 'ru',
  russian: 'ru',
  'português': 'pt',
  '葡萄牙语': 'pt',
  portuguese: 'pt',
  italiano: 'it',
  '意大利语': 'it',
  italian: 'it',
  nederlands: 'nl',
  '荷兰语': 'nl',
  dutch: 'nl',
  polski: 'pl',
  '波兰语': 'pl',
  polish: 'pl',
  'türkçe': 'tr',
  '土耳其语': 'tr',
  turkish: 'tr',
  'tiếng việt': 'vi',
  '越南语': 'vi',
  vietnamese: 'vi',
  'bahasa indonesia': 'id',
  '印尼语': 'id',
  indonesian: 'id',
  'українська': 'uk',
  '乌克兰语': 'uk',
  ukrainian: 'uk',
  'العربية': 'ar',
  '阿拉伯语': 'ar',
  arabic: 'ar',
  'čeština': 'cs',
  '捷克语': 'cs',
  czech: 'cs',
}

export function normalizeLanguageFamily(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/_/gu, '-')
  if (!cleaned || cleaned === 'und' || cleaned === 'mul' || cleaned === 'zxx' || cleaned === 'auto') return ''
  const mapped = LANGUAGE_LABEL_FAMILIES[cleaned]
  if (mapped) return mapped
  if (cleaned === 'zh') return 'zh'
  if (cleaned.startsWith('zh-')) {
    if (/(?:^|-)(?:hant|tw|hk|mo)(?:-|$)/u.test(cleaned)) return 'zh-hant'
    if (/(?:^|-)(?:hans|cn|sg|my)(?:-|$)/u.test(cleaned)) return 'zh-hans'
    return 'zh'
  }
  if (/^[a-z]{2,3}(?:-[a-z0-9]+)*$/u.test(cleaned)) return cleaned.split('-')[0]
  if (cleaned.includes('简体')) return 'zh-hans'
  if (cleaned.includes('繁')) return 'zh-hant'
  if (cleaned.includes('english')) return 'en'
  if (cleaned.includes('日本') || cleaned.includes('日文') || cleaned.includes('日语')) return 'ja'
  if (cleaned.includes('한국') || cleaned.includes('韩')) return 'ko'
  return ''
}

function sameLanguageFamily(sourceLang: string, targetLabel: string): boolean {
  const src = normalizeLanguageFamily(sourceLang)
  const tgt = normalizeLanguageFamily(targetLabel)
  if (!src || !tgt) return false
  if (src === tgt) return true
  if ((src === 'zh' && tgt.startsWith('zh')) || (tgt === 'zh' && src.startsWith('zh'))) return true
  return false
}

export function sameSystemDisplayLanguage(pageLang: string, systemLang: string): boolean {
  const page = normalizeLanguageFamily(pageLang)
  const sys = normalizeLanguageFamily(systemLang)
  if (!page || !sys) return false
  if (page === sys) return true
  if (page.startsWith('zh') && sys.startsWith('zh')) return true
  return false
}

function ExtensionContextItems({ items, activate }: { items: HbsBrowserExtensionContextMenuItem[]; activate: (id: string) => void }) {
  return <>{items.map(item => item.type === 'separator' ? <div key={item.id} role="separator" /> : item.children?.length ? <details key={item.id} className="hbs-browser-context-submenu"><summary role="menuitem" aria-haspopup="menu" aria-disabled={!item.enabled} onClick={event => { if (!item.enabled) event.preventDefault() }}>{item.label}</summary><div role="menu" aria-label={item.label}><ExtensionContextItems items={item.children} activate={activate} /></div></details> : <button key={item.id} type="button" role={item.type === 'checkbox' ? 'menuitemcheckbox' : item.type === 'radio' ? 'menuitemradio' : 'menuitem'} aria-checked={item.type === 'normal' ? undefined : item.checked} disabled={!item.enabled} title={item.label} onClick={() => activate(item.id)}>{item.checked && <span aria-hidden="true">✓ </span>}{item.label}</button>)}</>
}

export function useBrowserUserServices(input: { target?: HbsBrowserPageTarget; url: string | null; revision: number; visible: boolean; privatePage?: boolean; viewport?: React.RefObject<HTMLElement | null>; canGoBack?: boolean; canGoForward?: boolean; back?: () => void; forward?: () => void; reload?: () => void; inspect?: () => void; annotate?: () => void }) {
  const text = usePrototypeText(), pageKey = JSON.stringify(input.target)
  const pageInstanceKey = `${pageKey}:${input.url ?? ''}:${input.revision}`
  const latest = useRef(input); latest.current = input
  const [panel, setPanel] = useState<'site' | 'translation' | 'custom' | 'history' | 'autofill' | 'field-autofill' | null>(null)
  const [data, setData] = useState<HbsBrowserTranslationState | null>(null)
  const pageScopeKey = `${pageKey}:${input.url ?? ''}`
  const [suggestionsEntry, setSuggestionsEntry] = useState<{ key: string; value: HbsBrowserAutofillSuggestions } | null>(null)
  const suggestions = suggestionsEntry?.key === pageScopeKey ? suggestionsEntry.value : null
  const [site, setSite] = useState<HbsBrowserSiteInfo | null>(null)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [hasAiProviders, setHasAiProviders] = useState(false)
  const [missingPackPrompt, setMissingPackPrompt] = useState<MissingLanguagePackPrompt | null>(null)
  const [language, setLanguage] = useState('简体中文'), [instructions, setInstructions] = useState(''), [query, setQuery] = useState('')
  const [shownId, setShownId] = useState<string | null>(null)
  const [shownReceipt, setShownReceipt] = useState<HbsBrowserTranslationDisplayReceipt | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null), [formId, setFormId] = useState('')
  const [fieldTarget, setFieldTarget] = useState<{ formId: string; kind: 'account' | 'card' | 'address'; fieldKey: string } | null>(null)
  const [cardId, setCardId] = useState(''), [billingId, setBillingId] = useState(''), [shippingId, setShippingId] = useState(''), [sameShipping, setSameShipping] = useState(true), [addressFormId, setAddressFormId] = useState('')
  const [anchor, setAnchor] = useState({ left: 8, top: 34 }), [drafting, setDrafting] = useState(false)
  const [context, setContext] = useState<{ x: number; y: number; selection: boolean; extensionItems?: HbsBrowserExtensionContextMenuItem[] } | null>(null)

  const automatic = useRef(new Map<string, string>())
  const autoCachedApplied = useRef(new Set<string>())
  const [staleCacheEpoch, setStaleCacheEpoch] = useState(0)
  const staleCacheKeys = useRef(new Set<string>())
  const manualOriginal = useRef(new Set<string>())
  const dismissedFields = useRef(new Set<string>())
  const showing = useRef<string | null>(null)
  const initialDisplay = useRef<Promise<void> | null>(null)
  const [detail, setDetail] = useState<HbsBrowserTranslationRecord | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const drafts = useRef(new Map<string, { language: string; instructions: string }>())
  const suggestionsRef = useRef<HbsBrowserAutofillSuggestions | null>(null)
  suggestionsRef.current = suggestions

  const request = useRef(0), choice = useRef(0)
  const pendingDisplay = useRef<{ id: string; key: string; url: string | null; revision: number; choice: number } | null>(null)
  const isCurrent = useCallback((key: string, url: string | null, revision: number, epoch: number) => key === JSON.stringify(latest.current.target) && url === latest.current.url && revision === latest.current.revision && epoch === choice.current, [])
  const siteButton = useRef<HTMLButtonElement>(null), translationButton = useRef<HTMLButtonElement>(null), accountButton = useRef<HTMLButtonElement>(null), root = useRef<HTMLElement>(null)
  const nativeVisible = useNativeSurfaceVisible()
  const busyRef = useRef(busy)
  busyRef.current = busy

  useNativeSurfaceOverlay(input.visible && (panel !== null || context !== null), { focusFrame: panel === 'field-autofill' })
  const errorTextWithCode = (value: unknown) => {
    const message = value instanceof Error ? value.message : String(value ?? '')
    const code = value && typeof value === 'object' && 'code' in value && typeof (value as { code?: unknown }).code === 'string'
      ? (value as { code: string }).code
      : ''
    return `${code} ${message}`
  }
  const isOsAuthCanceled = (value: unknown) => /\bbrowser_os_auth_canceled\b/u.test(errorTextWithCode(value))
  const isAutofillRetryableChange = (value: unknown) => /\b(?:browser_document_changed|browser_autofill_form_changed)\b/u.test(errorTextWithCode(value))
  const failure = (value: unknown) => setError(value instanceof Error ? value.message : String(value))
  const act = async (operation: () => Promise<unknown>) => { if (busy) return; setBusy(true); setError(''); try { await operation() } catch (err) { if (!isOsAuthCanceled(err)) failure(err) } finally { setBusy(false) } }
  const manage = (section: 'autofill' | 'translation' | 'language-packs') => { void appRequest('workbench:action', { action: { type: 'open-browser-settings', section, ...(input.target ? { target: input.target } : {}) } }).catch(failure); setPanel(null) }

  const place = (button: HTMLButtonElement | null) => {
    const rectangle = button?.getBoundingClientRect()
    setAnchor({
      left: Math.max(8, Math.min(rectangle?.left ?? 8, innerWidth - 352)),
      top: Math.min(rectangle?.bottom ?? 26, innerHeight - 100) + 8,
    })
  }

  const placeAtFieldRect = useCallback((rect: HbsBrowserBounds) => {
    const box = latest.current.viewport?.current?.getBoundingClientRect()
    const baseLeft = (box?.left ?? 0) + rect.x
    const belowTop = (box?.top ?? 34) + rect.y + rect.height + 6
    const aboveTop = (box?.top ?? 34) + rect.y - 196
    const top = belowTop + 200 > innerHeight && aboveTop >= 38 ? aboveTop : Math.min(belowTop, innerHeight - 120)
    setAnchor({
      left: Math.max(8, Math.min(baseLeft, innerWidth - 316)),
      top: Math.max(8, top),
    })
  }, [])

  const open = (next: typeof panel) => {
    setError('')
    setContext(null)
    place(next === 'site' ? siteButton.current : next === 'autofill' ? accountButton.current : translationButton.current)
    setPanel(panel === next ? null : next)
  }

  const refresh = useCallback(async () => {
    const sequence = ++request.current, next = await browserClient.request('getTranslations', {})
    if (sequence !== request.current) return
    setData(next)
    const pending = pendingDisplay.current, active = latest.current, tracked = pending && next.records.find(row => row.id === pending.id)
    if (tracked && pending && pending.choice === choice.current && pending.key === JSON.stringify(active.target) && pending.url === active.url && pending.revision === active.revision && active.target) {
      if (tracked.status === 'running' || tracked.status === 'completed') {
        if (showing.current !== tracked.id) {
          showing.current = tracked.id
          initialDisplay.current = browserClient.request('showTranslation', { target: active.target, id: tracked.id }).then(receipt => {
            if (isCurrent(pending.key, pending.url, pending.revision, pending.choice)) { setShownId(tracked.id); setShownReceipt(receipt) }
          }).catch(err => { if (isCurrent(pending.key,pending.url,pending.revision,pending.choice)) { showing.current = null; failure(err) } })
          await initialDisplay.current
        }
        if (tracked.status === 'completed' && pendingDisplay.current === pending) pendingDisplay.current = null
      } else if (tracked.status === 'failed' || tracked.status === 'cancelled') {
        pendingDisplay.current = null
        if (tracked.status === 'failed' && tracked.error && isCurrent(pending.key, pending.url, pending.revision, pending.choice)) {
          setError(tracked.error)
        }
      }
    }
  }, [isCurrent])

  useEffect(() => {
    let active = true
    const loadSuggestions = async (): Promise<HbsBrowserAutofillSuggestions | null> => {
      if (!input.target || !/^https?:/u.test(input.url ?? '')) { if (active) setSuggestionsEntry(null); return null }
      try {
        const value = await browserClient.request('getAutofillSuggestions', { target: input.target })
        if (active) {
          setSuggestionsEntry({ key: pageScopeKey, value })
          setFormId(current => value.forms.some(f => f.id === current) ? current : (value.forms[0]?.id ?? ''))
        }
        return value
      } catch {
        if (active) setSuggestionsEntry(null)
        return null
      }
    }
    void loadSuggestions()
    void refresh().catch(err => { if (active) failure(err) })
    void browserClient.request('getTranslationOptions', {}).then(
      opts => { if (active) setHasAiProviders(Array.isArray(opts?.providers) && opts.providers.length > 0) },
      () => {},
    )
    const stop = browserClient.subscribe(event => {
      if (event.type === 'saved-data') void loadSuggestions()
      if (event.type === 'forms' && input.target?.engine === 'embedded' && event.tabId === input.target.tabId) {
        void loadSuggestions()
      }
      if (event.type === 'autofill-anchor' && input.target?.engine === 'embedded' && event.tabId === input.target.tabId) {
        void (async () => {
          const currentSuggestions = event.explicit || !suggestionsRef.current?.forms.some(f => f.id === event.formId)
            ? await loadSuggestions()
            : suggestionsRef.current
          if (!active) return
          if (!event.explicit && !currentSuggestions) return
          const fieldKey = `${pageInstanceKey}:${event.formId}:${event.fieldName}`
          const hasCandidates = currentSuggestions
            ? (event.kind === 'account'
              ? currentSuggestions.accounts.length > 0
                || (currentSuggestions.relatedAccounts?.length ?? 0) > 0
                || currentSuggestions.addresses.some(row => Boolean(row.phone.trim()))
              : event.kind === 'card'
                ? currentSuggestions.cards.length > 0
                : currentSuggestions.addresses.length > 0)
            : false
          if (!event.explicit) {
            if (!event.empty || event.isNewPassword || !hasCandidates || dismissedFields.current.has(fieldKey)) return
          }
          setError('')
          setContext(null)
          setFormId(event.formId)
          setFieldTarget({ formId: event.formId, kind: event.kind, fieldKey })
          placeAtFieldRect(event.rect)
          setPanel('field-autofill')
        })()
      }
      if (event.type === 'translation-delta' && event.url === latest.current.url) {
        setData(current => current && ({ ...current, records: current.records.map(row => row.id === event.id
          ? { ...row, completed: event.completed, total: event.total, status: event.status, backend: event.backend }
          : row) }))
        const epoch = choice.current
        if (input.target && showing.current === event.id && event.deltaParagraphs.length) {
          const target = input.target
          void Promise.resolve(initialDisplay.current).then(async () => {
            if (!active || showing.current !== event.id || epoch !== choice.current) return
            const receipt = await browserClient.request('applyTranslationDelta', { target, id: event.id, documentRevision: input.revision, paragraphIds: event.deltaParagraphs.map(p => p.id) })
            if (active && epoch === choice.current && receipt) setShownReceipt({ applied: event.completed - receipt.unmatched, total: event.total, unmatched: event.total - event.completed + receipt.unmatched })
          }).catch(error => { if (active) failure(error) })
        }
      }
      if (event.type === 'translations') void refresh().catch(failure)
      if (event.type === 'context-menu' && input.target?.engine === 'embedded' && event.tabId === input.target.tabId) {
        const box = input.viewport?.current?.getBoundingClientRect()
        setPanel(null)
        setError('')
        setContext({ x: (box?.left ?? 0) + event.x, y: (box?.top ?? 34) + event.y, selection: event.selection, extensionItems: event.extensionItems })
      }
    })
    return () => { active = false; request.current += 1; stop() }
  }, [pageKey, pageScopeKey, pageInstanceKey, input.url, input.revision, placeAtFieldRect, refresh])

  useEffect(() => {
    showing.current = null; initialDisplay.current = null; setDetailId(null); setPanel(null); setContext(null); setShownId(null); setShownReceipt(null); setSite(null); setMissingPackPrompt(null)
    setCardId(''); setBillingId(''); setShippingId(''); setAddressFormId(''); setSelectedId(null); setFieldTarget(null)
    setDrafting(false); pendingDisplay.current = null; choice.current += 1
  }, [pageKey, input.url, input.revision])

  useEffect(() => { if (!input.visible) setPanel(null) }, [input.visible])
  useEffect(() => { if (data && !drafting) { setLanguage(data.settings.language); setInstructions(data.settings.instructions) } }, [data?.settings, drafting])
  useEffect(() => { if (drafting) drafts.current.set(selectedId ?? `new:${pageKey}:${input.url}`, { language, instructions }) }, [drafting, selectedId, pageKey, input.url, language, instructions])

  useEffect(() => {
    if (panel !== 'field-autofill' || !input.visible) return
    const element = root.current
    if (!element || element.contains(document.activeElement)) return
    element.focus({ preventScroll: true })
  }, [panel, input.visible, nativeVisible])

  useEffect(() => {
    if (!panel && !context) return
    const dismissFieldAutofill = (restoreFocus: boolean) => {
      if (panel === 'field-autofill' && fieldTarget) dismissedFields.current.add(fieldTarget.fieldKey)
      if (panel === 'field-autofill' && restoreFocus) requestNativeSurfaceFocusRestore()
      setPanel(null)
      setContext(null)
    }
    const close = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node) && ![siteButton.current, translationButton.current, accountButton.current].some(button => button?.contains(event.target as Node))) {
        const clickedViewport = event.target instanceof Element && Boolean(event.target.closest('[data-browser-viewport="true"]'))
        dismissFieldAutofill(clickedViewport)
      }
    }
    const onWindowBlur = () => {
      if (panel !== 'field-autofill' || busyRef.current) return
      dismissFieldAutofill(false)
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        dismissFieldAutofill(true)
        return
      }
      // Seamless typing, IME, and paste passthrough when an in-page input autofill dropdown is open.
      if (panel === 'field-autofill' && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement)) {
        if (event.isComposing || event.key === 'Process') {
          dismissFieldAutofill(true)
          return
        }
        const isPasteChord = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'v'
        if (isPasteChord) {
          dismissFieldAutofill(true)
          return
        }
        const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey
        const forwardKey = event.key === 'Backspace' || event.key === 'Delete'
        if (printable || forwardKey) {
          event.preventDefault()
          dismissFieldAutofill(true)
          const active = latest.current
          if (active.target) {
            void browserClient.request('sendPageInput', {
              target: active.target,
              documentRevision: suggestionsRef.current?.documentRevision ?? active.revision,
              input: printable ? { type: 'text', text: event.key } : { type: 'key', key: event.key },
            }).catch(() => {})
          }
        }
      }
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', key)
    window.addEventListener('blur', onWindowBlur)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', key)
      window.removeEventListener('blur', onWindowBlur)
    }
  }, [panel, context, fieldTarget])

  const records = data?.records.filter(row => row.url === input.url) ?? []
  const running = records.filter(row => row.status === 'running')
  const warmLanguage = panel === 'translation' && input.visible && !input.privatePage && data?.settings.engine === 'local-nmt'
    && !records.some(row => row.language === data.settings.language && (row.status === 'completed' || row.status === 'running'))
    ? suggestions?.language : undefined
  useEffect(() => {
    const target = latest.current.target
    if (warmLanguage && target) {
      void browserClient.request('prepareTranslation', { target, sourceLanguage: warmLanguage }).catch(() => {
        // The explicit translation action handles missing packs and backend fallback.
      })
    }
  }, [warmLanguage, pageInstanceKey, data?.settings.language])
  const selected = data?.records.find(row => row.id === selectedId)

  const requestTranslation = async (
    epoch: number,
    targetLanguage: string,
    useDefaults: boolean,
    explicitPreviousId?: string,
    engineOverride?: HbsBrowserTranslationEngine,
  ) => {
    if (!input.target) return
    manualOriginal.current.delete(pageInstanceKey)
    setMissingPackPrompt(null)
    const previousRef = explicitPreviousId ?? (!useDefaults && selectedId ? selectedId : undefined)
    const effectiveInstructions = useDefaults ? data?.settings.instructions ?? '' : instructions
    const inferredOverride = engineOverride ?? (!useDefaults && effectiveInstructions.trim() ? 'ai-model' : undefined)
    const row = await browserClient.request('translatePage', {
      target: input.target,
      language: targetLanguage,
      instructions: effectiveInstructions,
      ...(previousRef ? { previousId: previousRef } : {}),
      ...(inferredOverride ? { engineOverride: inferredOverride } : {}),
    })
    if (!isCurrent(pageKey, input.url, input.revision, epoch)) return
    if (!useDefaults && !explicitPreviousId) {
      setSelectedId(row.id)
      setDrafting(false)
      drafts.current.delete(`new:${pageKey}:${input.url}`)
    }
    const target = input.target
    const { paragraphs: _paragraphs, ...summaryRow } = row
    setData(current => current
      ? {
          ...current,
          records: current.records.some(r => r.id === row.id)
            ? current.records.map(r => r.id === row.id ? summaryRow : r)
            : [...current.records, summaryRow],
        }
      : current)
    const pending = { id: row.id, key: pageKey, url: input.url, revision: input.revision, choice: epoch }
    pendingDisplay.current = row.status === 'running' ? pending : null
    setPanel(current => current === 'translation' || current === 'custom' ? null : current)
    if (row.status === 'running' || row.status === 'completed') {
      showing.current = row.id
      initialDisplay.current = browserClient.request('showTranslation', { target, id: row.id }).then(receipt => {
        if (isCurrent(pending.key, pending.url, pending.revision, pending.choice)) {
          setShownId(row.id)
          setShownReceipt(receipt)
        }
      }).catch(err => {
        if (isCurrent(pending.key, pending.url, pending.revision, pending.choice)) {
          showing.current = null
          failure(err)
        }
      })
      await Promise.all([initialDisplay.current, refresh().catch(failure)])
      return
    }
    showing.current = null
    await refresh()
  }

  const show = (id: string | null, refreshLanguage?: string) => act(async () => {
    if (!input.target) return
    const readingPanel = panel === 'translation' || panel === 'custom' ? panel : null
    if (readingPanel) setPanel(null)
    const epoch = ++choice.current
    pendingDisplay.current = null
    setMissingPackPrompt(null)
    showing.current = id
    if (id === null) manualOriginal.current.add(pageInstanceKey)
    else manualOriginal.current.delete(pageInstanceKey)
    try {
      const receipt = await browserClient.request('showTranslation', { target: input.target, id })
      if (isCurrent(pageKey, input.url, input.revision, epoch)) {
        setShownId(id)
        setShownReceipt(receipt)
        setPanel(current => current === 'translation' || current === 'custom' ? null : current)
      }
    } catch (err) {
      if (!isCurrent(pageKey, input.url, input.revision, epoch)) return
      if (refreshLanguage === undefined || !(err instanceof Error) || err.message !== 'browser_translation_source_changed') {
        if (readingPanel) setPanel(current => current ?? readingPanel)
        throw err
      }
      await requestTranslation(epoch, refreshLanguage, true)
    }
  })

  const start = (
    targetLanguage = language,
    useDefaults = false,
    explicitPreviousId?: string,
    engineOverride?: HbsBrowserTranslationEngine,
  ) => {
    if (busy) return Promise.resolve()
    setBusy(true)
    setError('')
    const readingPanel = panel === 'translation' || panel === 'custom' ? panel : null
    if (readingPanel) setPanel(null)
    return requestTranslation(++choice.current, targetLanguage, useDefaults, explicitPreviousId, engineOverride)
      .catch((err) => {
        const missing = parseMissingLanguagePackError(err, targetLanguage)
        if (missing) {
          setMissingPackPrompt(missing)
          if (latest.current.visible) {
            place(translationButton.current)
            setPanel(current => current ?? 'translation')
          }
          return
        }
        if (readingPanel) setPanel(current => current ?? readingPanel)
        failure(err)
      })
      .finally(() => {
        setBusy(false)
      })
  }

  // Automatically apply locally cached translation when revisiting a previously translated page (preferring AI translations over local NMT).
  useEffect(() => {
    const settings = data?.settings
    if (!settings || settings.autoApplyCached === false || !input.target || !input.url || !input.visible || busy || shownId || running.length) return
    if (!/^https?:/u.test(input.url) || manualOriginal.current.has(pageInstanceKey) || autoCachedApplied.current.has(pageInstanceKey)) return
    const preferred = pickPreferredCompletedTranslation(data.records, input.url, settings.language)
    if (!preferred) return
    autoCachedApplied.current.add(pageInstanceKey)
    const epoch = choice.current
    void browserClient.request('showTranslation', { target: input.target, id: preferred.id }).then(receipt => {
      if (isCurrent(pageKey, input.url, input.revision, epoch)) {
        showing.current = preferred.id
        setShownId(preferred.id)
        setShownReceipt(receipt)
      }
    }).catch(() => {
      // If a dynamic page completely replaced its source, allow automatic rules to translate fresh text.
      staleCacheKeys.current.add(pageInstanceKey)
      setStaleCacheEpoch(current => current + 1)
    })
  }, [data?.records, data?.settings, input.target, input.url, input.revision, input.visible, busy, shownId, running.length, pageInstanceKey, pageKey, isCurrent])

  // Automatic translation rules (origin, explicit source language, or non-system display language).
  useEffect(() => {
    const settings = data?.settings
    if (!settings || !input.target || !input.url || !input.visible || !suggestions || busy || shownId || running.length) return
    if (!/^https?:/u.test(input.url) || manualOriginal.current.has(pageInstanceKey)) return
    const hasAutoApplicableCache = settings.autoApplyCached !== false
      && !staleCacheKeys.current.has(pageInstanceKey)
      && Boolean(pickPreferredCompletedTranslation(data.records, input.url, settings.language))
    if (hasAutoApplicableCache) return
    const originMatched = settings.automaticOrigins.includes(suggestions.origin)
    const langNormalized = suggestions.language.trim().toLowerCase()
    const targetAlreadyMatches = Boolean(langNormalized) && sameLanguageFamily(langNormalized, settings.language)
    const langMatched = Boolean(langNormalized) && !targetAlreadyMatches && settings.automaticLanguages.some(item => {
      const rule = item.trim().toLowerCase()
      return rule === langNormalized || langNormalized.startsWith(`${rule}-`) || sameLanguageFamily(langNormalized, rule) || describeLanguageCode(langNormalized).toLowerCase() === rule
    })
    const systemLang = (data.systemDisplayLanguage || (typeof navigator !== 'undefined' ? navigator.language : '')).trim()
    const nonSystemMatched = settings.autoTranslateNonSystemLanguage === true
      && Boolean(langNormalized)
      && Boolean(systemLang)
      && !targetAlreadyMatches
      && !sameSystemDisplayLanguage(langNormalized, systemLang)
    const ruleSignature = JSON.stringify([
      input.url,
      settings.language,
      settings.autoTranslateNonSystemLanguage === true,
      settings.automaticOrigins,
      settings.automaticLanguages,
    ])
    if ((!originMatched && !langMatched && !nonSystemMatched) || automatic.current.get(pageKey) === ruleSignature) return
    automatic.current.set(pageKey, ruleSignature)
    void start(settings.language, true)
  }, [data?.records, data?.settings, data?.systemDisplayLanguage, suggestions?.language, suggestions?.origin, pageKey, pageInstanceKey, input.url, input.visible, busy, shownId, running.length, staleCacheEpoch])

  useEffect(() => {
    let active = true
    const target = latest.current.target
    if (!target || !shownId) return
    const watch = async () => {
      while (active && (await browserClient.request('watchTranslation', { target, id: shownId, documentRevision: latest.current.revision })) === true) { /* Changes are processed by the Host before the next subscription. */ }
    }
    void watch().catch(err => { if (active) failure(err) })
    return () => { active = false }
  }, [pageInstanceKey, shownId])

  const lastPreferences = useRef<string | null>(null)
  useEffect(() => {
    const value = JSON.stringify([data?.settings.displayMode, data?.settings.hoverShowOriginal])
    const changed = lastPreferences.current !== null && lastPreferences.current !== value
    lastPreferences.current = value
    const target = latest.current.target
    if (changed && shownId && target) void browserClient.request('showTranslation', { target, id: shownId }).catch(failure)
  }, [data?.settings.displayMode, data?.settings.hoverShowOriginal, shownId])

  useEffect(() => {
    let active = true
    setDetail(null)
    if (detailId && detailId === selectedId && panel === 'custom') {
      void browserClient.request('getTranslationRecord', { id: detailId }).then(row => { if (active) setDetail(row) }).catch(failure)
    }
    return () => { active = false }
  }, [detailId, selectedId, panel, selected?.completed])

  const updateTranslationRule = (patch: (current: HbsBrowserTranslationSettings) => HbsBrowserTranslationSettings) => act(async () => {
    if (!data?.settings) return
    const next = patch(data.settings)
    await browserClient.request('setTranslationSettings', next)
    await refresh()
  })

  const custom = (otherLanguage = false) => {
    const draft = drafts.current.get(`new:${pageKey}:${input.url}`)
    setLanguage(otherLanguage ? '' : draft?.language ?? data?.settings.language ?? '简体中文')
    setInstructions(draft?.instructions ?? data?.settings.instructions ?? '')
    setSelectedId(null)
    setDrafting(true)
    setContext(null)
    place(translationButton.current)
    setPanel('custom')
  }

  const fill = (kind: 'account' | 'card' | 'address', id: string, allowRelatedOrigin = false, targetFormOverride?: string) => act(async () => {
    if (!input.target || !suggestions) return
    const target = input.target
    const chosenFormId = targetFormOverride ?? formId
    const form = suggestions.forms.find(item => item.id === chosenFormId && item.kind === kind)
      ?? suggestions.forms.find(item => item.kind === kind)
      ?? (kind === 'address'
        ? suggestions.forms.find(item => item.id === chosenFormId && item.kind === 'account')
          ?? suggestions.forms.find(item => item.kind === 'account')
        : undefined)
    if (!form) throw new Error(text('没有找到可填写的输入框。'))
    const sendFill = (documentRevision: number, targetFormId: string) =>
      browserClient.request('fillAutofill', {
        target,
        documentRevision,
        reference: { kind, id },
        formId: targetFormId,
        ...(allowRelatedOrigin ? { allowRelatedOrigin: true } : {}),
        ...(kind === 'card' ? { billingAddressId: billingId, shippingAddressId: shippingId, sameShipping, ...(addressFormId ? { addressFormId } : {}) } : {}),
      })
    const resolveRetryForm = (next: HbsBrowserAutofillSuggestions) => {
      const exact = next.forms.find(item => item.id === form.id && item.kind === form.kind)
      if (exact) return exact
      const sameKind = next.forms.filter(item => item.kind === form.kind)
      return sameKind.length === 1 ? sameKind[0] : undefined
    }
    const previousPanel = panel
    const previousOrigin = suggestions.origin
    // Release the native overlay before OS identity verification so Windows Hello PIN takes foreground cleanly.
    setPanel(null)
    try {
      await sendFill(suggestions.documentRevision, form.id)
    } catch (err) {
      if (isOsAuthCanceled(err)) return
      if (isAutofillRetryableChange(err)) {
        try {
          const next = await browserClient.request('getAutofillSuggestions', { target })
          if (next.origin === previousOrigin) {
            setSuggestionsEntry({ key: pageScopeKey, value: next })
            const retryForm = resolveRetryForm(next)
            if (retryForm) {
              setFormId(retryForm.id)
              await sendFill(next.documentRevision, retryForm.id)
              return
            }
          }
        } catch (retryErr) {
          if (isOsAuthCanceled(retryErr)) return
          if (previousPanel) setPanel(previousPanel)
          throw retryErr
        }
      }
      if (previousPanel) setPanel(previousPanel)
      throw err
    }
  })

  const offerManualSave = (kind: 'account' | 'card' | 'address', targetFormOverride?: string) => act(async () => {
    if (!input.target) return
    await browserClient.request('offerAutofillSave', { target: input.target, kind, ...(targetFormOverride ? { formId: targetFormOverride } : {}) })
    setPanel(null)
  })

  const status = (row: HbsBrowserTranslationSummary) => text(({ running: '翻译中', completed: '已完成', cancelled: '已取消', failed: '失败', interrupted: '已中断' })[row.status])
  const recordSourceLabel = (row: HbsBrowserTranslationSummary) => isAiTranslationRecord(row)
    ? ([row.provider, row.model].filter(Boolean).join(' · ') || text('AI 模型'))
    : text(row.backend === 'native-sidecar' ? '本地离线 · 原生加速' : row.backend === 'wasm-worker' ? '本地离线 · WASM' : '本地离线')
  const shownRecord = records.find(row => row.id === shownId) ?? null
  const activeLanguage = shownRecord?.language ?? data?.settings.language ?? '简体中文'
  const hasCachedForPage = records.some(row => row.status === 'completed')
  const showAutofillIcon = Boolean(
    input.privatePage
    || suggestions?.forms.length
    || suggestions?.accounts.length
    || suggestions?.relatedAccounts?.length
    || suggestions?.cards.length
    || suggestions?.addresses.length,
  )
  const siteAutoOn = Boolean(suggestions?.origin && data?.settings.automaticOrigins.includes(suggestions.origin))
  const detectedLang = suggestions?.language?.trim() ?? ''
  const langBase = detectedLang.split('-')[0].toLowerCase()
  const showLangAutoToggle = Boolean(detectedLang && !sameLanguageFamily(detectedLang, activeLanguage))
  const langAutoOn = Boolean(langBase && data?.settings.automaticLanguages.some(item => item.trim().toLowerCase() === langBase || item.trim().toLowerCase() === detectedLang.toLowerCase()))

  const renderAutofillItems = (filterKind?: 'account' | 'card' | 'address', overrideFormId?: string) => {
    const showAccounts = !filterKind || filterKind === 'account'
    const showCards = !filterKind || filterKind === 'card'
    const showAddresses = !filterKind || filterKind === 'address'
    const populatedForms = suggestions?.forms.filter(f => f.populated && (!filterKind || f.kind === filterKind)) ?? []
    const hasAccounts = showAccounts && Boolean(
      (suggestions?.accounts.length ?? 0) > 0
      || (suggestions?.relatedAccounts?.length ?? 0) > 0
      || (!showAddresses && (suggestions?.addresses.some(row => Boolean(row.phone.trim())) ?? false)),
    )
    const hasCards = showCards && (suggestions?.cards.length ?? 0) > 0
    const hasAddresses = showAddresses && (suggestions?.addresses.length ?? 0) > 0
    const hasMatchingCredentials = hasAccounts || hasCards || hasAddresses
    const emptyCredentialLabel = filterKind === 'card'
      ? text('当前暂无已保存银行卡')
      : filterKind === 'address'
        ? text('当前暂无已保存地址')
        : text('当前站点暂无已保存凭据')
    return <>
      {!hasMatchingCredentials && filterKind && (
        <div className="hbs-browser-card-options" role="status" style={{ gap: 6 }}>
          <span style={{ color: 'var(--text-secondary)', fontSize: 12 }}>{emptyCredentialLabel}</span>
          <button type="button" className="hbs-browser-subtle-action" onClick={() => manage('autofill')}>
            {text('管理密码与自动填充')}
          </button>
        </div>
      )}
      {!hasMatchingCredentials && !filterKind && !populatedForms.length && !input.privatePage && (
        <p className="hbs-browser-muted" style={{ margin: 0 }}>{emptyCredentialLabel}</p>
      )}
      {!filterKind && (suggestions?.forms.length ?? 0) > 1 && (
        <label>
          {text('目标表单')}
          <select value={formId} onChange={event => setFormId(event.target.value)}>
            {suggestions?.forms.map(form => (
              <option key={`${form.id}:${form.kind}`} value={form.id}>
                {form.label || text(form.kind === 'account' ? '账号' : form.kind === 'card' ? '银行卡' : '地址')} · {form.fields.join(', ')}
              </option>
            ))}
          </select>
        </label>
      )}
      {showAccounts && suggestions?.accounts.map(row => (
        <button type="button" className="hbs-browser-autofill-option" key={row.id} disabled={busy} onClick={() => { void fill('account', row.id, false, overrideFormId) }}>
          <KeyRound size={13} className="hbs-browser-autofill-glyph" aria-hidden="true" />
          <span className="hbs-browser-autofill-meta">
            <strong>{row.alias || row.username}</strong>
            <small>{row.username}</small>
          </span>
        </button>
      ))}
      {showAccounts && (suggestions?.relatedAccounts?.length ?? 0) > 0 && (
        <div className="hbs-browser-autofill-group">
          <div className="hbs-browser-autofill-heading">{text('同站点相关账号')}</div>
          {suggestions?.relatedAccounts?.map(row => (
            <button type="button" className="hbs-browser-autofill-option" key={row.id} disabled={busy} onClick={() => { void fill('account', row.id, true, overrideFormId) }}>
              <KeyRound size={13} className="hbs-browser-autofill-glyph" aria-hidden="true" />
              <span className="hbs-browser-autofill-meta">
                <strong>{row.alias || row.site}</strong>
                <small>{row.username} · {new URL(row.origin).hostname}</small>
              </span>
            </button>
          ))}
        </div>
      )}
      {showAccounts && !showAddresses && (suggestions?.addresses.some(row => Boolean(row.phone.trim())) ?? false) && (
        <div className="hbs-browser-autofill-group">
          <div className="hbs-browser-autofill-heading">{text('常用手机号')}</div>
          {suggestions?.addresses.filter(row => Boolean(row.phone.trim())).map(row => (
            <button type="button" className="hbs-browser-autofill-option" key={`phone-${row.id}`} disabled={busy} onClick={() => { void fill('address', row.id, false, overrideFormId) }}>
              <MapPin size={13} className="hbs-browser-autofill-glyph" aria-hidden="true" />
              <span className="hbs-browser-autofill-meta">
                <strong>{row.alias || row.name}</strong>
                <small>{row.phone}</small>
              </span>
            </button>
          ))}
        </div>
      )}
      {showCards && suggestions?.cards.map(row => (
        <button
          type="button"
          className="hbs-browser-autofill-option"
          key={row.id}
          disabled={busy}
          aria-pressed={cardId === row.id}
          onClick={() => {
            if (filterKind === 'card' && !suggestions.addresses.length) {
              void fill('card', row.id, false, overrideFormId)
            } else {
              setCardId(row.id)
              setBillingId(row.billingAddressId)
            }
          }}
        >
          <CreditCard size={13} className="hbs-browser-autofill-glyph" aria-hidden="true" />
          <span className="hbs-browser-autofill-meta">
            <strong>{row.name} ···· {row.last4}</strong>
            <small>{[row.holder, row.expiry].filter(Boolean).join(' · ')}</small>
          </span>
        </button>
      ))}
      {showAddresses && suggestions?.addresses.map(row => (
        <button type="button" className="hbs-browser-autofill-option" key={row.id} disabled={busy} onClick={() => { void fill('address', row.id, false, overrideFormId) }}>
          <MapPin size={13} className="hbs-browser-autofill-glyph" aria-hidden="true" />
          <span className="hbs-browser-autofill-meta">
            <strong>{[row.alias, row.name].filter((item, idx, arr) => Boolean(item) && arr.indexOf(item) === idx).join(' · ')}</strong>
            <small>{[row.phone, row.city, row.line1].filter(Boolean).join(' · ')}</small>
          </span>
        </button>
      ))}
      {showCards && cardId && (
        <div className="hbs-browser-card-options">
          <label>{text('账单地址')}<select value={billingId} onChange={event => setBillingId(event.target.value)}><option value="">{text('不填地址')}</option>{suggestions?.addresses.map(row => <option key={row.id} value={row.id}>{row.alias} · {row.name}</option>)}</select></label>
          <label><input type="checkbox" checked={sameShipping} onChange={event => setSameShipping(event.target.checked)} />{text('收货地址与账单地址相同')}</label>
          {!sameShipping && <label>{text('收货地址')}<select value={shippingId} onChange={event => setShippingId(event.target.value)}><option value="">{text('选择地址')}</option>{suggestions?.addresses.map(row => <option key={row.id} value={row.id}>{row.alias} · {row.name}</option>)}</select></label>}
          {(suggestions?.forms.filter(form => form.kind === 'address').length ?? 0) > 1 && <label>{text('地址表单')}<select value={addressFormId} onChange={event => setAddressFormId(event.target.value)}><option value="">{text('与银行卡表单相同')}</option>{suggestions?.forms.filter(form => form.kind === 'address').map(form => <option key={form.id} value={form.id}>{form.label || form.id}</option>)}</select></label>}
          <button type="button" className="hbs-browser-primary" disabled={busy} onClick={() => { void fill('card', cardId, false, overrideFormId) }}>{text('填入表单')}</button>
        </div>
      )}
      {populatedForms.length > 0 && (
        <button type="button" className="hbs-browser-subtle-action" disabled={busy} onClick={() => { void offerManualSave(populatedForms[0].kind, populatedForms[0].id) }}>
          {text('保存当前已填资料')}
        </button>
      )}
      {input.privatePage && (
        <button type="button" className="hbs-browser-subtle-action" disabled={busy} onClick={() => { void act(async () => { if (!input.target) return; await browserClient.request('finishPrivatePage', { target: input.target }); setPanel(null) }) }}>
          {text('网页资料操作已完成')}
        </button>
      )}
      {!(filterKind && !hasMatchingCredentials) && (
        <div className="hbs-browser-service-links">
          <button type="button" onClick={() => manage('autofill')}>{text('管理保存的资料')}</button>
        </div>
      )}
    </>
  }

  const popup = panel && input.visible ? createPortal(
    <section
      ref={root}
      tabIndex={-1}
      className={`hbs-browser-service-popover${panel === 'field-autofill' ? ' is-field-anchored' : ''}`}
      role="dialog"
      aria-modal="false"
      aria-label={text(panel === 'site' ? '站点信息' : panel === 'autofill' || panel === 'field-autofill' ? '账号与自动填充' : '网页翻译')}
      style={{ left: anchor.left, top: anchor.top, maxHeight: `calc(100vh - ${anchor.top + 8}px)` }}
    >
      <header>
        <strong>{text(panel === 'site' ? '站点信息' : panel === 'autofill' || panel === 'field-autofill' ? '账号与自动填充' : panel === 'history' ? '翻译历史记录' : panel === 'custom' ? '自定义翻译' : '网页翻译')}</strong>
        {!['site', 'autofill', 'field-autofill', 'history'].includes(panel) && <button type="button" onClick={() => { setQuery(''); setPanel('history') }}>{text('历史记录')}</button>}
        <button type="button" aria-label={text('关闭浮层')} onClick={() => { if (panel === 'field-autofill') { if (fieldTarget) dismissedFields.current.add(fieldTarget.fieldKey); requestNativeSurfaceFocusRestore() } setPanel(null) }}><X size={13} /></button>
      </header>
      <div className="hbs-browser-service-body">
        {panel === 'site' && <>{site ? <><div>{site.origin || site.url}</div><p>{text(({ secure: '连接已加密', insecure: '连接不安全', local: '本地文件', unknown: '连接状态未知' })[site.security])}</p>{site.protocol && <p>{site.protocol}</p>}{site.certificate ? <details><summary>{text('证书详情')}</summary><dl><dt>{text('颁发给')}</dt><dd>{site.certificate.subject}</dd><dt>{text('颁发者')}</dt><dd>{site.certificate.issuer}</dd><dt>{text('有效期')}</dt><dd>{site.certificate.validFrom} — {site.certificate.validTo}</dd><dt>SHA-256</dt><dd>{site.certificate.fingerprint}</dd></dl></details> : <p className="hbs-browser-muted">{text('当前没有可用的证书详情。')}</p>}</> : <p>{text('正在读取…')}</p>}</>}

        {panel === 'translation' && <>
          <div className="hbs-browser-translation-top">
            <div className="hbs-browser-segments">
              <button type="button" aria-pressed={!shownRecord} disabled={busy} onClick={() => { void show(null) }}>{text('原文')}</button>
              {(['replace', 'bilingual'] as const).map(mode => <button key={mode} type="button"
                aria-pressed={Boolean(shownRecord) && (data?.settings.displayMode ?? 'replace') === mode}
                disabled={busy || !input.target || !data}
                onClick={() => { void (async () => {
                  if (!data) return
                  if ((data.settings.displayMode ?? 'replace') !== mode) {
                    await browserClient.request('setTranslationSettings', { ...data.settings, displayMode: mode })
                    await refresh()
                  }
                  if (shownRecord) { setPanel(null); return }
                  const cached = pickPreferredCompletedTranslation(records, input.url, activeLanguage)
                  if (cached) await show(cached.id, activeLanguage)
                  else await start(activeLanguage, true)
                })().catch(failure) }}>{text(mode === 'replace' ? '译文' : '双语对照')}</button>)}
            </div>
            <select
              aria-label={text('目标语言')}
              className="hbs-browser-lang-select"
              value={QUICK_LANGUAGES.includes(activeLanguage as typeof QUICK_LANGUAGES[number]) ? activeLanguage : '__custom__'}
              disabled={busy}
              onChange={event => {
                const chosen = event.target.value
                if (chosen === '__other__') { custom(true); return }
                if (chosen === '__custom__') return
                setLanguage(chosen)
                const cached = pickPreferredCompletedTranslation(records, input.url, chosen)
                if (cached && cached.language === chosen) void show(cached.id, chosen)
                else void start(chosen, true)
              }}
            >
              {!QUICK_LANGUAGES.includes(activeLanguage as typeof QUICK_LANGUAGES[number]) && <option value="__custom__">{activeLanguage}</option>}
              {QUICK_LANGUAGES.map(lang => <option key={lang} value={lang}>{lang}</option>)}
              <option value="__other__">{text('其他语言…')}</option>
            </select>
          </div>
          <div className="hbs-browser-reading-options">
            <label><input type="checkbox" role="switch" checked={Boolean(data?.settings.hoverShowOriginal)} onChange={e => { const checked = e.currentTarget.checked; void updateTranslationRule(settings => ({ ...settings, hoverShowOriginal: checked })) }} />{text('悬停查看原文')}</label>
            {(shownRecord || running[0]) && <small>{recordSourceLabel((shownRecord ?? running[0])!)}</small>}
          </div>

          {missingPackPrompt && (
            <div className="hbs-browser-missing-pack-card" role="region" aria-label={text('离线语言包提示')}>
              <p>
                {missingPackPrompt.kind === 'missing-pack'
                  ? `${text('当前本地离线仅内置中英双向，尚未安装')}「${missingPackPrompt.packLabel}」${text('语言包。')}`
                  : text('本地离线引擎暂不支持该语种网页，可单次使用 AI 模型翻译。')}
              </p>
              <div className="hbs-browser-missing-pack-actions">
                {missingPackPrompt.kind === 'missing-pack' && (
                  <button
                    type="button"
                    className="hbs-browser-primary"
                    onClick={() => manage('language-packs')}
                  >
                    {text('去设置下载语言包')}
                  </button>
                )}
                <button
                  type="button"
                  className={missingPackPrompt.kind === 'unsupported' ? 'hbs-browser-primary' : 'hbs-browser-missing-pack-secondary'}
                  disabled={busy}
                  onClick={() => { void start(missingPackPrompt.targetLanguage, true, undefined, 'ai-model') }}
                >
                  {text('本次用 AI 模型翻译')}
                </button>
              </div>
            </div>
          )}

          {shownId && !running.length && (
            <div className="hbs-browser-cached-banner">
              <span>
                {shownReceipt && shownReceipt.unmatched > 0
                  ? `${text(shownRecord && !isAiTranslationRecord(shownRecord) ? '已应用本地离线译本' : '已应用本地译本')} · ${text('页面有 {{count}} 处新内容', { count: shownReceipt.unmatched })}`
                  : text(shownRecord && !isAiTranslationRecord(shownRecord) ? '已应用本地离线译本' : '已应用本地译本')}
              </span>
              <div className="hbs-browser-cached-actions">
                {shownReceipt && shownReceipt.unmatched > 0 && (
                  <button
                    type="button"
                    className="hbs-browser-primary"
                    disabled={busy}
                    onClick={() => { void start(activeLanguage, true, shownId, shownRecord?.engine) }}
                  >
                    {text('补翻更新')}
                  </button>
                )}
                {shownRecord && !isAiTranslationRecord(shownRecord) && hasAiProviders && (
                  <button
                    type="button"
                    className="hbs-browser-ai-upgrade-btn"
                    disabled={busy}
                    onClick={() => { void start(activeLanguage, true, undefined, 'ai-model') }}
                  >
                    {text('AI 精翻')}
                  </button>
                )}
                <button type="button" disabled={busy} aria-label={text('重新翻译')} title={text('重新翻译')} onClick={() => { void start(activeLanguage, true, undefined, shownRecord?.engine) }}>
                  <RotateCw size={12} aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          {records.filter(row => row.status === 'completed').length > 1 && (
            <label>
              {text('切换语言')}
              <select value={shownId ?? ''} onChange={event => { if (event.target.value) void show(event.target.value) }}>
                <option value="">{text('选择译本')}</option>
                {records.filter(row => row.status === 'completed').map(row => (
                  <option key={row.id} value={row.id}>{row.language} · {recordSourceLabel(row)} · {new Date(row.createdAt).toLocaleString()}</option>
                ))}
              </select>
            </label>
          )}

          {suggestions?.origin && /^https?:/u.test(suggestions.origin) && (
            <div className="hbs-browser-quick-toggles">
              <div className="hbs-browser-toggle-row">
                <span>{text('始终自动翻译此网站')} <small>({new URL(suggestions.origin).hostname})</small></span>
                <button
                  type="button"
                  role="switch"
                  aria-label={text('始终自动翻译此网站')}
                  aria-checked={siteAutoOn}
                  disabled={busy}
                  className="hbs-browser-mini-switch"
                  onClick={() => {
                    const origin = suggestions.origin
                    void updateTranslationRule(current => ({
                      ...current,
                      automaticOrigins: siteAutoOn
                        ? current.automaticOrigins.filter(item => item !== origin)
                        : [...new Set([...current.automaticOrigins, origin])],
                    }))
                  }}
                />
              </div>
              {showLangAutoToggle && (
                <div className="hbs-browser-toggle-row">
                  <span>{text('自动翻译 {{lang}} 网页', { lang: describeLanguageCode(detectedLang) })}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-label={text('自动翻译 {{lang}} 网页', { lang: describeLanguageCode(detectedLang) })}
                    aria-checked={langAutoOn}
                    disabled={busy}
                    className="hbs-browser-mini-switch"
                    onClick={() => {
                      void updateTranslationRule(current => ({
                        ...current,
                        automaticLanguages: langAutoOn
                          ? current.automaticLanguages.filter(item => item.trim().toLowerCase() !== langBase && item.trim().toLowerCase() !== detectedLang.toLowerCase())
                          : [...new Set([...current.automaticLanguages, langBase])],
                      }))
                    }}
                  />
                </div>
              )}
            </div>
          )}

          <div className="hbs-browser-service-links">
            <button type="button" onClick={() => custom()}>{text('自定义翻译')}</button>
            <button type="button" onClick={() => manage('language-packs')}>{text('语言包')}</button>
            <button type="button" onClick={() => manage('translation')}>{text('管理译文')}</button>
          </div>
        </>}

        {panel === 'custom' && <>
          <div className="hbs-browser-muted">{input.url}</div>
          <label>
            {text('目标语言')}
            <input aria-label={text('目标语言')} value={language} onChange={event => setLanguage(event.target.value)} placeholder={text('例如：简体中文、English')} />
          </label>
          {selected && <p>{text('参考上一译本')}：{selected.language} · {new Date(selected.createdAt).toLocaleString()}</p>}
          <textarea
            aria-label={text('翻译要求')}
            value={instructions}
            onChange={event => setInstructions(event.target.value)}
            placeholder={text('输入翻译要求、术语或风格…')}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (language.trim()) void start()
              }
            }}
          />
          <div className="hbs-browser-service-links">
            <button type="button" onClick={() => setPanel('translation')}>{text('返回')}</button>
            <button type="button" className="hbs-browser-primary" disabled={busy || !language.trim()} onClick={() => { void start() }}>{text('翻译')}</button>
          </div>
        </>}

        {panel === 'history' && <>
          <input type="search" aria-label={text('搜索翻译历史')} placeholder={text('搜索网页、语言或翻译要求')} value={query} onChange={event => setQuery(event.target.value)} />
          {data?.records.filter(row => `${row.title} ${row.url} ${row.language} ${row.instructions}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())).slice().reverse().map(row => (
            <button
              type="button"
              className="hbs-browser-record"
              key={row.id}
              onClick={() => {
                const draft = drafts.current.get(row.id)
                setSelectedId(row.id)
                setLanguage(draft?.language ?? row.language)
                setInstructions(draft?.instructions ?? row.instructions)
                setDrafting(true)
                setPanel('custom')
              }}
            >
              <span>{row.title || row.url}</span>
              <small>{row.language} · {recordSourceLabel(row)} · {status(row)} · {new Date(row.createdAt).toLocaleString()}</small>
              {row.instructions && <small>{row.instructions}</small>}
            </button>
          ))}
          {!data?.records.length && <p className="hbs-browser-muted">{text('暂无翻译记录')}</p>}
          <button type="button" onClick={() => manage('translation')}>{text('管理译文与任务')}</button>
        </>}

        {panel === 'autofill' && <>
          {suggestions?.origin && <div className="hbs-browser-muted">{suggestions.origin}</div>}
          {renderAutofillItems()}
        </>}

        {panel === 'field-autofill' && renderAutofillItems(fieldTarget?.kind, fieldTarget?.formId)}

        {running.map(row => (
          <div className="hbs-browser-translation-run" key={row.id}>
            <div className="hbs-browser-run-progress">
              <span>{status(row)} · {row.completed}/{row.total}</span>
              <div className="hbs-browser-progress-track" aria-hidden="true">
                <div className="hbs-browser-progress-fill" style={{ width: `${row.total > 0 ? Math.min(100, Math.round((row.completed / row.total) * 100)) : 12}%` }} />
              </div>
            </div>
            <button type="button" disabled={busy} onClick={() => { void act(async () => { await browserClient.request('cancelTranslation', { id: row.id }); pendingDisplay.current = null; await refresh() }) }}>{text('停止')}</button>
          </div>
        ))}
        {selected && panel === 'custom' && <details key={selected.id} onToggle={e => setDetailId(e.currentTarget.open ? selected.id : null)}><summary>{text('本次记录')} · {status(selected)}</summary><p>{selected.instructions}</p><p className="hbs-browser-muted">{selected.provider} · {selected.model}</p>{selected.error && <p role="alert">{selected.error}</p>}{(detail?.id === selected.id ? detail.paragraphs : []).map(row => <p key={row.id}>{row.text || row.source}</p>)}</details>}
        {error && <p className="hbs-browser-service-error" role="alert">{error}</p>}
      </div>
    </section>,
    document.body,
  ) : null

  return {
    siteButton: (
      <button
        ref={siteButton}
        type="button"
        className="hbs-browser-service-icon"
        aria-label={text('站点信息')}
        title={text('站点信息')}
        aria-expanded={panel === 'site'}
        onClick={() => {
          open('site')
          setSite(null)
          const epoch = choice.current
          if (input.target) {
            void browserClient.request('getSiteInfo', { target: input.target })
              .then(value => { if (isCurrent(pageKey, input.url, input.revision, epoch)) setSite(value) })
              .catch(err => { if (isCurrent(pageKey, input.url, input.revision, epoch)) failure(err) })
          }
        }}
      >
        <Globe size={14} />
      </button>
    ),
    addressActions: (
      <>
        <button
          ref={translationButton}
          type="button"
          className={`hbs-browser-service-icon ${running.length || shownId ? 'is-active' : hasCachedForPage ? 'has-cached' : ''}`}
          aria-label={text('网页翻译')}
          title={running[0] ? [text('翻译中'), running[0].completed + '/' + running[0].total].join(' · ') : text('网页翻译')}
          aria-expanded={panel === 'translation'}
          disabled={!input.target}
          onClick={() => open('translation')}
        >
          <span className="hbs-browser-translate-glyph">
            {(running[0] || shownId) && <svg className="hbs-browser-progress-ring" viewBox="0 0 32 32" aria-hidden="true">
              <circle cx="16" cy="16" r="14" pathLength="100" strokeDasharray="100" strokeDashoffset={running[0] ? 100 - 100 * running[0].completed / Math.max(1, running[0].total) : 0} />
            </svg>}
            <Languages size={14} aria-hidden="true" />
          </span>
          {running[0] && <span className="hbs-browser-progress-percent" role="progressbar" aria-label={text('翻译中')} aria-valuenow={running[0].completed} aria-valuemin={0} aria-valuemax={running[0].total}>
            {Math.round(100 * running[0].completed / Math.max(1, running[0].total))}%
          </span>}
        </button>
        {showAutofillIcon && (
          <button
            ref={accountButton}
            type="button"
            className={`hbs-browser-service-icon hbs-browser-address-actions ${(suggestions?.accounts.length || suggestions?.cards.length || suggestions?.addresses.length) ? 'has-cached' : ''}`}
            aria-label={text('账号与自动填充')}
            title={text('账号与自动填充')}
            aria-expanded={panel === 'autofill'}
            onClick={() => open('autofill')}
          >
            <KeyRound size={14} aria-hidden="true" />
          </button>
        )}
      </>
    ),
    popup: context && input.visible ? createPortal(
      <section ref={root} role="menu" className="hbs-browser-service-popover hbs-browser-context-menu" style={{ left: Math.max(8, Math.min(context.x, innerWidth - 244)), top: Math.max(8, Math.min(context.y, innerHeight - 296)) }}>
        {input.target?.engine === 'embedded' && <>
          <button type="button" role="menuitem" disabled={!input.canGoBack} onClick={() => { setContext(null); input.back?.() }}>{text('返回')}</button>
          <button type="button" role="menuitem" disabled={!input.canGoForward} onClick={() => { setContext(null); input.forward?.() }}>{text('前进')}</button>
          <button type="button" role="menuitem" onClick={() => { setContext(null); input.reload?.() }}>{text('重新加载')}</button>
          <button type="button" role="menuitem" onClick={() => { setContext(null); if (input.target?.engine === 'embedded') void browserClient.request('captureContextMenu', { tabId: input.target.tabId, purpose: 'annotation' }).catch(failure) }}>{text('快速批注')}</button>
          <button type="button" role="menuitem" onClick={() => { setContext(null); if (input.target?.engine === 'embedded') void browserClient.request('captureContextMenu', { tabId: input.target.tabId, purpose: 'reference' }).catch(failure) }}>{text('检查')}</button>
        </>}
        <button type="button" role="menuitem" onClick={() => { setContext(null); place(translationButton.current); setPanel('translation') }}>{text('翻译网页')}</button>
        <button type="button" role="menuitem" onClick={() => custom(true)}>{text('翻译为其他语言…')}</button>
        <button type="button" role="menuitem" onClick={() => { setContext(null); void show(null) }}>{text('查看原文')}</button>
        {!!context.extensionItems?.length && <><div role="separator" /><ExtensionContextItems items={context.extensionItems} activate={itemId => { if (input.target?.engine === 'embedded') void browserClient.request('activateContextMenuItem', { tabId: input.target.tabId, itemId }).then(() => setContext(null)).catch(failure) }} /></>}
        {error && <p className="hbs-browser-service-error" role="alert">{error}</p>}
      </section>,
      document.body,
    ) : popup,
    openTranslation: () => { setContext(null); place(translationButton.current); setPanel('translation') },
    openContext: (x: number, y: number) => { setPanel(null); setContext({ x, y, selection: false }) },
  }
}
