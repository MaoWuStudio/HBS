// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, MoreHorizontal, Plus, Tag as TagIcon, X } from 'lucide-react'
import { SearchField } from '@/components/ui/SearchField'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import type { AssetInventoryEntry, PromptModuleAsset } from '@shared/assets/assetContracts'
import {
  isOfficialPromptModuleEntry,
  isUserProfilePromptModuleEntry,
  resolvePromptModuleTagIds,
  type PromptModulePresentationMutation,
  type PromptModulePresentationState,
  type PromptModuleTag,
} from '@shared/assets/promptModulePresentation'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { ownsDialogKey, useNativeDialog } from '@/components/ui/useNativeDialog'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { summarizePromptModuleConditions } from './PromptModuleConfigPanel'
import './PromptModuleLibraryDialog.css'

export type PromptModuleSourceFilter = 'all' | 'mounted' | 'unmounted' | 'official' | 'plugin' | 'custom'

export interface PromptModuleLibraryDialogProps {
  readonly entries: readonly AssetInventoryEntry<PromptModuleAsset>[]
  readonly profiles: readonly AgentProfile[]
  readonly activeProfile: AgentProfile | null
  readonly query: string
  readonly onQueryChange: (query: string) => void
  readonly sourceFilter: PromptModuleSourceFilter
  readonly onSourceFilterChange: (filter: PromptModuleSourceFilter) => void
  readonly tagFilter: string | null
  readonly onTagFilterChange: (tagId: string | null) => void
  readonly presentation: PromptModulePresentationState
  readonly savingPresentation: boolean
  readonly onMutatePresentation: (
    mutation: PromptModulePresentationMutation,
  ) => Promise<PromptModulePresentationState>
  readonly onNewModule: () => void
  readonly onMount: (moduleId: string) => void
  readonly onUnmount: (moduleId: string) => void
  readonly onEdit: (entry: AssetInventoryEntry<PromptModuleAsset>) => void
  readonly onCopyModule: (entry: AssetInventoryEntry<PromptModuleAsset>) => void
  readonly onDelete: (entry: AssetInventoryEntry<PromptModuleAsset>) => void
  readonly onEditUserProfile?: () => void
  readonly onClose: () => void
}

const SOURCE_LABELS = {
  official: '内置',
  local: '用户',
  community: '社区',
  imported: '导入',
} as const

function installMenuFocusFallback(group: HTMLElement | null): (() => void) | undefined {
  if (!group || (typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype)) {
    return undefined
  }
  group.setAttribute('role', 'menu')
  group.querySelectorAll<HTMLButtonElement>('button:not([role])').forEach((item) => {
    item.setAttribute('role', 'menuitem')
  })
  const onKeyDown = (event: KeyboardEvent) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = [...group.querySelectorAll<HTMLButtonElement>('button')].filter(
      (item) => !item.disabled && item.getAttribute('aria-disabled') !== 'true',
    )
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    if (current < 0 || items.length === 0) return
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
    event.preventDefault()
    event.stopImmediatePropagation()
    items[next]?.focus({ preventScroll: true })
  }
  group.addEventListener('keydown', onKeyDown, true)
  return () => group.removeEventListener('keydown', onKeyDown, true)
}

function PopupMenuContainer({
  ariaLabelledBy,
  children,
}: {
  ariaLabelledBy: string
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => installMenuFocusFallback(ref.current), [])
  return (
    <div
      ref={ref}
      className="hbs-prompt-lib-menu"
      aria-labelledby={ariaLabelledBy}
      {...({ focusgroup: 'menu nomemory' } as Record<string, unknown>)}
    >
      {children}
    </div>
  )
}

