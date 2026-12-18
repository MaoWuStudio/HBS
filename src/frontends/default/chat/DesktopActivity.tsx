// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Monitor } from 'lucide-react'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { ActivityPreview, usePreviewVisible } from '@/features/chat/activity/ActivityPreview'
import { useComputerUseState } from '@/features/computer-use/computerUseState'
import { browserControllerMatchesCall } from '@/features/browser/browserToolPresentation'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { ActiveComputerUseStatusCapsule } from '../shell/ComputerUseStatusCapsule'
import './DesktopActivity.css'

/** A projection of the last verified observation. This UI never requests a new desktop capture. */
export function DesktopActivity({ calls, childSessions, sessionId }: {
  calls: readonly ToolCall[]; childSessions: readonly string[]; sessionId?: string
}) {
  const snapshot = useComputerUseState()
  const t = usePrototypeText()
  const [collapsed, setCollapsed] = useState(false)
  const [frame, setFrame] = useState<{ id: string; url: string }>()
  const root = useRef<HTMLDivElement>(null)
  const owner = snapshot?.sessionId && snapshot.turnId && snapshot.callId
    ? { sessionId: snapshot.sessionId, turnId: snapshot.turnId, callId: snapshot.callId } : undefined
  const matches = !!(owner && sessionId && (
    owner.sessionId === sessionId && calls.some(call => browserControllerMatchesCall(owner, call))
    || snapshot?.rootSessionId === sessionId && childSessions.includes(owner.sessionId)
  ))
  const id = matches && snapshot?.status !== 'idle' ? snapshot?.previewId : undefined
  const visible = usePreviewVisible(root, !!id && !collapsed)
  useEffect(() => {
    if (!id || !visible) { setFrame(undefined); return }
    let live = true
    void window.workbench?.computerUsePreview?.(id).then(url => {
      if (live && url) setFrame({ id, url })
    }).catch(() => { if (live) setFrame(undefined) })
    return () => { live = false }
  }, [id, visible])
  if (!matches || !snapshot || snapshot.status === 'idle') return null
  const title = snapshot.activeStepTitle || snapshot.targetWindowTitle || t('桌面操控')
  const src = frame?.id === id ? frame?.url : undefined
  return <div className="hbs-desktop-activity" ref={root}>
    <ActivityPreview label={title} phase={snapshot.lastError ? 'failed' : snapshot.status} compact={collapsed || !src}
      header={<header><Monitor size={16} /><strong title={title}>{title}</strong>
        {id && <button type="button" aria-expanded={!collapsed} aria-label={t(collapsed ? '展开' : '收起')}
          onClick={() => setCollapsed(!collapsed)}>{collapsed ? <ChevronDown size={15} /> : <ChevronUp size={15} />}</button>}
      </header>} toolbar={<div className="hbs-activity-island"><ActiveComputerUseStatusCapsule snapshot={snapshot} /></div>}>
      {src && <img src={src} alt={title} draggable={false} />}
    </ActivityPreview>
  </div>
}
