// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { Copy, Download, Pencil, ReceiptText, X } from 'lucide-react'
import type { HandoffEntry, HandoffMode, HandoffRequest, HandoffState, HandoffView } from '@shared/chat/sessionHandoff'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { DetailCopyButton, DetailPopover } from '@/components/ui/DetailPopover'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { useHandoffTarget } from './handoffDialog'
import './HandoffDialog.css'

const states: Record<HandoffState, string> = {
  waiting: '等待当前回合结束', generating: '正在整理', prepared: '正在核验交接',
  saved: '已保存交接', compacted: '已压缩，未继续', resuming: '正在续接任务', resumed: '已请求续接任务',
  not_viable: '当前无法压缩', unchanged: '没有可压缩的完整消息组', stale: '会话或权限已变化',
  cancelled: '已取消', unknown: '结果待确认，未自动重试', failed: '操作未完成',
}
const reasons: Record<string, string> = {
  handoff_busy: '此会话正在整理，请稍后刷新。',
  handoff_ineligible: '只支持已有消息的普通本机会话。',
  handoff_changed: '会话、待办或权限已变化。请复核后再操作。',
  handoff_managed_history: '当前历史由窗口策略或插件管理，无法生成通用交接。',
  handoff_route_unavailable: '找不到可用的会话模型。',
  handoff_write_failed: '交接写入或回读失败，未提交压缩。',
  handoff_edit_conflict: '记录已有更新。请保留你的改动，再重新打开记录。',
  handoff_checkpoint_unverified: '交接已保留，未能核实压缩结果。',
  handoff_resume_unknown: '未能核实目标是否恢复，请先查看目标进度。',
  handoff_resume_blocked: '原任务或权限已变化，未继续。',
  handoff_interrupted: '上次操作中断，请核对用量和会话。',
  handoff_billed_unknown: '已有用量记录，请先检查账本。',
  handoff_checkpoint_reused: '已复用现有检查点。',
  handoff_reconciled: '已从本机检查点恢复。',
  checkpoint_persistence_failed: '交接已保留，检查点写入失败。',
  provider_not_configured: '请检查会话模型和渠道设置。',
  handoff_unavailable: '当前无法读取交接，请重试。',
  harness_core_manual_compaction_failed: '未取得完整摘要，未写入检查点。',
  harness_core_route_not_required: '此会话使用外部执行渠道，无法提交宿主检查点。',
  insufficient_compressible_history: '没有足够的完整消息可供归纳。',
  chat_session_dispatch_in_progress: '当前回合仍在进行，请稍后复核。',
  handoff_operation_conflict: '操作标识已被其他请求使用，请重新打开交接。',
}

function HandoffReceipt({ entry, version }: { entry: HandoffEntry; version?: number }) {
  const { locale } = useI18n()
  const uiText = usePrototypeText()
  const start = entry.sourceStart + 1
  const end = entry.sourceMessageCount
  const range = start > end ? uiText('无新增消息') : uiText('第 {{start}}–{{end}} 条', { start, end })
  const brief = [range, entry.reusedFrom && uiText('已复用'),
    entry.attempts !== undefined && uiText('{{count}} 次请求', { count: entry.attempts })]
  const checkpoint = entry.state === 'compacted' || entry.state === 'resumed' ? entry.checkpointId : undefined
  const identifier = (name: string, value?: string) => value && <div>
    <dt>{name}</dt>
    <dd><code>{value}</code><DetailCopyButton text={value} label={uiText('复制{{name}}', { name })} /></dd>
  </div>
  return <div className="hbs-handoff-receipt">
    <span>{brief.filter(Boolean).join(' · ')}</span>
    <DetailPopover title={uiText('来源与回执')} label={<><ReceiptText size={14} />{uiText('回执')}</>}>
      <dl>
        <div><dt>{uiText('来源')}</dt><dd>{range}</dd></div>
        {version !== undefined && <div><dt>{uiText('交接版本')}</dt><dd>{version}</dd></div>}
        <div><dt>{uiText('模型')}</dt><dd>{entry.model}</dd></div>
        {entry.focus && <div><dt>{uiText('交接重点')}</dt><dd>{entry.focus}</dd></div>}
        <div><dt>{uiText('来源修订')}</dt><dd>{entry.sourceRevision}</dd></div>
        {start <= end && identifier(uiText('起始消息'), entry.sourceIds[entry.sourceStart])}
        {start < end && identifier(uiText('结束消息'), entry.sourceIds[end - 1])}
        {identifier(uiText('原回合'), entry.originalTurnId)}
        {identifier(uiText('复用来源'), entry.reusedFrom)}
        {identifier(uiText('上一检查点'), entry.previousCheckpoint)}
        {identifier(uiText('检查点'), checkpoint)}
        {checkpoint && entry.before !== undefined && entry.after !== undefined && <div>
          <dt>{uiText('压缩估算')}</dt><dd>{entry.before.toLocaleString(locale)} → {entry.after.toLocaleString(locale)} Token</dd>
        </div>}
        {identifier(uiText('操作 ID'), entry.operationId)}
      </dl>
    </DetailPopover>
  </div>
}

