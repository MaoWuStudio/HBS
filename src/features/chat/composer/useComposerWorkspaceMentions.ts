// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Workspace } from '@/store'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { acquireWorkspaceFileWatch } from '@/features/workspace/workspaceFileWatch'
import { WorkspaceMentionIndex } from './workspaceMentionIndex'
import { scanQuickOpenFiles } from '@/features/workspace/quickOpenFileSearch'

export interface ComposerMentionToken {
  readonly start: number
  readonly end: number
  readonly query: string
}

export function readComposerMentionToken(value: string, cursor: number = value.length): ComposerMentionToken | null {
  const safeCursor = Math.max(0, Math.min(cursor, value.length))
  const prefix = value.slice(0, safeCursor)
  const match = /(?:^|[\s\n])(@([^\s@]*))$/u.exec(prefix)
  if (!match) return null
  const fullToken = match[1]
  const query = match[2] ?? ''
  const start = safeCursor - fullToken.length
  const afterChar = value[safeCursor]
  if (afterChar && !/[\s\n]/u.test(afterChar)) return null
  return { start, end: safeCursor, query }
}

const FOLDER_ICON = ['M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z', ''] as const
const FILE_ICON = ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'] as const

export function useComposerWorkspaceMentions(input: {
  active: boolean
  workspace: Pick<Workspace, 'path' | 'id' | 'kind' | 'sessionId'> | null
  sessionId: string | null
  token: ComposerMentionToken | null
}) {
  const { active, workspace, token } = input
  const { path: workspacePath, id: workspaceId, kind } = workspace ?? {}
  const sessionId = kind === 'worktree' ? input.sessionId ?? workspace?.sessionId : null
  const context = useMemo(() => buildWorkspaceFileOperationContext({
    workspace: { path: workspacePath, id: workspaceId, kind }, sessionId, source: 'chat', bindSession: false,
  }), [workspacePath, workspaceId, kind, sessionId])
  const [scanned, setScanned] = useState<{ context: typeof context; index: WorkspaceMentionIndex; count: number; busy: boolean } | null>(null)

  const shouldScan = Boolean(active && workspacePath && token)
  const ownerRef = useRef<{
    revision: number; watched: boolean; completed?: number
    release?: () => void; onDirty?: () => void
  } | null>(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => () => {
    ownerRef.current?.release?.()
    ownerRef.current = null
  }, [context])

  useEffect(() => {
    const bridge = window.workbench
    if (!workspacePath || !context || !shouldScan || !bridge?.listWorkspaceDirectoryPage) {
      setScanned(previous => previous && previous.context === context && ownerRef.current?.watched ? previous : null)
      return
    }
    const owner = ownerRef.current ??= { revision: 0, watched: false }
    if (!owner.release && typeof bridge.watchWorkspaceFiles === 'function'
        && typeof bridge.unwatchWorkspaceFiles === 'function' && typeof bridge.onWorkspaceFileChanged === 'function') {
      try {
        const watch = acquireWorkspaceFileWatch({ bridge, folderPath: workspacePath, context, onChange: batch => {
          if (ownerRef.current !== owner || !batch.events.some(event => event.eventType !== 'change' || !event.exists || !event.path || event.kind !== 'file')) return
          owner.revision++
          if (owner.onDirty) owner.onDirty()
          else setScanned(null)
        } })
        owner.release = watch.release
        void watch.ready.then(coverage => {
          if (ownerRef.current === owner) owner.watched = !!coverage && typeof coverage === 'object' && 'recursive' in coverage && coverage.recursive === true
        }).catch(() => {
          watch.release()
          if (ownerRef.current === owner) { owner.release = undefined; owner.watched = false; owner.completed = undefined }
        })
      } catch {
        // Without a live watch the current scan serves this opening only.
      }
    }
    const abort = new AbortController()
    const revision = owner.revision
    let scanning = false
    const refreshIfIdle = () => { if (!scanning && !abort.signal.aborted) setRefresh(value => value + 1) }
    owner.onDirty = refreshIfIdle
    const dispose = () => {
      abort.abort()
      if (owner.onDirty === refreshIfIdle) owner.onDirty = undefined
    }
    if (owner.watched && owner.completed === revision) return dispose
    // A scan begun before the watch was ready is fine to display, but cannot
    // certify the membership across a later opening of the picker.
    const watchedAtStart = owner.watched
    scanning = true
    const index = new WorkspaceMentionIndex()
    setScanned({ context, index, count: 0, busy: true })
    void scanQuickOpenFiles({
      signal: abort.signal,
      closePage: window.workbench.closeWorkspaceDirectoryPage,
      readPage: (relativePath, cursor) => bridge.listWorkspaceDirectoryPage(workspacePath, relativePath, cursor, context),
      onFiles: () => {},
      onNodes: (batch) => {
        if (abort.signal.aborted || !batch.length) return
        setScanned({ context, index, count: index.append(batch), busy: true })
      },
    })
      .then(unreadable => {
        if (!abort.signal.aborted && watchedAtStart && !unreadable.length && owner.revision === revision) owner.completed = revision
      })
      .catch(() => {})
      .finally(() => {
        if (!abort.signal.aborted) {
          scanning = false
          setScanned((prev) => prev?.index === index ? { ...prev, busy: false } : prev)
          if (owner.revision !== revision) refreshIfIdle()
        }
      })
    return dispose
  }, [shouldScan, workspacePath, context, refresh])

  const query = shouldScan ? token?.query : undefined
  const matches = useMemo(() => {
    if (query === undefined || !scanned || scanned.context !== context) return []
    return scanned.index.matches(query, scanned.count).map(node => ({
      path: node.path,
      name: node.isFolder ? `${node.name}/` : node.name,
      isFolder: Boolean(node.isFolder),
      desc: node.isFolder ? `目录 · ${node.path}` : node.path,
      d: node.isFolder ? FOLDER_ICON[0] : FILE_ICON[0],
      d2: node.isFolder ? FOLDER_ICON[1] : FILE_ICON[1],
    }))
  }, [scanned, query, context])

  return {
    matches,
    busy: shouldScan && scanned !== null && scanned.context === context && scanned.busy,
  }
}
