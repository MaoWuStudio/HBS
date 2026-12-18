// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { chatTurnFileEffectLabel, type ChatTurnWriteEffects } from '@/features/chat/activity/chatTurnWriteEffects'
import { useFileIconMode } from '@/features/content/fileIconPreferences'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { EditConfirmationTemplate } from '../templates/EditConfirmationTemplate'
import { PrototypeFileIcon } from '../content/PrototypeFileIcon'

/** W18：被替换的这一轮自己写过文件或执行过命令时，进入编辑前先确认一次；「改动说明」默认勾上。 */
export function PrototypeEditConfirmation({ effects, onCancel, onConfirm }: { effects: ChatTurnWriteEffects; onCancel: () => void; onConfirm: (note: boolean) => void }) {
  const uiText = usePrototypeText()
  const mode = useFileIconMode()
  const root = useRef<HTMLDivElement>(null)
  const [note, setNote] = useState(true)
  useNativeSurfaceOverlay(true)
  useEffect(() => {
    const previous = document.activeElement
    root.current?.querySelector<HTMLButtonElement>('.prototype-edit-confirm')?.focus()
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus() }
  }, [])
  return createPortal(<div onKeyDown={(event) => {
    if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); onCancel(); return }
    if (event.key !== 'Tab') return
    const buttons = [...root.current?.querySelectorAll<HTMLButtonElement>('button') ?? []]
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    event.preventDefault()
    buttons[(index + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length]?.focus()
  }}><EditConfirmationTemplate rootRef={root}
    files={effects.files.slice(0, 5).map((file) => ({ path: file.path, op: chatTurnFileEffectLabel(file.effect, uiText) }))}
    moreFiles={Math.max(0, effects.files.length - 5)} commands={effects.commands} note={note}
    fileIcon={(path) => <PrototypeFileIcon kind="file" path={path} size={14} mode={mode} />}
    onToggleNote={() => setNote((value) => !value)} onCancel={onCancel} onConfirm={() => onConfirm(note)} /></div>, document.body)
}
