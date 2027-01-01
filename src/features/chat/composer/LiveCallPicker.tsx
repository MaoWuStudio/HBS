// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useLayoutEffect, useState, type ButtonHTMLAttributes, type SyntheticEvent } from 'react'
import { AudioLines, CircleAlert, MonitorPlay } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { getLiveVoiceRuntimeSnapshot } from '@/features/voice/liveVoiceController'
import { useScreenReplyPreference } from '@/features/voice/voicePersonalPreferences'
import { useI18n } from '@/i18n/I18nProvider'
import { resolveLiveCallModes, resolveSingleLiveCallRoute } from '@shared/contracts/sessionVoiceRoutes'
import {
  CURATED_GOOGLE_LIVE_MODELS, CURATED_OPENAI_LIVE_MODELS,
  type LiveCallRoute, type LiveVideoSource,
} from '@shared/contracts/voiceRouting'
import { GroundcrawlMascot } from './GroundcrawlMascot'
import {
  fetchLiveVideoPreviewSources,
  type LiveShareTargetPreference,
  readCachedLiveVideoPreviewSources,
  resolveRememberedLiveVideoSource,
  useLiveShareTargetPreference,
} from './liveCallShareTarget'
import type { PrototypeComposerModel } from './prototypeComposerModel'
import './LiveCallPicker.css'

const PICKER_WIDTH = 284

type Detail = { kind: 'groundcrawl' | 'reply'; anchor: HTMLButtonElement; pinned: boolean }

function label({ channelId, model }: { channelId: string; model: string }) {
  const curated = channelId === 'openai' ? CURATED_OPENAI_LIVE_MODELS
    : channelId === 'google' || channelId === 'google-vertex' ? CURATED_GOOGLE_LIVE_MODELS : undefined
  return curated?.find(item => item.id === model)?.label.replace(/^GPT /u, 'GPT-') ?? model
}

function hasActiveCall() {
  const current = getLiveVoiceRuntimeSnapshot()
  return current.active && current.status !== 'ended' && current.status !== 'error'
}

export function useLiveCallPicker(model: PrototypeComposerModel) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const { draft, values } = model
  const { voice, liveExecution, provider } = model.dictation
  const canDial = draft.visible && values.showLiveCall && values.notGenerating && !values.hasContent
  const metadata = draft.currentSession?.metadata
  const choices = canDial
    ? resolveLiveCallModes(voice.liveCallModels, liveExecution, provider, voice.liveRoute, metadata) : undefined
  const singleRoute = canDial && !choices
    ? resolveSingleLiveCallRoute(voice.liveCallModels, liveExecution, provider, voice.liveRoute, metadata) : undefined
  const singleModel = singleRoute ? label(singleRoute) : undefined
  useLayoutEffect(() => { setAnchor(null) }, [draft.sessionId, draft.draftScope, canDial, liveExecution, choices?.audio, choices?.video, singleModel])
  function onLiveCall(event: SyntheticEvent<HTMLElement>) {
    if (hasActiveCall()) {
      setAnchor(null)
      model.startCall()
      return
    }
    model.close()
    setAnchor(anchor ? null : event.currentTarget)
  }
  return {
    trigger: canDial ? { onLiveCall, liveCallExpanded: !!anchor } : undefined,
    popup: canDial && anchor && <LiveCallPicker anchor={anchor} editor={draft.textareaRef.current}
      choices={choices} singleModel={singleModel} close={() => setAnchor(null)}
      select={(mode, initialVideoSource) => {
        setAnchor(null)
        if (!mode || !choices) {
          model.startCall()
          return
        }
        const { channelId, model: id } = choices[mode]
        model.startCall(undefined, { mode, channelId, model: id }, mode === 'video' ? initialVideoSource : undefined)
      }} />,
  }
}

