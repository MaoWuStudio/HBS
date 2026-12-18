// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUNTIME_PROMPT_IMAGE_MAX_COUNT } from '@shared/runtime/context/runtimePromptImage'
import type { RuntimeContextLedger } from '@shared/runtime/runtimeContextLedger'
import type { WorkspaceFileChangeBatch } from '@shared/workspace/workspaceFiles'
import type { WorkspaceGitReviewSnapshot, WorkspaceGitSummary } from '@shared/workspace/workspaceGitReview'
import { buildWorkspaceTextDiff } from '@shared/workspace/workspaceTextDiff'
import { receiveComposerInsertions, type ComposerInsertion } from '@/features/chat/composer/composerInsertion'
import { createConversationContext } from '@/features/chat/context/conversationContext'
import { useWorkspaceGitReview } from '@/features/diff/useWorkspaceGitReview'
import { useWorkspaceGitSummary } from '@/features/diff/useWorkspaceGitSummary'
import { NativeSurfaceVisibilityProvider } from '@/features/workbench/nativeSurfaceVisibility'
import { I18nProvider, useI18n } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore, type Workspace } from '@/store'
import { WorkbenchPanelDiffRow } from '../../../../plugins/diff/src/templates/CompactDiffTemplate'
import { DiffPageTemplate } from '../../../../plugins/diff/src/templates/DiffPageTemplate'
import { PrototypeFileLink } from '../content/PrototypeFileLink'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { FilesPageTemplate } from '../templates/FilesPageTemplate'
import { FileTreeTemplate } from '../templates/FileTreeTemplate'
import { WorkbenchPanelFileRow } from '../templates/WorkbenchDockTemplate'
import { DiffPluginFixture, useWorkbenchDiffModel } from './test-support/DiffPluginFixture'
import { useWorkbenchFilesModel } from './useWorkbenchFilesModel'
import { useWorkbenchSyntaxTokens, type WorkbenchSyntaxToken } from './useWorkbenchSyntaxTokens'
import { WorkbenchAnnotation } from './WorkbenchAnnotation'
import { useWorkbenchFileActions, WorkbenchFileActionsProvider } from './WorkbenchFileActions'
import { WorkbenchLedgerSurface } from './WorkbenchLedgerSurface'

const harness = vi.hoisted(() => ({
  importedMonaco: vi.fn(),
  colorize: vi.fn(),
  tokenize: vi.fn(),
  configure: vi.fn(),
  parse: vi.fn(),
  controller: {} as Record<string, unknown>,
  create: vi.fn(),
  openFile: vi.fn(),
}))

vi.mock('monaco-editor', () => {
  harness.importedMonaco()
  return {
    languages: { getLanguages: () => [{ id: 'typescript', extensions: ['.ts'] }, { id: 'javascript', extensions: ['.js'] }] },
    editor: { colorize: harness.colorize, tokenize: harness.tokenize },
  }
})
vi.mock('@/features/files/components/monacoRuntime', () => ({ configureMonacoEnvironment: harness.configure }))
vi.mock('@shared/diff/diffParser', async (original) => {
  const actual = await original<typeof import('@shared/diff/diffParser')>()
  harness.parse.mockImplementation(actual.parseUnifiedDiff)
  return { ...actual, parseUnifiedDiff: harness.parse }
})
vi.mock('@/features/files/FilesViewWorkspaceController', () => ({ useFilesViewWorkspaceController: () => harness.controller }))
vi.mock('@/features/files/FilesViewMutationController', () => ({ useFilesViewMutationController: () => ({ handleCreateEntry: harness.create }) }))
vi.mock('../shell/WorkspaceCollections', () => ({ useWorkspaceCollections: () => ({ openMemory: async () => {} }) }))
vi.mock('@/features/chat/attachments/useChatFileOpener', () => ({ useChatFileOpener: () => harness.openFile }))

