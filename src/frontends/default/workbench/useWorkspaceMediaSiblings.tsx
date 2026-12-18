// SPDX-License-Identifier: MPL-2.0
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { sceneFormat } from '@shared/workspace/scenePreview'
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import type { WorkspaceFileNode, WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import {
  buildWorkspaceImageCacheKey,
  getCachedWorkspaceImagePreview,
  loadCachedWorkspaceImagePreview,
} from '@/features/chat/attachments/workspaceImagePreviewCache'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './useWorkspaceMediaSiblings.css'

export type WorkspaceMediaSiblingKind = 'image' | 'video' | 'audio' | 'scene'

export interface WorkspaceMediaSiblingEntry {
  readonly name: string
  readonly path: string
  readonly kind: WorkspaceMediaSiblingKind
  readonly mimeType: string
}

const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
})

function normalizeRelativePath(value: string): string {
  return value.replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '').replace(/\/+$/u, '')
}

function getBasename(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath)
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}

function getParentDirectory(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath)
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(0, slash) : ''
}

export function classifyWorkspaceMediaSiblingKind(filePath: string): WorkspaceMediaSiblingKind | null {
  if (sceneFormat(filePath)) return 'scene'
  const mime = inferPreviewMimeTypeFromPath(filePath)
  if (mime.startsWith('image/')) return 'image'
  if (
    mime.startsWith('video/')
    || mime === 'application/vnd.rn-realmedia'
    || mime === 'application/vnd.rn-realmedia-vbr'
  ) {
    return 'video'
  }
  if (mime.startsWith('audio/')) return 'audio'
  return null
}

function findShallowChildrenInTree(
  treeNodes: readonly WorkspaceFileNode[] | undefined,
  parentDir: string,
): readonly WorkspaceFileNode[] | null {
  if (!treeNodes || treeNodes.length === 0) return null
  if (!parentDir) return treeNodes
  const segments = parentDir.split('/').filter(Boolean)
  let currentList: readonly WorkspaceFileNode[] = treeNodes
  let prefix = ''
  for (const segment of segments) {
    prefix = prefix ? `${prefix}/${segment}` : segment
    const folder = currentList.find((node) => (
      node.isFolder
      && (normalizeRelativePath(node.path) === prefix || node.name === segment)
    ))
    if (!folder || !Array.isArray(folder.children)) {
      return null
    }
    currentList = folder.children
  }
  return currentList
}

function splitStemAndExt(filename: string): readonly [string, string] {
  const dot = filename.lastIndexOf('.')
  if (dot <= 0) return [filename, '']
  return [filename.slice(0, dot), filename.slice(dot)]
}

export function sortWorkspaceMediaSiblings(
  entries: readonly WorkspaceMediaSiblingEntry[],
): WorkspaceMediaSiblingEntry[] {
  return [...entries].sort((left, right) => {
    const [leftStem, leftExt] = splitStemAndExt(left.name)
    const [rightStem, rightExt] = splitStemAndExt(right.name)
    const byStem = NATURAL_COLLATOR.compare(leftStem, rightStem)
    if (byStem !== 0) return byStem
    const byExt = NATURAL_COLLATOR.compare(leftExt, rightExt)
    if (byExt !== 0) return byExt
    return left.path.localeCompare(right.path)
  })
}

