// SPDX-License-Identifier: MPL-2.0
import { useId, useRef, useState } from 'react'
import { Info } from 'lucide-react'
import { AnchoredPopup } from './AnchoredPopup'
import './FieldInfo.css'

/** A field's supplementary explanation must not reflow its containing menu. */
export function FieldInfo({ label, hint }: { label: string; hint: string }) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [mode, setMode] = useState<'hover' | 'focus' | 'pinned' | null>(null)
  const dismiss = () => setMode(null)
  return <>
    <button type="button" ref={trigger} className="hbs-field-info" aria-label={label}
      aria-expanded={!!mode} aria-describedby={mode ? id : undefined}
      onPointerEnter={event => { if (event.pointerType !== 'touch') setMode(current => current ?? 'hover') }}
      onPointerLeave={() => setMode(current => current === 'hover' ? null : current)}
      onFocus={() => setMode(current => current === 'pinned' ? current : 'focus')}
      onBlur={dismiss} onClick={() => setMode(current => current === 'pinned' ? null : 'pinned')}>
      <Info size={13} aria-hidden="true" />
    </button>
    {mode && trigger.current && <AnchoredPopup id={id} role="tooltip" className="hbs-field-info-popup"
      anchor={trigger.current} side="top" onDismiss={dismiss}><span>{hint}</span></AnchoredPopup>}
  </>
}
