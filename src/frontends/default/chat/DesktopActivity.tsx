// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { GroundcrawlIcon } from '@/features/computer-use/GroundcrawlIcon'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { ActivityPreview, usePreviewVisible } from '@/features/chat/activity/ActivityPreview'
import { useComputerUseState } from '@/features/computer-use/computerUseState'
import { browserControllerMatchesCall } from '@/features/browser/browserToolPresentation'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { ActiveComputerUseStatusCapsule } from '../shell/ComputerUseStatusCapsule'
import './DesktopActivity.css'

/** A projection of the last verified observation. This UI never requests a new desktop capture. */
export function DesktopActivity({ calls, childSessions, sessionId, activeRun = false, scriptRunning = false }: {
  calls: readonly ToolCall[]; childSessions: readonly string[]; sessionId?: string; activeRun?: boolean; scriptRunning?: boolean
}) {
  const snapshot = useComputerUseState()
  const t = usePrototypeText()
  const [collapsed, setCollapsed] = useState(false)
  const [frame, setFrame] = useState<{ id: string; url: string; scope: string }>()
  const [matchedTurn, setMatchedTurn] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const owner = snapshot?.sessionId && snapshot.turnId && snapshot.callId
    ? { sessionId: snapshot.sessionId, turnId: snapshot.turnId, callId: snapshot.callId } : undefined
  const turnKey = owner ? `${owner.sessionId}:${owner.turnId}` : null
  const directMatch = !!(owner && sessionId && owner.sessionId === sessionId
    && calls.some(call => browserControllerMatchesCall(owner, call)))
  useLayoutEffect(() => {
    if (!snapshot || snapshot.status === 'idle') {
      setMatchedTurn(null)
    } else if (directMatch && turnKey) {
      setMatchedTurn(prev => prev === turnKey ? prev : turnKey)
    }
  }, [directMatch, snapshot, turnKey])
  const bridgedMatch = !!(owner && sessionId && owner.sessionId === sessionId
    && (scriptRunning || (activeRun && turnKey && matchedTurn === turnKey)))
  const matches = !!(owner && sessionId && (
    directMatch || bridgedMatch
    || snapshot?.rootSessionId === sessionId && childSessions.includes(owner.sessionId)
  ))
  const scope = matches && snapshot && snapshot.status !== 'idle'
    ? `${snapshot.sessionId ?? ''}:${snapshot.targetWindowId ?? ''}`
    : undefined
  const id = matches && snapshot?.status !== 'idle' ? snapshot?.previewId : undefined
  const visible = usePreviewVisible(root, !!id && !collapsed)
  useEffect(() => {
    if (!id || !visible || !scope) { setFrame(undefined); return }
    let live = true
    void window.workbench?.computerUsePreview?.(id).then(url => {
      if (live && url) setFrame({ id, url, scope })
    }).catch(() => { if (live) setFrame(prev => prev?.id === id ? undefined : prev) })
    return () => { live = false }
  }, [id, scope, visible])
  if (!matches || !snapshot || snapshot.status === 'idle') return null
  const title = snapshot.activeStepTitle || snapshot.targetWindowTitle || t('桌面操控')
  const src = id && scope && frame?.scope === scope ? frame.url : undefined
  return <div className="hbs-desktop-activity" ref={root}>
    <ActivityPreview label={title} phase={snapshot.lastError ? 'failed' : snapshot.status} compact={collapsed || !src}
      header={<header><GroundcrawlIcon /><strong title={title}>{title}</strong>
        {id && <button type="button" aria-expanded={!collapsed} aria-label={t(collapsed ? '展开' : '收起')}
          onClick={() => setCollapsed(!collapsed)}>{collapsed ? <ChevronDown size={15} /> : <ChevronUp size={15} />}</button>}
      </header>} toolbar={<div className="hbs-activity-island"><ActiveComputerUseStatusCapsule snapshot={snapshot} /></div>}>
      {src && <img src={src} alt={title} draggable={false} />}
    </ActivityPreview>
  </div>
}
