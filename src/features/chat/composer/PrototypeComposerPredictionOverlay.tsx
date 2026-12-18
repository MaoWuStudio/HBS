// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, Sparkles, X } from 'lucide-react'
import { PredictionHistoryDialog } from './PredictionHistoryDialog'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { OnboardingCoachmark } from '@/features/workbench/OnboardingCoachmark'
import { dismissPredictionOnboardingTip, useOnboardingCoachmarks } from '@/features/workbench/onboardingCoachmarks'
import type { ComposerInstructionPredictionController } from './useComposerInstructionPrediction'
import { mountPrediction } from '@/components/ui/portable/prediction'
import './PrototypeComposerPredictionOverlay.css'

export function PrototypeComposerPredictionTriggerButton({
  controller,
  disabled,
  draftScope = 'main',
  coachmarkSuppressed = false,
}: {
  controller: ComposerInstructionPredictionController
  disabled?: boolean
  draftScope?: 'main' | 'side'
  coachmarkSuppressed?: boolean
}) {
  const uiText = usePrototypeText()
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const onboardingCoachmarks = useOnboardingCoachmarks()
  if (!controller.showButton) return null

  const emptyConversation = !controller.hasMessages
  const effectiveDisabled = Boolean(disabled || emptyConversation)
  const ariaLabel = emptyConversation
    ? uiText('发送第一条消息后即可使用提示词预测')
    : controller.loading
      ? uiText('取消正在进行的指令预测')
      : uiText('智能预测指令 / 续写草稿')
  const showCoachmark = Boolean(
    draftScope === 'main'
    && onboardingCoachmarks.predictionTip === 'ready'
    && !effectiveDisabled
    && !controller.loading
    && !controller.ghostVisible
    && !coachmarkSuppressed,
  )

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="hbs-composer-predict-trigger"
        data-composer-predict-trigger=""
        data-loading={controller.loading ? 'true' : 'false'}
        data-empty-conversation={emptyConversation ? 'true' : 'false'}
        aria-label={ariaLabel}
        data-hbs-tooltip={ariaLabel}
        data-hbs-tooltip-shortcut={!emptyConversation && !controller.loading ? controller.shortcutLabel : undefined}
        disabled={effectiveDisabled}
        onClick={() => {
          dismissPredictionOnboardingTip()
          controller.trigger()
        }}
      >
        {controller.loading
          ? <Loader2 size={14} strokeWidth={1.8} className="hbs-composer-predict-spinner" aria-hidden="true" />
          : <Sparkles size={14} strokeWidth={1.7} aria-hidden="true" />}
      </button>
      <OnboardingCoachmark
        open={showCoachmark}
        anchorRef={buttonRef}
        placement="top"
        coachmarkId="prompt-prediction"
        message={uiText('试试点击这里，使用提示词预测功能')}
        dismissLabel={uiText('关闭提示')}
        onDismiss={dismissPredictionOnboardingTip}
      />
    </>
  )
}

export function PrototypeComposerPredictionOverlay({
  textareaRef, controller, dictation,
}: {
  dictation?: ReturnType<typeof import('./useComposerDictation').useComposerDictation>['overlay']
  textareaRef: RefObject<HTMLTextAreaElement | null>
  controller: ComposerInstructionPredictionController
}) {
  const t = usePrototypeText()
  const latest = useRef(controller)
  useLayoutEffect(() => { latest.current = controller })
  const { ghostBaseDraft, ghostSuffix, ghostTrailing, candidateCount, candidateIndex, history } = controller
  const show = !dictation && !history && !!ghostSuffix
  const canBookmark = !!controller.bookmark
  const canView = !!controller.openHistory
  useLayoutEffect(() => {
    const input = textareaRef.current
    const box = input?.closest<HTMLElement>('.hbs-composer')
    if (!show || !input || !box) return
    const slot = box.closest('.hbs-chat-context-container')?.querySelector<HTMLElement>(':scope > .hbs-chat-context > .hbs-chat-prediction-slot')
    const mount = slot ?? document.createElement('div')
    if (!slot) box.append(mount)
    const dispose = mountPrediction(input, {
      mount, floating: !slot, text: ghostSuffix, start: ghostBaseDraft.length, end: input.value.length - ghostTrailing.length,
      index: candidateIndex, count: candidateCount,
      labels: { accept: t('采纳'), dismiss: t('忽略预测'), previous: t('上一条预测候选'), next: t('下一条预测候选'),
        collapse: t('收起预览'), resume: t('展开候选'), return: t('回到续写处'), more: t('更多操作'), preview: t(input.value ? '建议续写' : '建议回复') },
      accept: () => latest.current.accept(), dismiss: () => latest.current.dismiss(), cycle: step => latest.current.cycle(step),
      actions: {
        history: canView ? { label: t('预测历史'), run: () => latest.current.openHistory?.() } : undefined,
        bookmark: canBookmark ? { label: t('收藏续写'), run: () => { void latest.current.bookmark?.() } } : undefined,
        reroll: { label: t('换个思路'), run: () => { void latest.current.reroll() } },
      },
    })
    return () => { dispose(); if (!slot) mount.remove() }
  }, [candidateCount, candidateIndex, ghostBaseDraft, ghostSuffix, ghostTrailing, show, canView, canBookmark, textareaRef, t])
  if (dictation) return <DictationOverlay textareaRef={textareaRef} dictation={dictation} />
  return history ? <PredictionHistoryDialog controller={controller} target={history} /> : null
}

