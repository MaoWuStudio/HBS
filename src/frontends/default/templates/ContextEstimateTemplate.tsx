// SPDX-License-Identifier: MPL-2.0
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { usePrototypeText } from '@/i18n/usePrototypeText';
import { Fragment, useId, useState } from 'react'
import { BookOpen, Check, ChevronDown, ChevronRight, CircleAlert, Layers, SlidersHorizontal, Wallet } from 'lucide-react'
import { ContextRateLimits, type ContextRateValues } from './ContextRateLimits'
import type * as React from 'react';
import './ContextEstimateTemplate.css';
export type ContextEstimateTemplateValues = {
  "gitPopLeft"?: string | number;
  "chipBottom"?: string | number;
  "popMaxH"?: string | number;
  modelLabel?: string
  maxWidth?: number
  ctxQuantity?: string
  ctxPercentLabel?: string
  ctxCache?: {
    comparison?: string
    reusable?: string
    missed?: string
    deadline?: string
    audio?: string
    rate: string
    readTokens?: string
    inputTokens?: string
    contextInput?: string
    latest?: { rate: string; readTokens?: string; inputTokens?: string; contextInput?: string }
  }
  ctxNotice?: string
  ctxRates?: ContextRateValues
  ctxQuotaSummary?: string
  ctxQuotaReset?: string
  "ctxMoreOn"?: boolean | string | number | boolean;
  "tipCtxHead"?: {
    "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
  "ctxMoreToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ctxHead"?: React.ReactNode;
  "ctxMoreRot"?: string | number;
  "ctxUsagePercent"?: number;
  "ctxRows"?: readonly {
    "c"?: string | number;
    "nameColor"?: string | number;
    "name"?: React.ReactNode;
    "tokColor"?: string | number;
    "tok"?: React.ReactNode;
    "pct"?: React.ReactNode;
    share?: number;
  }[];
  "ctxSrcOn"?: boolean;
  "ctxSrcMoreOn"?: boolean | string | number | boolean;
  "ctxSrcToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ctxSrcRot"?: string | number;
  "ctxSrcN"?: React.ReactNode;
  "ctxSrc"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "d"?: string | number;
    "d2"?: string | number;
    "font"?: string | number;
    "name"?: React.ReactNode;
    "mk"?: React.ReactNode;
  }[];
  "ctxQuotaActions"?: React.ReactNode;
  "ctxQuota"?: readonly {
    "name"?: React.ReactNode;
    "c"?: string | number;
    "v"?: React.ReactNode;
    "usedPercent"?: number;
  }[];
  "ctxCmOpen"?: boolean | string | number | boolean;
  ctxCmExpanded?: boolean;
  ctxCmDisabled?: boolean;
  "ctxCmToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  "ctxCmValue"?: React.ReactNode;
  "ctxCmOptions"?: readonly {
    "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "bg"?: string | number;
    "name"?: React.ReactNode;
    "active"?: boolean;
  }[];
  "ctxLedger"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
};
export interface ContextEstimateTemplateSlots { Footer?: React.ReactNode }
export function ContextEstimateTemplate({ values: v, slots = {} }: {
  values: ContextEstimateTemplateValues; slots?: ContextEstimateTemplateSlots
}) {
  const text = usePrototypeText()
  const detailsId = useId(), cacheId = useId(), quotaId = useId(), summaryId = useId()
  const [quotaOpen, setQuotaOpen] = useState(false)
  const usage = v.ctxUsagePercent
  const rows = v.ctxRows ?? []
  return <div data-screen-label="上下文估算浮层" className="hbs-context-panel"
    style={{ left: v.gitPopLeft, bottom: v.chipBottom, maxHeight: v.popMaxH, maxWidth: v.maxWidth }}>
    <header className="ctx-header"><h3><Layers/>{text('上下文窗口')}</h3><span title={v.modelLabel}>{v.modelLabel}</span></header>
    <section className="ctx-hero">
      <div className="ctx-usage">
        <button type="button" className="ctx-usage-toggle" aria-label={text('用量明细')} aria-expanded={Boolean(v.ctxMoreOn)}
          aria-controls={detailsId} aria-describedby={cacheId} onClick={v.ctxMoreToggle} onMouseEnter={v.tipCtxHead?.enter} onMouseLeave={v.tipCtxHead?.leave}/>
        <div className="ctx-figure"><span><b>{v.ctxPercentLabel?.replace(/%$/u, '') ?? (usage === undefined ? '—' : Math.round(usage))}</b>
          {usage !== undefined && <em>%</em>} <small>{text('已用')}</small></span>
          <span className="ctx-quantity">{v.ctxQuantity ?? v.ctxHead} <small>tokens</small></span></div>
        <div className="ctx-meter-wrap">
          <div className="ctx-meter" role={usage !== undefined ? 'meter' : undefined} aria-label={text('上下文占用')}
            aria-valuemin={usage === undefined ? undefined : 0} aria-valuemax={usage === undefined ? undefined : 100}
            aria-valuenow={usage} aria-valuetext={typeof v.ctxHead === 'string' ? v.ctxHead : undefined}>
            <span className="ctx-segments" style={{ width: `${usage ?? 0}%` }} aria-hidden="true">
              {rows.map((row, i) => (row.share ?? 0) > 0 && <i key={i} style={{ width: `${row.share}%`, background: row.c }}/>)}
            </span>
          </div>
        </div>
        <div className="ctx-meter-meta"><span>{text('用量明细')} <ChevronDown size={11} className={v.ctxMoreOn ? 'ctx-flipped' : ''}/></span>
          <span className="ctx-cache-rate" id={cacheId}>{text('缓存命中率')} <b>{v.ctxCache?.rate ?? '—'}</b></span></div>
      </div>
      {Boolean(v.ctxMoreOn) && <div className="ctx-breakdown" id={detailsId}>
        <table className="ctx-table"><thead><tr><th>{text('内容分类')}</th><th>{text('估算 Token')}</th><th>{text('占整个窗口')}</th></tr></thead>
          <tbody>{rows.map((row, i) => <tr key={i}><th scope="row"><i className="ctx-key" style={{ background: row.c }}/>{row.name}</th><td>{row.tok}</td><td>{row.pct}</td></tr>)}</tbody>
        </table>
        <section className="ctx-cache-detail">
          <h4>{text('本会话累计')}</h4>
          <dl>
            <div className="ctx-key-value"><dt>{text('缓存读取')}</dt><dd>{v.ctxCache?.readTokens ?? text('未提供')}</dd></div>
            {!v.ctxCache?.latest && v.ctxCache?.contextInput && <div className="ctx-key-value"><dt>{text('本次上下文输入')}</dt><dd>{v.ctxCache.contextInput}</dd></div>}
            <div className="ctx-key-value"><dt>{text('输入总量')}</dt><dd>{v.ctxCache?.inputTokens ?? text('未提供')}</dd></div>
          </dl>
          {(v.ctxCache?.latest || v.ctxCache?.comparison || v.ctxCache?.deadline || v.ctxCache?.audio) && <>
            <h4>{text('最近一次模型请求')}</h4>
            <dl>
              {v.ctxCache.deadline && <div className="ctx-key-value"><dt>{text('推理截止')}</dt><dd>{v.ctxCache.deadline}</dd></div>}
              {v.ctxCache.audio && <div className="ctx-key-value"><dt>{text('音频输入 Token')}</dt><dd>{v.ctxCache.audio}</dd></div>}
              {v.ctxCache.comparison && <div className="ctx-key-value"><dt>{text('缓存对比')}</dt><dd>{v.ctxCache.comparison}</dd></div>}
              {v.ctxCache.reusable && <div className="ctx-key-value"><dt>{text('可复用 Token')}</dt><dd>{v.ctxCache.reusable}</dd></div>}
              {v.ctxCache.missed && <div className="ctx-key-value"><dt>{text('未命中 Token')}</dt><dd>{v.ctxCache.missed}</dd></div>}
              {v.ctxCache.latest && <>
                <div className="ctx-key-value"><dt>{text('缓存命中率')}</dt><dd>{v.ctxCache.latest.rate}</dd></div>
                <div className="ctx-key-value"><dt>{text('缓存读取')}</dt><dd>{v.ctxCache.latest.readTokens ?? text('未提供')}</dd></div>
                {v.ctxCache.latest.contextInput && <div className="ctx-key-value"><dt>{text('本次上下文输入')}</dt><dd>{v.ctxCache.latest.contextInput}</dd></div>}
                <div className="ctx-key-value"><dt>{text('输入总量')}</dt><dd>{v.ctxCache.latest.inputTokens ?? text('未提供')}</dd></div>
              </>}
            </dl>
          </>}
        </section>
        {v.ctxSrcOn && <><button type="button" onClick={v.ctxSrcToggle} aria-expanded={Boolean(v.ctxSrcMoreOn)}>{text('来源')} {v.ctxSrcN}</button>
          {Boolean(v.ctxSrcMoreOn) && v.ctxSrc?.map((source, i) => <button key={i} type="button" onClick={source.click}>{source.name} {source.mk}</button>)}</>}
      </div>}
    </section>
    <div className="ctx-observations">
      {v.ctxNotice && <p className="ctx-notice" role="status"><CircleAlert size={14}/>{v.ctxNotice}</p>}
      {v.ctxRates && <ContextRateLimits {...v.ctxRates}/>}
      <section className="ctx-section">
        <button type="button" className="ctx-row" aria-label={text('账户额度')} aria-describedby={quotaOpen ? undefined : summaryId} aria-expanded={quotaOpen} aria-controls={quotaId} onClick={() => setQuotaOpen(!quotaOpen)}>
          <Wallet/><strong>{text('账户额度')}</strong><span id={summaryId} className="ctx-summary">{!quotaOpen && <>{v.ctxQuotaSummary}{v.ctxQuotaReset && <small>{v.ctxQuotaReset}</small>}</>}</span><ChevronRight className="ctx-arrow"/>
        </button>
        {quotaOpen && <div id={quotaId} className="ctx-detail">
          {v.ctxQuota?.map((row, i) => <Fragment key={i}>
            <div className="ctx-key-value">{row.name != null && <span>{row.name}</span>}<div style={{ color: typeof row.c === 'string' ? row.c : undefined }}>{row.v}</div></div>
            {row.usedPercent !== undefined && <div role="progressbar" className="ctx-quota-bar" aria-label={typeof row.name === 'string' ? row.name : text('额度')}
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.max(0, Math.min(100, row.usedPercent))} aria-valuetext={text('已用 {{percent}}%', { percent: row.usedPercent })}>
              <i style={{ width: `${Math.max(0, Math.min(100, row.usedPercent))}%` }}/></div>}
          </Fragment>)}
          <div className="ctx-actions">{v.ctxQuotaActions}</div>
        </div>}
      </section>
    </div>
    <footer className="ctx-footer">
      <button type="button" className="ctx-compaction" aria-label={text('压缩设置')} aria-expanded={Boolean(v.ctxCmExpanded ?? v.ctxCmOpen)}
        disabled={v.ctxCmDisabled} data-hbs-tooltip={typeof v.ctxCmValue === 'string' ? v.ctxCmValue : undefined} onClick={v.ctxCmToggle}><SlidersHorizontal/><span>{text('压缩模型')}</span><b>{v.ctxCmValue}</b><ChevronDown size={12}/></button>
      {Boolean(v.ctxCmOpen) && <AnchoredPopup className="ctx-model-options">{v.ctxCmOptions?.map((cm, i) => <button type="button" key={i} onClick={cm.click} style={{ background: typeof cm.bg === 'string' ? cm.bg : undefined }}>{cm.name}{cm.active && <Check size={12}/>}</button>)}</AnchoredPopup>}
      <button type="button" onClick={v.ctxLedger} className="ctx-ledger"><BookOpen/>{text('上下文账本')}</button>
    </footer>
    {slots.Footer}
  </div>
}