describe('useWorkbenchDiffModel', () => {
  const a: Workspace = { id: 'workspace-a', name: 'A', path: 'F:/workspace-a', branch: 'main', isGitRepo: true }
  const b: Workspace = { id: 'workspace-b', name: 'B', path: 'F:/workspace-b', branch: 'main', isGitRepo: true }
  const gappedDiff = [
    'diff --git a/wide.ts b/wide.ts', '--- a/wide.ts', '+++ b/wide.ts',
    '@@ -1,3 +1,3 @@', ' alpha', '-beta', '+BETA', ' gamma',
    '@@ -20,3 +20,3 @@', ' sigma', '-tau', '+TAU', ' upsilon', '',
  ].join('\n')

  function snapshot(workspacePath = a.path, paths = ['same.ts']): WorkspaceGitReviewSnapshot {
    const part = { diffText: 'diff --git a/same.ts b/same.ts\n--- a/same.ts\n+++ b/same.ts\n@@ -1 +1 @@\n-old\n+new\n', additions: 1, deletions: 1, hunks: [{ id: 'hunk', header: '@@ -1 +1 @@', patch: '@@ -1 +1 @@\n-old\n+new\n' }] }
    return { workspacePath, repositoryPath: workspacePath, revision: 'a'.repeat(64), branch: 'main', head: 'b'.repeat(40), outsideWorkspaceStagedFiles: 0, files: paths.map((path) => ({ path, status: 'modified', indexStatus: 'M', worktreeStatus: ' ', worktreeFingerprint: 'c'.repeat(64), staged: part, unstaged: null })) }
  }
  function summary(workspacePath = a.path, paths = ['same.ts', 'second.ts']): WorkspaceGitSummary {
    return { workspacePath, repositoryPath: workspacePath, branch: 'main', files: paths.map((path) => ({ path, status: 'modified', indexStatus: 'M', worktreeStatus: ' ' })) }
  }
  function gappedSnapshot(part: 'staged' | 'unstaged'): WorkspaceGitReviewSnapshot {
    const patch = { diffText: gappedDiff, additions: 2, deletions: 2, hunks: [{ id: 'h1', header: '@@ -1,3 +1,3 @@', patch: '' }, { id: 'h2', header: '@@ -20,3 +20,3 @@', patch: '' }] }
    return { workspacePath: a.path, repositoryPath: a.path, revision: 'd'.repeat(64), branch: 'main', head: 'b'.repeat(40), outsideWorkspaceStagedFiles: 0, files: [{ path: 'wide.ts', status: 'modified', indexStatus: part === 'staged' ? 'M' : ' ', worktreeStatus: part === 'staged' ? ' ' : 'M', worktreeFingerprint: 'c'.repeat(64), staged: part === 'staged' ? patch : null, unstaged: part === 'unstaged' ? patch : null }] }
  }

  const fullRead = vi.fn(), summaryRead = vi.fn(), commit = vi.fn(), watch = vi.fn(), unwatch = vi.fn()
  const listeners = new Set<(batch: WorkspaceFileChangeBatch) => void>()
  let root: Root, container: HTMLDivElement, model: ReturnType<typeof useWorkbenchDiffModel>
  const noop = () => undefined

  function FixtureInner({ visible = false, summaryVisible = true }: { visible?: boolean; summaryVisible?: boolean }) {
    model = useWorkbenchDiffModel({ visible, summaryVisible })
    return <><output data-count>{model.diffCount}</output><button onClick={(event) => model.openGitPopover(event.currentTarget)}>Open commit menu</button>{visible && <><WorkbenchPanelDiffRow values={model.values} /><DiffPageTemplate values={model.values} /></>}{model.gitPopover}</>
  }
  function Fixture(props: { visible?: boolean; summaryVisible?: boolean }) {
    return <DiffPluginFixture visible={props.visible ?? false} summaryVisible={props.summaryVisible ?? true}><FixtureInner {...props} /></DiffPluginFixture>
  }
  function FilesFixture({ gitWorkspacePath }: { gitWorkspacePath: string }) {
    const files = useWorkbenchFilesModel({ visible: false, width: 420, expanded: false, ensureSideSession: async () => null, tooltip: () => ({ enter: noop, leave: noop }), gitFiles: [{ path: 'same.ts', status: 'added' }], gitWorkspacePath })
    return <FileTreeTemplate values={files.treeValues(false)} />
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); listeners.clear()
    fullRead.mockReset().mockImplementation(async ({ folderPath }) => snapshot(folderPath))
    summaryRead.mockReset().mockImplementation(async ({ folderPath }) => summary(folderPath))
    commit.mockReset().mockResolvedValue({ ok: true, snapshot: snapshot(a.path, []) })
    watch.mockReset().mockResolvedValue(undefined); unwatch.mockReset().mockResolvedValue(undefined)
    harness.importedMonaco.mockClear(); harness.colorize.mockReset().mockResolvedValue('')
    harness.tokenize.mockReset().mockImplementation((text: string) => text.split('\n').map(() => [{ offset: 0, type: 'keyword' }]))
    harness.configure.mockClear(); harness.parse.mockClear()
    vi.stubGlobal('workbench', { getWorkspaceGitReview: fullRead, getWorkspaceGitSummary: summaryRead, commitWorkspaceGitReview: commit, getWorkspaceBranches: async () => ['main'], watchWorkspaceFiles: watch, unwatchWorkspaceFiles: unwatch, onWorkspaceFileChanged: (listener: (batch: WorkspaceFileChangeBatch) => void) => { listeners.add(listener); return () => listeners.delete(listener) } })
    useWorkbenchStore.setState({ ...initialState, currentWorkspace: a, workspaces: [a, b], sessions: [], currentSessionId: null, messages: [], diffWorksurface: { ...initialState.diffWorksurface, workspacePath: a.path } })
    harness.controller = { activeWorkspacePath: b.path, selectedFile: '', currentFileResource: null, currentFileDirty: false, workspaceFileOperationContext: null, filesWorksurface: {}, worksurfaceTree: [{ path: 'same.ts', name: 'same.ts', isFolder: false }], expandedFolderPaths: [], pinnedFilePaths: [], addToast: noop }
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.unstubAllGlobals() })

  const mount = async (visible = false, summaryVisible = true) => { await act(async () => root.render(<PrototypeUiProvider><Fixture visible={visible} summaryVisible={summaryVisible} /></PrototypeUiProvider>)) }
  const named = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === label)!
  const click = async (label: string) => { const button = named(label); expect(button).toBeDefined(); await act(async () => button.click()) }
  const switchWorkspace = async (workspace: Workspace) => { await act(async () => useWorkbenchStore.setState({ currentWorkspace: workspace, diffWorksurface: { ...initialState.diffWorksurface, workspacePath: workspace.path } })) }

  it('keeps hidden Chat work on status only, opens full parsing on demand, and stops it again while tokens stream', async () => {
    await mount()
    expect(model.gitFiles.map((file) => file.path)).toEqual(['same.ts', 'second.ts'])
    expect(model.gitWorkspacePath).toBe(a.path)
    expect(summaryRead).toHaveBeenCalledOnce(); expect(fullRead).not.toHaveBeenCalled(); expect(harness.parse).not.toHaveBeenCalled(); expect(harness.importedMonaco).not.toHaveBeenCalled()
    for (let index = 0; index < 3; index++) await act(async () => useWorkbenchStore.setState({ messages: [{ id: 'streaming', role: 'assistant', content: `Token ${index}`, timestamp: index, isComplete: false }] }))
    expect(summaryRead).toHaveBeenCalledOnce(); expect(fullRead).not.toHaveBeenCalled()
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(summaryRead).toHaveBeenCalledTimes(2); expect(fullRead).not.toHaveBeenCalled()
    await act(async () => { for (const listener of listeners) listener({ workspacePath: a.path, events: [], createdAt: '2026-09-08T00:00:00Z' }) })
    expect(summaryRead).toHaveBeenCalledTimes(3); expect(fullRead).not.toHaveBeenCalled()
    await mount(true)
    expect(fullRead).toHaveBeenCalledOnce(); expect(harness.parse).toHaveBeenCalled(); expect(harness.importedMonaco).toHaveBeenCalledOnce(); expect(harness.colorize).toHaveBeenCalled(); expect(harness.tokenize).toHaveBeenCalled()
    await mount(false); harness.parse.mockClear(); harness.colorize.mockClear(); harness.tokenize.mockClear()
    await act(async () => useWorkbenchStore.setState({ messages: [{ id: 'streaming', role: 'assistant', content: 'Further token', timestamp: 4, isComplete: false }] }))
    expect(fullRead).toHaveBeenCalledOnce(); expect(harness.parse).not.toHaveBeenCalled(); expect(harness.colorize).not.toHaveBeenCalled(); expect(harness.tokenize).not.toHaveBeenCalled()
    await mount(false, false); const reads = summaryRead.mock.calls.length
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(summaryRead).toHaveBeenCalledTimes(reads); expect(fullRead).toHaveBeenCalledOnce(); expect(listeners.size).toBe(0)
  })

  it('keeps known summary counts while Commit loads full data and exposes a read failure instead of a clean worktree', async () => {
    let reject!: (error: Error) => void
    fullRead.mockImplementationOnce(() => new Promise((_, failure) => { reject = failure }))
    await mount(); await click('Open commit menu')
    expect(fullRead).toHaveBeenCalledOnce(); expect(model.diffCount).toBe(2)
    expect(document.body.textContent).toContain('正在读取变更…'); expect(document.body.textContent).not.toContain('工作树没有未提交变更'); expect(document.body.textContent).not.toContain('分离 HEAD')
    expect(named('提交').getAttribute('aria-disabled')).toBe('true')
    await act(async () => reject(new Error('Actual Git read failure')))
    expect(document.body.textContent).toContain('Actual Git read failure'); expect(harness.colorize).not.toHaveBeenCalled(); expect(harness.parse).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled()
  })

  it('loads and commits the complete Host revision only after the explicit popup opens', async () => {
    await mount(); await click('Open commit menu')
    expect(fullRead).toHaveBeenCalledWith(expect.objectContaining({ folderPath: a.path, context: expect.objectContaining({ workspaceId: a.id, workspaceRoot: a.path }) }))
    expect(named('提交').getAttribute('aria-disabled')).toBe('false')
    await click('提交')
    expect(commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ folderPath: a.path, expectedRevision: 'a'.repeat(64), message: '', includeUnstaged: false, push: false }))
    expect(document.querySelector('[aria-label="变更与提交"]')).toBeNull(); expect(harness.colorize).not.toHaveBeenCalled(); expect(harness.parse).not.toHaveBeenCalled()
  })

  it('refreshes independent summaries and the Diff surface after a commit without working-file events', async () => {
    let paths = ['same.ts']
    let actor!: ReturnType<typeof useWorkspaceGitReview>
    function IndependentPopup() { actor = useWorkspaceGitReview(a.path, null); return null }
    function ChatSummary() { const observed = useWorkspaceGitSummary(a.path, null, true); return <output data-chat-count>{observed.value?.files.length}</output> }
    fullRead.mockImplementation(async ({ folderPath }) => snapshot(folderPath, paths))
    summaryRead.mockImplementation(async ({ folderPath }) => summary(folderPath, paths))
    commit.mockImplementation(async () => { paths = []; return { ok: true, snapshot: snapshot(a.path, []) } })
    await act(async () => root.render(<PrototypeUiProvider><Fixture visible /><IndependentPopup /><ChatSummary /></PrototypeUiProvider>))
    expect(container.querySelector('[data-chat-count]')?.textContent).toBe('1')
    await act(async () => { await actor.commit({ message: 'test', includeUnstaged: false, push: false }) })
    expect(container.querySelector('[data-chat-count]')?.textContent).toBe('0')
    expect(model.gitFiles).toEqual([])
    expect(model.review.snapshot?.files).toEqual([])
  })

  it('binds commits to the active conversation only in its own workspace', async () => {
    useWorkbenchStore.setState({ currentSessionId: 'session-a' })
    await mount(); await click('Open commit menu'); await click('提交')
    expect(commit).toHaveBeenLastCalledWith(expect.objectContaining({ context: expect.objectContaining({ sessionId: 'session-a' }) }))
    await act(async () => useWorkbenchStore.setState({ diffWorksurface: { ...initialState.diffWorksurface, workspacePath: b.path } }))
    await click('Open commit menu'); await click('提交')
    expect(commit).toHaveBeenLastCalledWith(expect.objectContaining({ folderPath: b.path, context: expect.objectContaining({ sessionId: null }) }))
  })

  it('discards a late summary from the old workspace and accepts the canonical Windows path returned by Main', async () => {
    let resolve!: (value: WorkspaceGitSummary) => void
    summaryRead.mockImplementationOnce(() => new Promise((done) => { resolve = done })).mockResolvedValueOnce(summary('f:\\WORKSPACE-B\\', ['b-only.ts']))
    await mount(); await switchWorkspace(b)
    expect(model.gitFiles.map((file) => file.path)).toEqual(['b-only.ts'])
    await act(async () => resolve(summary(a.path, ['a-late.ts'])))
    expect(model.gitFiles.map((file) => file.path)).toEqual(['b-only.ts']); expect(model.gitWorkspacePath).toBe(b.path); expect(fullRead).not.toHaveBeenCalled()
  })

  it('does not let an old workspace commit completion close a newly opened popup', async () => {
    let finish!: (value: { ok: true; snapshot: WorkspaceGitReviewSnapshot }) => void
    commit.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await mount(); await click('Open commit menu'); await click('提交'); await switchWorkspace(b); await click('Open commit menu')
    const input = document.querySelector<HTMLTextAreaElement>('[aria-label="提交信息"]')!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Workspace B draft'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => finish({ ok: true, snapshot: snapshot(a.path, []) }))
    expect(document.querySelector('[aria-label="变更与提交"]')).not.toBeNull(); expect(input.value).toBe('Workspace B draft'); expect(document.body.textContent).toContain(b.path)
    expect(commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ folderPath: a.path }))
  })

  it('decorates file names only from the same workspace, including equivalent Windows path forms', async () => {
    const render = async (gitWorkspacePath: string) => act(async () => root.render(<PrototypeUiProvider><WorkbenchFileActionsProvider><FilesFixture gitWorkspacePath={gitWorkspacePath} /></WorkbenchFileActionsProvider></PrototypeUiProvider>))
    await render(a.path)
    expect(container.querySelector('[role="img"][aria-label="新增"]')).toBeNull()
    await render('f:\\WORKSPACE-B\\')
    expect(container.querySelector('[role="img"][aria-label="新增"]')).not.toBeNull()
    expect(fullRead).not.toHaveBeenCalled(); expect(harness.colorize).not.toHaveBeenCalled(); expect(harness.parse).not.toHaveBeenCalled()
  })

  it('names tool provenance or falls back to working tree, and batches long review lists', async () => {
    fullRead.mockImplementation(async () => gappedSnapshot('unstaged'))
    await act(async () => root.render(<PrototypeUiProvider><Fixture visible /></PrototypeUiProvider>))
    expect(model.values.hunks?.[0]?.src).toBe('工作树')
    expect(model.values.diffMetaText).toContain('在工作树中')

    await act(async () => useWorkbenchStore.setState({
      currentSessionId: 'chat', sessions: [{ id: 'chat', title: '重构 ContextBar 组件', createdAt: 1, updatedAt: 1 }] as never,
      messages: [
        { id: 'u1', role: 'user', content: '改一下', timestamp: 1, capturedContext: createConversationContext({ surface: 'full-chat', workspace: a }) },
        { id: 'a1', role: 'assistant', content: '好', timestamp: 2, toolCalls: [{ id: 'call-1', name: 'file_edit', status: 'completed', arguments: {}, result: JSON.stringify({ ok: true, toolName: 'file_edit', data: { path: 'wide.ts', editDiff: buildWorkspaceTextDiff('a', 'b') } }) }] },
      ] as never,
    }))
    expect(model.values.hunks?.[0]?.src).toBe('file_edit')
    expect(model.values.hunks?.[0]?.session).toBe('重构 ContextBar 组件')
    expect(model.values.diffMetaText).toContain('TypeScript · +2 −2 · 2 个变更块 · 由')

    const many = Array.from({ length: 21 }, (_, index) => `file-${String(index).padStart(2, '0')}.ts`)
    fullRead.mockImplementation(async () => ({ ...snapshot(a.path, many), files: snapshot(a.path, many).files.map((file) => ({ ...file, staged: null, unstaged: file.staged })) }))
    await act(async () => root.render(<PrototypeUiProvider><Fixture key="batch" visible /></PrototypeUiProvider>))
    const pendingGroup = () => model.values.diffGroups?.find((entry) => entry.name === '待审阅')!
    expect(pendingGroup().count).toBe(21)
    expect(pendingGroup().items).toHaveLength(8)
    expect(pendingGroup().moreLabel).toBe('再显示 10 条')
    await act(async () => pendingGroup().showMore?.(null as never))
    expect(pendingGroup().items).toHaveLength(18)
    expect(pendingGroup().moreLabel).toBe('再显示 3 条')
    await act(async () => pendingGroup().showMore?.(null as never))
    expect(pendingGroup().items).toHaveLength(21)
    expect(pendingGroup().hasMore).toBe(false)
  })

  it('handles plain non-Git folders cleanly without focus re-probing, while still surfacing genuine Git failures', async () => {
    fullRead.mockRejectedValue(new Error("Error invoking remote method 'workspace:git-review': Error: workspace_not_a_git_repository"))
    summaryRead.mockRejectedValue(new Error("Error invoking remote method 'workspace:git-summary': Error: workspace_not_a_git_repository"))
    await mount(true)
    expect(model.review.notGitRepo).toBe(true)
    expect(model.review.error).toBeNull()
    expect(model.values.panelDiffName).toBe('这个工作区不是 Git 仓库')
    expect(model.diffCount).toBe(0)
    await click('Open commit menu')
    expect(document.body.textContent).toContain('这个工作区不是 Git 仓库')
    expect(document.body.textContent).not.toContain('正在读取变更…')
    const probes = fullRead.mock.calls.length
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(fullRead.mock.calls).toHaveLength(probes)

    fullRead.mockRejectedValue(new Error('index file corrupt'))
    await act(async () => root.render(<PrototypeUiProvider><Fixture key="err" visible /></PrototypeUiProvider>))
    expect(model.review.notGitRepo).toBe(false)
    expect(model.review.error).toBe('index file corrupt')
  })

  it('expands unstaged hunk gaps, resumes capped windows, refuses clamped windows, and leaves staged gaps collapsed', async () => {
    const readWindow = vi.fn()
    const mountGapped = async (part: 'staged' | 'unstaged', key: string) => {
      fullRead.mockImplementation(async () => gappedSnapshot(part))
      vi.stubGlobal('workbench', { ...window.workbench, readWorkspaceTextWindow: readWindow })
      await act(async () => root.render(<PrototypeUiProvider><Fixture key={key} visible /></PrototypeUiProvider>))
    }

    readWindow.mockReset().mockResolvedValue({ startLine: 4, content: Array.from({ length: 16 }, (_, index) => `filler ${index + 4}`).join('\n') })
    await mountGapped('unstaged', 'full')
    expect(model.values.hunks?.[0]?.hasGap).toBe(true)
    expect(model.values.hunks?.[0]?.gapText).toBe('⋯ 展开 16 行未变更')
    expect(model.values.hunks?.[1]?.hasGap).toBe(false)
    expect(container.textContent).not.toContain('filler')
    await act(async () => named('⋯ 展开 16 行未变更').click())
    expect(readWindow).toHaveBeenCalledExactlyOnceWith(a.path, 'wide.ts', { startLine: 4, maxLines: 16 }, expect.anything())
    expect(model.values.hunks?.[0]?.lines).toHaveLength(20)
    expect(model.values.hunks?.[0]?.hasGap).toBe(false)
    for (let line = 4; line <= 19; line += 1) expect(container.textContent).toContain(`filler ${line}`)

    readWindow.mockReset()
    await mountGapped('staged', 'staged')
    expect(model.values.hunks?.[0]?.hasGap).toBe(false)
    expect(readWindow).not.toHaveBeenCalled()

    readWindow.mockReset()
      .mockResolvedValueOnce({ startLine: 4, content: Array.from({ length: 10 }, (_, index) => `filler ${index + 4}`).join('\n') })
      .mockResolvedValueOnce({ startLine: 14, content: Array.from({ length: 6 }, (_, index) => `filler ${index + 14}`).join('\n') })
    await mountGapped('unstaged', 'capped')
    await act(async () => named('⋯ 展开 16 行未变更').click())
    expect(model.values.hunks?.[0]?.gapText).toBe('⋯ 展开 6 行未变更')
    await act(async () => named('⋯ 展开 6 行未变更').click())
    expect(readWindow.mock.calls[1]?.[2]).toEqual({ startLine: 14, maxLines: 6 })
    expect(model.values.hunks?.[0]?.hasGap).toBe(false)

    readWindow.mockReset().mockResolvedValue({ startLine: 1, content: 'CLAMPED-HEAD\nCLAMPED-NEXT' })
    await mountGapped('unstaged', 'clamped')
    await act(async () => named('⋯ 展开 16 行未变更').click())
    expect(model.values.hunks?.[0]?.lines).toHaveLength(4)
    expect(model.values.hunks?.[0]?.hasGap).toBe(true)
    expect(container.textContent).not.toContain('CLAMPED')
  })

  it('dismisses diff file menu on outside press or Escape, keeps inside clicks, and leaves picker toggle alone', async () => {
    const press = async (target: EventTarget) => { await act(async () => { target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) }) }
    const openFileMenu = async () => {
      await mount(true)
      await act(async () => model.selectFile('same.ts'))
      const more = document.querySelector<HTMLButtonElement>('button[aria-label="更多"]')!
      expect(more).not.toBeNull()
      await act(async () => more.click())
      expect(model.fileMenu?.path).toBe('same.ts')
    }

    await openFileMenu()
    const menuNode = document.createElement('div'); menuNode.dataset.screenLabel = '文件右键菜单'; document.body.append(menuNode)
    try {
      await press(menuNode)
      expect(model.fileMenu?.path).toBe('same.ts')
      await press(document.body)
      expect(model.fileMenu).toBeNull()
      await openFileMenu()
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(model.fileMenu).toBeNull()
    } finally { menuNode.remove() }

    const toggle = document.createElement('button'); container.append(toggle)
    await act(async () => { model.values.panelPickFile?.({ currentTarget: toggle } as unknown as React.SyntheticEvent<HTMLElement>) })
    expect(model.filePickerOpen).toBe(true)
    await press(toggle)
    expect(model.filePickerOpen).toBe(true)
    await press(document.body)
    expect(model.filePickerOpen).toBe(false)
  })
})

