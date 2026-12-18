// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { Suspense, lazy, useEffect, useEffectEvent, useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react'
import { FieldInfo } from '@/components/ui/FieldInfo'
import {
  WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS,
  workspaceContextTargetKey,
  type WorkspaceContextSummarySnapshot,
  type WorkspaceFolderContextSummary,
} from '@shared/workspace/workspaceContextSummary'
import type { WorkbenchFilePreviewItem } from '@/features/chat/attachments/WorkbenchFilePreviewDialog'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import type { WorkspaceMemoryTarget } from './WorkspaceMemorySettings'
import './WorkspaceContextSummarySection.css'

const LazyWorkbenchFilePreviewDialog = lazy(() =>
  import('@/features/chat/attachments/WorkbenchFilePreviewDialog').then(module => ({
    default: module.WorkbenchFilePreviewDialog,
  })),
)

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  if (typeof (bytes as Uint8Array & { toBase64?: () => string }).toBase64 === 'function') {
    return (bytes as Uint8Array & { toBase64: () => string }).toBase64()
  }
  let binary = ''
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!)
  }
  return btoa(binary)
}

const ALL_FOLDERS_KEY = '__all__'
const CUSTOMIZATION_REFERENCE_BUDGET = 10_000

export function resolveEffectiveFolderMemoryTokens(
  folder: WorkspaceFolderContextSummary,
  targetKey: string | undefined,
  memoryChanges: Readonly<Record<string, boolean>>,
): { enabled: boolean; activeTokens: number; storedTokens: number } {
  const override = targetKey ? memoryChanges[targetKey] : undefined
  const enabled = override ?? folder.memory.enabled
  const storedTokens = folder.memory.storedTokens || folder.memory.estimatedTokens
  return {
    enabled,
    activeTokens: enabled && folder.memory.status !== 'unavailable' ? storedTokens : 0,
    storedTokens,
  }
}

