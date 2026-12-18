// SPDX-License-Identifier: MPL-2.0
import { useInterruptionPresentation } from '@/features/chat/turn-control/interruptionPresentation'
import { useInterruptionAutoCollapse } from '@/features/chat/turn-control/useInterruptionAutoCollapse'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { HbsApprovalView, HbsApprovalChoiceView, HbsClarificationView } from '@hongbaoshu/frontend-api/experimental'
import type { useSessionConversationInterruptions } from '@/frontend-runtime/SessionConversationRuntime'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { coveringOverlay as covered } from '@/components/ui/overlayVisibility'
import { ApprovalTemplate } from '../templates/ApprovalTemplate'
import { QuestionTemplate } from '../templates/QuestionTemplate'
import { PROTOTYPE_ICONS } from '../prototypePresentation'
import { focusInterruptionCapsule } from './PrototypeInterruptionTimeline'
import './PrototypeInterruptionCards.css'

type Runtime = ReturnType<typeof useSessionConversationInterruptions>

/** Initial arrival never steals focus; only explicitly reopening a capsule focuses its card. */
function useInterruptionFocus(id: string, collapsed: boolean, focusOnOpen: boolean | undefined, update: (value: { collapsed: boolean; focusOnOpen: boolean }) => void) {
  const root = useRef<HTMLDivElement>(null)
  const focusCapsule = useRef(false)
  useLayoutEffect(() => {
    if (collapsed) {
      if (focusCapsule.current) focusInterruptionCapsule(id)
      focusCapsule.current = false
      return
    }
    const card = root.current
    const previous = document.activeElement
    const returnFocus = previous === document.body || previous === null
      ? card?.closest('.prototype-interruption-composer')?.querySelector('textarea') ?? previous
      : previous
    if (card && focusOnOpen && !covered(card)) (card.querySelector<HTMLTextAreaElement>('[data-hbs-question-free-text]') ?? card).focus({ preventScroll: true })
    return () => {
      if (card?.contains(document.activeElement) && returnFocus instanceof HTMLElement && returnFocus.isConnected && !covered(card)) returnFocus.focus({ preventScroll: true })
    }
  }, [collapsed, id, focusOnOpen])
  const collapse = (manual = true) => { focusCapsule.current = manual; update({ collapsed: true, focusOnOpen: false }) }
  return { root, collapse }
}

function ownsKey(event: ReactKeyboardEvent<HTMLDivElement>): boolean {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return false
  const card = event.currentTarget
  if (!(event.target instanceof Node) || !card.contains(event.target) || !card.contains(document.activeElement)) return false
  if (covered(card)) {
    // Prevent a focused underlying button's native Enter/Space click; let the upper dialog handle Escape.
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Escape') event.preventDefault()
    return false
  }
  return true
}

