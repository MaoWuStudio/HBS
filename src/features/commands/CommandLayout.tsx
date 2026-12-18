// SPDX-License-Identifier: MPL-2.0
import { useState, useRef, useSyncExternalStore } from 'react'
import { ArrowDown, ArrowUp, GripVertical, RotateCcw, X } from 'lucide-react'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { SearchField } from '@/components/ui/SearchField'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { mergeActivityBarOrderUpdate } from '@/frontends/default/workbench/activityBarOrderPreferences'
import {
  layoutPlaces,
  layoutScopes,
  parseCommandLayout,
  projectLayout,
  shortcutPattern,
  type CommandLayout,
  type LayoutLayer,
} from '@shared/commands/commandLayout'
import type { CommandDefinition, CommandPlace } from '@shared/commands/commandDirectory'
import { useWorkbenchCommands, KEY_DEFAULTS, type WorkbenchCommandId } from './workbenchCommands'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './commandLayout.css'

let snapshot: CommandLayout = []
let owner: unknown
const listeners = new Set<() => void>()
function publish(next: CommandLayout) {
  if (JSON.stringify(snapshot) === JSON.stringify(next)) return
  snapshot = next
  for (const notify of listeners) notify()
}
function subscribe(notify: () => void) {
  listeners.add(notify)
  const api = window.workbench
  if (api?.commandLayout && api !== owner) {
    owner = api
    const revision = snapshot
    void api
      .commandLayout()
      .then((layers) => {
        if (owner === api && revision === snapshot) publish(layers)
      })
      .catch(() => {
        owner = null
      })
    api.onSettingsChanged?.((event) => {
      if (owner !== api || !event.keys.includes('commandLayout')) return
      try {
        publish([
          ...parseCommandLayout(event.values.commandLayout),
          ...snapshot.filter((layer) => layer.scope.startsWith('session:')),
        ])
      } catch {
        owner = null
      }
    })
  }
  return () => {
    listeners.delete(notify)
  }
}
export function useCommandLayout() {
  return useSyncExternalStore(subscribe, () => snapshot)
}
const saved = (value: CommandLayout) => value.filter((l) => !l.scope.startsWith('session:'))
export async function saveCommandLayout(before: CommandLayout, next: CommandLayout) {
  if (before !== snapshot) throw new Error('布局已更改，请重新打开。')
  const temporary = next.filter((l) => l.scope.startsWith('session:'))
  const after = saved(next)
  if (JSON.stringify(saved(before)) === JSON.stringify(after)) {
    publish(next)
    return
  }
  const updated = await window.workbench.commandLayout({ before: saved(before), after })
  publish([...updated, ...temporary])
}
export const addEntries = (adds: readonly { id: string; label: string }[]) =>
  adds.map(
    (item): CommandDefinition => ({
      id: 'composer.add.' + item.id,
      label: item.label,
      source: 'host',
      revision: '1',
      input: 'none',
      effects: ['ui'],
      defaultPlace: 'menu',
      triggers: ['shortcut', 'button'],
    }),
  )

