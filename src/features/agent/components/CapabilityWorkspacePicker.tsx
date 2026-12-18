// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { Check, ChevronDown, Folder } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { SearchField } from '@/components/ui/SearchField'
import { useAgentToolsText } from '../useAgentToolsText'

type Props = {
  collections: { id: string; name: string }[]
  value: string[] | null | undefined
  disabled?: boolean
  onChange: (value: string[] | null | undefined) => void
  directoryOnly?: boolean
}

export function CapabilityWorkspacePicker({ collections, value, disabled, onChange, directoryOnly }: Props) {
  const text = useAgentToolsText()
  const [anchor, setAnchor] = useState<HTMLButtonElement>()
  const [search, setSearch] = useState('')
  const [initial, setInitial] = useState(value)
  const all = value === null
  const missing = value?.filter(id => !collections.some(item => item.id === id)) ?? []
  const names = value?.map(id => collections.find(entry => entry.id === id)?.name ?? text('工作区不可用'))
  const allLabel = text(directoryOnly ? '文件所在的工作区' : '全部工作区')
  const label = all ? allLabel : !names ? text('各项设置不同') : !names.length ? text('选择工作区')
    : missing.length === names.length ? text('未关联工作区')
      : names.length === 1 ? text('仅{{name}}', { name: names[0] }) : names.length === 2 ? names.join('、')
        : text('已选 {{count}} 个工作区', { count: names.length })
  const items = collections.concat(missing.map(id => ({ id, name: text('工作区不可用') })))
  const shown = items.filter(item => item.name.toLowerCase().includes(search.trim().toLowerCase()))
  const close = () => { setAnchor(undefined); anchor?.focus({ preventScroll: true }) }
  return <div className="hbs-scope">
    <span>{text('生效工作区')}</span>
    <button type="button" className="hbs-scope-trigger" aria-haspopup="dialog" aria-expanded={!!anchor}
      aria-label={text('生效工作区') + ' · ' + label} disabled={disabled}
      onClick={event => { setInitial(value); setSearch(''); setAnchor(anchor ? undefined : event.currentTarget) }}>
      <Folder size={14} /><span>{label}</span><ChevronDown size={14} />
    </button>
    {anchor && <AnchoredPopup anchor={anchor} role="dialog" aria-label={text('生效工作区')}
      className="hbs-scope-popup" style={{ width: 284, maxHeight: 360 }} initialFocus={items.length > 6 ? 'input' : 'button:first-child'}
      onDismiss={() => setAnchor(undefined)} onEscape={() => { onChange(initial); close() }}>
      {items.length > 6 && <SearchField value={search} onValueChange={setSearch} aria-label={text('搜索工作区')} placeholder={text('搜索工作区')} />}
      <button type="button" aria-pressed={all} onClick={() => { onChange(null); close() }}>
        {allLabel}{!directoryOnly && <small>{text('含新建')}</small>}{all && <Check size={14} />}
      </button>
      <div className="hbs-scope-caption">{text('指定工作区')}</div>
      {shown.map(({ id, name }) => {
        const checked = !!value?.includes(id)
        return <button type="button" key={id} aria-pressed={checked}
          onClick={() => onChange(checked ? value!.filter(valueId => valueId !== id) : [...value ?? [], id])}>
          <Folder size={14} /><span>{name}</span>
          {(missing.includes(id) || items.some(item => item.id !== id && item.name === name)) && <small>{id}</small>}
          {checked && <Check size={14} />}
        </button>
      })}
      {!shown.length && <span role="status">{text('没有匹配结果')}</span>}
    </AnchoredPopup>}
  </div>
}
