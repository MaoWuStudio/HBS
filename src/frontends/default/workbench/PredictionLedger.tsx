// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { PredictionLedgerRow, PredictionPreview } from '@shared/agents/predictionPolicy'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { readPredictionDraft } from '@/features/chat/composer/predictionHistoryActions'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const format = (value?: number | null) => value == null ? '—' : value.toLocaleString()

export function usePredictionLedger(sessionId: string | null, side: boolean, requestId?: string) {
  const t = usePrototypeText()
  const [data, setData] = useState<{ id: string; requestId?: string; selection: string; rows: PredictionLedgerRow[] }>()
  const [preview, setPreview] = useState<PredictionPreview>()
  const [error, setError] = useState('')
  const id = sessionId && typeof window.workbench?.readPredictionLedger === 'function' ? sessionId : null
  const active = data?.id === id && data?.requestId === requestId ? data : undefined
  const selected = active?.selection ?? ''
  const row = active?.rows.find(item => item.id === selected)
  const next = selected === 'next'
  useEffect(() => {
    setData(undefined)
    setError('')
    if (!id) return
    let current = true
    void window.workbench.readPredictionLedger(id, requestId).then(rows => {
      if (current) setData({ id, requestId, rows, selection: rows.find(item => item.selected)?.id ?? (requestId ? 'missing' : '') })
    }).catch(() => { if (current) setError(t('未能读取请求用量')) })
    return () => { current = false }
  }, [id, requestId, t])
  useEffect(() => {
    if (!id || !next) return
    let current = true
    const draftText = readPredictionDraft(id, side)
    void window.workbench.previewInstructionPrediction({ sessionId: id, requestId: 'ledger-preview',
      trigger: 'manual', draftText }).then(result => {
      if (!current) return
      if (draftText !== readPredictionDraft(id, side)) setError(t('草稿已更改，请重新预览'))
      else setPreview(result)
    }).catch(() => { if (current) setError(t('未能估算本次输入')) })
    return () => { current = false }
  }, [id, next, side, t])
  const picker = active ? <ThemedSelect className="hbs-ctx-request" aria-label={t('选择请求')} value={selected}
    onChange={e => {
      setPreview(undefined)
      setError('')
      setData({ ...active, selection: e.target.value })
    }}>
    <option value="">{t('当前对话')}</option>
    <option value="next">{t('下次预测 · 预估')}</option>
    {selected === 'missing' && <option disabled value="missing">{t('未找到对应回执')}</option>}
    {active.rows.map((item, index) => <option key={item.id} value={item.id}>
      {new Date(item.at).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}
      {' · '}{t(item.kind === 'answer' ? '对话' : '预测')} #{active.rows.length - index}
    </option>)}
  </ThemedSelect> : id && error ? <small role="alert">{error}</small> : null
  const estimate = next ? preview?.breakdown : row?.estimate
  const input = next ? preview?.estimate : row?.input
  const read = next ? estimate?.reusable : row?.read
  const miss = input != null && read != null && read <= input ? input - read : undefined
  const ratio = input && miss != null ? (input - miss) / input * 100 : 0
  const delta = !next && estimate?.basis === 'verified' && miss != null ? miss - estimate.added : undefined
  const status = error || (selected === 'missing' ? t('这次请求没有可用的回执') :
    next && !preview ? t('正在估算…') : next && preview?.mode === 'unavailable' ? preview.reason : '')
  const metric = (label: string, value?: number | null, color?: string) =>
    <span className="hbs-ctx-legend-item">
      {color && <span className="hbs-ctx-legend-dot" style={{ background: color }}/>}
      {t(label)} <b className="hbs-ctx-legend-val">{format(value)}</b>
    </span>
  const summary = <div className="hbs-ctx-summary-band" aria-live="polite">
    {status || <>
      <div className="hbs-ctx-summary-top">
        <span className="hbs-ctx-summary-label">{t(next ? '预计输入' : '实际输入')} {format(input)} Token</span>
        <span className="hbs-ctx-summary-readout">{next ? preview?.target : row?.model}</span>
      </div>
      <div className="hbs-ctx-bar-wrap">
        <div className="hbs-ctx-bar-track">
          {miss != null && !!input && <>
            <div className="hbs-ctx-bar-segment" style={{ width: ratio + '%', background: 'var(--accent)' }}/>
            <div className="hbs-ctx-bar-segment" style={{ width: 100 - ratio + '%', background: 'var(--warning)' }}/>
          </>}
        </div>
      </div>
      <div className="hbs-ctx-legend">
        {metric(next ? '可复用前缀上限' : '缓存读取', read, 'var(--accent)')}
        {next ? metric('新增输入', estimate?.added, 'var(--warning)') : <>
          {metric('未缓存输入', miss, 'var(--warning)')}
          {metric(miss != null && row?.write != null && row.write <= miss ? '其中写入' : '缓存写入', row?.write)}
          {metric('输出', row?.output)}
        </>}
      </div>
      {!next && estimate && <div className="hbs-ctx-legend">
        {metric('请求前预估', estimate.input)}
        {metric('可复用上限', estimate.reusable)}
        {metric('新增输入', estimate.added)}
        {delta != null && metric('未缓存与新增之差', delta)}
      </div>}
    </>}
  </div>
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const key = id + '/' + selected
  const details = estimate ? <div className="hbs-ctx-group">
    <button type="button" className="hbs-ctx-group-head" aria-expanded={!collapsed[key]}
      onClick={() => setCollapsed(old => ({ ...old, [key]: !old[key] }))}>
      <span className="hbs-ctx-group-left">
        {collapsed[key] ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
        <span className="hbs-ctx-group-name">{t('新增输入')}</span>
        <span className="hbs-ctx-group-sub">{t('请求前预估')}</span>
      </span>
      <span className="hbs-ctx-group-right">{format(estimate.added)}</span>
    </button>
    {!collapsed[key] && <div className="hbs-ctx-group-items">
      {([['最近助手回复', estimate.reply], ['预测指令与封装', estimate.instruction], ['用户画像与纠偏', estimate.profile],
        ['自定义规则', estimate.rules], ['附加资料', estimate.reference], ['当前草稿', estimate.draft]] as const)
        .map(([label, value]) => value > 0 && <div key={label} className="hbs-ctx-row"><span>{t(label)}</span><span>{format(value)}</span></div>)}
    </div>}
  </div> : null
  const body = <>
    {details}
    {estimate && <div className="hbs-ctx-row">
      <span>{t(estimate.basis === 'compact' ? '摘要与近期对话' : estimate.basis === 'verified' ? '上轮请求前缀' : '会话上下文')}</span>
      <span>{format(estimate.input - estimate.added)}</span>
    </div>}
    {!estimate && !status && <span className="hbs-ctx-group-sub">{t('此请求未保存上下文构成')}</span>}
  </>
  return { picker, selected, summary, body }
}
