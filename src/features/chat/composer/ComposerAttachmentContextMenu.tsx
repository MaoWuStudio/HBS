// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { ActionMenu } from '@/components/ui/ActionMenu'

export type ComposerContextMenuAction =
  | {
      readonly kind: 'item'
      readonly id: string
      readonly label: string
      readonly icon?: 'preview' | 'edit' | 'expand-text' | 'open-panel' | 'copy' | 'save' | 'move-prev' | 'move-next' | 'move-first' | 'move-last' | 'list' | 'delete'
      readonly danger?: boolean
      readonly disabled?: boolean
      readonly opensOverlay?: boolean
      readonly onSelect: (value: string) => void
      readonly input?: {
        readonly initial: string
        readonly placeholder: string
        readonly hint: string
        readonly valid: (value: string) => boolean
      }
    }
  | {
      readonly kind: 'separator'
      readonly id: string
    }

export interface ComposerContextMenuState {
  readonly x: number
  readonly y: number
  readonly title: string
  readonly openedByKeyboard?: boolean
  readonly restoreFocusTo?: HTMLElement | null
  readonly actions: readonly ComposerContextMenuAction[]
}

function MenuIcon({ icon }: { icon?: Extract<ComposerContextMenuAction, { kind: 'item' }>['icon'] }) {
  if (!icon) return null
  return (
    <svg
      aria-hidden="true"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flex: 'none' }}
    >
      {icon === 'preview' && (
        <>
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
      {icon === 'edit' && (
        <>
          <path d="M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z" />
          <path d="m15 5 4 4" />
        </>
      )}
      {icon === 'expand-text' && (
        <>
          <path d="M15 3h6v6" />
          <path d="M9 21H3v-6" />
          <path d="M21 3l-7 7" />
          <path d="M3 21l7-7" />
        </>
      )}
      {icon === 'open-panel' && (
        <>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <line x1="15" y1="3" x2="15" y2="21" />
        </>
      )}
      {icon === 'copy' && (
        <>
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </>
      )}
      {icon === 'save' && (
        <>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </>
      )}
      {icon === 'move-prev' && <path d="m15 18-6-6 6-6" />}
      {icon === 'move-next' && <path d="m9 18 6-6-6-6" />}
      {icon === 'move-first' && (
        <>
          <path d="m11 17-5-5 5-5" />
          <path d="m18 17-5-5 5-5" />
        </>
      )}
      {icon === 'move-last' && (
        <>
          <path d="m13 17 5-5-5-5" />
          <path d="m6 17 5-5-5-5" />
        </>
      )}
      {icon === 'list' && (
        <>
          <line x1="8" y1="6" x2="21" y2="6" />
          <line x1="8" y1="12" x2="21" y2="12" />
          <line x1="8" y1="18" x2="21" y2="18" />
          <line x1="3" y1="6" x2="3.01" y2="6" />
          <line x1="3" y1="12" x2="3.01" y2="12" />
          <line x1="3" y1="18" x2="3.01" y2="18" />
        </>
      )}
      {icon === 'delete' && (
        <>
          <path d="M3 6h18" />
          <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
        </>
      )}
    </svg>
  )
}

type InputAction = Extract<ComposerContextMenuAction, { kind: 'item' }>

function AttachmentActionEditor({ action, field, back, done }: {
  action: InputAction
  field: NonNullable<InputAction['input']>
  back: () => void
  done: () => void
}) {
  const uiText = usePrototypeText()
  const [value, setValue] = useState(field.initial)
  const valid = field.valid(value)
  return <form style={{ display: 'grid', gap: 8, padding: 6, fontSize: 12 }}
    onSubmit={event => {
      event.preventDefault()
      event.stopPropagation()
      if (!valid) return
      done()
      action.onSelect(value)
    }}>
    <label style={{ display: 'grid', gap: 6 }}>
      {action.label}
      <input value={value} placeholder={field.placeholder}
        aria-invalid={Boolean(value) && !valid}
        onChange={event => setValue(event.target.value)}
        style={{ minWidth: 0, padding: '6px 8px' }} />
    </label>
    <span style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>{field.hint}</span>
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
      <button type="button" className="hbs-composer-ctx-item" onClick={back}>{uiText('返回')}</button>
      <button type="submit" className="hbs-composer-ctx-item" disabled={!valid}>{uiText('应用')}</button>
    </div>
  </form>
}

export function ComposerAttachmentContextMenu({ menu, onClose }: {
  readonly menu: ComposerContextMenuState | null
  readonly onClose: () => void
}) {
  if (!menu) return null
  const trigger = menu.restoreFocusTo
  const anchor = trigger && (menu.openedByKeyboard || (!menu.x && !menu.y))
    ? trigger : { left: menu.x, top: menu.y, trigger }
  return <ActionMenu anchor={anchor} name={menu.title} screenLabel="输入器附件右键菜单"
    side="top" onDismiss={onClose} items={menu.actions.map(action => {
      if (action.kind === 'separator') return { sep: true, label: '' }
      const field = action.input
      return {
        label: action.label,
        icon: <MenuIcon icon={action.icon} />,
        danger: action.danger,
        disabled: action.disabled,
        opensOverlay: action.opensOverlay || action.id === 'preview' || action.id === 'annotate',
        panel: field ? controls => <AttachmentActionEditor action={action} field={field} {...controls} /> : undefined,
        click: () => action.onSelect(''),
      }
    })} />
}
