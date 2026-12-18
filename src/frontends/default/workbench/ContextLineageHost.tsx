// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useRef, useState } from 'react'
import { useWorkbenchStore } from '@/store'

const ContextLineageModal = lazy(() => import('./ContextLineageModal').then(module => ({ default: module.ContextLineageModal })))

interface ContextLineageHostProps {
  draftAssistantApp?: { readonly extensionId: string; readonly appId: string } | null
  onJumpToSession?: (sessionId: string) => void
  onJumpToMessage?: (sessionId: string, messageId: string) => void
}

function useLineageViewState() {
  const [tab, setTab] = useState<'breakdown' | 'timeline'>('breakdown')
  const [opened, setOpened] = useState<Record<string, boolean>>({
    summary: true,
    workspace: true,
    memory: true,
    prompt: true,
    tools: false,
    results: false,
  })
  const [busy, setBusy] = useState(false)
  // A manual compaction may finish after the user closes and reopens the dialog.
  const activeLedger = useRef<{ sessionId: string | null; refresh: () => Promise<void>; setError: (message: string) => void } | null>(null)
  return { tab, setTab, opened, setOpened, busy, setBusy, activeLedger }
}

export type ContextLineageModalProps = ContextLineageHostProps & ReturnType<typeof useLineageViewState>

export function ContextLineageHost(props: ContextLineageHostProps) {
  const open = useWorkbenchStore(state => state.ledgerDialog.open)
  const view = useLineageViewState()
  if (!open) return null
  return <Suspense fallback={null}><ContextLineageModal {...props} {...view} /></Suspense>
}
