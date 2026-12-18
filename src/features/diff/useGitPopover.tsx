// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { useWorkspaceGitReview } from '@/features/diff/useWorkspaceGitReview'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { GitChangesTemplate, type GitChangesTemplateValues } from './GitChangesTemplate'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { normalizePathKey } from '@/features/workspace/workspaceDisplayNames'
import { WorkspaceGitSyncPanel } from './WorkspaceGitSyncPanel'

export interface GitPopoverPort {
  openFile(path: string): Promise<boolean>
  branches(): Promise<string[]>
  switchBranch(branch:string,create:boolean): Promise<{success:boolean;message:string}>
  branchChanged(branch:string): void
  notify(message:string): void
}
export type GitPopoverAnchor = Pick<HTMLElement,'getBoundingClientRect'|'contains'>
export function useGitPopover({ review, workspacePath, onOpenChange, port, readOnly=false }: { review: ReturnType<typeof useWorkspaceGitReview>; workspacePath: string; onOpenChange?: (open: boolean) => void;port:GitPopoverPort;readOnly?:boolean }) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const [position, setPosition] = useState<{ left: number; bottom: number; maxHeight: number } | null>(null)
  const [message, setMessage] = useState('')
  const [includePending, setIncludePending] = useState(false)
  const [branchOpen, setBranchOpen] = useState(false)
  const [branchQuery, setBranchQuery] = useState('')
  const [branches, setBranches] = useState<string[]>([])
  const [branchBusy, setBranchBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const anchor = useRef<Pick<HTMLElement, 'getBoundingClientRect' | 'contains'> | null>(null)
  const generation = useRef(0)
  const owner = useRef(workspacePath)
  owner.current = workspacePath
  const open = useCallback((element?: Pick<HTMLElement, 'getBoundingClientRect' | 'contains'>) => {
    generation.current += 1
    const rect = element?.getBoundingClientRect()
    anchor.current = element ?? null
    const top = rect?.top ?? window.innerHeight - 40
    setPosition({ left: Math.max(8, Math.min(rect?.left ?? window.innerWidth - 396, window.innerWidth - 380)), bottom: Math.max(8, window.innerHeight - top + 6), maxHeight: Math.max(160, top - 18) })
    setBranchOpen(false); setError(null)
    onOpenChange?.(true)
  }, [onOpenChange])
  const close = useCallback(() => { generation.current += 1; setPosition(null); onOpenChange?.(false) }, [onOpenChange])
  useNativeSurfaceOverlay(Boolean(position), () => Array.from(root.current?.children ?? []))
  useEffect(() => {
    if (!position) return
    const outside = (event: MouseEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target) && !anchor.current?.contains(event.target)) close() }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('mousedown', outside); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', key) }
  }, [position, close])
  useEffect(() => { close(); setMessage(''); setBranches([]); setBranchQuery(''); setError(null) }, [workspacePath, close])
  useEffect(() => {
    if (!position || !workspacePath) return
    let disposed = false
    void port.branches().then((next) => { if (!disposed) setBranches(next) }).catch((failure) => { if (!disposed) setError(String(failure)) })
    return () => { disposed = true }
  }, [position, workspacePath, port])
  const switchBranch = async (branch: string, create = false) => {
    if (readOnly || branchBusy || review.busy || review.loading || !branch.trim()) return
    const request = generation.current
    setBranchBusy(true); setError(null)
    try {
      const result = await port.switchBranch(branch.trim(), create)
      if (!result.success) { if (owner.current === workspacePath && generation.current === request) setError(result.message); return }
      port.branchChanged(branch.trim())
      if (owner.current !== workspacePath || generation.current !== request) return
      setBranchOpen(false); setBranchQuery('')
      await review.refresh()
      const next = await port.branches()
      if (owner.current === workspacePath && generation.current === request) setBranches(next)
    } catch (failure) { if (owner.current === workspacePath && generation.current === request) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBranchBusy(false) }
  }
  const snapshot = review.snapshot && normalizePathKey(review.snapshot.workspacePath) === normalizePathKey(workspacePath) ? review.snapshot : null
  const accepted = snapshot?.files.filter((file) => file.staged) ?? []
  const pending = snapshot?.files.filter((file) => file.unstaged) ?? []
  const sum = (state: 'staged' | 'unstaged', key: 'additions' | 'deletions') => (snapshot?.files ?? []).reduce((total, file) => total + (file[state]?.[key] ?? 0), 0)
  const canCommit = !readOnly && !review.busy && !review.loading && !branchBusy && !review.syncState?.operation && Boolean(accepted.length || includePending && pending.length)
  const canPush = !readOnly && !review.busy && !review.loading && !branchBusy && Boolean(snapshot?.head)
  const commit = async (push: boolean) => { const request = generation.current; if (canCommit && await review.commit({ message, includeUnstaged: includePending, push }) && owner.current === workspacePath && generation.current === request) { setMessage(''); close() } }
  const branchHits = branches.filter((name) => !branchQuery || name.toLowerCase().includes(branchQuery.toLowerCase()))
  const values: GitChangesTemplateValues = {
    gitSyncPanel: snapshot ? <WorkspaceGitSyncPanel key={workspacePath} review={review} readOnly={readOnly} branchBusy={branchBusy} openFile={async path => { const opened = await port.openFile(path); if (opened) close(); return opened }} /> : null,
    gitPopLeft: position?.left, chipBottom: position?.bottom, popMaxH: position?.maxHeight,
    ctxBranchName: snapshot ? snapshot.branch || uiText('分离 HEAD') : '—', gitBranchDdOpen: branchOpen, gitBranchDdToggle: () => setBranchOpen((value) => !value), gitBranchDdClose: () => setBranchOpen(false), branchQVal: branchQuery, branchQInput: (event) => setBranchQuery((event.currentTarget as HTMLInputElement).value), branchQPh: uiText('搜索或输入新分支名称…'),
    gitBranchRows: branchHits.map((name) => ({ name, active: name === snapshot?.branch, hasDirty: name === snapshot?.branch && Boolean(snapshot?.files.length), dirty: uiText('{{count}} 个未提交文件', { count: snapshot?.files.length ?? 0 }), pick: () => { void switchBranch(name) } })), branchNoHit: !branchHits.length,
    gitBranchNew: () => { if (branchQuery.trim()) void switchBranch(branchQuery, true); else root.current?.querySelector<HTMLInputElement>('input')?.focus() },
    gitWtNote: workspacePath, gitMsgVal: message, gitMsgInput: (event) => setMessage((event.currentTarget as HTMLTextAreaElement).value),
    gitRuleNote: error || (review.notice ? <>
      <div className="workspace-git-outcome" role="status">{review.notice}</div>
      {review.error && <details className="workspace-git-diagnostic"><summary>{t('gitSync.errorDetails')}</summary><pre>{review.error}</pre></details>}
    </> : review.error) || (snapshot?.outsideWorkspaceStagedFiles ? uiText('{{count}} 个工作区外已暂存文件保持暂存。', { count: snapshot.outsideWorkspaceStagedFiles }) : uiText('留空由 AI 根据本次变更生成提交摘要')), gitRuleColor: error || review.error && !review.notice ? 'var(--danger)' : 'var(--text-faint)', gitRuleLink: false,
    gitHasTotals: Boolean(snapshot?.files.length), gitTotalAdd: `+${sum('staged', 'additions') + (includePending ? sum('unstaged', 'additions') : 0)}`, gitTotalDel: `−${sum('staged', 'deletions') + (includePending ? sum('unstaged', 'deletions') : 0)}`,
    // 非仓库时永远不会有 snapshot，不加这一支这里会一直停在「正在读取变更…」。
    gitClean: !snapshot?.files.length, gitCleanText: review.notGitRepo ? uiText('这个工作区不是 Git 仓库') : !snapshot ? review.error || uiText('正在读取变更…') : review.loading ? uiText('正在读取变更…') : uiText('工作树没有未提交变更'),
    // 干净时不出两条「0 个文件」：和上面的合计行同一个判据（母版 gitScopes 在 clean 时为空）。
    gitScopes: !snapshot?.files.length ? [] : [
      { label: uiText('已采纳 · {{count}} 个文件', { count: accepted.length }), on: true, disabled: true, tooltip: uiText('已采纳的变更将一起提交；在 Diff 中撤销采纳可移出本次提交。'), boxBd: 'var(--accent)', boxBg: 'var(--accent)', color: 'var(--text-primary)', add: `+${sum('staged', 'additions')}`, del: `−${sum('staged', 'deletions')}` },
      { label: uiText('包括未采纳 · {{count}} 个文件', { count: pending.length }), on: includePending, boxBd: includePending ? 'var(--accent)' : 'var(--border-strong)', boxBg: includePending ? 'var(--accent)' : 'transparent', color: 'var(--text-primary)', add: `+${sum('unstaged', 'additions')}`, del: `−${sum('unstaged', 'deletions')}`, toggle: () => { if (!review.busy) setIncludePending((value) => !value) } },
    ], gitSessShow: false,
    gitActions: [
      { label: review.busy ? uiText('处理中…') : t('prototype.workbenchData.commit'), off: !canCommit, cursor: canCommit ? 'pointer' : 'default', color: canCommit ? 'var(--text-primary)' : 'var(--text-faint)', iconColor: 'var(--text-tertiary)', d: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z', d2: 'M2 12h6M16 12h6', kbd: '', click: () => { void commit(false) } },
      // Ctrl+Enter 由下面弹层根节点的 onKeyDown 接住，标签照母版写出来。
      { label: uiText('提交并推送'), off: !canCommit, cursor: canCommit ? 'pointer' : 'default', color: canCommit ? 'var(--text-primary)' : 'var(--text-faint)', iconColor: canCommit ? 'var(--accent)' : 'var(--text-tertiary)', d: 'M12 19V5', d2: 'm5 12 7-7 7 7', kbd: 'Ctrl+⏎', click: () => { void commit(true) } },
      { label: uiText('推送'), off: !canPush, cursor: canPush ? 'pointer' : 'default', color: canPush ? 'var(--text-primary)' : 'var(--text-faint)', iconColor: 'var(--text-tertiary)', d: 'M12 19V5', d2: 'm5 12 7-7 7 7', kbd: '', click: () => { if (canPush) void review.push() } },
    ], prOn: false, gitPrOn: false,
  }
  const popup = position && createPortal(<div ref={root} role="dialog" aria-label={uiText('变更与提交')} onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.stopPropagation(); void commit(true) } }}>
    <GitChangesTemplate values={values} />
  </div>, document.body)
  return { open, close, popup, isOpen: Boolean(position), values }
}
