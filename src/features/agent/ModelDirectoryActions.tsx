// SPDX-License-Identifier: MPL-2.0
import { useId, useState } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { useAgentToolsText } from './useAgentToolsText'

export function ModelDirectoryActions({ updated, loading, blocked, refresh, enabled, models, explicit, add }: {
  updated: string
  loading: boolean
  blocked: boolean
  refresh: () => void
  enabled: readonly string[]
  models: readonly { id: string }[]
  explicit: boolean
  add: (id: string) => void
}) {
  const text = useAgentToolsText()
  const field = useId()
  const [anchor, setAnchor] = useState<HTMLButtonElement>()
  const [value, setValue] = useState('')
  const [added, setAdded] = useState('')
  const id = value.trim()
  const known = models.some(item => item.id === id)
  const duplicate = enabled.includes(id)
  const close = () => {
    setAnchor(undefined)
    anchor?.focus({ preventScroll: true })
  }
  const submit = () => {
    if (!id || duplicate) return
    add(id)
    setAdded(id)
    setValue('')
    close()
  }
  const stamp = text('上次更新') + ' · ' + updated
  return <div className="hbs-channel__catalog-actions">
    <span className="hbs-channel__caption" role="status" data-hbs-tooltip={added && enabled.includes(added) ? added : undefined}>
      {loading ? text('正在刷新…') : added && enabled.includes(added) ? text('已加入名单 · {{id}}', { id: added }) : stamp}
    </span>
    <button type="button" className="hbs-channel__icon" aria-label={text('刷新模型')} aria-busy={loading}
      data-hbs-tooltip={text('刷新模型目录')} disabled={loading || blocked} onClick={() => { setAdded(''); refresh() }}>
      <RefreshCw size={15} />
    </button>
    <button type="button" className="hbs-channel__icon" aria-expanded={!!anchor} aria-haspopup="dialog"
      aria-label={text('添加自定义模型')} data-hbs-tooltip={text('添加自定义模型')}
      onClick={event => setAnchor(anchor ? undefined : event.currentTarget)}><Plus size={17} /></button>
    {anchor && <AnchoredPopup role="dialog" className="hbs-channel__custom-model" aria-label={text('添加自定义模型')}
      anchor={anchor} align="end" style={{ width: 320 }} initialFocus="input" onDismiss={() => setAnchor(undefined)}
      onEscape={() => { setValue(''); close() }}>
      <label htmlFor={field}>{text('自定义模型 ID')}</label>
      <div className="hbs-channel__actions">
        <input id={field} aria-label={text('自定义模型 ID')} value={value} spellCheck={false} autoComplete="off"
          onChange={event => setValue(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            submit()
          }} />
        <button type="button" className="hbs-channel__button hbs-channel__button--primary" disabled={!id || duplicate}
          onClick={submit}>{text(known && !duplicate ? '启用模型' : '添加模型')}</button>
      </div>
      {(duplicate || !explicit) && <span role="status" className="hbs-channel__caption">{text(duplicate
        ? '已在当前名单中' : '添加后改用手动名单，自动纳入规则将暂停。')}</span>}
    </AnchoredPopup>}
  </div>
}