export function Approval({ approval, choose, onStop }: { approval: HbsApprovalView; choose: NonNullable<Runtime['approvalActions']>['choose']; onStop?: () => Promise<unknown> }) {
  const uiText = usePrototypeText()
  const presentation = useInterruptionPresentation(approval.id)
  const { collapsed, focusOnOpen, approvalSelection } = presentation.draft
  const { root, collapse } = useInterruptionFocus(approval.id, collapsed, focusOnOpen, presentation.update)
  const selected = new Set(approvalSelection ?? approval.checklist?.items.filter((item) => item.selectedByDefault).map((item) => item.id))
  const [busy, setBusy] = useState(false)
  const [more, setMore] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  // The Host legacy projection marks rejection danger, the main grant primary,
  // and remembered/alternative grants neutral. Opaque identities remain untouched.
  const primary = approval.choices.find((choice) => choice.tone === 'primary')
  const secondary = approval.choices.find((choice) => choice.tone === 'danger')
  const others = approval.choices.filter((choice) => choice !== primary && choice !== secondary)
  const applying = busy || approval.phase === 'applying'
  useNativeSurfaceOverlay(!collapsed)
  const countdown = useInterruptionAutoCollapse(root, !collapsed, applying || more || Boolean(error) || approvalSelection !== undefined, () => collapse(false))
  const allowed = (choice: HbsApprovalChoiceView) => choice.selection === 'none' || choice.selection === 'optional' && selected.size === 0 || !approval.checklist || selected.size >= approval.checklist.minimumSelected && selected.size <= approval.checklist.maximumSelected
  const submit = async (choice?: HbsApprovalChoiceView) => {
    if (!choice || pending.current || approval.phase === 'applying' || !allowed(choice)) return
    pending.current = true; setBusy(true); setError('')
    try { const result = await choose({ approvalId: approval.id, choiceId: choice.id, ...(choice.selection === 'none' ? {} : { selectedItemIds: [...selected] }) }); if (!result.ok) setError(result.error.message) }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { pending.current = false; setBusy(false) }
  }
  useEffect(() => {
    if (!more) return
    root.current?.querySelector<HTMLButtonElement>('[data-hbs-approval-more-choice]:not(:disabled)')?.focus()
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setMore(false) }
    const focus = (event: FocusEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setMore(false) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', focus)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('focusin', focus) }
  }, [more, root])
  const closeMore = () => { setMore(false); const trigger = root.current?.querySelector<HTMLButtonElement>('[data-hbs-approval-more]'); (trigger?.disabled ? root.current : trigger)?.focus() }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!ownsKey(event)) return
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation()
      if (more) closeMore()
      else if (!applying) collapse()
    } else if (event.key === 'Enter' && !event.shiftKey && event.target === event.currentTarget && !more) {
      event.preventDefault(); event.stopPropagation(); void submit(primary)
    } else if (event.key === 'ArrowDown' && event.target instanceof Element && event.target.closest('[data-hbs-approval-more]') && !applying) {
      event.preventDefault(); setMore(true)
    } else if (more && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-hbs-approval-more-choice]:not(:disabled)')]
      const index = options.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowUp' ? options.length - 1 : 1)) % options.length
      event.preventDefault(); options[next]?.focus()
    }
  }
  if (collapsed) return null
  return <ApprovalTemplate values={{ rootRef: root, onKeyDown, busy: applying, permCat: approval.title, permDesc: <>{approval.description}{approval.warnings.map((warning) => <span key={warning}> {warning}</span>)}{error && <span role="alert"> {error}</span>}</>, permCmd: <div style={approval.subject.format === 'text' ? { fontFamily: 'var(--font-family)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } : undefined}>
    <span>{approval.subject.text}</span>{approval.appearanceHint === 'other' && approval.details.length ? <details open>
      <summary>{uiText('详情')} · {approval.details.length}</summary>
      <div style={{ maxHeight: '32vh', overflowY: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{approval.details.map((detail) => <div key={detail.id}>{detail.label}：{detail.text}</div>)}</div>
    </details> : approval.details.map((detail) => <div key={detail.id}>{detail.label}：{detail.text}</div>)}
    {approval.checklist?.items.map((item) => <label className="prototype-approval-choice" key={item.id}><input type="checkbox" checked={selected.has(item.id)} disabled={applying} onChange={() => { const next = new Set(selected); if (next.has(item.id)) next.delete(item.id); else if (!approval.checklist || next.size < approval.checklist.maximumSelected) next.add(item.id); presentation.update({ approvalSelection: [...next] }) }} /><span>{item.label}{item.description && <small>{item.description}</small>}</span></label>)}
  </div>, permIcoP1: PROTOTYPE_ICONS.permissions[0], permIcoP2: PROTOTYPE_ICONS.permissions[1], permOkLabel: primary?.label, permSecondaryLabel: secondary?.label, permHasPrimary: Boolean(primary), permHasSecondary: Boolean(secondary), permPrimaryDescription: primary?.description, permSecondaryDescription: secondary?.description,
    permPrimaryDisabled: applying || !primary || !allowed(primary), permSecondaryDisabled: applying || !secondary || !allowed(secondary), permPrimaryShortcut: !applying && Boolean(primary && allowed(primary)), permSecondaryShortcut: false, approvePerm: () => { void submit(primary) }, denyPerm: () => { void submit(secondary) }, permHasMore: others.length > 0, permMoreDisabled: applying, permMoreOn: more, togglePermMore: () => setMore(!more), closePermMore: () => {
      // The popup restores focus inside its shared action group on Escape.
      // Select the actual disclosure button when focus is still in that group.
      if (root.current?.contains(document.activeElement)) closeMore()
      else setMore(false)
    }, permMoreItems: others.map((choice) => ({ label: choice.label, description: choice.description, disabled: applying || !allowed(choice), click: () => { void submit(choice) } })) }} slots={{ HeaderActions: <div className="prototype-interruption-header-actions">
      {countdown !== null && <small className="prototype-interruption-countdown">{uiText('{{seconds}} 秒后收起', { seconds: countdown })}</small>}
      {onStop && <button type="button" className="prototype-approval-stop" aria-label={uiText('停止回复')} onClick={() => { void onStop().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))) }}><svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><rect x="1" y="1" width="8" height="8" rx="1" /></svg>{uiText('停止回复')}</button>}
      <button type="button" className="prototype-interruption-collapse" disabled={applying} aria-label={uiText('收起，稍后审批')} data-hbs-tooltip={uiText('收起，稍后审批')} onClick={() => collapse()}><span aria-hidden="true">×</span></button>
    </div> }} />
}