export function useWorkspaceMediaSiblings({
  workspacePath,
  filePath,
  kind,
  treeNodes,
  operationContext,
  onSelectSibling,
}: {
  workspacePath: string
  filePath: string
  kind: WorkspaceMediaSiblingKind
  treeNodes?: readonly WorkspaceFileNode[]
  operationContext?: WorkspaceFileOperationContext | null
  onSelectSibling?: (path: string) => void
}) {
  const normalizedFilePath = normalizeRelativePath(filePath)
  const parentDir = getParentDirectory(normalizedFilePath)

  const syncChildren = useMemo(
    () => findShallowChildrenInTree(treeNodes, parentDir),
    [parentDir, treeNodes],
  )

  const [fetchedDir, setFetchedDir] = useState<{
    key: string
    entries: readonly WorkspaceFileNode[]
  } | null>(null)

  const dirKey = `${workspacePath}\n${parentDir}`
  const needsFallbackFetch = Boolean(
    !syncChildren
    && workspacePath
    && normalizedFilePath
    && typeof window !== 'undefined'
    && typeof window.workbench?.listWorkspaceDirectory === 'function',
  )

  useEffect(() => {
    if (!needsFallbackFetch) return
    const listDirectory = window.workbench?.listWorkspaceDirectory
    if (typeof listDirectory !== 'function') return
    let cancelled = false
    void Promise.resolve(listDirectory(workspacePath, parentDir, operationContext ?? undefined))
      .then((nodes) => {
        if (!cancelled && Array.isArray(nodes)) {
          setFetchedDir({ key: dirKey, entries: nodes })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFetchedDir({ key: dirKey, entries: [] })
        }
      })
    return () => {
      cancelled = true
    }
  }, [dirKey, needsFallbackFetch, operationContext, parentDir, workspacePath])

  const directoryNodes = syncChildren ?? (fetchedDir?.key === dirKey ? fetchedDir.entries : null)

  const siblings = useMemo<WorkspaceMediaSiblingEntry[]>(() => {
    if (!normalizedFilePath) return []
    const byPath = new Map<string, WorkspaceMediaSiblingEntry>()
    if (directoryNodes) {
      for (const node of directoryNodes) {
        if (node.isFolder) continue
        const nodePath = normalizeRelativePath(node.path)
        if (!nodePath) continue
        if (getParentDirectory(nodePath) !== parentDir) continue
        const matchedKind = classifyWorkspaceMediaSiblingKind(nodePath)
        if (matchedKind !== kind) continue
        byPath.set(nodePath.toLowerCase(), {
          name: node.name || getBasename(nodePath),
          path: nodePath,
          kind,
          mimeType: inferPreviewMimeTypeFromPath(nodePath),
        })
      }
    }
    const currentKey = normalizedFilePath.toLowerCase()
    if (!byPath.has(currentKey)) {
      byPath.set(currentKey, {
        name: getBasename(normalizedFilePath),
        path: normalizedFilePath,
        kind,
        mimeType: inferPreviewMimeTypeFromPath(normalizedFilePath),
      })
    }
    return sortWorkspaceMediaSiblings([...byPath.values()])
  }, [directoryNodes, kind, normalizedFilePath, parentDir])

  const currentIndex = useMemo(
    () => siblings.findIndex((entry) => entry.path.toLowerCase() === normalizedFilePath.toLowerCase()),
    [normalizedFilePath, siblings],
  )

  const hasMultiple = siblings.length > 1 && currentIndex >= 0

  const goTo = useCallback((targetPath: string) => {
    const normalizedTarget = normalizeRelativePath(targetPath)
    if (!normalizedTarget || normalizedTarget.toLowerCase() === normalizedFilePath.toLowerCase()) return
    onSelectSibling?.(normalizedTarget)
  }, [normalizedFilePath, onSelectSibling])

  const goPrev = useCallback(() => {
    if (!hasMultiple) return
    const nextIdx = (currentIndex - 1 + siblings.length) % siblings.length
    const target = siblings[nextIdx]
    if (target) onSelectSibling?.(target.path)
  }, [currentIndex, hasMultiple, onSelectSibling, siblings])

  const goNext = useCallback(() => {
    if (!hasMultiple) return
    const nextIdx = (currentIndex + 1) % siblings.length
    const target = siblings[nextIdx]
    if (target) onSelectSibling?.(target.path)
  }, [currentIndex, hasMultiple, onSelectSibling, siblings])

  return {
    siblings,
    currentIndex,
    hasMultiple,
    goPrev,
    goNext,
    goTo,
  }
}