function MiniSourceFallback({ kind }: { kind: LiveVideoSource['kind'] }) {
  if (kind === 'screen') {
    return <svg viewBox="0 0 46 26" className="hbs-call-source-fallback" aria-hidden="true">
      <rect width="46" height="26" rx="4" fill="currentColor" opacity="0.1" />
      <rect x="4" y="4" width="21" height="14" rx="2" fill="currentColor" opacity="0.28" />
      <rect x="21" y="7" width="20" height="12" rx="2" fill="currentColor" opacity="0.18" />
      <rect x="0" y="22.5" width="46" height="3.5" fill="currentColor" opacity="0.25" />
    </svg>
  }
  return <svg viewBox="0 0 46 26" className="hbs-call-source-fallback" aria-hidden="true">
    <rect width="46" height="26" rx="4" fill="currentColor" opacity="0.09" />
    <rect width="46" height="6" fill="currentColor" opacity="0.16" />
    <circle cx="5" cy="3" r="1.2" fill="currentColor" opacity="0.45" />
    <circle cx="9" cy="3" r="1.2" fill="currentColor" opacity="0.35" />
    <rect x="6" y="10" width="22" height="3" rx="1.2" fill="currentColor" opacity="0.28" />
    <rect x="6" y="16" width="32" height="3" rx="1.2" fill="currentColor" opacity="0.18" />
  </svg>
}

