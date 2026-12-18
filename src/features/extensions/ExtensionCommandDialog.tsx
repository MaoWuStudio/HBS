// SPDX-License-Identifier: MPL-2.0
import { useState, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { SearchField } from '@/components/ui/SearchField'
import type { CommandDefinition } from '@shared/commands/commandDirectory'
import type { HbsCommandChoice } from '@hongbaoshu/frontend-api/plugin'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { CommandLayoutEditor } from '../commands/CommandLayout'
import { usePrototypeText } from '@/i18n/usePrototypeText'

export interface CommandDialogState {
  source: string
  menu: {
    items: HbsCommandChoice[]
    token: string
    selected?: string
    surface: string
    project: string | null
    entries: CommandDefinition[]
  }
  layout: boolean
  args: string
  finish: (result?: { candidate: string; args: string }) => void
}
export function ExtensionCommandDialog(props: CommandDialogState) {
  const { menu, finish } = props
  useNativeSurfaceOverlay(true)
  return createPortal(
    props.layout ? (
      <CommandLayoutEditor
        entries={menu.entries}
        surface={menu.surface}
        workspace={menu.project}
        onClose={() => finish()}
      />
    ) : (
      <CommandList {...props} />
    ),
    document.body,
  )
}
function CommandList({ menu, finish, source, args }: CommandDialogState) {
  const dialog = useRef<HTMLDialogElement>(null),
    input = useRef<HTMLInputElement>(null),
    t = usePrototypeText()
  const [query, filter] = useState(''),
    [body, edit] = useState(args)
  useNativeDialog(dialog, { onDismiss: () => finish(), initialFocus: input })
  const items = menu.items.filter(
    (item) =>
      (!menu.selected || item.candidate === menu.selected) && item.label.toLowerCase().includes(query.toLowerCase()),
  )
  return (
    <dialog ref={dialog} data-hbs-command-picker="" className="hbs-layout-editor" aria-label={t('选择命令')}>
      <header>
        <strong>{t('选择命令')}</strong>
        <small>{source}</small>
      </header>
      <section>
        {!menu.selected && (
          <SearchField
            ref={input}
            placeholder={t('搜索操作')}
            aria-label={t('搜索操作')}
            value={query}
            onValueChange={filter}
          />
        )}
        <input
          ref={menu.selected ? input : undefined}
          placeholder={t('参数')}
          value={body}
          aria-label={t('参数')}
          onChange={(e) => edit(e.target.value)}
        />
      </section>
      <div className="command-layout-list">
        {items.map((item) => (
          <button
            key={item.candidate}
            className="command-picker-choice"
            type="button"
            onClick={() => finish({ candidate: item.candidate, args: body })}
          >
            <span>{item.label}</span>
            <small>
              {item.source === 'host'
                ? t('当前对话 · 可能产生费用')
                : item.source === 'plugin'
                  ? t('当前插件 · 填入草稿')
                  : t('个人模板 · 填入草稿')}
            </small>
          </button>
        ))}
        {!items.length && <p>{t('没有可用命令')}</p>}
      </div>
      <footer>
        <small>{t('结果仅返回当前页面')}</small>
        <button type="button" onClick={() => finish()}>
          {t('取消')}
        </button>
      </footer>
    </dialog>
  )
}