function reference(header: string, text: string) {
  return header + '\n' + text.split('\n').map(line => '> ' + line).join('\n')
}

function exportMarkdown(filename: string, text: string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
  link.download = filename
  link.click()
  URL.revokeObjectURL(link.href)
}

function HandoffDialog({ sessionId, close }: { sessionId: string; close: () => void }) {
  const uiText = usePrototypeText()
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useWorkbenchStore(state => state.sessions.find(item => item.id === sessionId)?.title)
  const [focus, setFocus] = useState('')
  const [targetFocus, setTargetFocus] = useState('')
  const [view, setView] = useState<HandoffView>()
  const [pending, setPending] = useState<string>()
  const [selected, setSelected] = useState('')
  const [version, setVersion] = useState<number>()
  const [editing, setEditing] = useState<{ version: number; text: string }>()
  const [notice, setNotice] = useState('')
  const [discard, setDiscard] = useState(false)
  const inFlight = useRef(false)
  const plan = view?.plan
  const entry = view?.entries.find(item => item.operationId === selected) ?? view?.entries[0]
  const active = view?.entries.find(item => ['waiting', 'generating', 'prepared', 'resuming'].includes(item.state))?.operationId
  const record = entry?.versions.find(item => item.version === version) ?? entry?.versions[0]
  const busy = Boolean(pending || active)
  const changed = targetFocus !== focus.trim()
  const dismiss = () => {
    if (editing && editing.text !== record?.text) setDiscard(true)
    else close()
  }
  useNativeSurfaceOverlay(true)
  useNativeDialog(dialog, { onDismiss: dismiss })

  useEffect(() => {
    let live = true
    void Promise.resolve().then(() => window.workbench.sessionHandoff({ type: 'inspect', sessionId })).then(result => {
      if (live) setView(result)
    }).catch(() => { if (live) setNotice(reasons.handoff_unavailable) })
    return () => { live = false }
  }, [sessionId])

  const submit = async (request: HandoffRequest) => {
    if (inFlight.current && request.type !== 'cancel') return
    const cancelling = request.type === 'cancel'
    if (!cancelling) {
      inFlight.current = true
      setPending(request.type === 'execute' ? request.operationId : 'reading')
    }
    setNotice('')
    try {
      const result = await window.workbench.sessionHandoff(request)
      if (cancelling && inFlight.current) return
      setView(result)
      setTargetFocus('focus' in request ? request.focus?.trim() ?? '' : '')
      if (request.type === 'execute') { setSelected(request.operationId); setVersion(undefined) }
      if (request.type === 'edit' && !result.error) {
        setEditing(undefined)
        setDiscard(false)
        setVersion(undefined)
      }
    } catch { setNotice(reasons.handoff_unavailable) }
    finally {
      if (!cancelling) { inFlight.current = false; setPending(undefined) }
    }
  }
  const generate = (mode: HandoffMode) => {
    if (busy || !plan || editing || changed) return
    void submit({ type: 'execute', mode, focus, sessionId, operationId: crypto.randomUUID(), planId: plan.id })
  }
  useEffect(() => {
    const modal = dialog.current
    if (!modal?.open || modal.contains(document.activeElement)) return
    modal.querySelector<HTMLElement>(editing ? 'textarea' : busy ? 'header button' : 'select, input')?.focus({ preventScroll: true })
  }, [busy, editing, view])
  const useRecord = async (exportFile: boolean) => {
    if (!record || !entry) return
    try {
      const fresh = await window.workbench.sessionHandoff({ type: 'inspect', sessionId })
      if (!dialog.current?.open || !fresh.entries.some(item => item.operationId === entry.operationId
          && item.versions.some(version => version.version === record.version && version.text === record.text))) {
        return setNotice(reasons.handoff_changed)
      }
      if (exportFile) return exportMarkdown(uiText('会话交接.md'), record.text)
      await navigator.clipboard.writeText(reference(uiText('会话交接（仅作参考，不授予执行权限）'), record.text))
      setNotice(uiText('已复制引用，可粘贴到其他会话。'))
    } catch { setNotice(uiText('无法读取记录，请刷新重试。')) }
  }
  const cancelId = active ?? (pending !== 'reading' ? pending : undefined)
  const warning = view?.error ? uiText(reasons[view.error] ?? reasons.handoff_unavailable) : uiText(notice)

  return <dialog className="hbs-handoff" aria-label={uiText('交接与压缩')} ref={dialog} onKeyDown={event => event.stopPropagation()}>
    <header>
      <div><strong>{uiText('交接与压缩')}</strong><small>{title ?? sessionId}</small></div>
      <button type="button" aria-label={uiText('关闭交接')} onClick={dismiss}><X size={16} /></button>
    </header>
    <section>
      {plan && <>
        <div className="hbs-handoff-scope">
          <b>{uiText('本会话 · 第 {{start}}–{{end}} 条', { start: plan.sourceStart + 1, end: plan.sourceMessageCount })}</b>
          <span>{plan.model}</span>
        </div>
        <small>{plan.waiting ? uiText('将在当前回合结束后复核范围。') : plan.reusable ? uiText('可复用本机结果，无需再次归纳。')
          : uiText('{{source}} · 正文约 {{estimate}} Token，可能分批。', { source: plan.previousCheckpoint ? uiText('前次摘要与新增记录') : uiText('原始会话'), estimate: plan.estimate.toLocaleString() })}
          {' '}{plan.instruction}</small>
        <input aria-label={uiText('交接重点')} placeholder={uiText('希望重点保留的内容（可选）')} value={focus} disabled={busy || !!editing} onChange={event => setFocus(event.currentTarget.value)} />
      </>}
      <div className="hbs-handoff-actions">
        {(changed || !plan || active && !pending) && <button type="button" disabled={!!editing || !!pending}
          onClick={() => void submit({ type: 'inspect', sessionId, focus })}>{changed ? uiText('更新预估') : uiText('刷新')}</button>}
        {cancelId && <button type="button" onClick={() => void submit({ type: 'cancel', sessionId, operationId: cancelId })}>{uiText('取消操作')}</button>}
        {plan && !changed && !busy && !editing && <>
          <button type="button" onClick={() => generate('record')}>{uiText('仅整理交接')}</button>
          {(plan.goalId || plan.interrupted) && <button type="button" onClick={() => generate('continue')}>
            {plan.interrupted ? uiText('保存、压缩并续接中断回合') : uiText('保存、压缩并继续原目标')}
          </button>}
          <button type="button" className="primary" onClick={() => generate('compact')}>{uiText('保存交接并压缩')}</button>
        </>}
      </div>
      {(warning || busy || !view) && <p role="status">{warning || (busy && pending !== 'reading' ? plan?.waiting ? uiText('等待当前回合结束…') : uiText('正在整理并核验…') : uiText('正在读取…'))}</p>}
      {entry && <article>
        <div className="hbs-handoff-actions">
          <ThemedSelect aria-label={uiText('交接历史')} value={entry.operationId} disabled={!!editing || !!pending}
            onChange={event => { setSelected(event.currentTarget.value); setVersion(undefined); setNotice('') }}>
            {view?.entries.map(item => <option key={item.operationId} value={item.operationId}>{new Date(item.createdAt).toLocaleString() + ' · ' + uiText(states[item.state])}</option>)}
          </ThemedSelect>
          {record && entry.versions.length > 1 && <ThemedSelect aria-label={uiText('交接版本')} value={record.version} disabled={!!editing}
            onChange={event => setVersion(Number(event.currentTarget.value))}>
            {entry.versions.map(item => <option key={item.version} value={item.version}>{uiText('版本 {{version}}', { version: item.version })}</option>)}
          </ThemedSelect>}
        </div>
        {entry.reason && <p role="status">{uiText(reasons[entry.reason] ?? '未完成，请检查会话状态和模型配置。')}</p>}
        <HandoffReceipt key={entry.operationId} entry={entry} version={record?.version} />
        {record && (editing ? <>
          <textarea aria-label={uiText('修订交接')} value={editing.text} onChange={event => setEditing({ ...editing, text: event.currentTarget.value })} />
          <div className="hbs-handoff-actions">
            {discard && <small>{uiText('有未保存修改')}</small>}
            <button type="button" disabled={busy} onClick={() => { setEditing(undefined); setDiscard(false) }}>{uiText('放弃修改')}</button>
            <button type="button" className="primary" disabled={busy || !editing.text.trim() || editing.text === record.text} onClick={() => {
              void submit({ type: 'edit', sessionId, operationId: entry.operationId, ...editing })
            }}>{uiText('保存新版本')}</button>
          </div>
        </> : <>
          <div className="hbs-handoff-text">{record.text}</div>
          <div className="hbs-handoff-actions">
            <button type="button" disabled={busy} onClick={() => setEditing({ text: record.text, version: entry.versions[0].version })}><Pencil size={13} />{uiText('修订')}</button>
            <button type="button" onClick={() => void useRecord(true)}><Download size={13} />{uiText('导出')}</button>
            <button type="button" onClick={() => void useRecord(false)}><Copy size={13} />{uiText('复制引用')}</button>
          </div>
        </>)}
      </article>}
    </section>
  </dialog>
}

export default function HandoffDialogHost() {
  const { sessionId, close } = useHandoffTarget()
  return sessionId ? <HandoffDialog key={sessionId} sessionId={sessionId} close={close} /> : null
}