function SiblingThumb({
  entry,
  workspacePath,
  operationContext,
  scrollRootRef,
}: {
  entry: WorkspaceMediaSiblingEntry
  workspacePath: string
  operationContext?: WorkspaceFileOperationContext | null
  scrollRootRef: RefObject<HTMLDivElement | null>
}) {
  const slotRef = useRef<HTMLSpanElement>(null)
  const cacheKey = entry.kind === 'image' && workspacePath
    ? buildWorkspaceImageCacheKey(workspacePath, entry.path)
    : ''
  const [src, setSrc] = useState<string | undefined>(() => (
    cacheKey ? getCachedWorkspaceImagePreview(cacheKey)?.src : undefined
  ))

  useEffect(() => {
    if (entry.kind !== 'image' || !workspacePath || !cacheKey) return
    const cached = getCachedWorkspaceImagePreview(cacheKey)
    if (cached?.src) {
      setSrc(cached.src)
      return
    }
    let cancelled = false
    const load = () => {
      void loadCachedWorkspaceImagePreview({
        workspacePath,
        relativePath: entry.path,
        context: operationContext,

      }).then((preview) => {
        if (!cancelled && preview?.src) {
          setSrc(preview.src)
        }
      }).catch(() => {
        // Keep clean fallback icon when thumbnail resolution fails.
      })
    }

    const slot = slotRef.current
    if (!slot || typeof IntersectionObserver !== 'function') {
      load()
      return () => { cancelled = true }
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((item) => item.isIntersecting)) {
          observer.disconnect()
          load()
        }
      },
      { root: scrollRootRef.current, rootMargin: '80px' },
    )
    observer.observe(slot)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [cacheKey, entry.kind, entry.path, operationContext, scrollRootRef, workspacePath])

  if (entry.kind === 'image') {
    return (
      <span ref={slotRef} className="hbs-sibling-popover__thumb" aria-hidden="true">
        {src ? (
          <img src={src} alt="" loading="lazy" decoding="async" draggable={false} />
        ) : (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <circle cx="9" cy="9" r="2" />
            <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
          </svg>
        )}
      </span>
    )
  }

  return (
    <span className="hbs-sibling-popover__thumb" aria-hidden="true">
      {entry.kind === 'video' ? (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="6 4 20 12 6 20 6 4" />
        </svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 18V5l12-2v13" />
          <circle cx="6" cy="18" r="3" />
          <circle cx="18" cy="16" r="3" />
        </svg>
      )}
    </span>
  )
}

export function SiblingMediaPopover({
  items,
  currentIndex,
  workspacePath,
  operationContext,
  triggerRef,
  onSelect,
  onClose,
}: {
  items: readonly WorkspaceMediaSiblingEntry[]
  currentIndex: number
  workspacePath: string
  operationContext?: WorkspaceFileOperationContext | null
  triggerRef?: RefObject<HTMLElement | null>
  onSelect: (path: string) => void
  onClose: () => void
}) {
  const uiText = usePrototypeText()
  const popoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const root = popoverRef.current
    if (!root) return
    const activeRow = root.querySelector<HTMLButtonElement>('[aria-current="true"]')
    activeRow?.scrollIntoView?.({ block: 'nearest' })
    activeRow?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target)) return
      if (triggerRef?.current?.contains(target)) return
      onClose()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [onClose, triggerRef])

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      triggerRef?.current?.focus({ preventScroll: true })
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const buttons = [...(popoverRef.current?.querySelectorAll<HTMLButtonElement>('.hbs-sibling-popover__item') ?? [])]
    if (buttons.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const nextIdx = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : current < 0
          ? Math.max(0, currentIndex)
          : (current + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
    buttons[nextIdx]?.focus({ preventScroll: true })
  }

  return (
    <div
      ref={popoverRef}
      className="hbs-sibling-popover"
      role="region"
      aria-label={uiText('同目录媒体列表')}
      onKeyDown={handleKeyDown}
    >
      {items.map((entry, idx) => {
        const active = idx === currentIndex
        return (
          <button
            key={entry.path}
            type="button"
            className="hbs-sibling-popover__item"
            aria-current={active ? 'true' : undefined}
            title={entry.name}
            onClick={() => {
              onSelect(entry.path)
              onClose()
            }}
          >
            <SiblingThumb
              entry={entry}
              workspacePath={workspacePath}
              operationContext={operationContext}
              scrollRootRef={popoverRef}
            />
            <span className="hbs-sibling-popover__name">{entry.name}</span>
            <span className="hbs-sibling-popover__idx">{idx + 1}</span>
          </button>
        )
      })}
    </div>
  )
}
