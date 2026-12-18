// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, type ReactNode } from 'react'
import { ConfigurationTemplate } from '../templates/ConfigurationTemplate'
import { usePrototypeText } from '@/i18n/usePrototypeText'

/** Mount the dialog and its keyboard lifecycle together after its code loads. */
export function PrototypeAttachmentReadback({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const uiText = usePrototypeText()
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const dialog = root.current?.querySelector<HTMLElement>('[data-screen-label="编辑浮层"]')
    dialog?.setAttribute('aria-modal', 'true')
    dialog?.querySelector<HTMLButtonElement>('button')?.focus()
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return }
      if (event.key !== 'Tab') return
      const buttons = [...dialog?.querySelectorAll<HTMLElement>('button:not(:disabled),[tabindex="0"]') ?? []]
      if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons.at(-1)?.focus() }
      else if (!event.shiftKey && document.activeElement === buttons.at(-1)) { event.preventDefault(); buttons[0]?.focus() }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [onClose])
  useEffect(() => { root.current?.querySelector<HTMLElement>('[data-screen-label="编辑浮层"]')?.setAttribute('aria-label', title) }, [title])
  return <div ref={root}><ConfigurationTemplate values={{ v: { edShow: true, edCrumb: title, edTag: uiText('发送时原文'), edClose: onClose, edShowDoc: true } }} slots={{ EditorDocument: () => children }} /></div>
}