function DictationOverlay({ textareaRef, dictation }: {
  textareaRef: RefObject<HTMLTextAreaElement | null>
  dictation: NonNullable<ReturnType<typeof import('./useComposerDictation').useComposerDictation>['overlay']>
}) {
  const uiText = usePrototypeText()
  const controller = dictation
  const acceptLabel = uiText('采纳听写')
  const dismissLabel = uiText('忽略听写')
  const mirrorRef = useRef<HTMLDivElement>(null)
  const [hostElement, setHostElement] = useState<HTMLElement | null>(null)

  useLayoutEffect(() => {
    const parent = textareaRef.current?.parentElement ?? null
    setHostElement((current) => (current === parent ? current : parent))
  }, [controller.ghostVisible, textareaRef])

  useLayoutEffect(() => {
    if (!controller.ghostVisible) return
    const textarea = textareaRef.current
    const mirror = mirrorRef.current
    if (!textarea || !mirror) return

    const syncGeometry = () => {
      const style = getComputedStyle(textarea)
      mirror.style.padding = style.padding
      mirror.style.font = style.font
      mirror.style.minHeight = textarea.clientHeight + 'px'
      mirror.style.maxHeight = style.maxHeight
      mirror.scrollTop = textarea.scrollTop
      // A wrapped suggestion must never end behind the accept/dismiss controls.
      const bar = mirror.nextElementSibling
      if (bar instanceof HTMLElement) {
        const range = document.createRange()
        range.selectNodeContents(mirror)
        const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : []
        const left = bar.getBoundingClientRect().left
        const available = mirror.getBoundingClientRect()
        bar.dataset.stacked = String(rects.some(rect => rect.right > left - 6 && rect.bottom > available.bottom - bar.offsetHeight - 4))
        const accept = bar.querySelector<HTMLElement>('[data-prediction-accept]')
        if (accept) {
          const overflow = mirror.scrollHeight > mirror.clientHeight
          accept.dataset.hbsTooltip = overflow ? controller.ghostSuffix : accept.getAttribute('aria-label') ?? ''
          if (overflow) accept.setAttribute('aria-description', controller.ghostSuffix)
          else accept.removeAttribute('aria-description')
        }
      }
    }

    syncGeometry()
    textarea.addEventListener('scroll', syncGeometry, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncGeometry)
    observer?.observe(textarea)
    return () => {
      textarea.removeEventListener('scroll', syncGeometry)
      observer?.disconnect()
    }
  }, [controller.ghostBaseDraft, controller.ghostSuffix, controller.ghostVisible, controller.candidateCount, dictation?.interim, dictation?.incomplete, hostElement, textareaRef])

  if (!controller.ghostVisible || !hostElement) return null

  return createPortal(
    <>
      <div
        ref={mirrorRef}
        className="hbs-composer-prediction-mirror"
        data-insertion={controller.ghostTrailing || controller.replacing ? 'range' : 'end'}
        data-composer-prediction-ghost=""
        aria-hidden="true"
      >
        <span className="hbs-composer-prediction-prefix">{controller.ghostBaseDraft}</span>
        <span className="hbs-composer-prediction-ghost">{controller.ghostSuffix}</span>
        {controller.ghostTrailing}
      </div>
      {!dictation?.interim && <div
        className="hbs-composer-prediction-bar"
        role="group"
        aria-label={uiText('听写候选')}
        onMouseDown={(event) => {
          // Keep textarea focus intact when clicking candidate controls.
          event.preventDefault()
        }}
      >
        {dictation?.incomplete && <span role="status">{uiText('未完成')}</span>}
        {dictation && dictation.candidateCount > 1 && <button type="button" className="hbs-composer-prediction-pill-btn"
          onClick={dictation.cycle} data-hbs-tooltip-shortcut="Alt+[ / Alt+]">
          {dictation.candidateIndex ? uiText('整理稿') : uiText('原文')}
        </button>}
        <button
          type="button"
          className="hbs-composer-prediction-pill-btn"
          data-prediction-accept=""
          aria-label={acceptLabel}
          data-hbs-tooltip={acceptLabel}
          data-hbs-tooltip-shortcut="Tab / →"
          onClick={() => { controller.accept() }}
        >
          <span className="hbs-composer-prediction-kbd">Tab / →</span>
          <span>{uiText('采纳')}</span>
        </button>
        <button
          type="button"
          className="hbs-composer-prediction-pill-btn"
          aria-label={dismissLabel}
          data-hbs-tooltip={dismissLabel}
          data-hbs-tooltip-shortcut="Esc"
          onClick={controller.dismiss}
        >
          <X size={11} aria-hidden="true" />
        </button>
      </div>}
    </>,
    hostElement,
  )
}