export function PromptModuleLibraryDialog({
  entries,
  profiles,
  activeProfile,
  query,
  onQueryChange,
  sourceFilter,
  onSourceFilterChange,
  tagFilter,
  onTagFilterChange,
  presentation,
  savingPresentation,
  onMutatePresentation,
  onNewModule,
  onMount,
  onUnmount,
  onEdit,
  onCopyModule,
  onDelete,
  onEditUserProfile,
  onClose,
}: PromptModuleLibraryDialogProps) {
  const uiText = usePrototypeText()
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const [tagManaging, setTagManaging] = useState(false)
  const [newTagInput, setNewTagInput] = useState('')
  const [sidebarCreatingTag, setSidebarCreatingTag] = useState(false)
  const [editingTag, setEditingTag] = useState<{ id: string; name: string } | null>(null)
  const [pendingDeleteTag, setPendingDeleteTag] = useState<PromptModuleTag | null>(null)

  const [openTagPickerId, setOpenTagPickerId] = useState<string | null>(null)
  const [pickerNewTagName, setPickerNewTagName] = useState('')
  const [pickerCreating, setPickerCreating] = useState(false)
  const [openMoreMenuId, setOpenMoreMenuId] = useState<string | null>(null)
  const [tagError, setTagError] = useState<string | null>(null)

  const reportTagError = (failure: unknown) => {
    const detail = failure instanceof Error && failure.message.trim()
      ? failure.message.trim()
      : String(failure ?? '').trim()
    setTagError(detail || uiText('标签操作失败，请重试。'))
  }

  useNativeDialog(dialogRef, { initialFocus: searchRef, onDismiss: () => onCloseRef.current() })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !ownsDialogKey(dialogRef.current, event)) return
      if (document.querySelector('[data-anchored-popup]')) return
      event.preventDefault()
      onCloseRef.current()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const activeTags = useMemo(
    () => presentation.tags.filter((tag) => !tag.deleted),
    [presentation.tags],
  )
  const tagById = useMemo(
    () => new Map(activeTags.map((tag) => [tag.id, tag])),
    [activeTags],
  )

  const activeChainIds = useMemo(
    () =>
      new Set(
        (activeProfile?.promptModuleRefs ?? [])
          .filter((ref) => ref.kind === 'prompt-module')
          .map((ref) => ref.id),
      ),
    [activeProfile],
  )

  const isPluginEntry = (entry: AssetInventoryEntry<PromptModuleAsset>): boolean =>
    entry.manifestPath.startsWith('plugin-prompt://') || typeof entry.asset.metadata?.extensionName === 'string'

  const matchesSource = (
    entry: AssetInventoryEntry<PromptModuleAsset>,
    filter: PromptModuleSourceFilter,
  ): boolean => {
    const automatic = isUserProfilePromptModuleEntry(entry)
    const plugin = isPluginEntry(entry)
    const official = !plugin && isOfficialPromptModuleEntry(entry)
    const mounted = automatic || activeChainIds.has(entry.asset.id)
    switch (filter) {
      case 'mounted':
        return mounted
      case 'unmounted':
        return !automatic && !mounted
      case 'official':
        return official
      case 'plugin':
        return plugin
      case 'custom':
        return !official && !plugin && !automatic
      case 'all':
      default:
        return true
    }
  }

  const normalizedQuery = query.trim().toLowerCase()
  const matchesQuery = (entry: AssetInventoryEntry<PromptModuleAsset>): boolean => {
    if (!normalizedQuery) return true
    const tagNames = resolvePromptModuleTagIds(entry, presentation)
      .map((id) => tagById.get(id)?.name ?? '')
      .join(' ')
    const searchable = `${entry.asset.name} ${entry.asset.id} ${entry.asset.description ?? ''} ${tagNames}`.toLowerCase()
    return searchable.includes(normalizedQuery)
  }

  const sourceCounts = useMemo(() => {
    const queryMatched = entries.filter(matchesQuery)
    return {
      all: queryMatched.length,
      mounted: queryMatched.filter((entry) => matchesSource(entry, 'mounted')).length,
      unmounted: queryMatched.filter((entry) => matchesSource(entry, 'unmounted')).length,
      official: queryMatched.filter((entry) => matchesSource(entry, 'official')).length,
      plugin: queryMatched.filter((entry) => matchesSource(entry, 'plugin')).length,
      custom: queryMatched.filter((entry) => matchesSource(entry, 'custom')).length,
    }
  }, [entries, normalizedQuery, presentation, activeChainIds])

  const countForTag = (tagId: string): number =>
    entries.filter((entry) => resolvePromptModuleTagIds(entry, presentation).includes(tagId)).length

  const filteredEntries = useMemo(
    () =>
      entries.filter((entry) => {
        if (!matchesSource(entry, sourceFilter)) return false
        if (tagFilter && !resolvePromptModuleTagIds(entry, presentation).includes(tagFilter)) {
          return false
        }
        return matchesQuery(entry)
      }),
    [entries, sourceFilter, tagFilter, normalizedQuery, presentation, activeChainIds],
  )

  const handleCreateTag = async (rawName: string): Promise<string | undefined> => {
    const trimmed = rawName.trim()
    if (!trimmed) return undefined
    setTagError(null)
    const next = await onMutatePresentation({ action: 'create-tag', name: trimmed })
    return next.tags.find((tag) => !tag.deleted && tag.name.toLowerCase() === trimmed.toLowerCase())?.id
  }

  const toggleModuleTag = (
    entry: AssetInventoryEntry<PromptModuleAsset>,
    tagId: string,
  ) => {
    const current = resolvePromptModuleTagIds(entry, presentation)
    const next = current.includes(tagId)
      ? current.filter((id) => id !== tagId)
      : [...current, tagId]
    setTagError(null)
    void onMutatePresentation({
      action: 'set-module-tags',
      moduleId: entry.asset.id,
      tags: next,
    }).catch(reportTagError)
  }

  const hasAnyPluginEntries = useMemo(() => entries.some(isPluginEntry), [entries])
  const sourceOptions: readonly { id: PromptModuleSourceFilter; label: string; count: number }[] = [
    { id: 'all', label: uiText('全部'), count: sourceCounts.all },
    { id: 'mounted', label: uiText('当前预设已引用'), count: sourceCounts.mounted },
    { id: 'unmounted', label: uiText('未引用'), count: sourceCounts.unmounted },
    { id: 'official', label: uiText('官方内置'), count: sourceCounts.official },
    ...(hasAnyPluginEntries ? [{ id: 'plugin' as const, label: uiText('插件'), count: sourceCounts.plugin }] : []),
    { id: 'custom', label: uiText('本地与导入'), count: sourceCounts.custom },
  ]

  return (
    <dialog
      ref={dialogRef}
      className="hbs-prompt-lib-dialog"
      data-hbs-modal="lib"
      data-screen-label="Prompt Module 资产池"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, unknown>)}
    >
      <header className="hbs-prompt-lib-header">
        <div className="hbs-prompt-lib-title-wrap">
          <h2 id={titleId} className="hbs-prompt-lib-title">
            {uiText('Prompt Module 资产池')}
          </h2>
          <span className="hbs-prompt-lib-count">
            {uiText('{{count}} 个模块', { count: entries.length })}
          </span>
          <span className="hbs-prompt-lib-subtitle">
            {uiText('模块由人格预设按序引用；用户资料自动用于每个预设')}
          </span>
        </div>
        <button type="button" className="hbs-prompt-lib-new-btn" onClick={onNewModule}>
          <Plus size={13} aria-hidden="true" />
          <span>{uiText('新建模块')}</span>
        </button>
        <button
          type="button"
          className="hbs-prompt-lib-close-btn"
          aria-label={uiText('关闭')}
          data-hbs-tooltip={uiText('关闭')}
          onClick={onClose}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </header>

      <div className="hbs-prompt-lib-body">
        <aside className="hbs-prompt-lib-sidebar" aria-label={uiText('模块分类与标签筛选')}>
          <SearchField ref={searchRef} shellClassName="hbs-prompt-lib-search"
            value={query} onValueChange={onQueryChange}
            placeholder={uiText('搜索名称、说明或标签…')} aria-label={uiText('搜索模块')} />

          <div className="hbs-prompt-lib-nav-group">
            <div className="hbs-prompt-lib-nav-head">
              <span>{uiText('来源与状态')}</span>
            </div>
            <div role="radiogroup" aria-label={uiText('来源与状态')}>
              {sourceOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={sourceFilter === option.id}
                  className="hbs-prompt-lib-nav-item"
                  onClick={() => onSourceFilterChange(option.id)}
                >
                  <span className="hbs-prompt-lib-nav-item-label">{option.label}</span>
                  <span className="hbs-prompt-lib-nav-item-count">{option.count}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="hbs-prompt-lib-nav-group">
            <div className="hbs-prompt-lib-nav-head">
              <span>{uiText('自定义标签')}</span>
              {activeTags.length > 0 && (
                <button
                  type="button"
                  className="hbs-prompt-lib-link-btn"
                  onClick={() => {
                    setTagManaging((cur) => !cur)
                    setEditingTag(null)
                    setPendingDeleteTag(null)
                    setTagError(null)
                  }}
                >
                  {tagManaging ? uiText('完成') : uiText('管理标签…')}
                </button>
              )}
            </div>

            {tagError && (
              <div
                role="alert"
                style={{
                  fontSize: '12px',
                  color: 'var(--danger)',
                  padding: '6px 8px',
                  marginBottom: '6px',
                  borderRadius: '6px',
                  background: 'color-mix(in srgb, var(--danger) 10%, transparent)',
                  wordBreak: 'break-word',
                }}
              >
                {tagError}
              </div>
            )}

            {tagManaging ? (
              <div className="hbs-prompt-lib-tag-manager">
                {pendingDeleteTag ? (
                  <div className="hbs-prompt-lib-delete-confirm" role="group" aria-label={uiText('删除标签')}>
                    <strong>{uiText('删除“{{name}}”？', { name: pendingDeleteTag.name })}</strong>
                    <p>
                      {uiText('将从所有模块移除此标签（当前关联 {{count}} 个模块）。', {
                        count: countForTag(pendingDeleteTag.id),
                      })}
                    </p>
                    <div className="hbs-prompt-lib-delete-actions">
                      <button
                        type="button"
                        className="hbs-prompt-lib-mini-btn"
                        onClick={() => setPendingDeleteTag(null)}
                      >
                        {uiText('取消')}
                      </button>
                      <button
                        type="button"
                        className="hbs-prompt-lib-mini-btn hbs-prompt-lib-mini-btn--danger"
                        disabled={savingPresentation}
                        onClick={() => {
                          const deletingId = pendingDeleteTag.id
                          setTagError(null)
                          void onMutatePresentation({ action: 'delete-tag', tagId: deletingId })
                            .then(() => {
                              if (tagFilter === deletingId) onTagFilterChange(null)
                              setPendingDeleteTag(null)
                            })
                            .catch(reportTagError)
                        }}
                      >
                        {uiText('删除标签')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {activeTags.map((tag) => (
                      <div key={tag.id} className="hbs-prompt-lib-tag-manage-row">
                        {editingTag?.id === tag.id ? (
                          <>
                            <input
                              className="hbs-prompt-lib-inline-input"
                              aria-label={uiText('重命名标签')}
                              value={editingTag.name}
                              onChange={(event) =>
                                setEditingTag({ id: tag.id, name: event.target.value })
                              }
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' && !event.nativeEvent.isComposing && editingTag.name.trim()) {
                                  event.preventDefault()
                                  setTagError(null)
                                  void onMutatePresentation({
                                    action: 'rename-tag',
                                    tagId: tag.id,
                                    name: editingTag.name.trim(),
                                  })
                                    .then(() => setEditingTag(null))
                                    .catch(reportTagError)
                                } else if (event.key === 'Escape') {
                                  event.preventDefault()
                                  event.stopPropagation()
                                  setEditingTag(null)
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="hbs-prompt-lib-mini-btn"
                              disabled={savingPresentation || !editingTag.name.trim()}
                              onClick={() => {
                                setTagError(null)
                                void onMutatePresentation({
                                  action: 'rename-tag',
                                  tagId: tag.id,
                                  name: editingTag.name.trim(),
                                })
                                  .then(() => setEditingTag(null))
                                  .catch(reportTagError)
                              }}
                            >
                              {uiText('保存')}
                            </button>
                          </>
                        ) : (
                          <>
                            <span className="hbs-prompt-lib-tag-manage-name">{tag.name}</span>
                            <button
                              type="button"
                              className="hbs-prompt-lib-mini-btn"
                              disabled={savingPresentation}
                              onClick={() => setEditingTag({ id: tag.id, name: tag.name })}
                            >
                              {uiText('改名')}
                            </button>
                            <button
                              type="button"
                              className="hbs-prompt-lib-mini-btn hbs-prompt-lib-mini-btn--danger"
                              disabled={savingPresentation}
                              onClick={() => setPendingDeleteTag(tag)}
                            >
                              {uiText('删除')}
                            </button>
                          </>
                        )}
                      </div>
                    ))}
                    <input
                      className="hbs-prompt-lib-inline-input"
                      aria-label={uiText('创建标签名称')}
                      placeholder={uiText('新标签名，回车创建')}
                      value={newTagInput}
                      disabled={savingPresentation}
                      onChange={(event) => setNewTagInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing && newTagInput.trim()) {
                          event.preventDefault()
                          void handleCreateTag(newTagInput)
                            .then(() => setNewTagInput(''))
                            .catch(reportTagError)
                        }
                      }}
                    />
                  </>
                )}
              </div>
            ) : (
              <>
                <button
                  type="button"
                  aria-pressed={tagFilter === null}
                  className="hbs-prompt-lib-nav-item"
                  onClick={() => onTagFilterChange(null)}
                >
                  <span className="hbs-prompt-lib-nav-item-label">{uiText('全部标签')}</span>
                  <span className="hbs-prompt-lib-nav-item-count">{entries.length}</span>
                </button>
                {activeTags.map((tag) => (
                  <button
                    key={tag.id}
                    type="button"
                    aria-pressed={tagFilter === tag.id}
                    className="hbs-prompt-lib-nav-item"
                    onClick={() => onTagFilterChange(tagFilter === tag.id ? null : tag.id)}
                  >
                    <span className="hbs-prompt-lib-nav-item-label">{tag.name}</span>
                    <span className="hbs-prompt-lib-nav-item-count">{countForTag(tag.id)}</span>
                  </button>
                ))}
                {sidebarCreatingTag ? (
                  <input
                    autoFocus
                    className="hbs-prompt-lib-inline-input"
                    aria-label={uiText('创建标签名称')}
                    placeholder={uiText('新标签名，回车创建')}
                    value={newTagInput}
                    disabled={savingPresentation}
                    onChange={(event) => setNewTagInput(event.target.value)}
                    onBlur={() => {
                      if (!newTagInput.trim()) setSidebarCreatingTag(false)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing && newTagInput.trim()) {
                        event.preventDefault()
                        void handleCreateTag(newTagInput)
                          .then(() => {
                            setNewTagInput('')
                            setSidebarCreatingTag(false)
                          })
                          .catch(reportTagError)
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        event.stopPropagation()
                        setNewTagInput('')
                        setSidebarCreatingTag(false)
                      }
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="hbs-prompt-lib-nav-item"
                    onClick={() => setSidebarCreatingTag(true)}
                  >
                    <span className="hbs-prompt-lib-nav-item-label" style={{ color: 'var(--text-tertiary)' }}>
                      + {uiText('新建标签…')}
                    </span>
                  </button>
                )}
              </>
            )}
          </div>
        </aside>

        <div className="hbs-prompt-lib-main">
          {filteredEntries.length === 0 ? (
            <div className="hbs-prompt-lib-empty">
              {query || tagFilter || sourceFilter !== 'all'
                ? uiText('没有匹配的提示词模块')
                : uiText('暂无提示词模块')}
            </div>
          ) : (
            filteredEntries.map((entry) => {
              const automatic = isUserProfilePromptModuleEntry(entry)
              const plugin = isPluginEntry(entry)
              const official = isOfficialPromptModuleEntry(entry) || plugin
              const extensionName = typeof entry.asset.metadata?.extensionName === 'string' && entry.asset.metadata.extensionName.trim()
                ? entry.asset.metadata.extensionName.trim()
                : null
              const conditionSummary = summarizePromptModuleConditions(entry.asset, uiText)
              const readOnly =
                automatic
                || official
                || (Boolean(entry.asset.contentRef) && entry.asset.inlineContent === undefined)
              const mounted = automatic || activeChainIds.has(entry.asset.id)
              const usedProfiles = automatic && entry.asset.enabled
                ? profiles
                : profiles.filter((profile) =>
                    profile.promptModuleRefs?.some(
                      (ref) => ref.kind === 'prompt-module' && ref.id === entry.asset.id,
                    ),
                  )
              const assignedTagIds = resolvePromptModuleTagIds(entry, presentation)
              const assignedTags = assignedTagIds
                .map((id) => tagById.get(id))
                .filter((tag): tag is PromptModuleTag => Boolean(tag))

              const sourceBadgeLabel = automatic
                ? uiText('设置 · 对话偏好')
                : extensionName
                  ? `${uiText('插件')} · ${extensionName}`
                  : official
                    ? uiText('官方')
                    : `${uiText(SOURCE_LABELS[entry.asset.source])}${
                        entry.scope === 'workspace' ? ` · ${uiText('工作区')}` : ''
                      }`

              const mountLabel = automatic
                ? entry.asset.enabled
                  ? uiText('自动挂载')
                  : uiText('资料为空')
                : mounted
                  ? uiText('已引用')
                  : uiText('引用')

              const tagTriggerId = `prompt-mod-tag-${entry.asset.id}`
              const moreTriggerId = `prompt-mod-more-${entry.asset.id}`
              const tagPickerOpen = openTagPickerId === entry.asset.id
              const moreMenuOpen = openMoreMenuId === entry.asset.id
              const canCopy = !automatic
              const canUnlink = !automatic && mounted
              const canDelete = !automatic && !official
              const hasMoreActions = canCopy || canUnlink || canDelete || (automatic && Boolean(onEditUserProfile))

              return (
                <article
                  key={`${entry.scope}:${entry.asset.id}`}
                  className="hbs-prompt-lib-card"
                  data-testid={`prompt-module-card-${entry.asset.id}`}
                >
                  <div className="hbs-prompt-lib-card-top">
                    <button
                      type="button"
                      className="hbs-prompt-lib-card-title-btn"
                      onClick={() => onEdit(entry)}
                    >
                      {entry.asset.name}
                    </button>
                    <span
                      className={`hbs-prompt-lib-badge${official ? ' hbs-prompt-lib-badge--official' : ''}`}
                    >
                      {sourceBadgeLabel}
                    </span>
                    {conditionSummary && (
                      <span className="hbs-prompt-lib-badge hbs-prompt-lib-badge--official">
                        {conditionSummary}
                      </span>
                    )}
                    {automatic && (
                      <span className="hbs-prompt-lib-badge hbs-prompt-lib-badge--mono">
                        {entry.asset.id}
                      </span>
                    )}
                    <div className="hbs-prompt-lib-spacer" />
                    <span className="hbs-prompt-lib-meta">
                      {entry.asset.inlineContent !== undefined
                        ? `~${estimateTextTokens(entry.asset.inlineContent)} tok · `
                        : ''}
                      {uiText('{{count}} 处引用', { count: usedProfiles.length })}
                    </span>
                    <div className="hbs-prompt-lib-actions">
                      <button
                        type="button"
                        className={`hbs-prompt-lib-btn${!mounted ? ' hbs-prompt-lib-btn--mount' : ''}`}
                        aria-disabled={mounted ? 'true' : undefined}
                        onClick={() => {
                          if (!mounted) onMount(entry.asset.id)
                        }}
                      >
                        {mountLabel}
                      </button>
                      <button
                        type="button"
                        className="hbs-prompt-lib-btn"
                        aria-label={`${uiText(readOnly ? '查看' : '编辑')} ${entry.asset.name}`}
                        onClick={() => onEdit(entry)}
                      >
                        {uiText(readOnly ? '查看' : '编辑')}
                      </button>
                      {hasMoreActions && (
                        <span className="hbs-prompt-lib-anchor">
                          <button
                            id={moreTriggerId}
                            type="button"
                            className="hbs-prompt-lib-btn hbs-prompt-lib-btn--icon"
                            aria-label={`${entry.asset.name} ${uiText('更多操作')}`}
                            data-hbs-tooltip={uiText('更多操作')}
                            aria-haspopup="menu"
                            aria-expanded={moreMenuOpen}
                            onClick={() => {
                              setOpenTagPickerId(null)
                              setOpenMoreMenuId((cur) => (cur === entry.asset.id ? null : entry.asset.id))
                            }}
                          >
                            <MoreHorizontal size={14} aria-hidden="true" />
                          </button>
                          {moreMenuOpen && (
                            <AnchoredPopup
                              align="end"
                              side="bottom"
                              initialFocus="button:not(:disabled)"
                              className="hbs-prompt-lib-popup"
                              onDismiss={() => setOpenMoreMenuId(null)}
                            >
                              <PopupMenuContainer ariaLabelledBy={moreTriggerId}>
                                {automatic && onEditUserProfile && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setOpenMoreMenuId(null)
                                      onClose()
                                      onEditUserProfile()
                                    }}
                                  >
                                    <span>{uiText('在设置中编辑')}</span>
                                  </button>
                                )}
                                {canCopy && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setOpenMoreMenuId(null)
                                      onCopyModule(entry)
                                    }}
                                  >
                                    <span>{uiText('另存副本')}</span>
                                  </button>
                                )}
                                {canUnlink && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setOpenMoreMenuId(null)
                                      onUnmount(entry.asset.id)
                                    }}
                                  >
                                    <span>{uiText('移出当前预设')}</span>
                                  </button>
                                )}
                                {canDelete && (canCopy || canUnlink) && <hr />}
                                {canDelete && (
                                  <button
                                    type="button"
                                    className="is-danger"
                                    disabled={usedProfiles.length > 0}
                                    aria-description={usedProfiles.length > 0 ? uiText('请先移除预设引用') : undefined}
                                    data-hbs-tooltip={usedProfiles.length > 0 ? uiText('请先移除预设引用') : undefined}
                                    onClick={() => {
                                      setOpenMoreMenuId(null)
                                      onDelete(entry)
                                    }}
                                  >
                                    <span>
                                      {usedProfiles.length > 0
                                        ? uiText('删除（仍被引用）')
                                        : uiText('删除模块')}
                                    </span>
                                  </button>
                                )}
                              </PopupMenuContainer>
                            </AnchoredPopup>
                          )}
                        </span>
                      )}
                    </div>
                  </div>

                  {entry.asset.description?.trim() && (
                    <div className="hbs-prompt-lib-desc">{entry.asset.description.trim()}</div>
                  )}

                  <div className="hbs-prompt-lib-tags-row">
                    {assignedTags.map((tag) => (
                      <span key={tag.id} className="hbs-prompt-lib-tag-chip">
                        <span>{tag.name}</span>
                        <button
                          type="button"
                          aria-label={uiText('移除标签 {{name}}', { name: tag.name })}
                          disabled={savingPresentation}
                          onClick={() => toggleModuleTag(entry, tag.id)}
                        >
                          <X size={10} aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                    <span className="hbs-prompt-lib-anchor">
                      <button
                        id={tagTriggerId}
                        type="button"
                        className="hbs-prompt-lib-tag-add"
                        aria-label={uiText('为 {{name}} 设置标签', { name: entry.asset.name })}
                        aria-haspopup="menu"
                        aria-expanded={tagPickerOpen}
                        onClick={() => {
                          setOpenMoreMenuId(null)
                          setPickerCreating(false)
                          setPickerNewTagName('')
                          setOpenTagPickerId((cur) => (cur === entry.asset.id ? null : entry.asset.id))
                        }}
                      >
                        <TagIcon size={10} aria-hidden="true" />
                        <span>{assignedTags.length > 0 ? '+' : uiText('标签')}</span>
                      </button>
                      {tagPickerOpen && (
                        <AnchoredPopup
                          align="start"
                          side="bottom"
                          initialFocus="button:not(:disabled), input"
                          className="hbs-prompt-lib-popup"
                          onDismiss={() => {
                            setOpenTagPickerId(null)
                            setPickerCreating(false)
                            setPickerNewTagName('')
                          }}
                        >
                          <PopupMenuContainer ariaLabelledBy={tagTriggerId}>
                            {activeTags.map((tag) => {
                              const checked = assignedTagIds.includes(tag.id)
                              return (
                                <button
                                  key={tag.id}
                                  type="button"
                                  role="menuitemcheckbox"
                                  aria-checked={checked}
                                  disabled={savingPresentation}
                                  onClick={() => toggleModuleTag(entry, tag.id)}
                                >
                                  <span className="hbs-prompt-lib-check-slot" aria-hidden="true">
                                    {checked ? <Check size={12} /> : null}
                                  </span>
                                  <span>{tag.name}</span>
                                </button>
                              )
                            })}
                          </PopupMenuContainer>
                          <div className="hbs-prompt-lib-popup-footer">
                            {pickerCreating || activeTags.length === 0 ? (
                              <input
                                autoFocus={pickerCreating}
                                className="hbs-prompt-lib-inline-input"
                                aria-label={uiText('新标签名称')}
                                placeholder={uiText('输入标签名，回车贴上')}
                                value={pickerNewTagName}
                                disabled={savingPresentation}
                                onChange={(event) => setPickerNewTagName(event.target.value)}
                                onKeyDown={(event) => {
                                  if (
                                    event.key === 'Enter'
                                    && !event.nativeEvent.isComposing
                                    && pickerNewTagName.trim()
                                  ) {
                                    event.preventDefault()
                                    const targetName = pickerNewTagName.trim()
                                    void handleCreateTag(targetName)
                                      .then(async (newId) => {
                                        if (newId && !assignedTagIds.includes(newId)) {
                                          await onMutatePresentation({
                                            action: 'set-module-tags',
                                            moduleId: entry.asset.id,
                                            tags: [...assignedTagIds, newId],
                                          })
                                        }
                                        setPickerNewTagName('')
                                        setPickerCreating(false)
                                      })
                                      .catch(reportTagError)
                                  }
                                }}
                              />
                            ) : (
                              <button
                                type="button"
                                className="hbs-prompt-lib-nav-item"
                                onClick={() => setPickerCreating(true)}
                              >
                                <Plus size={12} aria-hidden="true" />
                                <span className="hbs-prompt-lib-nav-item-label">
                                  {uiText('新建标签…')}
                                </span>
                              </button>
                            )}
                          </div>
                        </AnchoredPopup>
                      )}
                    </span>
                  </div>
                </article>
              )
            })
          )}
        </div>
      </div>
    </dialog>
  )
}
