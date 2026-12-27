// SPDX-License-Identifier: MPL-2.0
import { useId, useLayoutEffect, useState, type ButtonHTMLAttributes, type SyntheticEvent } from 'react'
import { AudioLines, CircleAlert, MonitorPlay } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { getLiveVoiceRuntimeSnapshot } from '@/features/voice/liveVoiceController'
import { useI18n } from '@/i18n/I18nProvider'
import { resolveLiveCallModes } from '@shared/contracts/sessionVoiceRoutes'
import { CURATED_GOOGLE_LIVE_MODELS, CURATED_OPENAI_LIVE_MODELS, type LiveCallRoute } from '@shared/contracts/voiceRouting'
import { GroundcrawlMascot } from './GroundcrawlMascot'
import type { PrototypeComposerModel } from './prototypeComposerModel'
import './LiveCallPicker.css'

const PICKER_WIDTH = 320
const REPLY_PREFERENCE = 'hbs.voice.screenReplies.v1'

function readReplyPreference() {
  try { return window.localStorage.getItem(REPLY_PREFERENCE) === 'on' } catch { return false }
}

type Detail = { kind: 'groundcrawl' | 'video'; anchor: HTMLButtonElement; pinned: boolean }

function label({ channelId, model }: LiveCallRoute) {
  const curated = channelId === 'openai' ? CURATED_OPENAI_LIVE_MODELS : CURATED_GOOGLE_LIVE_MODELS
  return curated.find(item => item.id === model)?.label.replace(/^GPT /u, 'GPT-') ?? model
}

export function useLiveCallPicker(model: PrototypeComposerModel) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const { draft, values } = model
  const { voice, liveExecution, provider } = model.dictation
  const choices = draft.visible && values.showLiveCall && values.notGenerating && !values.hasContent
    ? resolveLiveCallModes(voice.liveCallModels, liveExecution, provider, voice.liveRoute, draft.currentSession?.metadata) : undefined
  useLayoutEffect(() => { setAnchor(null) }, [draft.sessionId, draft.draftScope, choices?.audio, choices?.video])
  function onLiveCall(event: SyntheticEvent<HTMLElement>) {
    const current = getLiveVoiceRuntimeSnapshot()
    if (current.active && current.status !== 'ended' && current.status !== 'error') {
      setAnchor(null)
      model.startCall()
      return
    }
    model.close()
    setAnchor(anchor ? null : event.currentTarget)
  }
  return {
    trigger: choices ? { onLiveCall, liveCallExpanded: !!anchor } : undefined,
    popup: choices && anchor && <LiveCallPicker anchor={anchor} editor={draft.textareaRef.current} {...choices} close={() => setAnchor(null)}
      select={(mode, screenReplies) => {
        setAnchor(null)
        const { channelId, model: id } = choices[mode]
        model.startCall(undefined, { mode, channelId, model: id, ...(screenReplies && { screenReplies }) })
      }} />,
  }
}

function LiveCallPicker({ anchor, editor, audio, video, select, close }: {
  anchor: HTMLElement
  editor: HTMLTextAreaElement | null
  audio: LiveCallRoute
  video: LiveCallRoute
  select: (mode: 'audio' | 'video', screenReplies: boolean) => void
  close: () => void
}) {
  const { t } = useI18n()
  const id = useId()
  const [detail, setDetail] = useState<Detail | null>(null)
  const [screenReplies, setScreenReplies] = useState(readReplyPreference)
  function toggleScreenReplies() {
    setDetail(null)
    setScreenReplies(!screenReplies)
    try {
      window.localStorage.setItem(REPLY_PREFERENCE, screenReplies ? 'off' : 'on')
    } catch { /* The current selection still works without storage. */ }
  }
  const [gap, setGap] = useState(12)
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
      'aria-label': t(kind === 'video' ? 'prototype.voice.videoBenefits' : 'prototype.voice.groundcrawlAbout'),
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
  const groundcrawl = detail?.kind === 'groundcrawl'
  const mascotName = t('prototype.voice.groundcrawlName')
  return <AnchoredPopup anchor={anchor} align="end" side="top" className="hbs-call-modes" role="group"
    aria-label={t('prototype.voice.callMode')} style={{ width: PICKER_WIDTH, bottom: `calc(100% + ${gap}px)` }}
    initialFocus=".hbs-call-choice" onDismiss={close} onEscape={dismiss}
    onBlur={event => {
      if (event.relatedTarget instanceof Node && event.relatedTarget !== anchor && !event.currentTarget.contains(event.relatedTarget)) close()
    }}
    onKeyDown={event => {
      if (event.defaultPrevented || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
      event.preventDefault()
      event.currentTarget.querySelectorAll<HTMLButtonElement>('.hbs-call-choice')[event.key === 'ArrowLeft' ? 0 : 1]?.focus()
    }}>
    <div className="hbs-call-options">
      {[audio, video].map((target, index) => {
        const name = t(index ? 'prototype.voice.withVideo' : 'prototype.voice.voiceOnly')
        const model = label(target)
        const Icon = index ? MonitorPlay : AudioLines
        return <button key={name} type="button" className="hbs-call-choice" aria-label={name} aria-describedby={id + index} onClick={() => select(index ? 'video' : 'audio', screenReplies)}>
          <Icon aria-hidden size={19} strokeWidth={1.8} />
          <span>
            <span className="hbs-call-name">{name}</span>
            <small id={id + index} data-hbs-tooltip={model}>{model}</small>
          </span>
        </button>
      })}
      <button className="hbs-call-explain" {...infoButton('video')}>
        <CircleAlert aria-hidden size={15} />
      </button>
    </div>
    <button type="button" role="switch" className="hbs-call-screen-replies" aria-checked={screenReplies}
      aria-label={t('prototype.voice.screenReplies')} aria-description={t('prototype.voice.screenRepliesHint')}
      data-hbs-tooltip={t('prototype.voice.screenRepliesHint')}
      onClick={toggleScreenReplies}>
      <span>{t('prototype.voice.screenReplies')}</span>
      <span className="hbs-call-screen-toggle" aria-hidden="true" />
    </button>
    <GroundcrawlMascot {...infoButton('groundcrawl')} />
    {detail && <AnchoredPopup key={detail.kind} id={id} anchor={detail.anchor} side="top" align="end"
      style={groundcrawl ? { width: PICKER_WIDTH, bottom: 'calc(100% + 6px)' }
        : { width: 303, bottom: 'calc(100% + 20px)', right: -48 }}
      className="hbs-call-details" role="tooltip" onDismiss={() => setDetail(null)}>
      {groundcrawl ? <>
        <strong>{mascotName}{mascotName !== 'Groundcrawl' && <span>Groundcrawl</span>}</strong>
        <p>{t('prototype.voice.groundcrawlHint')}</p>
        <small>{t('prototype.voice.groundcrawlModes')}</small>
      </> : <>
        <strong>{t('prototype.voice.videoUnderstanding')}</strong>
        <p>{t('prototype.voice.videoUnderstandingHint')}</p>
        <small>{t('prototype.voice.videoCostHint')}</small>
      </>}
    </AnchoredPopup>}
  </AnchoredPopup>
}