export function CommandLayoutEditor({
  entries,
  surface,
  workspace,
  session,
  onClose,
  initialScope,
}: {
  entries: readonly CommandDefinition[]
  initialScope?: string
  surface: string
  workspace?: string | null
  session?: string | null
  onClose: () => void
}) {
  const layout = useCommandLayout(),
    [edited, set] = useState<{ initial: CommandLayout; value: CommandLayout }>()
  const layers = edited?.value ?? layout,
    initial = edited?.initial ?? layout
  const scopes = layoutScopes(surface, workspace, session)
  const [scope, select] = useState(
    initialScope ?? (workspace ? [...scopes].reverse().find((key) => key.includes('@'))! : surface),
  )
  const current = layers.find((l) => l.scope === scope) ?? { scope }
  const rows = projectLayout(entries, layers, scopes.slice(0, scopes.indexOf(scope) + 1))
  const [over,highlight]=useState<string>(),
    dialog = useRef<HTMLDialogElement>(null),
    commands = useWorkbenchCommands()
  const [query, search] = useState(''),
    [error, fail] = useState(''),
    [saving, busy] = useState(false)
  const t = usePrototypeText()
  useNativeDialog(dialog, { onDismiss: onClose, canDismiss: () => !saving })
  const replace = (layer: LayoutLayer) => {
    const rest = layers.filter((item) => item.scope !== scope)
    set({ initial, value: layer.items?.length || layer.order?.length ? [...rest, layer] : rest })
    fail('')
  }
  const change = (id: string, patch?: { place?: CommandPlace; shortcut?: string }) => {
    const items = current.items?.filter((item) => item.id !== id) ?? []
    if (patch) {
      const prev = current.items?.find((item) => item.id === id)
      const owner = rows.find((row) => row.id === id)?.installation
      items.push({ ...prev, id, ...patch, ...(patch.shortcut !== undefined && owner ? { installation: owner } : {}) })
    }
    const order = patch ? current.order : current.order?.filter((item) => item !== id)
    replace({ scope, ...(items.length ? { items } : {}), ...(order?.length ? { order } : {}) })
  }
  const move = (id: string, to: number) => {
    const order = rows.map((row) => row.id)
    if (!order.includes(id) || to < 0 || to >= order.length) return
    order.splice(order.indexOf(id), 1)
    order.splice(to, 0, id)
    replace({ ...current, order: mergeActivityBarOrderUpdate(current.order ?? [], order) })
  }
  const name = (key: string) =>
    key === 'global'
      ? t('全局')
      : key.startsWith('session:')
        ? t('本次会话')
        : (key.startsWith('plugin:')
            ? t('插件')
            : key.startsWith('secretary')
              ? t('秘书')
              : key.startsWith('side')
                ? t('侧边聊天')
                : t('主聊天')) + (key.includes('@') ? ' · ' + t('当前项目') : '')
  const places = { bar: t('固定'), menu: t('加号'), more: t('更多'), hidden: t('隐藏') }
  const options = rows.filter((item) => (item.label + ' ' + item.id).toLowerCase().includes(query.toLowerCase()))
  return (
    <dialog ref={dialog} className="hbs-layout-editor" aria-label={t('输入器布局')}>
      <header>
        <strong>{t('输入器布局')}</strong>
        <button type="button" onClick={onClose} aria-label={t('关闭')}>
          <X size={16} />
        </button>
      </header>
      <section>
        <ThemedSelect aria-label={t('布局范围')} value={scope} onChange={(e) => select(e.target.value)}>
          {scopes.map((key) => (
            <option key={key} value={key}>
              {name(key)}
            </option>
          ))}
        </ThemedSelect>
        <SearchField value={query} onValueChange={search} aria-label={t('搜索操作')} placeholder={t('搜索操作')} />
      </section>
      <div className="command-layout-list">
        {options.map((row) => {
          const n = rows.indexOf(row)
          return (
            <div
              className="command-layout-row"
              key={row.id}
              data-command-key={row.id}
              data-move-over={over===row.id||undefined}
            >
              <span className="command-grip" aria-hidden
                onPointerDown={event=>{
                  if(event.button!==0)return
                  event.preventDefault()
                  event.currentTarget.setPointerCapture(event.pointerId)
                }}
                onPointerMove={event=>{
                  if(!event.currentTarget.hasPointerCapture(event.pointerId))return
                  const list=event.currentTarget.closest('.command-layout-list')
                  if(!list)return
                  const bounds=list.getBoundingClientRect()
                  const y=event.clientY
                  if(y<bounds.top+20 || y>bounds.bottom-20)list.scrollBy(0,y<bounds.top+20?-22:22)
                  const to=document.elementFromPoint(event.clientX,y)?.closest<HTMLElement>('[data-command-key]')
                  highlight(to&&list.contains(to)?to.dataset.commandKey:undefined)
                }}
                onLostPointerCapture={()=>highlight(undefined)}
                onPointerUp={event=>{
                  if(!event.currentTarget.hasPointerCapture(event.pointerId))return
                  const to=document.elementFromPoint(event.clientX,event.clientY)?.closest<HTMLElement>('[data-command-key]')
                  if(to && dialog.current?.contains(to))move(row.id,rows.findIndex(item=>item.id===to.dataset.commandKey))
                  highlight(undefined)
                }}><GripVertical size={14}/></span>
              <div data-hbs-tooltip={row.id}>
                <span>{row.label}</span>
                <small>
                  {row.origin === 'default' ? t('默认') : name(row.origin)} ·{' '}
                  {
                    { host: t('内置'), plugin: t('插件'), personal: t('个人命令'), skill: t('技能'), mcp: 'MCP' }[
                      row.source
                    ]
                  }
                </small>
              </div>
              <ThemedSelect
                value={row.place}
                aria-label={row.label + ' · ' + t('位置')}
                onChange={(e) => change(row.id, { place: e.target.value as CommandPlace })}
              >
                {layoutPlaces
                  .filter((key) => key === 'hidden' || !row.places || row.places.includes(key))
                  .map((key) => (
                    <option key={key} value={key}>
                      {places[key]}
                    </option>
                  ))}
              </ThemedSelect>
              {row.triggers.includes('shortcut') && row.id !== 'composer.predict' ? (
                <input
                  readOnly
                  value={row.shortcut}
                  placeholder={t('快捷键')}
                  aria-label={row.label + ' · ' + t('快捷键')}
                  onKeyDown={(event) => {
                    if (event.key === 'Tab' || event.key === 'Escape' || event.nativeEvent.isComposing) return
                    event.preventDefault()
                    event.stopPropagation()
                    if (event.key === 'Backspace' || event.key === 'Delete') {
                      change(row.id, { shortcut: '' })
                      return
                    }
                    if (['Control', 'Shift', 'Meta', 'Alt'].includes(event.key)) return
                    const key = [
                      event.ctrlKey || event.metaKey ? 'Ctrl' : '',
                      event.altKey ? 'Alt' : '',
                      event.shiftKey ? 'Shift' : '',
                      event.key === '+' ? 'Plus' : event.key.toUpperCase(),
                    ]
                      .filter(Boolean)
                      .join('+')
                    if (!shortcutPattern.test(key) || !/^(Ctrl\+|Alt\+|F\d)/.test(key)) {
                      fail(t('请使用 Ctrl、Alt 组合键或功能键'))
                      return
                    }
                    if (
                      (Object.keys(KEY_DEFAULTS) as WorkbenchCommandId[]).some(
                        (id) => commands.binding(id).toLowerCase() === key.toLowerCase(),
                      ) ||
                      rows.some((item) => item.id !== row.id && item.shortcut === key)
                    ) {
                      fail(t('快捷键已被占用'))
                      return
                    }
                    change(row.id, { shortcut: key })
                  }}
                />
              ) : (
                <small>{row.id === 'composer.predict' ? commands.binding('composer.predict') : '—'}</small>
              )}
              <button
                type="button"
                disabled={!n}
                aria-label={t('上移') + ' ' + row.label}
                onClick={() => move(row.id, n - 1)}
              >
                <ArrowUp size={14} />
              </button>
              <button
                type="button"
                disabled={n === rows.length - 1}
                aria-label={t('下移') + ' ' + row.label}
                onClick={() => move(row.id, n + 1)}
              >
                <ArrowDown size={14} />
              </button>
              <button type="button" aria-label={t('恢复默认') + ' ' + row.label} onClick={() => change(row.id)}>
                <RotateCcw size={13} />
              </button>
            </div>
          )
        })}
        {!options.length && <p>{t('没有匹配的操作')}</p>}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" onClick={() => replace({ scope })}>
          {t('恢复本层默认')}
        </button>
        <button type="button" disabled={saving} onClick={onClose}>
          {t('取消')}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            busy(true)
            void saveCommandLayout(initial, layers)
              .then(onClose)
              .catch((err) => {
                fail(String(err))
                busy(false)
              })
          }}
        >
          {t('保存')}
        </button>
      </footer>
    </dialog>
  )
}
