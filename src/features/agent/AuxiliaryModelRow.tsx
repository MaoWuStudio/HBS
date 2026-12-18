// SPDX-License-Identifier: MPL-2.0
import { useRef, useState, type ReactNode } from 'react'
import { CircleAlert, Link2, LockKeyhole, RotateCcw, SlidersHorizontal, X } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import {
  auxiliaryTargetIssue, effectiveAuxiliaryTier, type AuxiliaryModel, type AuxiliaryTarget,
} from '@shared/providers/auxiliaryRouting'
import { auxiliaryIssueLabel, useAuxiliaryText } from './auxiliaryRoutingText'

const levels = new Map(Object.entries({ off: '关闭推理', low: '低', mid: '中', high: '高', xhigh: '极高', max: '最大' }))
export const targetId = (target: AuxiliaryTarget) => JSON.stringify([target.provider, target.modelId])
export const toTarget = ({ provider, modelId }: AuxiliaryTarget) => ({ provider, modelId })
export const groupId = (id: string) => 'group:' + id
export const missing = (target: AuxiliaryTarget) => target.provider + ' · ' + target.modelId
export const modelLabel = (model: AuxiliaryModel) => model.channel + ' · ' + (model.name || model.modelId)
export const entryLabel = (t: PrototypeText, index: number) => index ? t('备用 {{n}}', { n: index }) : t('首选')
export const findModel = (models: AuxiliaryModel[], target: AuxiliaryTarget) =>
  models.find(model => target.provider === model.provider && target.modelId === model.modelId)
export const channelUrl = (model?: AuxiliaryModel) => '/agent?section=exec' + (model ? '&provider=' + encodeURIComponent(model.provider) : '')

export function problem(model: AuxiliaryModel | undefined, target: AuxiliaryTarget, localOnly: boolean) {
  return auxiliaryIssueLabel(auxiliaryTargetIssue(model, target, localOnly))
}

export function IconButton({ label, icon, onClick, disabled }: { label: string; icon: ReactNode; onClick: () => void; disabled?: boolean }) {
  return <button type="button" className="aux-icon" aria-label={label} data-hbs-tooltip={label} onClick={onClick} disabled={disabled}>{icon}</button>
}

export function TierPicker({ name, levelsAllowed, value, change, inherited }: {
  name: string; levelsAllowed: string[]; value?: string; change: (value?: string) => void; inherited?: boolean
}) {
  const t = useAuxiliaryText()
  const unsupported = !!value && !levelsAllowed.includes(value)
  return <ThemedSelect key={t('推理强度')} className="aux-tier" aria-label={name + ' · ' + t('推理强度')} value={value ?? ''}
    disabled={!levelsAllowed.length && !value} onChange={event => change(event.currentTarget.value || undefined)}>
    <option value="">{t(!levelsAllowed.length ? '无可调档位' : inherited ? '沿用候选设置' : '模型默认')}</option>
    {unsupported && <option value={value} disabled>{t(levels.get(value) ?? value)} · {t('不支持此推理强度')}</option>}
    {levelsAllowed.map(level => <option key={level} value={level}>{t(levels.get(level) ?? level)}</option>)}
  </ThemedSelect>
}

export function TargetStatus({ target, model, localOnly, showTier }: {
  target: AuxiliaryTarget; model?: AuxiliaryModel; localOnly: boolean; showTier?: boolean
}) {
  const t = useAuxiliaryText()
  const issue = problem(model, target, localOnly)
  const effective = model && effectiveAuxiliaryTier(target, model)
  const [result, setResult] = useState<{ ok: boolean; reason?: string }>()
  const [busy, setBusy] = useState(false)
  const test = async () => {
    if (busy || issue) return
    setBusy(true)
    try {
      setResult(await window.workbench.testAuxiliaryRoute(target, localOnly))
    } catch {
      setResult({ ok: false })
    } finally {
      setBusy(false)
    }
  }
  const note = t('将向所选模型发送一条合成请求，可能消耗额度。')
  return <div className="aux-status">
    {showTier && effective && <span>{t('推理强度')} · {t(levels.get(effective) ?? effective)}</span>}
    <span role="status" className={issue || result?.ok === false ? 'aux-error' : undefined}>
      {issue ? t(issue) : busy ? t('测试中…') : result ? result.ok ? t('推理成功') : t('推理失败') + (result.reason ? ' · ' + t(auxiliaryIssueLabel(result.reason)) : '') : t('配置检查通过')}
    </span>
    <a href={'#' + channelUrl(model)}>{t('管理渠道')}</a>
    {!issue && <button type="button" disabled={busy} onClick={() => void test()} data-hbs-tooltip={note} aria-description={note}>{t('测试推理')}</button>}
  </div>
}

