// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useHbsFrontendClient, type HbsContextPolicyResult, type HbsContextPolicySnapshot } from '@hongbaoshu/frontend-api/experimental'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './ConversationContextPolicyControls.css'

interface ContextControlProps {
  sessionId: string | null
  modelId?: string
  prepareSession?: () => Promise<string | null>
}

const count = (value: number | null) => value === null ? '—' : value.toLocaleString()

/** Plugin controls and recovery of an existing setting share the experimental capability. */
function ContextBudgetControl({ sessionId, modelId, prepareSession, label, source, existingBudgetOnly = false }: ContextControlProps & { label: string; source?: string; existingBudgetOnly?: boolean }) {
  const capability = useHbsFrontendClient().capabilities.contextPolicyV1
  const uiText = usePrototypeText()
  const [snapshot, setSnapshot] = useState<HbsContextPolicySnapshot | null>(null)
  const [base, setBase] = useState<HbsContextPolicySnapshot | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [automatic, setAutomatic] = useState(true)
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [position, setPosition] = useState({ right: 8, bottom: 8 })
  const button = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const binding = useRef<string | null>(null)
  const readSequence = useRef(0)
  const openSession = useRef<string | null>(null)
  const alive = useRef(true)
  const latest = useRef({ sessionId, modelId })
  latest.current = { sessionId, modelId }
  useNativeSurfaceOverlay(open, () => [dialog.current])
  const release = () => {
    const bindingId = binding.current
    binding.current = null
    if (bindingId) void capability?.release({ bindingId }).catch(() => undefined)
  }
  const close = () => { setOpen(false); setBase(null); setError(null); openSession.current = null; release(); button.current?.focus() }
  const message = (result: Exclude<HbsContextPolicyResult<unknown>, { ok: true }>) => uiText(result.error.code === 'conflict'
    ? '设置或模型已变化，请刷新后重试。' : result.error.code === 'not_found' ? '会话已关闭或草稿已失效。'
      : result.error.code === 'invalid_input' ? '请输入正整数预算，或选择跟随模型容量。'
        : result.error.code === 'unsupported' ? '当前执行路径未提供上下文预算设置。' : '上下文设置暂不可用，请重试。')
  const applyView = (next: HbsContextPolicySnapshot) => {
    readSequence.current += 1
    setSnapshot(next); setBase(next); setAutomatic(next.inputBudgetTokens === null)
    setValue(next.inputBudgetTokens === null ? '' : String(next.inputBudgetTokens)); setError(null)
  }
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; release() }
  }, [capability])
  const previous = useRef({ sessionId, modelId })
  useEffect(() => {
    const before = previous.current
    if ((before.sessionId !== sessionId || before.modelId !== modelId)
      && !(before.sessionId === null && sessionId === openSession.current && before.modelId === modelId)) close()
    previous.current = { sessionId, modelId }
    setSnapshot(null)
    if (!capability || existingBudgetOnly && !sessionId) return
    let current = true
    const target = sessionId ? { kind: 'session' as const, sessionId } : { kind: 'draft' as const }
    const refresh = () => {
      const sequence = ++readSequence.current
      void capability.read({ target, modelId }).then((result) => {
        if (current && sequence === readSequence.current && result.ok) setSnapshot(result.value)
      }).catch(() => undefined)
    }
    refresh()
    const unsubscribe = capability.subscribe((event) => { if (!sessionId || event.sessionId === sessionId) refresh() })
    return () => { current = false; unsubscribe() }
  }, [capability, sessionId, modelId, existingBudgetOnly])
  useEffect(() => {
    if (!open) return
    dialog.current?.querySelector<HTMLInputElement>('input')?.focus()
    const pointer = (event: MouseEvent) => { if (event.target instanceof Node && !dialog.current?.contains(event.target) && !button.current?.contains(event.target)) close() }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('mousedown', pointer); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', pointer); document.removeEventListener('keydown', key) }
  }, [open])
  const show = async () => {
    if (!capability || busy) return
    if (open) { close(); return }
    const initial = latest.current
    setBusy(true)
    setBase(null)
    try {
      const targetId = initial.sessionId ?? await prepareSession?.() ?? null
      const result = await capability.prepare({ target: targetId ? { kind: 'session', sessionId: targetId } : { kind: 'draft' }, modelId: initial.modelId })
      const now = latest.current
      const sameTarget = now.modelId === initial.modelId && (now.sessionId === initial.sessionId || initial.sessionId === null && result.ok && now.sessionId === result.value.sessionId)
      if (!alive.current || !sameTarget) { if (result.ok && result.value.bindingId) await capability.release({ bindingId: result.value.bindingId }); return }
      if (!result.ok) { setError(message(result)); setOpen(true); return }
      release(); binding.current = result.value.bindingId; openSession.current = result.value.sessionId
      applyView(result.value)
      const rect = button.current?.getBoundingClientRect()
      setPosition({ right: Math.max(8, window.innerWidth - (rect?.right ?? window.innerWidth - 8)), bottom: Math.max(8, window.innerHeight - (rect?.top ?? window.innerHeight - 8) + 6) })
      setOpen(true)
    } catch { if (alive.current && latest.current.sessionId === initial.sessionId && latest.current.modelId === initial.modelId) { setError(uiText('上下文设置暂不可用，请重试。')); setOpen(true) } }
    finally { if (alive.current) setBusy(false) }
  }
  const save = async () => {
    if (!capability || !base?.sessionId || busy) return
    const tokens = automatic ? null : Number(value)
    if (!automatic && (!value.trim() || !Number.isSafeInteger(tokens) || Number(tokens) <= 0)) { setError(uiText('请输入正整数预算，或选择跟随模型容量。')); return }
    const initial = latest.current
    const activeBinding = binding.current
    setBusy(true)
    try {
      const result = await capability.update({ sessionId: base.sessionId, modelId: initial.modelId, expectedRevision: base.revision, inputBudgetTokens: tokens })
      if (!alive.current || binding.current !== activeBinding || latest.current.modelId !== initial.modelId
        || latest.current.sessionId !== initial.sessionId && !(initial.sessionId === null && result.ok && latest.current.sessionId === result.value.sessionId)) return
      if (result.ok) applyView(result.value); else setError(message(result))
    } catch { if (alive.current && binding.current === activeBinding) setError(uiText('上下文设置暂不可用，请重试。')) }
    finally { if (alive.current) setBusy(false) }
  }
  const refresh = async () => {
    if (!capability || !base?.sessionId) return
    const initial = latest.current
    const activeBinding = binding.current
    try {
      const result = await capability.read({ target: { kind: 'session', sessionId: base.sessionId }, modelId })
      if (alive.current && binding.current === activeBinding && result.ok && latest.current.modelId === initial.modelId && latest.current.sessionId === initial.sessionId) applyView(result.value)
    } catch { if (alive.current && binding.current === activeBinding && latest.current.sessionId === initial.sessionId) setError(uiText('上下文设置暂不可用，请重试。')) }
  }
  if (!capability) return null
  const hasExplicitBudget = snapshot?.sessionId === sessionId && snapshot?.inputBudgetTokens != null
  if (existingBudgetOnly && (!sessionId || !open && !hasExplicitBudget)) return null
  return <>
    <button ref={button} type="button" className="context-policy-control" aria-label={label} aria-haspopup="dialog" aria-expanded={open} onClick={() => { void show() }} disabled={busy && !open} data-hbs-tooltip={source ? `${source} · ${label}` : label}>
      <span>{label}</span>{snapshot?.inputBudgetTokens !== null && snapshot?.inputBudgetTokens !== undefined ? <small>{count(snapshot.inputBudgetTokens)}</small> : null}
    </button>
    {open && createPortal(<div ref={dialog} role="dialog" aria-label={uiText('上下文预算')} className="context-policy-dialog" style={position}
      onKeyDown={(event) => { if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type === 'number') { event.preventDefault(); void save() } }}>
      <header><strong>{uiText('上下文预算')}</strong><button type="button" aria-label={uiText('关闭')} onClick={close}>×</button></header>
      {base && <>
        <p>{base.scope === 'draft' ? uiText('新对话草稿') : base.sessionTitle ?? uiText('当前会话')}</p>
        <p className="context-policy-muted">{base.modelId ?? uiText('未选择模型')} · {uiText('模型容量')} {count(base.modelCapacityTokens)}</p>
        <label><input type="checkbox" checked={automatic} onChange={(event) => setAutomatic(event.target.checked)} />{uiText('跟随模型容量')}</label>
        <label className="context-policy-number">{uiText('输入预算（tokens）')}<input type="number" min="1" step="1" disabled={automatic || busy} value={value} onChange={(event) => setValue(event.target.value)} /></label>
        <p>{uiText('下一轮预算')}：{count(base.effectiveInputBudgetTokens)}</p>
        <p className="context-policy-muted">{uiText('从下一轮开始生效；不会改变模型容量或中断当前回答。')}</p>
      </>}
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" onClick={() => { void refresh() }} disabled={busy || !base}>{uiText('刷新')}</button><button type="button" className="context-policy-apply" onClick={() => { void save() }} disabled={busy || !base}>{uiText(busy ? '正在保存…' : '应用')}</button></footer>
    </div>, document.body)}
  </>
}

export function ConversationContextPolicyControls(props: ContextControlProps) {
  const { extensions } = useInstalledExtensions()
  const capability = useHbsFrontendClient().capabilities.contextPolicyV1
  const uiText = usePrototypeText()
  const controls = extensions.filter((extension) => extension.enabled).flatMap((extension) => (extension.contributes.controls ?? []).map((control) => ({ extension, control })))
  if (!capability) return null
  if (!controls.length) return <ContextBudgetControl {...props} label={uiText('上下文预算')} existingBudgetOnly />
  return <span className="context-policy-controls" data-ui-extension-point="composer-model-controls">
    {controls.map(({ extension, control }) => <ContextBudgetControl key={`${extension.id}:${control.id}`} {...props} label={control.label} source={extension.name} />)}
  </span>
}
