// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { ArrowUpRight, Ellipsis, Settings2 } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { CommandLayoutEditor, useCommandLayout, addEntries } from '@/features/commands/CommandLayout'
import {
  shortcutBlocked,
  useWorkbenchCommands,
  KEY_DEFAULTS,
  matchesShortcut,
  type WorkbenchCommandId,
} from '@/features/commands/workbenchCommands'
import { ExtensionActionButton, ExtensionWidgetItem } from '@/features/extensions/ExtensionActions'
import { actionKey, type CommandDefinition } from '@shared/commands/commandDirectory'
import { projectLayout, layoutScopes } from '@shared/commands/commandLayout'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { PrototypeComposerModel } from './prototypeComposerModel'
import { PrototypeComposerPredictionTriggerButton } from './PrototypeComposerPredictionOverlay'

export function useComposerActions(model: PrototypeComposerModel) {
  const { draft, commands, workspacePath, workspaceId, plus, prediction } = model
  const text = usePrototypeText(),
    hotkeys = useWorkbenchCommands()
  const [editing, edit] = useState(false),
    [more, show] = useState<HTMLElement | null>(null)
  const [width, resize] = useState(720)
  const layout = useCommandLayout()
  const context = {
    sessionId: draft.sessionId,
    workspacePath,
    workspaceId,
    draftScope: draft.draftScope,
    modelId: draft.models.selectedModelId ?? undefined,
  }
  const extensions = draft.commandExtensions.filter((ext) => ext.enabled)
  const widgets = extensions.flatMap((ext) =>
    (ext.contributes.widgets ?? [])
      .filter((w) => w.placement === 'composer-bar')
      .map((widget) => ({
        ext,
        widget,
        id: 'widget:' + encodeURIComponent(ext.packageId) + ':' + encodeURIComponent(widget.id),
      })),
  )
  const entries: CommandDefinition[] = [
    ...addEntries(plus.adds),
    ...widgets.map(
      ({ widget, id, ext }): CommandDefinition => ({
        id,
        label: widget.label,
        source: 'plugin',
        revision: ext.version,
        input: 'none',
        effects: ['owner'],
        triggers: widget.command ? ['button'] : [],
        defaultPlace: 'bar',
      }),
    ),
    ...commands.directory
      .query()
      .filter((it) => it.places?.length !== 1 || it.triggers.includes('shortcut'))
      .map((item) =>
        item.id === 'composer.predict' && !prediction.showButton
          ? { ...item, defaultPlace: 'hidden' as const }
          : item,
      ),
  ]
  const scopes = layoutScopes(draft.draftScope, workspaceId, draft.sessionId)
  const rows = projectLayout(entries, layout, scopes)
  const additions = new Map(plus.adds.map((item) => ['composer.add.' + item.id, item]))
  const key = JSON.stringify(scopes)
  const launch = () => {
    model.close()
    show(null)
    edit(true)
  }
  useLayoutEffect(() => {
    show(null)
    edit(false)
  }, [key, draft.visible])
  useLayoutEffect(() => {
    const root = draft.textareaRef.current?.closest<HTMLElement>('.hbs-composer')
    if (!root || !draft.visible) return
    const menu = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('.hbs-composer-footer')) return
      event.preventDefault()
      launch()
    }
    root.addEventListener('contextmenu', menu)
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(([entry]) => {
            if (entry.contentRect.width) resize(entry.contentRect.width)
          })
        : null
    observer?.observe(root)
    return () => {
      root.removeEventListener('contextmenu', menu)
      observer?.disconnect()
    }
  }, [key, draft.visible])
  const run = (id: string, trigger: 'button' | 'shortcut', anchor?: HTMLElement) => {
    show(null)
    model.close()
    const add = additions.get(id)
    if (add) {
      add.click()
      return
    }
    commands.dispatch(id, trigger, anchor)
  }
  useEffect(() => {
    const el = draft.textareaRef.current
    if (!draft.visible || !el || model.values.blocked || commands.slash.on || more || model.menu || plus.open) return
    const handle = (event: KeyboardEvent) => {
      if (event.repeat || shortcutBlocked(event) || document.activeElement !== el) return
      const matches = rows.filter(
        (row) => row.shortcut && row.triggers.includes('shortcut') && matchesShortcut(event, row.shortcut),
      )
      if (
        matches.length !== 1 ||
        (Object.keys(KEY_DEFAULTS) as WorkbenchCommandId[]).some((id) => matchesShortcut(event, hotkeys.binding(id)))
      )
        return
      event.preventDefault()
      run(matches[0].id, 'shortcut')
    }
    el.addEventListener('keydown', handle)
    return () => el.removeEventListener('keydown', handle)
  })
  const bar: ReactNode[] = [],
    menu: ReactNode[] = [],
    overflow: ReactNode[] = []
  let room = Math.max(0, width - (width < 440 ? 237 : 430))
  const available = rows.filter(
    (row) => row.place !== 'hidden' && (row.id !== 'composer.predict' || prediction.available),
  )
  const needed = (id: string) => (id.startsWith('widget:') ? 118 : 32)
  if (
    available.some((row) => row.place === 'more') ||
    available.filter((row) => row.place === 'bar').reduce((n, row) => n + needed(row.id), 0) > room
  )
    room -= 32
  for (const row of available) {
    const { id } = row
    const pinned = row.place === 'bar' && room >= needed(id)
    if (row.place === 'bar') room -= needed(id)
    const destination = pinned ? bar : row.place === 'menu' ? menu : overflow
    if (pinned && id === 'composer.predict') {
      destination.push(
        <PrototypeComposerPredictionTriggerButton
          key={id}
          controller={{ ...prediction, showButton: true, trigger: () => run(id, 'button') }}
          disabled={Boolean(model.values.blocked || draft.generating)}
          draftScope={draft.draftScope}
          coachmarkSuppressed={Boolean(model.menu || model.previewTarget || model.imageEditor.session)}
        />,
      )
      continue
    }
    const widget = widgets.find((item) => item.id === id)
    if (widget) {
      destination.push(
        <ExtensionWidgetItem key={id} extension={widget.ext} widget={widget.widget} context={context} />,
      )
      continue
    }
    const found = extensions.flatMap((ext) =>
      (ext.contributes.actions ?? [])
        .filter((a) => actionKey(ext.packageId, a.id) === id)
        .map((action) => ({ ext, action })),
    )
    if (found.length === 1) {
      const { ext, action } = found[0]
      destination.push(
        <ExtensionActionButton
          key={id}
          extension={ext}
          action={{ ...action, placement: pinned ? 'composer-bar' : 'composer-menu' }}
          context={context}
          onAction={() => {
            show(null)
            model.close()
          }}
          dispatch={action.command.type==='open-app' ? undefined : anchor=>run(id,'button',anchor)}
        />,
      )
      continue
    }
    const item = additions.get(id)
    const cmd = draft.commandCatalog.find((cmd) => 'composer.' + cmd.id === id)
    destination.push(
      <button
        key={id}
        type="button"
        data-command={id}
        className="hbs-action-item"
        role={pinned ? undefined : 'menuitem'}
        aria-label={row.label}
        data-hbs-tooltip={row.label}
        data-hbs-tooltip-shortcut={row.shortcut || undefined}
        disabled={
          Boolean(model.values.blocked) ||
          (id === 'composer.predict' && (!prediction.hasMessages || draft.generating))
        }
        onClick={() => run(id, 'button')}
      >
        {item || cmd ? (
          <svg width={15} height={15} viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="1.6">
            <path d={item?.p1 ?? cmd?.d} />
            <path d={item?.p2 ?? cmd?.d2} />
          </svg>
        ) : pinned ? (
          <b>{Array.from(row.label)[0]}</b>
        ) : (
          <ArrowUpRight size={14} />
        )}
        {!pinned && <span>{row.label}</span>}
      </button>,
    )
  }
  const customize = (
    <button type="button" className="hbs-action-item" role="menuitem" onClick={launch}>
      <Settings2 size={14} />
      <span>{text('输入器布局')}</span>
    </button>
  )
  if (overflow.length)
    bar.push(
      <span className="hbs-command-more" key="more">
        <button
          type="button"
          className="hbs-action-item"
          aria-label={text('更多操作')}
          aria-expanded={!!more}
          onClick={(e) => show(more ? null : e.currentTarget)}
        >
          <Ellipsis size={16} />
        </button>
        {more && (
          <AnchoredPopup
            role="menu"
            className="hbs-command-menu"
            initialFocus="button"
            anchor={more}
            side="top"
            align="end"
            onDismiss={() => show(null)}
            onEscape={() => {
              show(null)
              more.focus()
            }}
          >
            {overflow}
            {customize}
          </AnchoredPopup>
        )}
      </span>,
    )
  return {
    bar,
    menu: (
      <>
        {menu}
        {customize}
      </>
    ),
    editor: editing && (
      <CommandLayoutEditor
        surface={draft.draftScope}
        workspace={workspaceId}
        session={draft.sessionId}
        entries={entries}
        onClose={() => edit(false)}
      />
    ),
  }
}
