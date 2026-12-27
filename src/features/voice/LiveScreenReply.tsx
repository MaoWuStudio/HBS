// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { LiveIslandSnapshot } from '@shared/live/liveIslandState'
import './LiveScreenReply.css'

/** The main window and the click-through desktop surface share the same
 * transient answer, including interruption and next-utterance clearing. */
export function LiveScreenReply({ callId }: { readonly callId?: string }) {
  const [text, setText] = useState('')
  const lines = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let pending = true
    const accept = ({ hostVisible, call }: LiveIslandSnapshot) => {
      const visible = callId ? !hostVisible && call?.callId === callId : hostVisible
      setText(visible && call?.status !== 'error' ? call?.screenReply ?? '' : '')
    }
    const off = window.workbench?.onLiveIslandStateChanged?.(state => {
      pending = false
      accept(state)
    })
    void window.workbench?.getLiveIslandState?.().then(state => {
      if (pending) accept(state)
    }).catch(() => {})
    return () => { pending = false; off?.() }
  }, [callId])
  useLayoutEffect(() => {
    if (lines.current) lines.current.scrollTop = lines.current.scrollHeight
  }, [text])
  if (!text) return null
  return (
    <div className="hbs-screen-reply" role="status" data-in-app={!!callId} ref={lines}>
      <span dir="auto">{text}</span>
    </div>
  )
}