function LiveCallPicker({ anchor, editor, choices, singleModel, select, close }: {
  anchor: HTMLElement
  editor: HTMLTextAreaElement | null
  choices?: { audio: LiveCallRoute; video: LiveCallRoute }
  singleModel?: string
  select: (mode?: 'audio' | 'video', initialVideoSource?: LiveVideoSource) => void
  close: () => void
}) {
  const { t } = useI18n()
  const id = useId()
  const [detail, setDetail] = useState<Detail | null>(null)
  const [gap, setGap] = useState(12)
  const { screenReplies, setScreenReplies } = useScreenReplyPreference()
  const { target: shareTarget, setScope, selectSource } = useLiveShareTargetPreference()
  const hasVideo = Boolean(choices)
  const [freshSources, setFreshSources] = useState<LiveVideoSource[]>()
  const [pending, setPending] = useState<{ target: LiveShareTargetPreference; source: LiveVideoSource | undefined }>()
  const sources = freshSources ?? readCachedLiveVideoPreviewSources()

  useEffect(() => {
    if (!hasVideo) return
    let cancelled = false
    void fetchLiveVideoPreviewSources().then(list => {
      if (!cancelled) setFreshSources(list)
    })
    return () => { cancelled = true }
  }, [hasVideo])

  // Cached thumbnails are for display only. Keep the picker dismissible until
  // enumeration confirms the selected source in this session.
  useEffect(() => {
    if (!pending || !freshSources) return
    setPending(undefined)
    if (pending.target !== shareTarget || hasActiveCall()) return
    const source = pending.source
    const confirmed = source
      ? freshSources.find(item => item.kind === source.kind && item.id === source.id && item.name === source.name)
      : shareTarget.scope === 'screen' ? resolveRememberedLiveVideoSource(shareTarget, freshSources) : undefined
    select('video', confirmed)
  }, [pending, freshSources, shareTarget, select])

  useLayoutEffect(() => {
    if (!editor) return
    const place = () => {
      const input = editor.getBoundingClientRect()
      const button = anchor.getBoundingClientRect()
      // Leave the start of the editable line clear even in a narrow side chat.
      setGap(button.right - input.left < PICKER_WIDTH + 120 ? Math.max(12, Math.ceil(button.top - input.top) + 12) : 12)
    }
    place()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(place)
    observer.observe(editor)
    return () => observer.disconnect()
  }, [editor, anchor])

  const dismiss = () => { close(); anchor.focus({ preventScroll: true }) }

  function infoButton(kind: Detail['kind']): ButtonHTMLAttributes<HTMLButtonElement> {
    const expanded = detail?.kind === kind
    function reveal(event: SyntheticEvent<HTMLButtonElement>) {
      const button = event.currentTarget
      setDetail(current => current?.kind === kind ? current : { kind, anchor: button, pinned: false })
    }
    return {
      type: 'button',
      'aria-label': t(kind === 'reply' ? 'prototype.voice.replyModeAbout' : 'prototype.voice.groundcrawlAbout'),
      'aria-expanded': expanded,
      'aria-describedby': expanded ? id : undefined,
      'aria-controls': expanded ? id : undefined,
      onMouseEnter: reveal,
      onMouseLeave: () => setDetail(current => current?.kind === kind && !current.pinned ? null : current),
      onFocus: event => { if (event.currentTarget.matches(':focus-visible')) reveal(event) },
      onBlur: () => setDetail(current => current?.kind === kind ? null : current),
      onClick: event => {
        const button = event.currentTarget
        setDetail(current => current?.kind === kind && current.pinned ? null : { kind, anchor: button, pinned: true })
      },
    }
  }

  const visibleSources = sources.filter(item => item.kind === shareTarget.scope)
  const resolvedVideoSource = choices && sources.length > 0
    ? resolveRememberedLiveVideoSource(shareTarget, sources)
    : undefined
  const groundcrawl = detail?.kind === 'groundcrawl'
  const mascotName = t('prototype.voice.groundcrawlName')

  return <AnchoredPopup anchor={anchor} align="end" side="top" className="hbs-call-modes" role="group"
    aria-label={t('prototype.voice.callMode')} style={{ width: PICKER_WIDTH, bottom: `calc(100% + ${gap}px)` }}
    initialFocus=".hbs-call-choice" onDismiss={close} onEscape={dismiss}
    onBlur={event => {
      if (event.relatedTarget instanceof Node && event.relatedTarget !== anchor && !event.currentTarget.contains(event.relatedTarget)) close()
    }}
    onKeyDown={event => {
      if (!choices || event.defaultPrevented || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
      if (!(event.target instanceof HTMLElement) || !event.target.classList.contains('hbs-call-choice')) return
      event.preventDefault()
      event.currentTarget.querySelectorAll<HTMLButtonElement>('.hbs-call-choice')[event.key === 'ArrowLeft' ? 0 : 1]?.focus()
    }}>
    <div className="hbs-call-card">
      <div className="hbs-call-options" data-single={!choices ? 'true' : undefined}>
        {choices ? <>
          {[choices.audio, choices.video].map((target, index) => {
            const name = t(index ? 'prototype.voice.withVideo' : 'prototype.voice.voiceOnly')
            const fullLabel = label(target)
            const model = fullLabel.split('/').at(-1) || fullLabel
            const Icon = index ? MonitorPlay : AudioLines
            return <button key={name} type="button" className="hbs-call-choice" aria-label={name} aria-describedby={id + index}
              aria-busy={index === 1 && pending ? true : undefined}
              onClick={() => {
                if (!index) select('audio')
                else if (freshSources) select('video', resolvedVideoSource)
                else setPending({ target: shareTarget, source: resolvedVideoSource })
              }}>
              <Icon aria-hidden size={17} strokeWidth={1.85} />
              <span>
                <span className="hbs-call-name">{name}</span>
                <small id={id + index} data-hbs-tooltip={fullLabel}>{model}</small>
              </span>
            </button>
          })}
        </> : (() => {
          const name = t('electronUi.voiceCall')
          return <button type="button" className="hbs-call-choice" aria-label={name}
            aria-describedby={singleModel ? id + '0' : undefined} onClick={() => select()}>
            <AudioLines aria-hidden size={17} strokeWidth={1.85} />
            <span>
              <span className="hbs-call-name">{name}</span>
              {singleModel && <small id={id + '0'} data-hbs-tooltip={singleModel}>{singleModel}</small>}
            </span>
          </button>
        })()}
      </div>

      <div className="hbs-call-reply-row">
        <div className="hbs-call-reply-label">
          <span>{t('prototype.voice.replyMode')}</span>
          <button className="hbs-call-info-btn" {...infoButton('reply')}>
            <CircleAlert aria-hidden size={14} />
          </button>
        </div>
        <div className="hbs-call-reply-segment" role="radiogroup" aria-label={t('prototype.voice.replyMode')}>
          <button type="button" role="radio" className="hbs-call-reply-option"
            aria-label={t('prototype.voice.voiceReplies')} aria-checked={!screenReplies}
            onClick={() => { setDetail(null); setScreenReplies(false) }}>
            {t('prototype.voice.voiceReplies')}
          </button>
          <button type="button" role="radio" className="hbs-call-reply-option"
            aria-label={t('prototype.voice.screenReplies')} aria-checked={screenReplies}
            onClick={() => { setDetail(null); setScreenReplies(true) }}>
            {t('prototype.voice.screenReplies')}
          </button>
        </div>
      </div>

      {choices && <div className="hbs-call-share-section">
        <div className="hbs-call-scope-segment" role="radiogroup" aria-label={t('prototype.voice.shareScope')}>
          <button type="button" role="radio" className="hbs-call-scope-option"
            aria-label={t('prototype.voice.shareEntireScreen')}
            aria-checked={shareTarget.scope === 'screen'}
            onClick={() => { setDetail(null); setScope('screen') }}>
            {t('prototype.voice.shareEntireScreen')}
          </button>
          <button type="button" role="radio" className="hbs-call-scope-option"
            aria-label={t('prototype.voice.shareWindow')}
            aria-checked={shareTarget.scope === 'window'}
            onClick={() => { setDetail(null); setScope('window') }}>
            {t('prototype.voice.shareWindow')}
          </button>
        </div>

        {visibleSources.length > 0 && <div className="hbs-call-source-list">
          {visibleSources.map(item => {
            const selected = resolvedVideoSource?.id === item.id && resolvedVideoSource.kind === item.kind
            return <button key={item.kind + ':' + item.id} type="button" className="hbs-call-source-item"
              aria-label={item.name}
              data-selected={selected ? 'true' : undefined} aria-pressed={selected}
              onClick={() => { setDetail(null); selectSource(item) }}>
              <span className="hbs-call-source-meta">
                <span className="hbs-call-source-dot" aria-hidden="true" />
                <span className="hbs-call-source-name" title={item.name}>{item.name}</span>
              </span>
              <span className="hbs-call-source-thumb">
                {item.thumbnailDataUrl
                  ? <img src={item.thumbnailDataUrl} alt="" />
                  : <MiniSourceFallback kind={item.kind} />}
              </span>
            </button>
          })}
        </div>}

        {freshSources && shareTarget.scope === 'window' && visibleSources.length === 0 && (
          <div className="hbs-call-source-empty">{t('prototype.voice.shareNoWindows')}</div>
        )}
      </div>}
    </div>

    <GroundcrawlMascot {...infoButton('groundcrawl')} />

    {detail && <AnchoredPopup key={detail.kind} id={id} anchor={detail.anchor} side="top" align="end"
      style={groundcrawl ? { width: PICKER_WIDTH, bottom: 'calc(100% + 6px)' }
        : { width: PICKER_WIDTH, bottom: 'calc(100% + 12px)' }}
      className="hbs-call-details" role="tooltip" onDismiss={() => setDetail(null)}>
      {groundcrawl ? <>
        <strong>{mascotName}{mascotName !== 'Groundcrawl' && <span>Groundcrawl</span>}</strong>
        <p>{t('prototype.voice.groundcrawlHint')}</p>
        <small>{t('prototype.voice.groundcrawlModes')}</small>
      </> : <>
        <strong>{t('prototype.voice.replyModeAbout')}</strong>
        <p>{t('prototype.voice.replyModeSummary')}</p>
        <ul className="hbs-call-reply-list">
          <li>{t('prototype.voice.replyModeScreenFast')}</li>
          <li>{t('prototype.voice.replyModeVoiceDesc')}</li>
        </ul>
        <small>{t('prototype.voice.replyModeHotSwitch')}</small>
      </>}
    </AnchoredPopup>}
  </AnchoredPopup>
}
