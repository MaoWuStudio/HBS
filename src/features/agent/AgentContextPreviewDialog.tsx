// SPDX-License-Identifier: MPL-2.0
import { Suspense, lazy, useEffect, useId, useState } from 'react'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { createPortal } from 'react-dom'
import { Check, Copy, Info, WrapText } from 'lucide-react'
import { ConfigurationTemplate } from '@/frontends/default/templates/ConfigurationTemplate'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './AgentContextPreviewDialog.css'

const LazyMarkdownContent = lazy(() =>
  import('@/components/content/MarkdownContent').then(module => ({
    default: module.MarkdownContent,
  })),
)

export interface AgentContextPreviewDetailGroup {
  title?: string
  items?: readonly {
    label: string
    meta?: string
    sub?: string
  }[]
  note?: string
}

export interface AgentContextPreviewEntry {
  id: string
  title: string
  content?: string
  markdownContent?: string
  contentFormat?: 'markdown' | 'code' | 'plain'
  estimatedTokens?: number
  attributedBadge?: string
  statusBadge?: { label: string; tone?: 'ready' | 'warning' | 'muted' }
  summary?: string
  groups?: readonly AgentContextPreviewDetailGroup[]
}

export type AgentContextPreviewDialogKind = 'runtime' | 'model-tuning' | 'tools' | 'skills' | 'mcp' | 'plugins' | 'subagents' | 'workspace' | 'approval' | 'compaction'

export function AgentContextPreviewDialog({
  kind,
  entries,
  initialSelectedId,
  omissions = [],
  onClose,
  onManageTools,
  headerAction,
}: {
  kind: Exclude<AgentContextPreviewDialogKind, 'model-tuning'>
  entries: readonly AgentContextPreviewEntry[]
  initialSelectedId?: string
  omissions?: readonly string[]
  onClose: () => void
  onManageTools?: () => void
  headerAction?: { label: string; onClick: () => void }
}) {
  const text = usePrototypeText()
  const title = text(
    kind === 'runtime'
      ? '运行时指令'
      : kind === 'skills'
        ? '技能目录'
        : kind === 'mcp'
          ? 'MCP 服务'
          : kind === 'plugins'
            ? '插件'
            : kind === 'subagents'
              ? '子智能体'
              : kind === 'workspace'
                ? '工作区上下文'
                : kind === 'approval'
                  ? '自动审批（批准代理）'
                  : kind === 'compaction'
                    ? '上下文压缩提示词'
                    : '工具定义',
  )
  const detailsId = useId()
  const scope = omissions.map(reason => text(reason)).join('\n')
  const action = headerAction ?? (kind === 'tools' && onManageTools ? { label: text('管理工具'), onClick: onManageTools } : undefined)
  useNativeSurfaceOverlay(true)

  return createPortal(<ConfigurationTemplate values={{ v: {
    edShow: true, edLabel: title, edCrumb: title, edClose: onClose, edDocumentFill: true, edShowDoc: true,
    edHeadActs: action ? [{ label: action.label, click: action.onClick, fg: 'var(--text-secondary)', bg: 'transparent', bd: '1px solid var(--border-strong)' }] : [],
  } }} slots={{
    EditorTag: () => scope ? <>
      <button type="button" className="hbs-context-preview-info" aria-label={text('预览范围')} aria-describedby={detailsId} data-hbs-tooltip={scope}><Info size={14} aria-hidden="true" /></button>
      <span id={detailsId} className="hbs-context-preview-sr">{scope}</span>
    </> : null,
    EditorDocument: () => <AgentContextPreviewBody title={title} entries={entries} initialSelectedId={initialSelectedId} />,
  }} />, document.body)
}

