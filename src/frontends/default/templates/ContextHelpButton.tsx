// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useRef, useState } from 'react'
import { CircleAlert } from 'lucide-react'

export function ContextHelpButton({ label, description }: { label: string; description: string }) {
  const id = useId()
  const root = useRef<HTMLSpanElement>(null)
  const hovered = useRef(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!open) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
    }
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('keydown', dismiss, true)
    document.addEventListener('pointerdown', outside, true)
    return () => {
      document.removeEventListener('keydown', dismiss, true)
      document.removeEventListener('pointerdown', outside, true)
    }
  }, [open])

  return <span ref={root} className="ctx-help"
    onPointerEnter={event => { if (event.pointerType !== 'touch') { hovered.current = true; setOpen(true) } }}
    onPointerLeave={() => {
      hovered.current = false
      if (!root.current?.contains(document.activeElement)) setOpen(false)
    }}>
    <button type="button" aria-label={label} aria-describedby={open ? id : undefined} aria-description={open ? undefined : description}
      onFocus={() => setOpen(true)} onBlur={() => { if (!hovered.current) setOpen(false) }} onClick={() => setOpen(true)}>
      <CircleAlert size={12} aria-hidden="true"/>
    </button>
    {open && <span id={id} role="tooltip" className="ctx-tooltip">{description}</span>}
  </span>
}
