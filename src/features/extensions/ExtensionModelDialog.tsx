// SPDX-License-Identifier: MPL-2.0
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check } from 'lucide-react'
import type { ModelPickerMenu } from '@shared/extensions/modelPicker'
import { SearchField } from '@/components/ui/SearchField'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { orderModelSources, useModelSelectorPreferences } from '@/features/chat/models/modelSelectorPreferences'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './extensionModelDialog.css'

export interface ModelDialogResult {
  mode: ModelPickerMenu['modes'][number]
  candidate?: string
  thinkingTier?: string
  savePurpose?: boolean
}
export interface ModelDialogState {
  menu: ModelPickerMenu
  source: string
  finish: (result?: ModelDialogResult) => void
}

export function ExtensionModelDialog({ menu, source, finish }: ModelDialogState) {
  const text = usePrototypeText()
  const dialog = useRef<HTMLDialogElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState(menu.mode && menu.modes.includes(menu.mode) ? menu.mode : 'fixed')
  const [candidate, setCandidate] = useState(menu.selected)
  const [tier, setTier] = useState(menu.thinkingTier ?? '')
  const [purpose, setPurpose] = useState(false)
  const selected = menu.items.find(item => item.candidate === candidate && item.available)
  const filter = query.trim().toLocaleLowerCase()
  const preferences = useModelSelectorPreferences()
  const filtered = menu.items.filter(item => [item.label, item.channelName, item.channel]
    .some(name => name.toLocaleLowerCase().includes(filter)))
  const items = orderModelSources(filtered.map(item => ({ ...item, id: item.channel })), preferences.channelOrder)
  const close = () => finish()
  const manual = mode === 'fixed'
  const labels = {
    fixed: text('指定模型'), match: text('按当前需求匹配'), route: text('使用公共能力路由'),
    inherit: menu.secretaryParent === 'assistant' ? text('跟随秘书默认模型') : text('跟随应用默认对话模型'),
    fast: text('快速档位'), balanced: text('均衡档位'), deep: text('深入档位'),
  }
  useNativeSurfaceOverlay(true)
  useNativeDialog(dialog, { initialFocus: search, onDismiss: close })
  return createPortal(<dialog ref={dialog} data-hbs-model-picker="" className="hbs-plugin-picker" aria-label={text('选择模型')}>
    <header><strong>{text('选择模型')}</strong><span>{source} · {menu.title}</span></header>
    <label>{text('模型选择策略')}<ThemedSelect data-mode="" value={mode} onChange={event => {
      const next = menu.modes.find(value => value === event.currentTarget.value)
      if (next) setMode(next)
    }}>{menu.modes.map(value => <option value={value} key={value}>{labels[value]}</option>)}</ThemedSelect></label>
    {menu.localOnly && <small>{text('仅限本机')}</small>}
    {manual && <>
      <SearchField ref={search} value={query} onValueChange={setQuery} aria-label={text('搜索模型或渠道')} placeholder={text('搜索模型或渠道')}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            dialog.current?.querySelector<HTMLButtonElement>('button[data-candidate]:not(:disabled)')?.focus()
          }
        }} />
      <div className="hbs-plugin-picker__list" role="group" aria-label={text('可选模型')} onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        const current = buttons.findIndex(button => button === event.target)
        event.preventDefault()
        const index = current + (event.key === 'ArrowDown' ? 1 : -1)
        if (index < 0) search.current?.focus()
        else buttons[index]?.focus()
      }}>
        {items.map(item => <button key={item.candidate} type="button" data-candidate={item.candidate} disabled={!item.available}
          aria-pressed={candidate === item.candidate} onClick={() => { setCandidate(item.candidate); setTier('') }}>
          <span>{item.label}<small>{item.channelName}
            {item.contextWindow ? ' · ' + text('上下文') + ' ' + item.contextWindow.toLocaleString() : ''}
            {item.maxOutputTokens ? ' · ' + text('最大输出') + ' ' + item.maxOutputTokens.toLocaleString() : ''}</small></span>
          {candidate === item.candidate && <Check aria-hidden="true" size={16} />}
        </button>)}
        {!items.length && <p role="status">{filter ? text('没有匹配的模型') : text('还没有可选模型')}</p>}
      </div>
      {!!selected?.thinkingTiers?.length && <label>{text('推理强度')}<ThemedSelect value={tier} onChange={event => setTier(event.currentTarget.value)}>
        <option value="">{text('模型默认')}</option>
        {selected.thinkingTiers.map(value => <option key={value} value={value}>{value}</option>)}
      </ThemedSelect></label>}
      {menu.canSetPurpose && <button type="button" className="hbs-plugin-picker__switch" role="switch" aria-checked={purpose}
        onClick={() => setPurpose(!purpose)}><span />{text('同时设为此插件用途的默认模型')}</button>}
    </>}
    <footer>
      <button type="button" data-model-cancel="" onClick={close}>{text('取消')}</button>
      <button type="button" data-model-commit="" disabled={manual && !selected} onClick={() =>
        finish({ mode, ...(manual && { candidate, thinkingTier: tier || undefined, savePurpose: purpose }) })}>
        {manual && purpose ? text('保存并更新用途路由') : menu.persistent ? text('保存到当前对象') : menu.secretaryParent ? text('确定') : text('本次使用')}
      </button>
    </footer>
  </dialog>, document.body)
}