describe('useWorkbenchSyntaxTokens', () => {
  let container: HTMLDivElement, root: Root, result: WorkbenchSyntaxToken[][]
  function Fixture({ content, path, visible }: { content: string; path: string; visible: boolean }) {
    result = useWorkbenchSyntaxTokens(content, path, visible)
    return <pre>{result.map((tokens) => tokens.map((token) => token.s).join('')).join('\n')}</pre>
  }
  const render = async (content: string, path = 'source.ts', visible = true) => {
    await act(async () => root.render(<Fixture content={content} path={path} visible={visible} />))
    await act(async () => vi.dynamicImportSettled())
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    harness.configure.mockClear()
    harness.colorize.mockReset().mockResolvedValue('unused HTML')
    harness.tokenize.mockReset().mockImplementation((content: string) => content.split(/\r?\n/u).map(() => [{ offset: 0, type: 'keyword' }]))
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  it('preserves complete text and reuses the selected file grammar after hiding and reopening', async () => {
    const content = 'const 你好 = 1;\r\n\t// keep spaces  \r\n'
    await render(content, 'source.ts', false)
    expect(container.textContent).toBe(content.replaceAll('\r\n', '\n'))
    expect(harness.colorize).not.toHaveBeenCalled()
    await render(content)
    expect(harness.colorize).toHaveBeenCalledOnce()
    expect(harness.colorize).toHaveBeenCalledWith(content, 'typescript', { tabSize: 2 })
    expect(harness.tokenize).toHaveBeenCalledOnce()
    const highlighted = result
    await render(content, 'source.ts', false)
    await render(content)
    expect(result).toBe(highlighted)
    expect(harness.colorize).toHaveBeenCalledOnce()
    expect(harness.tokenize).toHaveBeenCalledOnce()
    expect(result[0][0].c).toBe('var(--accent)')
    await render(content, 'source.js')
    expect(harness.colorize).toHaveBeenLastCalledWith(content, 'javascript', { tabSize: 2 })
    expect(harness.tokenize).toHaveBeenCalledTimes(2)
  })

  it('ignores stale delayed grammars, cancels while hidden, and leaves original text intact on failure', async () => {
    const finish = new Map<string, () => void>()
    harness.colorize.mockImplementation((content: string) => new Promise<void>((resolve) => finish.set(content, resolve)))
    await render('old source')
    await render('current source', 'other.ts')
    expect(container.textContent).toBe('current source')
    await act(async () => { finish.get('old source')!() })
    expect(harness.tokenize).not.toHaveBeenCalled()
    await act(async () => { finish.get('current source')!() })
    expect(harness.tokenize).toHaveBeenCalledExactlyOnceWith('current source', 'typescript')

    harness.tokenize.mockClear()
    let finishHidden!: () => void
    harness.colorize.mockImplementationOnce(() => new Promise<void>((resolve) => { finishHidden = resolve }))
    await render('const value = 1')
    await render('const value = 1', 'source.ts', false)
    await act(async () => finishHidden())
    expect(harness.tokenize).not.toHaveBeenCalled()
    harness.colorize.mockResolvedValue('unused HTML')
    await render('const value = 1')
    expect(harness.tokenize).toHaveBeenCalledExactlyOnceWith('const value = 1', 'typescript')

    harness.tokenize.mockClear()
    harness.colorize.mockRejectedValueOnce(new Error('grammar unavailable'))
    await render('not lost\n  完整文本\n')
    expect(container.textContent).toBe('not lost\n  完整文本\n')
    expect(harness.tokenize).not.toHaveBeenCalled()
    await render('not lost\n  完整文本\n', 'source.ts', false)
    await render('not lost\n  完整文本\n')
    expect(harness.tokenize).toHaveBeenCalledOnce()
  })
})

describe('WorkbenchDataLanguage & WorkbenchAnnotation', () => {
  const filePath = '来源.ts'
  const fileText = "const original = '工具定义'\nconst next = '用户原文'"
  const patch = `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n@@ -1 +1 @@\n-原始内容\n+用户原文\n`
  const part = { diffText: patch, additions: 1, deletions: 1, hunks: [{ id: 'hunk', header: '@@ -1 +1 @@', patch }] }
  const snapshot: WorkspaceGitReviewSnapshot = { revision: 'a'.repeat(64), workspacePath: 'F:/workspace', repositoryPath: 'F:/workspace', branch: '自定义分支', head: 'head', outsideWorkspaceStagedFiles: 0, files: [{ path: filePath, status: 'modified', indexStatus: 'M', worktreeStatus: ' ', worktreeFingerprint: 'fingerprint', staged: part, unstaged: null }] }
  const noop = () => {}
  const tooltip = () => ({ enter: noop, leave: noop })
  const saveAnnotation = vi.fn()

  function LocaleSwitch() { const { setLocalePreference } = useI18n(); return <button onClick={() => { void setLocalePreference('en-US') }}>English</button> }
  function DiffFixture() { const diff = useWorkbenchDiffModel({ visible: true }); return <section data-diff><WorkbenchPanelDiffRow values={diff.values} /><DiffPageTemplate values={diff.values} /><button onClick={(event) => diff.openGitPopover(event.currentTarget)}>Git</button>{diff.gitPopover}</section> }
  function FilesAndDiff() {
    const files = useWorkbenchFilesModel({ visible: true, width: 800, expanded: true, ensureSideSession: async () => 'side', tooltip, gitFiles: snapshot.files })
    return <><section data-files><button onClick={files.startNewFile}>New file</button><FileTreeTemplate values={files.treeValues(false)} /><WorkbenchPanelFileRow values={files.values} /><FilesPageTemplate values={files.values} /></section><DiffPluginFixture visible><DiffFixture /></DiffPluginFixture></>
  }
  function ledger(): RuntimeContextLedger {
    return {
      version: 1, detailLevel: 'full', generatedAt: '2026-09-08T00:00:00Z', session: { id: 'main', title: '用户会话', messageCount: 0 }, workspace: { path: 'F:/workspace' }, route: { backendType: null, apiProvider: null, model: null },
      contextPolicy: { profileId: null, profileName: null, scope: 'profile', globalTokenBudget: 8000, activeSources: [], sources: [], updatedAt: null },
      stats: { estimatedTotalTokens: 0, contextScopeTokens: 0, promptAppendTokens: 0, promptBlockTokens: 0, documentTokens: 0, historyTokens: 0, historyMessages: 0 },
      prompt: { profileId: null, profileName: null, libraryAccessEnabled: true, resolvedPromptModuleIds: ['user-module'], unresolvedPromptModuleIds: [], disabledPromptModuleIds: [], hashes: null, blocks: [{ id: 'user-module', title: '系统提示', source: 'profile', scope: 'profile', tags: [], estimatedTokens: 100, excerpt: '用户原文' }], chatDispatchSystemPromptMirror: null, providerTurnSettlementProjection: null },
      documents: { manifestPath: null, pinned: [], excluded: [] }, plan: { includedInContextScope: false, assignedPlanId: null, assignedStepId: null, sessionPlan: null, globalPlan: null, scope: null },
      tools: { requestSnapshot: null, allowedTools: [], compiledSurface: { schemaVersion: 'runtime-tools.v1', source: 'runtime-context-ledger', toolsSourceEnabled: false, visible: 0, executable: 0, visibleToolNames: [], executableToolNames: [] }, commandSurface: null, toolScopes: [], mcpServers: [], capabilitySummary: { total: 0, availability: { ready: 0, unavailable: 0 }, risk: {} }, capabilities: [], channels: [] },
    }
  }

  let root: Root, container: HTMLDivElement
  const gitRead = vi.fn(), commit = vi.fn(), fileDiff = vi.fn(), ledgerRead = vi.fn(), sourceRead = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
    for (const mock of [gitRead, commit, fileDiff, ledgerRead, sourceRead, harness.create, saveAnnotation]) mock.mockReset()
    harness.colorize.mockReset().mockResolvedValue('')
    harness.tokenize.mockReset().mockImplementation((text: string) => text.split(/\r?\n/u).map(() => [{ offset: 0, type: 'text' }]))
    gitRead.mockResolvedValue(snapshot); commit.mockResolvedValue({ ok: true, snapshot }); fileDiff.mockResolvedValue({ path: filePath, diffText: '', cacheKey: 'cached', lineCount: 0, isLargeDiff: false }); ledgerRead.mockResolvedValue(ledger()); saveAnnotation.mockResolvedValue(undefined)
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {}, getWorkspaceGitReview: gitRead, commitWorkspaceGitReview: commit, getWorkspaceBranches: async () => ['自定义分支'], getWorkspaceFileDiff: fileDiff, getRuntimeContextLedger: ledgerRead, readPromptModuleSource: sourceRead })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', sessions: [{ id: 'main', title: '用户会话', createdAt: 1, updatedAt: 1, messageCount: 0 }], messageHistoryBySession: { main: { hasMore: false, loading: false, oldestMessageId: null } }, currentWorkspace: { id: 'workspace', name: '用户工作区', path: 'F:/workspace', branch: '自定义分支' }, workspaces: [{ id: 'workspace', name: '用户工作区', path: 'F:/workspace', branch: '自定义分支' }], diffWorksurface: { ...initialState.diffWorksurface, workspacePath: 'F:/workspace', selectedPath: filePath } })
    harness.controller = { activeWorkspacePath: 'F:/workspace', selectedFile: filePath, currentFileResource: { path: filePath, extension: 'ts', kind: 'text', isText: true, readMode: 'full', content: fileText, encoding: 'UTF-8', byteLength: 60, lastModifiedAt: 1 }, currentFileDirty: true, workspaceFileOperationContext: null, filesWorksurface: {}, worksurfaceTree: [{ path: filePath, name: filePath, isFolder: false }], expandedFolderPaths: [], pinnedFilePaths: [], addToast: noop }
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.unstubAllGlobals() })

  const render = async (node: React.ReactNode) => { await act(async () => root.render(<MemoryRouter><I18nProvider><PrototypeUiProvider><WorkbenchFileActionsProvider><LocaleSwitch />{node}</WorkbenchFileActionsProvider></PrototypeUiProvider></I18nProvider></MemoryRouter>)) }
  const button = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLElement>('button,[role="button"]')].find((element) => element.textContent?.trim() === label)!
  const click = async (element: HTMLElement) => { expect(element).toBeDefined(); await act(async () => element.click()) }
  const edit = async (input: HTMLInputElement | HTMLTextAreaElement, value: string) => { await act(async () => { Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) }) }

  it('keeps file creation and Git message drafts, paths and diff text while their actual controls switch language', async () => {
    await render(<FilesAndDiff />)
    await click(button('New file'))
    const fileName = container.querySelector<HTMLInputElement>('[aria-label="新文件名称"]')!
    await edit(fileName, '用户新文件.ts')
    await click(button('Git'))
    const message = document.querySelector<HTMLTextAreaElement>('[aria-label="提交信息"]')!
    await edit(message, '保留我写的提交信息')
    const reads = gitRead.mock.calls.length, fileReads = fileDiff.mock.calls.length
    await click(button('English'))
    expect(container.querySelector('[aria-label="New file name"]')).toBe(fileName)
    expect(fileName.value).toBe('用户新文件.ts')
    expect(document.querySelector('[aria-label="Commit message"]')).toBe(message)
    expect(message.value).toBe('保留我写的提交信息')
    expect(container.querySelector('[data-files]')?.textContent).toContain('Unsaved draft')
    expect(container.querySelector('[data-files]')?.textContent).toContain("const original = '工具定义'")
    expect(container.querySelector('[data-diff]')?.textContent).toContain('用户原文')
    expect(container.querySelector('[data-diff]')?.textContent).toContain(filePath)
    expect(gitRead).toHaveBeenCalledTimes(reads)
    expect(fileDiff).toHaveBeenCalledTimes(fileReads)
    await click(button('Commit'))
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ folderPath: 'F:/workspace', expectedRevision: snapshot.revision, message: '保留我写的提交信息', push: false }))
  })

  it('keeps expanded original ledger content mounted across language switch and offers manual compaction without strategy selection', async () => {
    const text = Array.from({ length: 35 }, (_, index) => `第${index + 1}行 用户原文`).join('\n')
    sourceRead.mockResolvedValue({ id: 'user-module', name: '系统提示', scope: 'profile', manifestPath: 'F:/profile/user-module.json', sourceKind: 'inline', revision: 'r1', offset: 0, nextOffset: null, totalLength: text.length, content: text })
    await render(<WorkbenchLedgerSurface sessionId="main" visible />)
    expect(button('整理上下文')).toBeDefined()
    expect(container.textContent).not.toMatch(/压缩策略|保守|激进/u)
    await click([...container.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.textContent?.includes('系统提示与模块'))!)
    const row = [...container.querySelectorAll<HTMLElement>('[data-peekrow]')].find((element) => element.textContent?.includes('系统提示'))!
    await click(row.querySelector('[data-peek]')!)
    await click(button('原文'))
    const fold = [...document.querySelectorAll<HTMLElement>('[role="button"]')].find((element) => element.textContent?.includes('展开全部'))!
    await click(fold)
    await click(button('English'))
    expect(document.body.textContent).toContain('系统提示 · Current module source')
    expect(document.body.textContent).toContain('第35行 用户原文')
    expect(button('Collapse')).toBe(fold)
    expect(button('Compact context')).toBeDefined()
    expect(container.textContent).not.toMatch(/Compaction strategy|Conservative|Aggressive/u)
    expect(sourceRead).toHaveBeenCalledOnce()
    expect(ledgerRead).toHaveBeenCalledOnce()
  })

  it('preserves recorded command names in ledger rows, source titles and readback requests', async () => {
    const snap = ledger()
    snap.tools.compiledSurface.visibleToolNames = ['run_command', 'task_output']
    snap.tools.compiledSurface.visible = 2
    snap.tools.requestSnapshot = { tools: [{ name: 'run_command', revision: 'run-revision' }, { name: 'task_output', revision: 'output-revision' }] }
    ledgerRead.mockResolvedValue(snap)
    const content = '{"name":"run_command","text":"task_output"}'
    const readOriginal = vi.fn().mockResolvedValue({ title: 'run_command', content, format: 'json', sourceKind: 'current-tool-definition', revision: 'original', offset: 0, nextOffset: null, totalLength: content.length })
    Object.assign(window.workbench, { readRuntimeContextOriginal: readOriginal })
    useWorkbenchStore.setState({ messages: [{ id: 'command-message', role: 'assistant', content: '', timestamp: 1, isComplete: true, toolCalls: [
      { id: 'launch', name: 'run_command', arguments: {}, status: 'completed', result: 'launch result' },
      { id: 'poll', name: 'task_output', arguments: {}, status: 'completed', result: 'poll result' },
    ] }] })
    await render(<WorkbenchLedgerSurface sessionId="main" visible />)
    for (const title of ['工具定义', '工具结果']) {
      await click([...container.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.includes(title))!)
    }
    const rows = [...container.querySelectorAll<HTMLElement>('[data-peekrow]')]
    expect(rows.filter((r) => r.textContent?.includes('run_command'))).toHaveLength(2)
    expect(rows.filter((r) => r.textContent?.includes('task_output'))).toHaveLength(2)
    expect(rows.some((r) => /exec_command|control_command/u.test(r.textContent ?? ''))).toBe(false)
    await click(rows.find((r) => r.textContent?.includes('run_command'))!.querySelector('[data-peek]')!)
    expect(readOriginal).toHaveBeenCalledWith({ kind: 'tool-definition', sessionId: 'main', name: 'run_command', expectedRevision: 'run-revision', offset: 0 })
    expect(document.body.textContent).toContain('run_command · 最近请求的工具定义原文')
    expect(document.body.textContent).toContain(content)
    expect(snap.tools.compiledSurface.visibleToolNames).toEqual(['run_command', 'task_output'])
  })

  it('keeps an annotation draft unchanged across language switch and enforces attachment limits & rejection reasons', async () => {
    await render(<WorkbenchAnnotation mode="compose" quote="系统提示" note="" onSave={saveAnnotation} onClose={noop} />)
    const input = container.querySelector<HTMLInputElement>('[placeholder="添加批注…"]')!
    await edit(input, '  用户的批注  ')
    await click(button('English'))
    expect(container.querySelector('[placeholder="Add an annotation…"]')).toBe(input)
    expect(input.value).toBe('  用户的批注  ')
    expect(container.textContent).toContain('系统提示')
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(saveAnnotation).toHaveBeenCalledWith({ note: '  用户的批注  ', attachments: [], removeAttachmentIds: [] })

    saveAnnotation.mockClear()
    const retainedImages = Array.from({ length: RUNTIME_PROMPT_IMAGE_MAX_COUNT }, (_, index) => ({ id: `img-${index}`, blobId: `img-${index}`, type: 'image' as const, name: `img-${index}.png`, mimeType: 'image/png', byteLength: 10 }))
    Object.assign(window.workbench, {
      getLocalePreference: async () => 'zh-CN',
      captureSelectedChatFile: vi.fn(async (file: File) => file.name.startsWith('stored-')
        ? { type: 'file' as const, name: file.name, content: '', mimeType: 'text/plain', storedFile: { id: 'a'.repeat(32), byteLength: file.size, sha256: `sha256:${'b'.repeat(64)}` as const } }
        : null),
    })
    await act(async () => root.render(null))
    await render(<WorkbenchAnnotation mode="compose" quote="系统提示" note="" attachments={retainedImages} onSave={saveAnnotation} onClose={noop} />)
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!
    const pick = async (files: File[]) => {
      await act(async () => { Object.defineProperty(picker, 'files', { configurable: true, value: files }); picker.dispatchEvent(new Event('change', { bubbles: true })); await new Promise((r) => setTimeout(r, 0)) })
    }
    await pick([new File(['<svg/>'], 'diagram.svg', { type: 'image/svg+xml' })])
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('暂不支持图片格式：diagram.svg')
    await pick([new File(['png'], 'clip.png', { type: 'image/png' })])
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('附件超出当前单次上传数量或总大小。')
    const huge = new File(['x'], 'huge.bin', { type: 'application/octet-stream' })
    Object.defineProperty(huge, 'size', { value: 21 * 1024 * 1024 })
    await pick([huge])
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('附件超出当前上传大小：huge.bin')
    await pick(Array.from({ length: 33 }, (_, index) => new File(['ok'], `stored-${index}.txt`, { type: 'text/plain' })))
    expect(container.querySelector('[role="alert"]')).toBeNull()
    await act(async () => container.querySelector<HTMLInputElement>('[placeholder="添加批注…"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(saveAnnotation.mock.calls[0]?.[0]?.attachments).toHaveLength(33)
  })

  it('forwards existing main-composer attachments when sending file annotations so over-budget inline images are skipped', async () => {
    function DockedFiles() {
      const files = useWorkbenchFilesModel({ visible: true, width: 420, expanded: false, ensureSideSession: async () => null, tooltip, gitFiles: [] })
      return <button onClick={() => { void files.sendAnnotations() }}>发送批注</button>
    }
    Object.assign(window.workbench, {
      listWorkspaceFileAnnotations: vi.fn().mockResolvedValue({ items: [{ id: 'anno-1', quotePreview: '工具定义', notePreview: '请检查附图', createdAt: '', updatedAt: '', resolved: false, attachmentCount: 1, replyCount: 0 }], nextCursor: null }),
      readWorkspaceFileAnnotation: vi.fn().mockResolvedValue({ id: 'anno-1', documentPath: filePath, quote: '工具定义', note: '请检查附图', createdAt: '2026-09-08T00:00:00Z', updatedAt: '2026-09-08T00:00:00Z', resolved: false, attachments: [{ id: 'att-1', blobId: 'blob-1', type: 'image', name: 'shot.png', mimeType: 'image/png', byteLength: 16 }] }),
      readWorkspaceFileAnnotationAttachment: vi.fn().mockResolvedValue({ type: 'image', name: 'shot.png', mimeType: 'image/png', content: 'AA==' }),
    })
    useWorkbenchStore.setState({
      pendingAttachments: Array.from({ length: RUNTIME_PROMPT_IMAGE_MAX_COUNT }, (_, index) => ({ id: `existing-${index}`, name: `existing-${index}.png`, type: 'image' as const, size: 16, content: 'AA==', mimeType: 'image/png' })),
    })
    const received: ComposerInsertion[] = []
    const release = receiveComposerInsertions((insertion) => received.push(insertion), { scope: 'main', sessionId: 'main' })
    try {
      await render(<DockedFiles />)
      await click(button('发送批注'))
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
      expect(received).toEqual([{ kind: 'quote', quote: expect.objectContaining({ text: '工具定义', annotation: { id: 'anno-1', note: '请检查附图' } }) }])
      expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toContain('shot.png：当前草稿的附件大小或图片数量已达发送限制。')
    } finally { release() }
  })
})

