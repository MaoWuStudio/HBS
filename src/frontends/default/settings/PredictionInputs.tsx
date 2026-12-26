// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { Pencil, RotateCcw } from 'lucide-react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { EffectivePredictionSettings, PredictionPolicy } from '@shared/agents/predictionPolicy'
import './PredictionPolicyPanel.css'

type Props = {
  effective: EffectivePredictionSettings
  policy: PredictionPolicy
  change(patch: PredictionPolicy): void | Promise<boolean>
  scoped: boolean
}

export function PredictionInputs({ effective, policy, change, scoped }: Props) {
  const uiText = usePrototypeText()
  const [editing, edit] = useState<{ key: 'guidance' | 'referenceText'; text: string }>()
  const restore = (name: string, patch: PredictionPolicy) => {
    const title = name + ' · ' + (scoped ? uiText('恢复上级设置') : uiText('恢复默认'))
    return Object.keys(patch).some(k => Object.hasOwn(policy, k)) &&
      <button type="button" aria-label={title} data-hbs-tooltip={title} onClick={() => void change(patch)}><RotateCcw size={14} /></button>
  }
  const content = (label: string, field: 'guidance' | 'referenceText', toggle: 'guidanceEnabled' | 'referenceEnabled') => {
    const active = editing?.key === field
    const commit = async () => {
      if (!editing) return
      const value = editing.text.trim()
      if (await change({ [field]: value, ...(!value || !effective[field] ? { [toggle]: !!value } : {}) }) !== false) edit(undefined)
    }
    return <div>
      <div className="hbs-pred-line">
        <span>{label}</span>
        {restore(label, { [field]: undefined, [toggle]: undefined })}
        <button type="button" aria-label={uiText('编辑{{label}}', { label })} disabled={!!editing}
          onClick={() => edit({ key: field, text: effective[field] })}>
          {effective[field] ? uiText('编辑') : uiText('添加')} <Pencil size={13} />
        </button>
        <button type="button" role="switch" aria-label={label} aria-checked={effective[toggle] && !!effective[field]}
          disabled={active} onClick={() => {
            if (!effective[field]) edit({ key: field, text: '' })
            else void change({ [toggle]: !effective[toggle] })
          }}/>
      </div>
      {active && <>
        <textarea aria-label={label} value={editing.text} onChange={event => edit({ key: field, text: event.target.value })}/>
        <div className="hbs-pred-actions">
          <button type="button" onClick={() => edit({ key: field, text: '' })}>{uiText('清空')}</button>
          <button type="button" onClick={() => edit(undefined)}>{uiText('取消')}</button>
          <button type="button" className="primary" onClick={() => void commit()}>{uiText('完成')}</button>
        </div>
      </>}
    </div>
  }
  return <div className="hbs-pred-inputs">
    <div className="hbs-pred-line">
      <span>{uiText('输入范围')}</span>
      {restore(uiText('输入范围'), { contextMode: undefined })}
      <ThemedSelect aria-label={uiText('输入范围')} value={effective.contextMode === 'compact' ? 'compact' : 'session'}
        onChange={event => void change({ contextMode: event.target.value === 'compact' ? 'compact' : 'session' })}>
        <option value="session">{uiText('沿用会话上下文')}</option>
        <option value="compact">{uiText('仅摘要与近期对话')}</option>
      </ThemedSelect>
    </div>
    {content(uiText('自定义规则'), 'guidance', 'guidanceEnabled')}
    {content(uiText('附加资料'), 'referenceText', 'referenceEnabled')}
  </div>
}