export function Clarification({ request, actions, initiallyCollapsed = false }: { request: HbsClarificationView; actions: NonNullable<Runtime['clarificationActions']>; initiallyCollapsed?: boolean }) {
  const uiText = usePrototypeText()
  const presentation = useInterruptionPresentation(request.id, initiallyCollapsed)
  const { index, answers: drafts, collapsed } = presentation.draft
  const { root, collapse } = useInterruptionFocus(request.id, collapsed, presentation.draft.focusOnOpen, presentation.update)
  const setIndex = (index: number) => presentation.update({ index })
  useNativeSurfaceOverlay(!collapsed)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const hasDraft = Object.values(drafts).some(draft => draft.optionIds.length > 0 || draft.otherText.length > 0)
  const countdown = useInterruptionAutoCollapse(root, !collapsed, hasDraft || busy || Boolean(error), () => collapse(false))
  const question = request.questions[index]
  if (!question) return null
  const draft = drafts[question.id] ?? { optionIds: [], otherText: '' }
  const isLast = index === request.questions.length - 1
  const hasAnswer = Object.values(drafts).some((draft) => draft.optionIds.length > 0 || Boolean(draft.otherText.trim()))
  const update = (next: typeof draft) => presentation.update({ answers: { ...drafts, [question.id]: next } })
  const pick = (optionId: string) => {
    if (busy) return
    update({ ...draft, optionIds: draft.optionIds.includes(optionId) ? draft.optionIds.filter((id) => id !== optionId) : question.selection === 'single' ? [optionId] : [...draft.optionIds, optionId] })
  }
  const submit = async (skip = false) => {
    if (pending.current) return
    if (!skip && !isLast) { setIndex(index + 1); root.current?.focus({ preventScroll: true }); return }
    if (!skip && !hasAnswer) return
    pending.current = true; setBusy(true); setError('')
    try {
      const result = skip ? await actions.skip({ clarificationId: request.id }) : await actions.submit({ clarificationId: request.id, answers: Object.entries({ ...drafts, [question.id]: draft }).map(([questionId, answer]) => ({ questionId, optionIds: answer.optionIds, ...(answer.otherText.trim() ? { customText: answer.otherText } : {}) })) })
      if (!result.ok) setError(result.error.message)
      else presentation.clear()
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { pending.current = false; setBusy(false) }
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!ownsKey(event) || !question) return
    const target = event.target instanceof Element ? event.target : null
    const editing = Boolean(target?.closest('input,textarea,select,[contenteditable="true"]'))
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!pending.current) collapse(); return }
    if (event.key === 'Enter' && !event.shiftKey && (event.target === event.currentTarget || editing)) { event.preventDefault(); event.stopPropagation(); void submit(); return }
    if (editing || busy) return
    const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-hbs-question-option]')]
    if (/^[1-9]$/u.test(event.key)) {
      const optionIndex = Number(event.key) - 1
      const option = question.options[optionIndex]
      if (option) { event.preventDefault(); event.stopPropagation(); pick(option.id); options[optionIndex]?.focus() }
      else if (question.customAnswer && optionIndex === question.options.length) { event.preventDefault(); event.currentTarget.querySelector<HTMLInputElement>('[data-hbs-question-other]')?.focus() }
    } else if (target?.closest('[data-hbs-question-option]') && ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'].includes(event.key)) {
      const focused = options.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (focused + (event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? options.length - 1 : 1)) % options.length
      event.preventDefault(); options[next]?.focus()
      if (question.selection === 'single' && question.options[next]) update({ ...draft, optionIds: [question.options[next].id] })
    }
  }
  if (collapsed) return null
  const canAdvance = !busy && (!isLast || hasAnswer)
  return <QuestionTemplate values={{ rootRef: root, onKeyDown, askCountdown: countdown === null ? undefined : uiText('{{seconds}} 秒后收起', { seconds: countdown }), askCollapse: () => collapse(), askQuestion: <>{request.questions.length > 1 ? `${index + 1}/${request.questions.length} · ` : ''}{question.prompt || question.title}{error && <span role="alert">{error}</span>}</>, askSkip: () => { void submit(true) }, askMultiple: question.selection === 'multiple', askBusy: busy, askOptions: question.options.map((option, optionIndex) => ({ on: draft.optionIds.includes(option.id), title: option.label, desc: option.description, key: optionIndex + 1, sep: optionIndex ? '1px solid var(--border-subtle)' : 'none', bg: draft.optionIds.includes(option.id) ? 'var(--selected)' : 'transparent', kbg: draft.optionIds.includes(option.id) ? 'var(--accent)' : 'var(--surface-2)', kfg: draft.optionIds.includes(option.id) ? 'var(--accent-contrast)' : 'var(--text-faint)', pick: () => pick(option.id) })),
    askOtherAllowed: Boolean(question.customAnswer), askOtherValue: draft.otherText, askOtherInput: (event) => { if (!busy && (event.currentTarget instanceof HTMLInputElement || event.currentTarget instanceof HTMLTextAreaElement)) update({ ...draft, otherText: event.currentTarget.value }) }, askOtherRowBg: 'transparent', askOtherBd: 'var(--border-subtle)', askOtherKbg: 'var(--surface-2)', askOtherKfg: 'var(--text-faint)', askOtherKey: question.options.length + 1,
    askSubmit: () => { void submit() }, askSubmitLabel: isLast ? uiText('提交') : uiText('下一题'), askSubmitDisabled: !canAdvance, askSubmitBg: canAdvance ? 'var(--accent)' : 'var(--disabled)', askSubmitHover: canAdvance ? 'var(--accent-hover)' : 'var(--disabled)', askHasPrevious: index > 0, askPrevious: () => { setIndex(index - 1); root.current?.focus({ preventScroll: true }) },
  }} />
}
