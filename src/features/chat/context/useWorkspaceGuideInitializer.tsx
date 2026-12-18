// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useWorkbenchStore } from '@/store'
import { commitWorkspaceGuide, prepareWorkspaceGuide, WORKSPACE_GUIDE_PATH, type PreparedWorkspaceGuide } from './workspaceGuide'

const WorkspaceGuidePreview = lazy(() => import('./WorkspaceGuidePreview').then((module) => ({ default: module.WorkspaceGuidePreview })))

/** The prototype editor drawer presents existing-file changes; a new guide needs no extra approval. */
export function useWorkspaceGuideInitializer({ sessionId, onOpenFile }: { sessionId: string | null; onOpenFile: (source: ChatAttachmentSource) => void }) {
  const [prepared, setPrepared] = useState<PreparedWorkspaceGuide | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const epoch = useRef(0)
  const pending = useRef<number | null>(null)
  const focus = useRef<HTMLElement | null>(null)
  useNativeSurfaceOverlay(Boolean(prepared))
  useEffect(() => { epoch.current += 1; pending.current = null; setBusy(false); setPrepared(null); setError(null) }, [sessionId])
  useEffect(() => () => { epoch.current += 1 }, [])
  const close = useCallback(() => { if (pending.current !== null) return; setPrepared(null); setError(null); focus.current?.focus() }, [])
  const notify = (message: string, type: 'success' | 'error' | 'info') => useWorkbenchStore.getState().addToast({ message, type })
  const openInit = useCallback(async () => {
    if (pending.current !== null) return
    setBusy(true); setError(null)
    const request = ++epoch.current
    pending.current = request
    focus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    try {
      const candidate = await prepareWorkspaceGuide(sessionId)
      if (request !== epoch.current) return
      if (!candidate.before) {
        await commitWorkspaceGuide(candidate)
        if (request === epoch.current) onOpenFile({ workspacePath: candidate.workspacePath, relativePath: WORKSPACE_GUIDE_PATH })
      } else if (candidate.before.content === candidate.content) {
        onOpenFile({ workspacePath: candidate.workspacePath, relativePath: WORKSPACE_GUIDE_PATH })
      } else { setPrepared(candidate) }
    } catch (cause) { if (request === epoch.current) notify(cause instanceof Error ? cause.message : '无法生成工作区指南。', 'error') }
    finally { if (pending.current === request) { pending.current = null; setBusy(false) } }
  }, [onOpenFile, sessionId])
  const apply = async () => {
    if (!prepared || pending.current !== null) return
    setBusy(true); setError(null)
    const request = epoch.current
    pending.current = request
    try {
      await commitWorkspaceGuide(prepared)
      if (request === epoch.current) { setPrepared(null); onOpenFile({ workspacePath: prepared.workspacePath, relativePath: WORKSPACE_GUIDE_PATH }) }
    } catch (cause) { if (request === epoch.current) setError(cause instanceof Error ? cause.message : '保存失败。') }
    finally { if (pending.current === request) { pending.current = null; setBusy(false) } }
  }
  return { openInit, busy, initializer: prepared ? <Suspense fallback={null}><WorkspaceGuidePreview prepared={prepared} busy={busy} error={error} onClose={close} onApply={apply} /></Suspense> : null }
}
