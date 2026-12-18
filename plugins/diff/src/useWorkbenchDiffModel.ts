// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import { parseUnifiedDiff, type ParsedDiffLine } from '../../../shared/diff/diffParser'
import { buildExpandedGapLines,computeDiffHunkGaps,diffGapKey } from './diffGaps'
import { useWorkspaceGitReview } from './useWorkspaceGitReview'
import type { WorkspaceGitReviewFile } from '@hongbaoshu/frontend-api/plugin'
import type { DiffPageTemplateValues } from './templates/DiffPageTemplate'
import type { DiffSidebarTemplateValues } from './templates/DiffSidebarTemplate'
import type { WorkbenchDockTemplateValues } from './templates/CompactDiffTemplate'
import { useWorkbenchSyntaxTokens, type WorkbenchSyntaxToken } from './useWorkbenchSyntaxTokens'
import { useDiffEnvironment,usePrototypeText } from './environment'
import { codeViewWrapValues } from '../../../shared/ui/codeViewWrap'
const normalizePath = (value: string) => value.replace(/\\/gu, '/').replace(/^\.\//u, '').toLowerCase()
/** 元信息条的语言名，沿用母版的判别表。 */
const DIFF_LANGUAGE_LABELS: readonly (readonly [RegExp, string])[] = [
  [/\.tsx?$/iu, 'TypeScript'], [/\.jsx?$/iu, 'JavaScript'], [/\.css$/iu, 'CSS'],
  [/\.json$/iu, 'JSON'], [/\.md$/iu, 'Markdown'],
]
function describeDiffLanguage(path: string): string | null {
  return DIFF_LANGUAGE_LABELS.find(([pattern]) => pattern.test(path))?.[1] ?? null
}
/** 侧栏每组先给一批，之后每次再放一批。 */
const DIFF_GROUP_BASE_ROWS = 8
const DIFF_GROUP_STEP_ROWS = 10
/** 两个弹层都是 FileContextMenuTemplate 画的，母版给它标了这个；比编号类名稳，母版改了顺序也不会挪位。 */
export const DIFF_MENU_REGION = '[data-screen-label="文件右键菜单"]'
const lineValue = (line: ParsedDiffLine | null, tokens?: readonly WorkbenchSyntaxToken[]) => ({
  oldNum: line?.leftNum ?? '', newNum: line?.rightNum ?? '',
  bg: line?.type === 'add' ? 'var(--success-soft)' : line?.type === 'del' ? 'var(--danger-soft)' : 'transparent',
  bar: line?.type === 'add' ? 'var(--success)' : line?.type === 'del' ? 'var(--danger)' : 'transparent',
  signColor: line?.type === 'add' ? 'var(--success)' : line?.type === 'del' ? 'var(--danger)' : 'var(--text-faint)',
  sign: line?.type === 'add' ? '+' : line?.type === 'del' ? '−' : '', tokens: tokens ?? [{ c: 'var(--text-primary)', s: line?.content ?? '' }],
})
function splitRows(lines: readonly ParsedDiffLine[], tokens: ReadonlyMap<ParsedDiffLine, readonly WorkbenchSyntaxToken[]>) {
  const rows: Array<{ left: ParsedDiffLine | null; right: ParsedDiffLine | null }> = []
  for (let index = 0; index < lines.length;) {
    if (lines[index].type === 'context') { rows.push({ left: lines[index], right: lines[index] }); index += 1; continue }
    const removed: ParsedDiffLine[] = []
    const added: ParsedDiffLine[] = []
    while (index < lines.length && lines[index].type !== 'context') {
      if (lines[index].type === 'del') removed.push(lines[index]); else added.push(lines[index])
      index += 1
    }
    for (let i = 0; i < Math.max(removed.length, added.length); i += 1) rows.push({ left: removed[i] ?? null, right: added[i] ?? null })
  }
  return rows.map(({ left, right }) => {
    const l = lineValue(left, left ? tokens.get(left) : undefined), r = lineValue(right, right ? tokens.get(right) : undefined)
    return { lNum: l.oldNum, rNum: r.newNum, lBg: l.bg, rBg: r.bg, lBar: l.bar, rBar: r.bar, lSign: l.sign, rSign: r.sign, lTokens: l.tokens, rTokens: r.tokens }
  })
}

/** One Git review owner feeds the prototype's compact and full-page structures. */
export function useWorkbenchDiffModel({ visible, onCommit, splitAvailable = true }: { visible: boolean; summaryVisible?: boolean; onCommit?: (anchor?: HTMLElement) => void;
  /** 停靠面板的正文只画内联（而且 420px 里并排本来也没法看）。顶栏结构两态共用，所以那颗「并排」不藏、改置灰。 */
  splitAvailable?: boolean }) {
  const uiText = usePrototypeText()
  const env = useDiffEnvironment()
  const requested = env.context
  const workspacePath = requested.workspacePath ?? ''
  const sessionTitle = requested.sessionTitle
  const sessionFocus = requested.sessionFocus ?? {}
  const review = useWorkspaceGitReview(visible)
  const snapshot = review.snapshot
  const fullReviewVisible = visible
  const theme = { resolvedThemePreset: env.theme }
  const summary = { value: snapshot, error: review.error }
  const gitPopover = { open: (anchor?: HTMLElement) => { const rect=anchor?.getBoundingClientRect(); void env.action({ type:'open-git', ...(rect ? { anchor:{left:rect.left,top:rect.top,width:rect.width,height:rect.height} } : {}) }) }, popup: null }
  const [selectedPath, setSelectedPath] = useState(requested.selectedPath ?? '')
  const [scope, setScope] = useState<'session' | 'worktree'>('worktree')
  const [partName, setPartName] = useState<'unstaged' | 'staged'>('unstaged')
  const [mode, setMode] = useState<'inline' | 'split'>('inline')
  // 停靠态正文永远是内联，按钮的选中态要跟着走，不能显示成“并排已选中”而正文却是内联。
  const shownMode = splitAvailable ? mode : 'inline'
  const codeWrap = requested.codeWrap ?? false
  const [hunkIndex, setHunkIndex] = useState(0)
  const [filePickerOpen, setFilePickerOpen] = useState(false)
  // 「切换文件」现在停靠与放大都有，弹层不能再按停靠面板的几何反算位置，按钮的矩形锢。
  const [filePickerAt, setFilePickerAt] = useState<{ left: number; top: number } | null>(null)
  const [fileMenu, setFileMenu] = useState<{ path: string; left: number; top: number } | null>(null)
  // 最近一次拉开弹层的那颗钮。点它自己不算「点外面」：mousedown 先把菜单关掉、紧接着钮的 onClick
  // 又把它开回来，「切换文件」那颗切换钮就永远关不掉了。
  const menuAnchor = useRef<HTMLElement | null>(null)
  const [expandedGaps, setExpandedGaps] = useState<Readonly<Record<string, readonly ParsedDiffLine[]>>>({})
  // 母版 §侧栏：每组先给一批，剩下的按「再显示 N 条」逐批放出来，长工作树不会把清单拉成一条长带。
  const [shownRows, setShownRows] = useState<Readonly<Record<string, number>>>({})
  const changes = useMemo(() => new Map((requested.editedFiles ?? []).map(file => [normalizePath(file.path), { messageId:file.messageId, toolName:file.toolName }])), [requested.editedFiles])
  const snapshotFiles = snapshot?.files ?? []
  const gitFiles = fullReviewVisible && snapshot ? snapshot.files : summary.value?.files ?? snapshotFiles
  const allFiles = visible ? snapshotFiles : []
  const files = scope === 'worktree' ? allFiles : allFiles.filter((file) => changes.has(normalizePath(file.path)))
  const selected = files.find((file) => file.path === selectedPath) ?? files[0] ?? null
  const selectedPart = selected?.[partName] ? partName : partName === 'staged' ? 'unstaged' : 'staged'
  const part = selected?.[selectedPart] ?? null
  const parsed = useMemo(() => selected && part ? parseUnifiedDiff(selected.path, part.diffText) : null, [selected, part])
  const gaps = useMemo(() => computeDiffHunkGaps(parsed?.hunks ?? []), [parsed])
  // Only the unstaged patch can be expanded: its "+" side is the working tree, so the
  // new-side numbers address the file on disk. The staged patch's new side is the Git
  // index, which no workspace read can produce — there the gap stays collapsed.
  const gapsExpandable = selectedPart === 'unstaged' && Boolean(workspacePath)
  const displayHunks = useMemo(() => (parsed?.hunks ?? []).map((hunk, index) => {
    const revealed = expandedGaps[diffGapKey(selected?.path ?? '', selectedPart, index)]
    return revealed?.length ? { ...hunk, lines: [...hunk.lines, ...revealed] } : hunk
  }), [parsed, expandedGaps, selected?.path, selectedPart])
  const rawLines = useMemo(() => displayHunks.flatMap((hunk) => hunk.lines), [displayHunks])
  /** What is still folded away after any partial reveals. */
  const remainingGap = (index: number) => {
    const gap = gaps[index]
    return gap ? gap.lineCount - (expandedGaps[diffGapKey(selected?.path ?? '', selectedPart, index)]?.length ?? 0) : 0
  }
  const coloredLines = useWorkbenchSyntaxTokens(rawLines.map((line) => line.content).join('\n'), selected?.path ?? '', visible)
  const syntax = new Map(rawLines.map((line, index) => [line, coloredLines[index]]))
  const pending = files.filter((file) => file.unstaged)
  const accepted = files.filter((file) => file.staged)
  const totalAdd = files.reduce((sum, file) => sum + (file.staged?.additions ?? 0) + (file.unstaged?.additions ?? 0), 0)
  const totalDel = files.reduce((sum, file) => sum + (file.staged?.deletions ?? 0) + (file.unstaged?.deletions ?? 0), 0)
  const source = selected ? changes.get(normalizePath(selected.path)) : undefined
  const sourceMessageId = source?.messageId
  const selectFile = (path: string, part?: 'staged' | 'unstaged') => {
    setSelectedPath(path); setHunkIndex(0); setFilePickerOpen(false)
    if (part) setPartName(part)
    if (requested.focusSessionOnFileSelect !== false) void env.action({type:'focus-file',path})
  }
  const openFile = (path = selected?.path) => { if(path) void env.action({type:'open-file',path}) }
  const openSource = () => { if(sourceMessageId) void env.action({type:'focus-source',messageId:sourceMessageId}) }
  const navigateHunk = (offset: number) => {
    const count = parsed?.hunks.length ?? 0
    if (!count) return
    const next = (hunkIndex + offset + count) % count
    setHunkIndex(next)
    const full = document.querySelectorAll<HTMLElement>('[data-diff-scroll] > [data-hunk]')
    const compact = document.querySelectorAll<HTMLElement>('[data-panel-hunks] > .hbs-block')
    ;(full[next] ?? compact[next])?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  const expandGap = async (index: number) => {
    const gap = gaps[index]
    if (!gap || !selected || !gapsExpandable) return
    const key = diffGapKey(selected.path, selectedPart, index)
    const revealed = expandedGaps[key] ?? []
    // Main caps a window at 5000 lines, so a wide gap arrives in several reads.
    // Each one resumes where the last stopped instead of asking for the whole run again.
    const remaining = gap.lineCount - revealed.length
    if (remaining <= 0) return
    const startLine = gap.startLine + revealed.length
    try {
      const slice = await env.client.request('readTextWindow', {path:selected.path,startLine,maxLines:remaining})
      // A request past the end of the file is answered with a clamped window over
      // different lines, so a window that did not start where we asked describes
      // other text. Numbering it as the gap would print the file's own lines wrongly.
      if (slice.startLine !== startLine) {
        void env.action({ type: 'notify', level:'warning', message: uiText('文件已改变，未变更区域无法展开。') })
        return
      }
      const lines = buildExpandedGapLines({ lineCount: remaining, startLine, oldStartLine: gap.oldStartLine + revealed.length }, slice.content)
      if (!lines.length) return
      setExpandedGaps((current) => ({ ...current, [key]: [...(current[key] ?? []), ...lines] }))
    } catch (failure) {
      void env.action({ type: 'notify', level:'warning', message: failure instanceof Error ? failure.message : String(failure) })
    }
  }
  const mutate = (action: 'stage' | 'unstage' | 'discard', path?: string, hunkId?: string) => { if (!review.busy) void review.mutate(action, path, hunkId) }
  const mutateScope = async (action: 'stage' | 'discard') => {
    if (review.busy) return
    // Clearing the explicit pick hands the surface back to its summary: nothing is
    // pending any more, so the batch's own end state is what should be on screen.
    if (scope === 'worktree') { if (await review.mutate(action)) setSelectedPath(''); return }
    for (const file of pending) if (!await review.mutate(action, file.path)) return
    setSelectedPath('')
  }
  useEffect(() => { if (requested.selectedPath) { setSelectedPath(requested.selectedPath); setScope('worktree') } }, [requested.openedAt, requested.selectedPath])
  useEffect(() => { setHunkIndex(0); setFileMenu(null) }, [selected?.path])
  // Diff 面的两个弹层（⋯ 文件动作、切换文件）除了自己的菜单项之外一个出口都没有：点空白不关，
  // 「收回面板」也只改 placement、不碰 fileMenu，于是菜单原样钉在屏幕上——全屏态下尤其明显，
  // 因为底下是一整片空白，怎么点都没反应。Files 面那份右键菜单（WorkbenchFileActions）本来就有
  // 这条，Diff 面一直漏了，这里补齐，用同一套 mousedown + Escape。
  // 用 mousedown 而不是 click：菜单是 click 打开的，那一下的 mousedown 早于监听挂载，天生撞不上，
  // 不需要 installedAt 时间戳那套闸门。
  useEffect(() => {
    if (!fileMenu && !filePickerOpen) return
    const close = () => { setFileMenu(null); setFilePickerOpen(false) }
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Element && (event.target.closest(DIFF_MENU_REGION) || menuAnchor.current?.contains(event.target))) return
      close()
    }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    document.addEventListener('mousedown', outside); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', key) }
  }, [fileMenu, filePickerOpen])
  // Expanded text is a snapshot of the working tree. A new revision means the file moved
  // under it, so the reveal is dropped rather than shown next to a patch it no longer matches.
  useEffect(() => { setExpandedGaps({}) }, [selected?.path, selectedPart, snapshot?.revision])
  useEffect(() => {
    if (!parsed || !selected) return
    const start = requested.selectedPath === selected.path ? requested.startLine : sessionFocus.path === selected.path ? sessionFocus.startLine : undefined
    if (!start) return
    const index = parsed.hunks.findIndex((hunk) => hunk.lines.some((line) => (line.rightNum ?? line.leftNum) === start))
    if (index < 0) return
    setHunkIndex(index)
    const frame = requestAnimationFrame(() => document.querySelectorAll<HTMLElement>('[data-diff-scroll] > [data-hunk]')[index]?.scrollIntoView({ block: 'center' }))
    return () => cancelAnimationFrame(frame)
  }, [parsed, requested.openedAt, requested.selectedPath, requested.startLine, selected, sessionFocus.path, sessionFocus.startLine])
  const hunks = displayHunks.map((hunk, index) => ({
    id: part?.hunks[index]?.id ?? index, opacity: 1, accepted: selectedPart === 'staged', discarded: false, actionable: selectedPart === 'unstaged' && !review.busy,
    // 母版这里写的是产生这个块的工具名（edit / apply_patch）。真前端有真名字就用真的，
    // 没有记录到来源的（手工改、别的会话改的）如实说是工作树。
    range: hunk.header, hasOrigin: Boolean(sourceMessageId), src: source?.toolName ?? (sourceMessageId ? uiText('文件修改') : uiText('工作树')), session: sourceMessageId ? sessionTitle ?? '' : '', jump: openSource,
    accept: () => { if (selected && part?.hunks[index]) mutate('stage', selected.path, part.hunks[index].id) },
    discard: () => { if (selected && part?.hunks[index]) mutate('discard', selected.path, part.hunks[index].id) },
    undo: () => { if (selected && part?.hunks[index]) mutate('unstage', selected.path, part.hunks[index].id) },
    isInline: mode === 'inline', isSplit: mode === 'split', lines: hunk.lines.map((line) => lineValue(line, syntax.get(line))), rows: splitRows(hunk.lines, syntax),
    hasGap: gapsExpandable && remainingGap(index) > 0, gapText: uiText('⋯ 展开 {{count}} 行未变更', { count: remainingGap(index) }),
    expandGap: () => { void expandGap(index) },
  }))
  const group = (items: WorkspaceGitReviewFile[], staged: boolean) => items.map((file) => ({
    path: file.path, name: file.path.split('/').pop() ?? file.path, dir: file.path.includes('/') ? `${file.path.slice(0, file.path.lastIndexOf('/'))}/` : '',
    bg: selected?.path === file.path && selectedPart === (staged ? 'staged' : 'unstaged') ? 'var(--selected)' : 'transparent', opacity: 1, dotBg: staged ? 'var(--success)' : 'transparent', dotBorder: staged ? 'none' : '1px solid var(--border-strong)', strike: 'none', weight: selected?.path === file.path ? 500 : 400, color: 'var(--text-primary)',
    add: file[staged ? 'staged' : 'unstaged']?.additions ?? 0, del: file[staged ? 'staged' : 'unstaged']?.deletions ?? 0,
    click: () => selectFile(file.path, staged ? 'staged' : 'unstaged'), more: (event: { stopPropagation(): void; currentTarget: HTMLElement }) => { event.stopPropagation(); menuAnchor.current = event.currentTarget; const bounds = event.currentTarget.getBoundingClientRect(); setFileMenu({ path: file.path, left: bounds.left, top: bounds.bottom + 4 }) },
  }))
  const diffGroup = (name: string, key: string, items: WorkspaceGitReviewFile[], staged: boolean) => {
    const shown = shownRows[key] ?? DIFF_GROUP_BASE_ROWS
    // 选中的文件不能被折进去，否则右边显示着它、左边却找不到它。
    const visibleRows = items.slice(0, shown)
    if (selected && items.includes(selected) && !visibleRows.includes(selected)) visibleRows.push(selected)
    const hidden = items.length - visibleRows.length
    return {
      name, count: items.length, items: group(visibleRows, staged), hasMore: hidden > 0,
      moreLabel: uiText('再显示 {{count}} 条', { count: Math.min(hidden, DIFF_GROUP_STEP_ROWS) }),
      showMore: () => setShownRows((current) => ({ ...current, [key]: (current[key] ?? DIFF_GROUP_BASE_ROWS) + DIFF_GROUP_STEP_ROWS })),
    }
  }
  const commitChanges = (event?: { currentTarget: HTMLElement }) => (onCommit ?? gitPopover.open)(event?.currentTarget)
  // 母版的「全部处理完」是审阅的收尾出口，但它没有可点开的「已采纳」分组。这里多一个条件：
  // 用户还没主动挑文件时给收尾页与提交入口，一旦点进某个已采纳文件就照常显示它的 diff。
  const allDone = pending.length === 0 && accepted.length > 0 && !selectedPath
  const values: WorkbenchDockTemplateValues & DiffPageTemplateValues & DiffSidebarTemplateValues = {
    // 变更正文和文件源码是同一个开关：关掉时长行不折、整行横向滚动，行号槽 sticky 在左边。
    ...codeViewWrapValues(codeWrap),
    panelDiffName: selected?.path.split('/').pop() ?? (review.notGitRepo ? uiText('这个工作区不是 Git 仓库') : review.loading ? uiText('正在读取变更…') : uiText('没有待审阅的变更')), panelDiffPos: selected ? `${files.indexOf(selected) + 1}/${files.length}` : '0/0', panelPickFile: (event) => { menuAnchor.current = event.currentTarget; const bounds = event.currentTarget.getBoundingClientRect(); setFilePickerAt({ left: bounds.left, top: bounds.bottom + 4 }); setFilePickerOpen((value) => !value) },
    panelHunks: hunks, diffOutText: uiText('已采纳 {{accepted}} / {{total}} · {{pending}} 处未处理', { accepted: accepted.length, total: files.length, pending: pending.length }), diffCommitClick: commitChanges,
    prevHunk: () => navigateHunk(-1), nextHunk: () => navigateHunk(1), discardFile: () => { if (selected?.unstaged) mutate('discard', selected.path) }, acceptFile: () => { if (selected?.unstaged) mutate('stage', selected.path) },
    diffShowWork: Boolean(selected) && !allDone, diffBarIdle: !selected || allDone, diffAllDone: allDone, diffNone: !selected && !review.loading, diffFileCount: files.length, diffAdded: totalAdd, diffRemoved: totalDel,
    diffCrumbPath: selected?.path ?? '',
    // 「切换文件」不能跟 diffShowWork 走：收尾态（allDone）下它会一起消失，停靠面板就再也换不了文件了。
    diffHasSelection: Boolean(selected), diffNoSelection: !selected,
    diffCrumbs: (selected?.path.split('/') ?? []).map((name, index, array) => ({ name, sep: index < array.length - 1, full: selected?.path, color: index === array.length - 1 ? 'var(--text-primary)' : 'var(--text-tertiary)', weight: index === array.length - 1 ? 500 : 400, cursor: 'pointer', flexRule: index === array.length - 1 ? 'none' : '0 1 auto', minW: 0, click: () => openFile() })),
    showSplitToggle: true, splitAria: !splitAvailable, splitTabi: splitAvailable ? 0 : -1, splitTitle: splitAvailable ? uiText('并排对比') : uiText('并排对比 · 放大为全页后可用'), splitCursor: splitAvailable ? 'pointer' : 'default',
    pickSplit: () => { if (splitAvailable) setMode('split') }, splitColor: shownMode === 'split' ? 'var(--text-primary)' : splitAvailable ? 'var(--text-tertiary)' : 'var(--text-faint)', splitWeight: shownMode === 'split' ? 500 : 400, splitBg: shownMode === 'split' ? 'var(--selected)' : 'transparent',
    pickInline: () => setMode('inline'), inlineColor: shownMode === 'inline' ? 'var(--text-primary)' : 'var(--text-tertiary)', inlineWeight: shownMode === 'inline' ? 500 : 400, inlineBg: shownMode === 'inline' ? 'var(--selected)' : 'transparent',
    hunkPos: `${parsed?.hunks.length ? hunkIndex + 1 : 0}/${parsed?.hunks.length ?? 0}`, showDiffMore: Boolean(selected), moreDiffActions: (event) => { if (selected) { menuAnchor.current = event.currentTarget; const bounds = event.currentTarget.getBoundingClientRect(); setFileMenu({ path: selected.path, left: bounds.left, top: bounds.bottom + 4 }) } },
    // 模板在这串之后固定接「修改」，所以两种情况都得读得通：
    // 有来源就以「由」收尾，后面接会话名；没有就自己收尾成「在工作树中」。
    diffMetaIndent: '88px', diffMetaText: selected
      ? `${describeDiffLanguage(selected.path) ?? uiText('文本')} · +${part?.additions ?? 0} −${part?.deletions ?? 0} · ${uiText('{{count}} 个变更块', { count: parsed?.hunks.length ?? 0 })} · ${sourceMessageId ? uiText('由') : uiText('在工作树中')} `
      : '',
    openSourceSession: openSource, diffSourceSession: sourceMessageId ? sessionTitle ?? '' : '', hunks, diffNumW: '36px',
    brandLight: theme?.resolvedThemePreset !== 'dark', brandDark: theme?.resolvedThemePreset === 'dark',
    diffScopes: [{ id: 'session', name: '本次会话' }, { id: 'worktree', name: '工作树' }].map((item) => ({ name: uiText(item.name), color: scope === item.id ? 'var(--text-primary)' : 'var(--text-tertiary)', bg: scope === item.id ? 'var(--selected)' : 'transparent', weight: scope === item.id ? 500 : 400, click: () => { setScope(item.id as typeof scope); setHunkIndex(0) } })),
    diffGroups: [
      diffGroup(uiText('待审阅'), 'pending', pending, false),
      diffGroup(uiText('已采纳'), 'accepted', accepted, true),
    ],
    acceptAll: () => { void mutateScope('stage') }, discardAll: () => { void mutateScope('discard') }, commitChanges,
  }
  return { values, codeWrap, setCodeWrap: (value:boolean) => { void env.action({type:'set-code-wrap',value}) }, review, workspacePath, files, selected, selectedPart, filePickerOpen, setFilePickerOpen, filePickerAt, splitAvailable, sourceSession: sourceMessageId ? sessionTitle ?? '' : '', openSourceSession: openSource, pickDiffMode: (next: 'inline' | 'split') => { if (next === 'inline' || splitAvailable) setMode(next) }, diffMode: shownMode, fileMenu, setFileMenu, selectFile, openFile, mutate, scope, setScope, gitFiles, gitWorkspacePath: workspacePath, diffCount: gitFiles.length, summaryError: summary.error, openGitPopover: gitPopover.open, gitPopover: gitPopover.popup }
}
