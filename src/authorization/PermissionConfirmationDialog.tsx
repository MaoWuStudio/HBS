// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'

import type {
  HbsPermissionConfirmationBullet,
  HbsPermissionConfirmationPrompt,
} from '@shared/permissions/permissionConfirmation'
import './PermissionConfirmationDialog.css'

/** 与 HbsPermissionConfirmationBullet.icon 一一对应；未知标识退回通用图标。 */
const BULLET_ICONS: Readonly<Record<HbsPermissionConfirmationBullet['icon'], string>> = Object.freeze({
  files: 'M4 4.5A1.5 1.5 0 0 1 5.5 3h3.2l1.6 2h4.2A1.5 1.5 0 0 1 16 6.5v7A1.5 1.5 0 0 1 14.5 15h-9A1.5 1.5 0 0 1 4 13.5z',
  terminal: 'M4.5 4.5h11v11h-11zM7 8l2 2-2 2M11 12h2.5',
  network: 'M10 3.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13M3.5 10h13M10 3.5c1.8 1.9 2.7 4.1 2.7 6.5S11.8 14.6 10 16.5c-1.8-1.9-2.7-4.1-2.7-6.5S8.2 5.4 10 3.5',
  scope: 'M10 3.5 4.5 6v4c0 3.2 2.3 5.6 5.5 6.5 3.2-.9 5.5-3.3 5.5-6.5V6z',
})

const FALLBACK_ICON = BULLET_ICONS.scope

function BulletIcon({ icon }: { icon: HbsPermissionConfirmationBullet['icon'] }) {
  return <svg className="pcd__bullet-icon" viewBox="0 0 20 20" aria-hidden="true">
    <path d={BULLET_ICONS[icon] ?? FALLBACK_ICON} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

export interface PermissionConfirmationDialogProps {
  prompt: Readonly<HbsPermissionConfirmationPrompt>
  /** 回答一次即结束；组件自己保证不会重复提交。 */
  onRespond: (decision: 'confirm' | 'cancel', rememberFullAccess: boolean) => void
}

export function PermissionConfirmationDialog({ prompt, onRespond }: PermissionConfirmationDialogProps) {
  const [remember, setRemember] = useState(false)
  const [answered, setAnswered] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  // 同一帧内的连点读不到还没提交的 state，用 ref 保证只回答一次。
  const answeredOnce = useRef(false)

  const respond = useCallback((decision: 'confirm' | 'cancel') => {
    if (answeredOnce.current) return
    answeredOnce.current = true
    setAnswered(true)
    onRespond(decision, decision === 'confirm' && remember)
  }, [onRespond, remember])

  // 危险动作不接受默认焦点：回车不应该直接放行。
  useEffect(() => cancelButton.current?.focus({ preventScroll: true }), [])

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        respond('cancel')
        return
      }
      if (event.key !== 'Tab') return
      const focusable = [...(root.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled)',
      ) ?? [])]
      const first = focusable[0]
      const last = focusable.at(-1)
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first?.focus()
      }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [respond])

  return <div className="pcd-shield">
    <div
      ref={root}
      className={`pcd pcd--${prompt.tone}`}
      role="dialog"
      aria-modal="true"
      aria-label={prompt.title}
    >
      <div className="pcd__head">
        <svg className="pcd__head-icon" viewBox="0 0 20 20" aria-hidden="true">
          <path
            d={prompt.tone === 'danger'
              ? 'M10 3.2 2.8 16.2h14.4zM10 8v3.4M10 13.6h.01'
              : 'M10 2.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15M10 6.6h.01M10 9.4v4'}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <h1 className="pcd__title">{prompt.title}</h1>
      </div>

      <p className="pcd__message">{prompt.message}</p>

      {prompt.bullets.length > 0 && <ul className="pcd__bullets">
        {prompt.bullets.map((bullet) => <li className="pcd__bullet" key={bullet.title}>
          <span className="pcd__bullet-badge"><BulletIcon icon={bullet.icon} /></span>
          <span className="pcd__bullet-text">
            <span className="pcd__bullet-title">{bullet.title}</span>
            <span className="pcd__bullet-desc">{bullet.description}</span>
          </span>
        </li>)}
      </ul>}

      <p className="pcd__detail">{prompt.detail}</p>

      {prompt.remember && <label className="pcd__remember">
        <input
          type="checkbox"
          checked={remember}
          disabled={answered}
          onChange={(event) => setRemember(event.currentTarget.checked)}
        />
        <span className="pcd__remember-text">
          <span className="pcd__remember-label">{prompt.remember.label}</span>
          <span className="pcd__remember-detail">{prompt.remember.detail}</span>
        </span>
      </label>}

      <div className="pcd__actions">
        <button
          ref={cancelButton}
          type="button"
          className="pcd__button"
          disabled={answered}
          onClick={() => respond('cancel')}
        >{prompt.cancelLabel}</button>
        <button
          type="button"
          className="pcd__button pcd__button--affirmative"
          disabled={answered}
          onClick={() => respond('confirm')}
        >{prompt.confirmLabel}</button>
      </div>
    </div>
  </div>
}
