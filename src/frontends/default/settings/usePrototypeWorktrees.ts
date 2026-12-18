// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { ManagedWorktree, WorktreeManagementSnapshot, WorktreePreferences } from '@shared/workspace/worktreeManagement'
import { useWorkbenchStore } from '@/store'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { prototypeInputValue } from '@/features/agent/prototypeAgentResources'
import type { PrototypeFormBlockInput, PrototypeFormValues } from '@/features/configuration/prototypeFormModel'
import { refreshWorktreeRegistry } from '@/features/workspace/useWorktreeRegistryBridge'
import { selectWorkspaceAcrossSurfaces } from '@/features/workspace/workspaceSurfaceSync'
import { usePrototypeUi } from '../shell/PrototypeUi'

export function usePrototypeWorktrees(active: boolean) {
  const uiText = usePrototypeText(), ui = usePrototypeUi(), navigate = useNavigate()
  const workspaces = useWorkbenchStore((state) => state.workspaces), current = useWorkbenchStore((state) => state.currentWorkspace), sessions = useWorkbenchStore((state) => state.sessions)
  const [snapshot, setSnapshot] = useState<WorktreeManagementSnapshot | null>(null)
  const [preferences, setPreferences] = useState<(WorktreePreferences & { resolvedRootPath: string }) | null>(null)
  const [rootDraft, setRootDraft] = useState(''), [keepDraft, setKeepDraft] = useState('15')
  const [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ branch: string; baseRef: string } | null>(null)
  const pending = useRef(false), epoch = useRef(0)
  const workspace = current ?? workspaces[0]
  const workspacePath = workspace?.path
  const refresh = useCallback(async () => {
    const request = ++epoch.current
    const readPreferences = window.workbench.getWorktreePreferences().then(prefs => {
      if (request !== epoch.current) return
      setPreferences(prefs); setRootDraft(prefs.rootPath ?? ''); setKeepDraft(String(prefs.keepCount)); setSettingsError(null)
    }, failure => {
      if (request !== epoch.current) return
      setPreferences(null); setSettingsError(failure instanceof Error ? failure.message : String(failure))
    })
    const readList = (workspacePath ? window.workbench.readWorkspaceWorktrees({ workspacePath }) : Promise.resolve(null)).then(next => {
      if (request === epoch.current) { setSnapshot(next); setError(null) }
    }, failure => { if (request === epoch.current) throw failure })
    await Promise.all([readPreferences, readList])
  }, [workspacePath])
  useEffect(() => {
    setSnapshot(null); setDraft(null); setError(null); setSettingsError(null)
    if (!active) return
    const read = () => { void refresh().catch((failure) => setError(failure instanceof Error ? failure.message : String(failure))) }
    read(); const stop = window.workbench.onWorktreesChanged(read)
    return () => { epoch.current += 1; stop() }
  }, [active, refresh])
  const run = async (operation: () => Promise<void>) => {
    if (pending.current) return
    pending.current = true; setBusy(true); setError(null)
    try { await operation() } catch (failure) { const message = failure instanceof Error ? failure.message : String(failure); setError(message) }
    finally { pending.current = false; setBusy(false) }
  }
  const save = (input: Partial<WorktreePreferences>) => run(async () => { const saved = await window.workbench.setWorktreePreferences(input); setPreferences(saved); setRootDraft(saved.rootPath ?? ''); setKeepDraft(String(saved.keepCount)) })
  const remove = (entry: ManagedWorktree) => run(async () => {
    if (!workspacePath || !await ui.confirm({ title: uiText('移除工作树'), body: uiText('将移除工作树目录「{{name}}」，目录内未提交的文件修改无法恢复。分支和会话记录会保留。', { name: entry.name }), label: uiText('移除') })) return
    await window.workbench.removeWorkspaceWorktree({ workspacePath, worktreeId: entry.id }); await refreshWorktreeRegistry(); await refresh()
  })
  const create = () => run(async () => {
    if (!workspacePath || !draft) return
    await window.workbench.createWorkspaceWorktree({ workspacePath, branch: draft.branch.trim(), baseRef: draft.baseRef.trim() || 'HEAD' })
    setDraft(null); await refreshWorktreeRegistry(); await refresh()
  })
  const blocks: PrototypeFormBlockInput[] = [
    { title: 'Worktrees', isCard: true, cfgOut: true, cfgClick: () => { void run(() => window.workbench.openWorktreeConfiguration()) }, rows: [
      { label: uiText('工作树根目录'), desc: uiText('新建工作树放在哪里，留空用默认位置'), isInput: true, dval: rootDraft, ph: preferences?.resolvedRootPath ?? '', inputW: '250px', locked: busy || !preferences, input: (event) => setRootDraft(event.currentTarget.value), blur: () => { const value = rootDraft.trim() || null; if (value !== preferences?.rootPath) void save({ rootPath: value }) } },
      { label: uiText('创建前先拉上游更新'), desc: uiText('开新工作树时先 fetch，让新分支从最新的远端分叉'), isToggle: true, on: preferences?.fetchBeforeCreate ?? false, locked: busy || !preferences, click: () => { if (preferences) void save({ fetchBeforeCreate: !preferences.fetchBeforeCreate }) } },
      { label: uiText('自动清理旧工作树'), desc: uiText('超过下面这个数量后，最旧的空闲工作树会被自动清理'), isToggle: true, on: preferences?.autoCleanup ?? false, locked: busy || !preferences, click: () => { if (preferences) void save({ autoCleanup: !preferences.autoCleanup }) } },
      preferences?.autoCleanup ? { label: uiText('保留数量'), isInput: true, dval: keepDraft, inputW: '76px', locked: busy || !preferences, input: (event) => setKeepDraft(event.currentTarget.value), blur: () => { const value = keepDraft.trim() ? Number(keepDraft) : Number.NaN; if (value !== preferences?.keepCount) void save({ keepCount: value }) } } : { label: uiText('保留数量'), labelColor: 'var(--text-faint)', isRO: true, roValue: keepDraft, roColor: 'var(--text-faint)' },
    ] },
    { title: uiText('当前工作树'), titleAct: snapshot?.isGitRepo && preferences ? uiText('＋ 新建') : undefined, titleActClick: snapshot?.isGitRepo && preferences ? () => setDraft({ branch: '', baseRef: 'HEAD' }) : undefined, isList: true, isEmpty: !workspacePath || Boolean(snapshot && !snapshot.worktrees.length), emptyText: uiText(!workspacePath ? '请先选择工作区' : snapshot && !snapshot.isGitRepo ? '这个工作区不是 Git 仓库' : '当前没有工作树'), items: snapshot?.worktrees.map((entry) => ({
      title: entry.main ? uiText('主工作区') : sessions.find((session) => session.id === entry.sessionId)?.title ?? entry.name,
      sub: `${entry.path}　⑂ ${entry.branch}`, meta: entry.dirtyCount === null ? uiText('变更状态不可用') : entry.dirtyCount ? uiText('{{count}} 处修改', { count: entry.dirtyCount }) : uiText('干净'), metaColor: entry.dirtyCount ? 'var(--warning-text)' : 'var(--text-faint)', avatarText: entry.main ? '★' : '○', avatarBg: 'transparent', avatarColor: entry.main ? 'var(--accent)' : 'var(--text-faint)',
      btns: entry.main ? [] : [{ label: uiText('打开 ›'), click: () => { void run(async () => { await refreshWorktreeRegistry(); const registered = useWorkbenchStore.getState().workspaces.find((workspace) => workspace.path === entry.path); if (!registered) throw new Error(uiText('请先将该 Git 工作树加入工作区')); await selectWorkspaceAcrossSurfaces(registered, { persistSessionPreference: false }); navigate('/files') }) } }, { label: uiText('移除'), variant: 'danger' as const, click: () => { void remove(entry) } }],
    })) ?? [] },
    ...(settingsError || snapshot?.metadataIssues?.length ? [{ isNote: true, note: uiText('部分工作树配置或目录不可读。已保留原数据，可以打开配置文件检查。'), noteBg: 'var(--warning-soft)' }] : []),
    ...(error ? [{ isNote: true, note: error, noteBg: 'var(--warning-soft)' }] : !snapshot && workspacePath ? [{ isNote: true, note: uiText('正在读取工作树…') }] : []),
  ]
  const action = (label: string, click: () => void, primary = false) => ({ label, click, w: primary ? 500 : 400, fg: primary ? 'var(--accent-contrast)' : 'var(--text-secondary)', bg: primary ? 'var(--accent)' : 'transparent', bd: primary ? 'none' : '1px solid var(--border-strong)' })
  const values: PrototypeFormValues = {
    edShow: Boolean(draft), edClose: () => { if (!pending.current) setDraft(null) }, edCrumb: uiText('新建工作树'), edTag: workspace?.name, edShowMeta: true, edHasFoot: false,
    edMetas: draft ? [{ label: uiText('分支'), isLine: true, text: draft.branch, ph: uiText('现有分支或新分支名称'), change: (event) => setDraft({ ...draft, branch: prototypeInputValue(event) }) }, { label: uiText('起点'), isLine: true, text: draft.baseRef, ph: 'HEAD', change: (event) => setDraft({ ...draft, baseRef: prototypeInputValue(event) }) }] : [],
    edHasNote: true, edNote: error ?? uiText('现有分支直接检出；新分支从所选起点创建。'), edNoteBg: error ? 'var(--warning-soft)' : 'var(--accent-soft)',
    edHeadActs: [action(uiText('取消'), () => { if (!pending.current) setDraft(null) }), action(busy ? uiText('正在创建…') : uiText('创建'), () => { void create() }, true)],
  }
  return { blocks, values }
}
