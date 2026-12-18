// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { useWorkbenchStore } from '@/store'
import { isSessionArchived, normalizePositiveTimestamp } from '@/features/sessions/sessionArchive'
import { isUserFacingSession } from '@/features/sessions/sessionVisibility'
import { useWorkspaceCollections } from '@/frontends/default/shell/WorkspaceCollections'
import { useI18n } from '@/i18n/I18nProvider'
import type { TrashItemDto } from '@shared/chat/workbenchProtocol'
import type { PrototypeFormBlockInput } from '@/features/configuration/prototypeFormModel'
import { PROTOTYPE_ICONS } from '../prototypePresentation'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { TrashToolbar } from './TrashSessionSelectionBar'
import { useConfigManagedSettings } from './useConfigManagedSettings'

type ManagedArchivedSession =
  | {
      readonly sessionId: string
      readonly title: string
      readonly sub: string
      readonly sortTime: number
      readonly source: 'archived'
    }
  | {
      readonly sessionId: string
      readonly trashItemId: string
      readonly title: string
      readonly sub: string
      readonly sortTime: number
      readonly source: 'trashed'
    }

function isUserFacingTrashSession(item: TrashItemDto): boolean {
  return item.kind === 'session' && item.metadata?.sessionVisibility !== 'internal'
}