export function AgentContextPreviewBody({ title, entries, initialSelectedId }: {
  title: string
  entries: readonly AgentContextPreviewEntry[]
  initialSelectedId?: string
}) {
  const text = usePrototypeText()
  const [selectedId, setSelectedId] = useState(initialSelectedId ?? entries[0]?.id)
  const [wrap, setWrap] = useState(true)
  const [viewMode, setViewMode] = useState<'render' | 'source'>('render')
  const [copyError, setCopyError] = useState(false)
  const selected = entries.find(entry => entry.id === selectedId) ?? entries[0]
  useEffect(() => { setViewMode('render') }, [selected?.id])
  const sourceContent = selected?.content ?? ''
  const richMarkdown = selected?.markdownContent ?? (selected?.contentFormat === 'markdown' ? sourceContent : undefined)
  const copyTarget = richMarkdown !== undefined && viewMode === 'render' ? richMarkdown : sourceContent
  const { copied, copy } = useCopyFeedback(copyTarget)
  const isStructured = Boolean(selected && (selected.groups?.length || selected.statusBadge || selected.summary) && selected.content === undefined)

  return <div className="hbs-context-preview">
    <nav className="hbs-context-preview-list" aria-label={title}>
      {entries.map(entry => <button key={entry.id} type="button" aria-pressed={entry.id === selected?.id} onClick={() => { setSelectedId(entry.id); setCopyError(false) }}>
        <span>{entry.title}</span>
        {entry.estimatedTokens !== undefined
          ? <span className="hbs-context-preview-tokens">~{entry.estimatedTokens.toLocaleString()} tok</span>
          : entry.attributedBadge
            ? <span className="hbs-context-preview-badge">{entry.attributedBadge}</span>
            : null}
      </button>)}
    </nav>
    <div className="hbs-context-preview-content" key={selected?.id}>
      {!selected ? (
        <p className="hbs-context-preview-empty">{text('暂无内容')}</p>
      ) : isStructured ? (
        <div className="hbs-context-preview-structured">
          {(selected.statusBadge || selected.summary) && (
            <div className="hbs-context-preview-head">
              <span className="hbs-context-preview-head-title">{selected.title}</span>
              {selected.statusBadge && (
                <span className="hbs-context-preview-pill" data-tone={selected.statusBadge.tone ?? 'muted'}>
                  {selected.statusBadge.label}
                </span>
              )}
              {selected.summary && <p className="hbs-context-preview-summary">{selected.summary}</p>}
            </div>
          )}
          {selected.groups?.map((group, groupIndex) => (
            <section key={groupIndex} className="hbs-context-preview-group">
              {group.title && <h4 className="hbs-context-preview-group-title">{group.title}</h4>}
              {group.items && group.items.length > 0 && (
                <div className="hbs-context-preview-items">
                  {group.items.map((item, itemIndex) => (
                    <div key={itemIndex} className="hbs-context-preview-item">
                      <div className="hbs-context-preview-item-main">
                        <span className="hbs-context-preview-item-label">{item.label}</span>
                        {item.meta && <span className="hbs-context-preview-item-meta">{item.meta}</span>}
                      </div>
                      {item.sub && <div className="hbs-context-preview-item-sub">{item.sub}</div>}
                    </div>
                  ))}
                </div>
              )}
              {group.note && <p className="hbs-context-preview-note">{group.note}</p>}
            </section>
          ))}
        </div>
      ) : (
        <>
          <div className="hbs-context-preview-actions">
            {richMarkdown !== undefined && (
              <div role="group" aria-label={text('渲染')} className="hbs-context-preview-mode-switch">
                <button type="button" className="hbs-context-preview-mode-btn" aria-pressed={viewMode === 'render'} onClick={() => setViewMode('render')}>
                  {text('渲染')}
                </button>
                <button type="button" className="hbs-context-preview-mode-btn" aria-pressed={viewMode === 'source'} onClick={() => setViewMode('source')}>
                  {text('原文')}
                </button>
              </div>
            )}
            {(richMarkdown === undefined || viewMode === 'source') && (
              <button type="button" aria-label={text('自动换行')} data-hbs-tooltip={text('自动换行')} aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={16} aria-hidden="true" /></button>
            )}
            <button type="button" aria-label={text(copied ? '已复制' : '复制原文')} data-hbs-tooltip={text(copied ? '已复制' : '复制原文')} data-copied={copied ? '' : undefined}
              onClick={() => { setCopyError(false); void copy(() => navigator.clipboard.writeText(copyTarget)).catch(() => setCopyError(true)) }}>
              {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
            </button>
          </div>
          {richMarkdown !== undefined && viewMode === 'render' ? (
            <div className="hbs-context-preview-markdown">
              <Suspense fallback={<pre className="hbs-context-preview-source" data-wrap>{richMarkdown}</pre>}>
                <LazyMarkdownContent text={richMarkdown} filePreview />
              </Suspense>
            </div>
          ) : (
            <pre className="hbs-context-preview-source" data-wrap={wrap}>{sourceContent}</pre>
          )}
        </>
      )}
      {copyError && <p role="status">{text('复制失败，请重试。')}</p>}
    </div>
  </div>
}