export function ModelOptions({ models, localOnly }: { models: AuxiliaryModel[]; localOnly?: boolean }) {
  const t = useAuxiliaryText()
  return models.filter(model => !model.hidden).map(model => <option key={targetId(model)} value={targetId(model)} disabled={localOnly && !model.local}>
    {modelLabel(model)}{model.local && ' · ' + t('本机')}{model.unavailable && ' · ' + t(problem(model, model, false))}
  </option>)
}


export function AuxiliaryModelRow({ label, name = label, source, locate, applied, summary, warning, localOnly,
  children, value, onChange, reset, resetLabel, details, disabled, rowId, task }: {
  label: string; name?: string; source?: string; locate?: () => void; applied?: string; summary?: string
  warning?: string; localOnly?: boolean; children: ReactNode; value: string; onChange(value: string): void
  reset?: () => void; resetLabel?: string; details?: ReactNode; disabled?: boolean; rowId?: string; task?: string
}) {
  const t = useAuxiliaryText()
  const select = useRef<HTMLSelectElement>(null)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const close = () => { setAnchor(null); anchor?.focus({ preventScroll: true }) }
  const edit = name + ' · ' + t('编辑')
  const tip = source && t('查看{{source}}', { source })
  const hint = [summary, localOnly && t('仅本机处理')].filter(Boolean).join(' · ')
  return <div className="aux-row" data-task={task} data-aux-id={rowId}>
    <div className="aux-choice">
      <span className="aux-label">
        <strong>{label}</strong>
        {warning && <button type="button" className="aux-icon aux-warning" aria-label={warning} data-hbs-tooltip={warning}>
          <CircleAlert size={14} />
        </button>}
        {localOnly && <LockKeyhole size={13} aria-label={t('仅本机处理')} data-hbs-tooltip={t('仅本机处理')} />}
      </span>
      {source && locate ? <button type="button" className="aux-source" onClick={locate} aria-label={tip} data-hbs-tooltip={tip}>
        <Link2 size={13} /><span>{source}</span>
      </button> : <span className="aux-source" data-hbs-tooltip={source}>{source}</span>}
      <div className="aux-selection" data-resolved={!!applied} data-hbs-tooltip={hint || undefined}>
        <ThemedSelect ref={select} aria-label={name} aria-description={hint || undefined} value={value}
          disabled={disabled} onChange={event => onChange(event.currentTarget.value)}>
          {children}
        </ThemedSelect>
        {applied && <span className="aux-applied" aria-hidden="true">{applied}</span>}
      </div>
      <div className="aux-actions">
        {reset && <IconButton label={name + ' · ' + (resetLabel ?? t('取消指定'))} icon={<RotateCcw size={14} />}
          onClick={() => { reset(); select.current?.focus({ preventScroll: true }) }} />}
        {details && <button type="button" className="aux-icon" aria-label={edit} data-hbs-tooltip={edit}
          aria-haspopup="dialog" aria-expanded={!!anchor} onClick={event => setAnchor(anchor ? null : event.currentTarget)}>
          <SlidersHorizontal size={15} />
        </button>}
      </div>
    </div>
    {details && anchor && <AnchoredPopup anchor={anchor} align="end" style={{ width: 362 }} role="dialog"
      className="aux-popup" aria-label={edit} onEscape={close} onDismiss={() => setAnchor(null)} initialFocus="button">
      <div className="aux-flex"><strong>{label}</strong>
        <IconButton label={t('关闭')} icon={<X size={14} />} onClick={close} />
      </div>
      <div className="aux-details">{details}</div>
    </AnchoredPopup>}
  </div>
}

// Source buttons jump to controls in this editor only (a plugin dialog can sit over a second editor).
export function locateAuxiliaryRow(root: HTMLElement | null, id: string) {
  const row = Array.from(root?.querySelectorAll<HTMLElement>('[data-aux-id]') ?? [])
    .find(item => item.dataset.auxId === id)
  if (!row) return
  row.scrollIntoView?.({ block: 'nearest' })
  row.querySelector<HTMLElement>('select:enabled,button:enabled')?.focus({ preventScroll: true })
}