export function useArchiveSettings() {
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const managed = useConfigManagedSettings('archive')
  const { locale } = useI18n()
  const sessions = useWorkbenchStore((state) => state.sessions)
  const [trashedSessions, setTrashedSessions] = useState<TrashItemDto[]>([])
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>([])
  const [archiveLoading, setArchiveLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const archiveEpoch = useRef(0)
  const lastSelectedSessionId = useRef<string | null>(null)

  const refreshArchiveSessions = useCallback(async () => {
    if (typeof window === 'undefined' || typeof window.workbench?.trashList !== 'function') {
      setTrashedSessions([])
      return
    }
    const request = ++archiveEpoch.current
    const result = await window.workbench.trashList({ kind: 'session' })
    if (request !== archiveEpoch.current) return
    const nextItems = (result?.items ?? []).filter(isUserFacingTrashSession)
    setTrashedSessions(nextItems)
    const sessionIssues = result?.sourceIssues
      ?.filter((issue) => issue.kind === 'session')
      .map((issue) => issue.message) ?? []
    setError(sessionIssues.length ? sessionIssues.join(' · ') : null)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.workbench?.trashList !== 'function') {
      setTrashedSessions([])
      setArchiveLoading(false)
      return
    }
    let active = true
    setArchiveLoading(true); setError(null)
    void refreshArchiveSessions()
      .catch((failure) => { if (active) setError(failure instanceof Error ? failure.message : String(failure)) })
      .finally(() => { if (active) setArchiveLoading(false) })
    return () => { active = false; archiveEpoch.current += 1 }
  }, [refreshArchiveSessions])

  useEffect(() => () => {
    archiveEpoch.current += 1
  }, [])

  const archivedStoreSessions = sessions.filter((session) => isUserFacingSession(session) && isSessionArchived(session))
  const trashedIds = new Set(trashedSessions.map(item => item.entityId))
  const archivedEntries: ManagedArchivedSession[] = [
    ...archivedStoreSessions.filter(session => !trashedIds.has(session.id)).map((session): ManagedArchivedSession => {
      const reason = session.archiveReason ?? session.metadata?.archiveReason
      const archivedTime = normalizePositiveTimestamp(session.archivedAt ?? session.metadata?.archivedAt)
      return {
        sessionId: session.id,
        title: session.title,
        sub: [
          uiText(reason === 'auto' ? '自动归档' : reason === 'manual' ? '手动归档' : '归档来源未记录'),
          uiText('{{count}} 条消息', { count: session.messageCount ?? 0 }),
          session.workspacePath || null,
          archivedTime ? new Date(archivedTime).toLocaleString(locale) : null,
        ].filter(Boolean).join(' · '),
        sortTime: archivedTime ?? session.updatedAt ?? 0,
        source: 'archived',
      }
    }),
    ...trashedSessions
      .map((item): ManagedArchivedSession => {
        const deletedMs = Date.parse(item.deletedAt)
        const hasValidDate = Number.isFinite(deletedMs)
        const messageCount = typeof item.metadata?.messageCount === 'number' ? item.metadata.messageCount : undefined
        return {
          sessionId: item.entityId,
          trashItemId: item.id,
          title: item.title,
          sub: [
            uiText('回收站'),
            messageCount !== undefined ? uiText('{{count}} 条消息', { count: messageCount }) : null,
            item.projectPath || null,
            hasValidDate ? new Date(deletedMs).toLocaleString(locale) : null,
          ].filter(Boolean).join(' · '),
          sortTime: hasValidDate ? deletedMs : 0,
          source: 'trashed',
        }
      }),
  ].sort((left, right) => right.sortTime - left.sortTime)

  const archivedIdsKey = archivedEntries.map((entry) => entry.sessionId).join('\0')
  useEffect(() => {
    if (archiveLoading || busy) return
    const validIds = new Set(archivedIdsKey ? archivedIdsKey.split('\0') : [])
    setSelectedSessionIds((current) => {
      const filtered = current.filter((id) => validIds.has(id))
      return filtered.length === current.length ? current : filtered
    })
    if (lastSelectedSessionId.current && !validIds.has(lastSelectedSessionId.current)) {
      lastSelectedSessionId.current = null
    }
  }, [archiveLoading, archivedIdsKey, busy])

  const run = async (operation: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError(null)
    try { await operation() } catch (failure) { const message = failure instanceof Error ? failure.message : String(failure); setError(message) }
    finally { setBusy(false) }
  }

  const selectedSessionSet = new Set(selectedSessionIds)
  const selectedEntries = archivedEntries.filter((entry) => selectedSessionSet.has(entry.sessionId))

  const toggleSessionSelection = (sessionId: string, event?: SyntheticEvent<HTMLElement>) => {
    if (busy) return
    const isShift = Boolean(event && 'shiftKey' in event.nativeEvent && (event.nativeEvent as MouseEvent).shiftKey)
    const anchorId = lastSelectedSessionId.current
    lastSelectedSessionId.current = sessionId
    setSelectedSessionIds((current) => {
      const next = new Set(current)
      const shouldSelect = !next.has(sessionId)
      if (isShift && anchorId) {
        const start = archivedEntries.findIndex((entry) => entry.sessionId === anchorId)
        const end = archivedEntries.findIndex((entry) => entry.sessionId === sessionId)
        if (start >= 0 && end >= 0) {
          const [from, to] = start <= end ? [start, end] : [end, start]
          for (let index = from; index <= to; index += 1) {
            if (shouldSelect) next.add(archivedEntries[index].sessionId)
            else next.delete(archivedEntries[index].sessionId)
          }
          return [...next]
        }
      }
      if (shouldSelect) next.add(sessionId)
      else next.delete(sessionId)
      return [...next]
    })
  }

  const toggleAllSessions = () => {
    if (busy || !archivedEntries.length) return
    const allSelected = selectedEntries.length === archivedEntries.length
    const visibleIds = new Set(archivedEntries.map((entry) => entry.sessionId))
    setSelectedSessionIds((current) => {
      if (allSelected) return current.filter((id) => !visibleIds.has(id))
      return [...new Set([...current, ...visibleIds])]
    })
    lastSelectedSessionId.current = null
  }

  const restoreSelectedSessions = () => run(async () => {
    const items = [...selectedEntries]
    if (!items.length) return
    if (!await ui.confirm({
      title: uiText('恢复已选会话（{{count}}）', { count: items.length }),
      body: uiText('确定要恢复已选择的 {{count}} 个会话吗？恢复后将重新出现在会话列表中。', { count: items.length }),
      label: uiText('恢复'),
      tone: 'primary',
    })) return
    const result = await useWorkbenchStore.getState().changeSessionArchives({
      operation: 'restore',
      entries: items.map(entry => ({ sessionId: entry.sessionId, ...(entry.source === 'trashed' ? { trashItemId: entry.trashItemId } : {}) })),
    })
    const restored = new Set(result.changedIds)
    if (items.some(entry => entry.source === 'trashed' && restored.has(entry.sessionId))) {
      archiveEpoch.current += 1
      setTrashedSessions(current => current.filter(item => !restored.has(item.entityId)))
    }
    if (restored.size) {
      setSelectedSessionIds(current => current.filter(id => !restored.has(id)))
      lastSelectedSessionId.current = null
    }
    if (result.failures.length) {
      const titles = new Map(items.map(entry => [entry.sessionId, entry.title]))
      setError([
        uiText('已恢复 {{restored}} 个会话，{{failed}} 个会话未恢复。', { restored: restored.size, failed: result.failures.length }),
        ...result.failures.map(failure => `${titles.get(failure.sessionId) ?? failure.sessionId} (${failure.message})`),
      ].join(' · '))
    } else if (restored.size) {
      ui.notify(uiText('已恢复 {{count}} 个会话', { count: restored.size }), 'success')
    }
  })

  const removeSelectedSessions = () => run(async () => {
    const items = [...selectedEntries]
    if (!items.length) return
    if (!await ui.confirm({
      title: uiText('删除已选会话（{{count}}）', { count: items.length }),
      body: uiText('确定要删除已选择的所有会话吗？（不可恢复）'),
      label: uiText('永久删除'),
    })) return
    const removed = new Set<string>()
    const failures: string[] = []
    for (const entry of items) {
      try {
        if (entry.source === 'archived') {
          await useWorkbenchStore.getState().removeSession(entry.sessionId)
          await window.workbench.trashDeletePermanent({ itemId: entry.sessionId, kind: 'session' })
        } else {
          await window.workbench.trashDeletePermanent({ itemId: entry.trashItemId, kind: 'session' })
        }
        removed.add(entry.sessionId)
      } catch (failure) {
        failures.push(`${entry.title} (${failure instanceof Error ? failure.message : String(failure)})`)
      }
    }
    if (removed.size) {
      setTrashedSessions((current) => current.filter((item) => !removed.has(item.entityId)))
      setSelectedSessionIds((current) => current.filter((id) => !removed.has(id)))
      lastSelectedSessionId.current = null
    }
    await refreshArchiveSessions()
    if (failures.length) {
      const summary = uiText('已删除 {{removed}} 个会话，{{failed}} 个会话未删除。', { removed: removed.size, failed: failures.length })
      setError((previous) => [previous, summary, ...failures].filter(Boolean).join(' · '))
    }
  })

  const blocks: PrototypeFormBlockInput[] = [{
    ...(archivedEntries.length > 0
      ? {
          content: (
            <TrashToolbar
              heading={uiText('已归档对话')}
              totalCount={archivedEntries.length}
              selectedCount={selectedEntries.length}
              busy={busy}
              onRestoreSelected={() => { void restoreSelectedSessions() }}
              onDeleteSelected={() => { void removeSelectedSessions() }}
              onToggleAll={toggleAllSessions}
            />
          ),
        }
      : { title: uiText('已归档对话') }),
    isList: true,
    isEmpty: !archiveLoading && !archivedEntries.length,
    emptyText: uiText('没有已归档对话'),
    items: archivedEntries.map((entry) => ({
      title: entry.title,
      sub: entry.sub,
      hasCheck: true,
      checked: selectedSessionSet.has(entry.sessionId),
      locked: busy,
      checkClick: (event: SyntheticEvent<HTMLElement>) => toggleSessionSelection(entry.sessionId, event),
      p1: PROTOTYPE_ICONS.session[0],
      p2: PROTOTYPE_ICONS.session[1],
      btns: [],
    })),
    hasBottom: !archiveLoading,
    bottomText: uiText('归档不占用上下文预算，随时可以恢复'),
  }, ...(archiveLoading ? [{ isNote: true, note: uiText('正在读取已归档对话…') }] : [])]
  return { blocks: [...blocks, ...managed, ...(error ? [{ isNote: true, note: error, noteBg: 'var(--warning-soft)' }] : [])] }
}

export function useWorkspaceSettings() {
  const uiText = usePrototypeText()
  const collections = useWorkspaceCollections()
  const blocks: PrototypeFormBlockInput[] = [{ title: uiText('工作区与路径'), isList: true, items: collections.entries.map((workspace) => ({ title: workspace.name, meta: uiText('{{p0}} 个路径', { p0: String(workspace.workspaceIds.length) }), keyText: workspace.roots.map((root) => root.path).join(' · '), p1: PROTOTYPE_ICONS.workspaces[0], btns: [{ label: uiText('管理路径'), click: () => collections.open(workspace) }] })), hasFooter: true, footerLabel: uiText('新建工作区'), footerClick: () => collections.open() }]
  return { blocks }
}