describe('WorkbenchFileActions menu and hover preview lifecycle', () => {
  let root: Root, container: HTMLDivElement
  const source = { workspacePath: 'F:/ws', relativePath: 'src/a.ts' }
  const toggled = vi.fn()
  const metadata = { source, name: 'a.ts', byteLength: 40, mimeType: 'text/plain', isText: true }
  let resolveMetadata: (value: typeof metadata) => void

  function Opener({ extra, showLink = true }: { extra?: readonly { label: string; click: () => void }[]; showLink?: boolean }) {
    const actions = useWorkbenchFileActions()
    return (
      <>
        <button type="button" onClick={(event) => actions.openMenu(source, event.currentTarget, { header: true, extra })}>文件行 ⋯</button>
        <button type="button" onClick={(event) => actions.openMenu(source, event.currentTarget)}>胶囊 ⋯</button>
        {showLink && <PrototypeFileLink reference={{ raw: source.relativePath, path: source.relativePath, workspacePath: source.workspacePath }} />}
      </>
    )
  }

  const rows = () => [...document.querySelectorAll<HTMLElement>('[data-screen-label="文件右键菜单"] button')].map((b) => b.textContent)
  const card = () => document.querySelector('[data-screen-label="文件悬停卡"],[data-screen-label="变更快照浮窗"]')
  const link = () => container.querySelector<HTMLElement>('[data-hbs-file]')!
  const open = async (label: string) => { await act(async () => [...container.querySelectorAll('button')].find((n) => n.textContent === label)!.click()) }
  const render = async (extra?: readonly { label: string; click: () => void }[], showLink = true) => {
    await act(async () => root.render(<I18nProvider><NativeSurfaceVisibilityProvider visible><PrototypeUiProvider><WorkbenchFileActionsProvider><Opener extra={extra} showLink={showLink} /></WorkbenchFileActionsProvider></PrototypeUiProvider></NativeSurfaceVisibilityProvider></I18nProvider>))
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    toggled.mockClear(); harness.openFile.mockReset()
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN' })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.useRealTimers(); vi.unstubAllGlobals() })

  it('opens keyboard context menu on Shift+F10, releases Tab cleanly, scopes view preferences to header menu, and copies path silently', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await render([{ label: '自动换行', click: toggled }])

    link().focus()
    await act(async () => link().dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })))
    expect(document.activeElement?.textContent).toBe('加入会话上下文')
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => document.activeElement!.dispatchEvent(tab))
    expect(tab.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(link())
    expect(rows()).toHaveLength(0)
    expect(harness.openFile).not.toHaveBeenCalled()

    await open('胶囊 ⋯')
    expect(rows()).not.toContain('自动换行')
    expect(rows()).toContain('加入会话上下文')
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

    await open('文件行 ⋯')
    expect(rows()).toContain('自动换行')
    await act(async () => [...document.querySelectorAll<HTMLElement>('[data-screen-label="文件右键菜单"] button')].find((b) => b.textContent === '自动换行')!.click())
    expect(toggled).toHaveBeenCalledOnce()
    expect(document.querySelector('[data-screen-label="文件右键菜单"]')).toBeNull()

    await render()
    await open('文件行 ⋯')
    expect(rows()).toEqual(['复制路径', '在 VS Code 中打开', '打开方式…', '另存为…', '打开所在文件夹', '在资源管理器中显示'])
    await act(async () => [...document.querySelectorAll<HTMLElement>('[data-screen-label="文件右键菜单"] button')].find((b) => b.textContent === '复制路径')!.click())
    expect(writeText).toHaveBeenCalledWith('src/a.ts')
    expect(document.querySelector('[data-screen-label="文件右键菜单"]')).toBeNull()
    expect(useWorkbenchStore.getState().toasts).toHaveLength(0)
    expect(document.querySelector('[role="status"]:not([data-hbs-copy-live])')).toBeNull()
  })

  describe('file hover preview lifecycle', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.stubGlobal('workbench', {
        getLocalePreference: async () => 'zh-CN',
        getChatFileMetadata: vi.fn(() => new Promise<typeof metadata>((resolve) => { resolveMetadata = resolve })),
        readWorkspaceTextWindow: vi.fn(async () => ({ content: 'file preview' })),
        getWorkspaceFileDiff: vi.fn(async () => null),
      })
    })
    const hover = async (delay = 300) => { await act(async () => { link().dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); vi.advanceTimersByTime(delay) }) }
    const finishRead = async () => { await act(async () => resolveMetadata(metadata)) }

    it.each(['click', 'Enter', ' '] as const)('dismisses a loading preview when opened with %s', async (action) => {
      await render(); await hover()
      expect(card()?.textContent).toContain('正在读取')
      await act(async () => { if (action === 'click') link().click(); else link().dispatchEvent(new KeyboardEvent('keydown', { key: action, bubbles: true })) })
      expect(harness.openFile).toHaveBeenCalledOnce()
      expect(card()).toBeNull()
      await finishRead()
      expect(card()).toBeNull()
      expect(window.workbench.readWorkspaceTextWindow).not.toHaveBeenCalled()
    })

    it.each(['pointerdown', 'click', 'scroll', 'Escape', 'blur', 'resize', 'mousemove'])('dismisses a completed preview on %s', async (event) => {
      await render(); await hover(); await finishRead()
      expect(card()?.textContent).toContain('file preview')
      await act(async () => {
        if (event === 'Escape') document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        else if (event === 'blur' || event === 'resize') window.dispatchEvent(new Event(event))
        else document.body.dispatchEvent(new MouseEvent(event, { bubbles: true }))
      })
      expect(card()).toBeNull()
    })

    it('cancels hover delay on early press, ignores stale/late reads, and allows re-hovering after dismissal', async () => {
      await render()
      await hover(200)
      await act(async () => { document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); vi.advanceTimersByTime(300) })
      expect(card()).toBeNull()
      expect(window.workbench.getChatFileMetadata).not.toHaveBeenCalled()

      // Removing link during load prevents stale restore
      await hover()
      await render(undefined, false)
      await finishRead()
      expect(card()).toBeNull()

      // Dismissing before text read resolves prevents late restore
      let resolveText!: (value: { content: string }) => void
      vi.mocked(window.workbench.readWorkspaceTextWindow).mockImplementationOnce(() => new Promise((r) => { resolveText = r as typeof resolveText }))
      await render(); await hover(); await finishRead()
      await act(async () => document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })))
      await act(async () => resolveText({ content: 'late preview' }))
      expect(card()).toBeNull()

      // Re-hovering ignores older pending metadata
      await hover()
      const finishOldRead = resolveMetadata
      await act(async () => document.body.click())
      await hover()
      await act(async () => finishOldRead({ ...metadata, name: 'stale.ts' }))
      expect(card()?.textContent).toContain('正在读取')
      expect(card()?.textContent).not.toContain('stale.ts')
      await finishRead()
      expect(card()?.textContent).toContain('file preview')

      // Moving across link children preserves preview; dismissing and re-hovering restores it
      await act(async () => link().firstElementChild!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })))
      expect(card()).not.toBeNull()
      await act(async () => document.body.click())
      expect(card()).toBeNull()
      await hover(); await finishRead()
      expect(card()?.textContent).toContain('file preview')
    })
  })
})