export function WorkspaceContextSummarySection({
  targets,
  memoryChanges,
  busy,
  onPreviewInAgent,
  onSummaryLoaded,
  children,
}: {
  targets: readonly WorkspaceMemoryTarget[]
  memoryChanges: Readonly<Record<string, boolean>>
  busy: boolean
  onPreviewInAgent?: () => void
  onSummaryLoaded?: (snapshot: WorkspaceContextSummarySnapshot | null) => void
  children?: ReactNode
}) {
  const uiText = useAgentToolsText()
  const [snapshot, setSnapshot] = useState<WorkspaceContextSummarySnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filterKey, setFilterKey] = useState<string>(ALL_FOLDERS_KEY)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [refreshTick, setRefreshTick] = useState(0)
  const [previewItems, setPreviewItems] = useState<readonly WorkbenchFilePreviewItem[] | null>(null)

  const registeredTargets = useMemo(
    () => targets.filter((item): item is WorkspaceMemoryTarget & { selector: NonNullable<WorkspaceMemoryTarget['selector']> } => Boolean(item.selector?.workspaceId)),
    [targets],
  )
  // Session titles and Git status change frequently. Only a change in the target directories requires a new read.
  const directoryKey = JSON.stringify(registeredTargets.map(item => [item.selector, item.path]))
  const currentSelectors = useEffectEvent(() => registeredTargets.map(item => item.selector))
  useEffect(() => {
    const reader = window.workbench?.readWorkspaceContextSummary
    const selectors = currentSelectors()
    setSnapshot(null)
    setError(null)
    onSummaryLoaded?.(null)
    if (!reader || selectors.length === 0) {
      return
    }
    let active = true
    void reader({ targets: selectors })
      .then(result => {
        if (!active) return
        setSnapshot(result)
        onSummaryLoaded?.(result)
      })
      .catch(failure => {
        if (!active) return
        setError(failure instanceof Error ? failure.message : String(failure))
      })
    return () => { active = false }
  }, [onSummaryLoaded, refreshTick, directoryKey])

  if (!snapshot && !error) return <><div role="status" className="hbs-workspaceeditor-placeholder">
    {registeredTargets.length === 0 ? uiText('保存工作区路径后可查看上下文')
      : !window.workbench?.readWorkspaceContextSummary ? uiText('工作区上下文暂不可用') : uiText('正在读取上下文…')}
  </div>{children}</>

  const folders = snapshot?.folders.filter(folder => !folder.error) ?? []
  const selectedFolders = filterKey === ALL_FOLDERS_KEY
    ? folders
    : folders.filter(folder => folder.key === filterKey)
  const effectiveFolders = selectedFolders.length > 0 ? selectedFolders : folders

  const targetKeyBySummaryKey = new Map(
    registeredTargets.map(target => [workspaceContextTargetKey(target.selector), target.key]),
  )

  const conventionsTokens = effectiveFolders.reduce((sum, folder) => sum + folder.instructions.estimatedTokens, 0)
  const conventionsBudget = Math.max(1, effectiveFolders.length) * WORKSPACE_INSTRUCTIONS_BUDGET_TOKENS
  const conventionsPct = Math.round((conventionsTokens / conventionsBudget) * 1000) / 10

  const memoryBreakdown = effectiveFolders.map(folder => {
    const targetKey = targetKeyBySummaryKey.get(folder.key)
    return {
      folder,
      ...resolveEffectiveFolderMemoryTokens(folder, targetKey, memoryChanges),
    }
  })
  const memoryTokens = memoryBreakdown.reduce((sum, item) => sum + item.activeTokens, 0)
  const skillTokens = effectiveFolders.reduce((sum, folder) => sum + folder.assets.skillTokens, 0)
  const pinnedTokens = effectiveFolders.reduce((sum, folder) => sum + folder.pinnedDocuments.estimatedTokens, 0)
  const customizationTotal = memoryTokens + skillTokens + pinnedTokens
  const customizationBudget = Math.max(1, effectiveFolders.length) * CUSTOMIZATION_REFERENCE_BUDGET
  const customizationPct = Math.round((customizationTotal / customizationBudget) * 1000) / 10

  const multiFolder = effectiveFolders.length > 1
  const prefixOf = (folder: WorkspaceFolderContextSummary) => (multiFolder ? `${folder.folderName}/` : '')

  const skillItems = effectiveFolders
    .flatMap(folder => folder.assets.skills.map(skill => ({
      key: `${folder.key}:${skill.id}`,
      folder,
      skillId: skill.id,
      rawName: skill.name,
      name: `${prefixOf(folder)}${skill.name}`,
      enabled: skill.enabled,
      tokens: skill.enabled ? skill.estimatedTokens : 0,
      storedTokens: skill.estimatedTokens,
      pluginName: skill.pluginName,
      description: skill.description,
      relativePath: skill.relativePath,
      body: skill.body,
    })))
    .sort((left, right) => right.tokens - left.tokens || left.name.localeCompare(right.name))

  const pinnedAndMcpItems = [
    ...effectiveFolders.flatMap(folder => folder.pinnedDocuments.entries.map(doc => ({
      kind: 'doc' as const,
      key: `doc:${folder.key}:${doc.path}`,
      folder,
      docPath: doc.path,
      missing: doc.missing === true,
      source: doc.source,
      name: `${prefixOf(folder)}${doc.path}`,
      badge: uiText('固定文档上下文'),
      tokens: doc.estimatedTokens,
    }))),
    ...effectiveFolders.flatMap(folder => folder.assets.mcpServers.map(mcp => ({
      kind: 'mcp' as const,
      key: `mcp:${folder.key}:${mcp.id}`,
      folder,
      docPath: '',
      missing: false,
      source: 'file' as const,
      name: `${prefixOf(folder)}${mcp.name}`,
      badge: `MCP · ${mcp.transport}`,
      tokens: 0,
    }))),
  ]

  const groupHeader = (id: string, label: string, count: number, tokens: number) => {
    const action = uiText(expanded[id] ? '收起 {{count}} 项' : '展开 {{count}} 项', { count })
    return <button type="button" className="workspace-context-row workspace-context-toggle" aria-expanded={Boolean(expanded[id])}
      aria-label={label + ' · ' + action + ' · ~' + tokens.toLocaleString() + ' tok'}
      onClick={() => setExpanded(prev => ({ ...prev, [id]: !prev[id] }))}>
      <span className="workspace-context-row-left">
        {expanded[id] ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        <span>{label}</span>
      </span>
      <span className="workspace-context-row-tokens">~{tokens.toLocaleString()} tok</span>
    </button>
  }

  const openInternalPreview = async (options: {
    id: string
    displayName: string
    mimeType: string
    fallbackText: string
    folderPath?: string
    relativePath?: string
    statusBadge?: string
  }) => {
    let resolvedText = options.fallbackText
    if (options.folderPath && options.relativePath && typeof window.workbench?.readWorkspaceFile === 'function') {
      try {
        const read = await window.workbench.readWorkspaceFile(
          options.folderPath,
          options.relativePath,
          undefined,
          true,
        )
        if (read?.isText && typeof read.content === 'string') {
          resolvedText = read.content
        }
      } catch {
        // Retain summary fallback content when direct workspace read is unavailable.
      }
    }
    const base64 = encodeUtf8Base64(resolvedText)
    setPreviewItems([{
      id: options.id,
      name: options.displayName,
      statusBadge: options.statusBadge,
      attachment: {
        name: options.displayName,
        type: 'file',
        mimeType: options.mimeType,
        content: base64,
      },
      ...(options.folderPath && options.relativePath
        ? { workspaceSource: { workspacePath: options.folderPath, relativePath: options.relativePath } }
        : {}),
    }])
  }

  const openInstructionsFile = (folder: WorkspaceFolderContextSummary) => {
    const fileName = folder.instructions.fileName ?? 'AGENTS.md'
    const fallback = folder.instructions.rawBody ?? folder.instructions.content ?? folder.instructions.excerpt ?? ''
    void openInternalPreview({
      id: `instructions:${folder.key}:${fileName}`,
      displayName: fileName,
      mimeType: 'text/markdown',
      fallbackText: fallback,
      folderPath: folder.workspacePath || undefined,
      relativePath: fileName,
      statusBadge: folder.folderName,
    })
  }

  const openMemoryFile = (folder: WorkspaceFolderContextSummary) => {
    const fallback = folder.memory.rawBody ?? folder.memory.content ?? ''
    void (async () => {
      let body = fallback
      if (!body && typeof window.workbench?.readProjectMemoryDocument === 'function') {
        try {
          const doc = await window.workbench.readProjectMemoryDocument({
            workspaceId: folder.workspaceId,
            ...(folder.sessionId ? { sessionId: folder.sessionId } : {}),
          })
          if (typeof doc?.content === 'string') body = doc.content
        } catch {
          // Keep fallback content when project memory read fails.
        }
      }
      await openInternalPreview({
        id: `memory:${folder.key}`,
        displayName: 'MEMORY.md',
        mimeType: 'text/markdown',
        fallbackText: body || uiText('暂无内容'),
        folderPath: folder.workspacePath || undefined,
        relativePath: '.hongbaoshu/memory/MEMORY.md',
        statusBadge: folder.folderName,
      })
    })()
  }

  return (
    <section className="workspace-context-summary" aria-label={uiText('工作区上下文')}>
        {folders.length > 1 && (
          <ThemedSelect
            className="workspace-context-filter"
            aria-label={uiText('工作区上下文')}
            value={folders.some(folder => folder.key === filterKey) ? filterKey : ALL_FOLDERS_KEY}
            disabled={busy}
            onChange={event => setFilterKey(event.target.value)}
          >
            <option value={ALL_FOLDERS_KEY}>{uiText('全部目录')}</option>
            {folders.map(folder => (
              <option key={folder.key} value={folder.key}>
                {folder.sessionId ? `${folder.folderName} (Worktree)` : folder.folderName}
              </option>
            ))}
          </ThemedSelect>
        )}

      {folders.length > 0 && (
        <>
          <div className="workspace-context-bars">
            <div className="workspace-context-bar-group">
              <div className="workspace-context-bar-meta">
                <span className="workspace-context-bar-label">{uiText('工程约定')}
                  <FieldInfo label={uiText('工程约定')} hint={uiText('常驻工程约定单文件辅助预算 10,000 tok；超出时自动转为标题索引按需读取，不截断原文。')} />
                </span>
                <span className="workspace-context-bar-value">
                  ~{conventionsTokens.toLocaleString()} / {conventionsBudget.toLocaleString()} tok ({conventionsPct}%)
                </span>
              </div>
              <div className="workspace-context-track">
                {conventionsTokens > 0 && (
                  <div
                    style={{
                      height: '100%',
                      width: `${Math.min(100, Math.max(1, conventionsPct))}%`,
                      background: 'var(--accent)',
                    }}
                  />
                )}
              </div>
            </div>

            <div className="workspace-context-bar-group">
              <div className="workspace-context-bar-meta">
                <span className="workspace-context-bar-label">{uiText('记忆与工作区定制')}</span>
                <span className="workspace-context-bar-value">
                  ~{customizationTotal.toLocaleString()} / {customizationBudget.toLocaleString()} tok ({customizationPct}%)
                </span>
              </div>
              <div className="workspace-context-track">
                {memoryTokens > 0 && (
                  <div
                    style={{
                      height: '100%',
                      width: `${Math.min(100, Math.max(0.8, (memoryTokens / customizationBudget) * 100))}%`,
                      background: 'var(--success)',
                    }}
                  />
                )}
                {skillTokens > 0 && (
                  <div
                    style={{
                      height: '100%',
                      width: `${Math.min(100, Math.max(0.8, (skillTokens / customizationBudget) * 100))}%`,
                      background: 'var(--warning)',
                    }}
                  />
                )}
                {pinnedTokens > 0 && (
                  <div
                    style={{
                      height: '100%',
                      width: `${Math.min(100, Math.max(0.8, (pinnedTokens / customizationBudget) * 100))}%`,
                      background: 'var(--text-secondary)',
                    }}
                  />
                )}
              </div>
            </div>
          </div>

          <div className="workspace-context-list">
            <div className="workspace-context-group">
              {groupHeader('conventions', uiText('工程约定'), effectiveFolders.length, conventionsTokens)}
              {expanded.conventions && (
                <div className="workspace-context-items">
                  {effectiveFolders.map(folder => {
                    const inst = folder.instructions
                    const name = `${prefixOf(folder)}${inst.fileName ?? 'AGENTS.md'}`
                    const modeBadge = !inst.present
                      ? uiText('未配置')
                      : inst.mode === 'index'
                        ? uiText('超 10K 预算 · 已转标题索引')
                        : inst.compatibilityFallback
                          ? uiText('兼容回退')
                          : uiText('全文内联')
                    return (
                      <div key={folder.key} className="workspace-context-item">
                        <div className="workspace-context-item-main">
                          <span className="workspace-context-item-name" data-hbs-tooltip={folder.workspacePath ? `${folder.workspacePath}/${inst.fileName ?? 'AGENTS.md'}` : name}>
                            {name}
                          </span>
                          <span className="workspace-context-item-right">
                            <span className="workspace-context-badge" data-tone={inst.mode === 'index' ? 'warning' : undefined}>
                              {modeBadge}
                            </span>
                            <span className="workspace-context-row-tokens">~{inst.estimatedTokens.toLocaleString()}</span>
                            {inst.present && (
                              <button type="button" className="workspace-context-open-btn" onClick={() => openInstructionsFile(folder)}>
                                {uiText('打开文件')}
                              </button>
                            )}
                          </span>
                        </div>
                        {inst.excerpt && <div className="workspace-context-item-sub">{inst.excerpt}</div>}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="workspace-context-group">
              {groupHeader('memory', uiText('项目记忆'), memoryBreakdown.length, memoryTokens)}
              {expanded.memory && (
                <div className="workspace-context-items">
                  {memoryBreakdown.map(({ folder, enabled, activeTokens, storedTokens }) => (
                    <div key={folder.key} className="workspace-context-item">
                      <div className="workspace-context-item-main">
                        <span className="workspace-context-item-name">
                          {folder.sessionId ? `${folder.folderName} (Worktree)` : folder.folderName}
                        </span>
                        <span className="workspace-context-item-right">
                          {!enabled && storedTokens > 0 && (
                            <span className="workspace-context-badge">
                              {uiText('已停用 · 保留 ~{{tokens}} tok', { tokens: storedTokens.toLocaleString() })}
                            </span>
                          )}
                          <span className="workspace-context-row-tokens">~{activeTokens.toLocaleString()}</span>
                          {(storedTokens > 0 || folder.memory.status === 'ready') && (
                            <button type="button" className="workspace-context-open-btn" onClick={() => openMemoryFile(folder)}>
                              {uiText('打开文件')}
                            </button>
                          )}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {skillItems.length > 0 && (
              <div className="workspace-context-group">
                {groupHeader('skills', uiText('工作区技能'), skillItems.length, skillTokens)}
                {expanded.skills && (
                  <div className="workspace-context-items">
                    {skillItems.map(skill => (
                      <div key={skill.key} className="workspace-context-item">
                        <div className="workspace-context-item-main">
                          <span className="workspace-context-item-name" data-hbs-tooltip={skill.description}>
                            {skill.name}
                          </span>
                          <span className="workspace-context-item-right">
                            {skill.pluginName && <span className="workspace-context-badge">{skill.pluginName}</span>}
                            <span className="workspace-context-row-tokens">
                              {skill.enabled ? `~${skill.tokens.toLocaleString()}` : `0 (~${skill.storedTokens.toLocaleString()})`}
                            </span>
                            {(skill.relativePath || skill.body || skill.description) && (
                              <button
                                type="button"
                                className="workspace-context-open-btn"
                                onClick={() => {
                                  void openInternalPreview({
                                    id: `skill:${skill.key}`,
                                    displayName: `${skill.rawName} · SKILL.md`,
                                    mimeType: 'text/markdown',
                                    fallbackText: skill.body ?? `# ${skill.rawName}\n\n${skill.description}`,
                                    folderPath: skill.relativePath ? skill.folder.workspacePath : undefined,
                                    relativePath: skill.relativePath,
                                    statusBadge: skill.folder.folderName,
                                  })
                                }}
                              >
                                {uiText('打开文件')}
                              </button>
                            )}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {pinnedAndMcpItems.length > 0 && (
              <div className="workspace-context-group">
                {groupHeader('pinned', uiText('固定文档与 MCP'), pinnedAndMcpItems.length, pinnedTokens)}
                {expanded.pinned && (
                  <div className="workspace-context-items">
                    {pinnedAndMcpItems.map(item => (
                      <div key={item.key} className="workspace-context-item">
                        <div className="workspace-context-item-main">
                          <span className="workspace-context-item-name">{item.name}</span>
                          <span className="workspace-context-item-right">
                            <span className="workspace-context-badge">{item.badge}</span>
                            {item.tokens > 0 && <span className="workspace-context-row-tokens">~{item.tokens.toLocaleString()}</span>}
                            {item.kind === 'doc' && !item.missing && item.source !== 'folder-list' && (
                              <button
                                type="button"
                                className="workspace-context-open-btn"
                                onClick={() => {
                                  void openInternalPreview({
                                    id: item.key,
                                    displayName: item.docPath.split('/').at(-1) ?? item.docPath,
                                    mimeType: /\.mdx?$/iu.test(item.docPath) ? 'text/markdown' : 'text/plain',
                                    fallbackText: item.folder.pinnedDocuments.content ?? '',
                                    folderPath: item.folder.workspacePath || undefined,
                                    relativePath: item.docPath,
                                    statusBadge: item.folder.folderName,
                                  })
                                }}
                              >
                                {uiText('打开文件')}
                              </button>
                            )}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {(error || snapshot?.folders.some(folder => folder.error)) && (
        <div className="workspace-context-error" role="alert">
          <span>{error ?? snapshot?.folders.find(folder => folder.error)?.error}</span>
          <button type="button" aria-label={uiText('重试')} disabled={busy} onClick={() => setRefreshTick(value => value + 1)}>
            <RefreshCw size={13} />
          </button>
        </div>
      )}

      {children}
      {onPreviewInAgent && (
        <div className="workspace-context-footer">
          <button type="button" className="workspace-context-link" disabled={busy} onClick={onPreviewInAgent}>
            {uiText('在智能体「上下文」中预览 ›')}
          </button>
        </div>
      )}
      {previewItems && (
        <Suspense fallback={null}>
          <LazyWorkbenchFilePreviewDialog
            items={previewItems}
            screenLabel={uiText('工作区上下文')}
            overlayZIndex={10000}
            onClose={() => setPreviewItems(null)}
          />
        </Suspense>
      )}
    </section>
  )
}
