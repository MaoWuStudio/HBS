// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceGitSyncState } from '@shared/workspace/workspaceGitReview'
import { getParsedFileDiffFocus, parseUnifiedDiff } from './diffParser'
import { useGitPopover, type GitPopoverPort } from './useGitPopover'
import { useWorkspaceGitReview, type WorkspaceGitReviewPort } from './useWorkspaceGitReview'
import { WorkspaceGitSyncPanel } from './WorkspaceGitSyncPanel'

describe('diff parser', () => {
  it('returns null when the input has no unified-diff hunk', () => {
    expect(parseUnifiedDiff('notes.txt', 'plain text')).toBeNull()
  })

  it('preserves line numbers for context, removals, and additions', () => {
    const parsed = parseUnifiedDiff(
      'notes.txt',
      '@@ -1,2 +1,2 @@\n unchanged\n-before\n+after',
    )

    expect(parsed).toEqual({
      path: 'notes.txt',
      hunks: [{
        header: '@@ -1,2 +1,2 @@',
        lines: [
          { type: 'context', leftNum: 1, rightNum: 1, content: 'unchanged' },
          { type: 'del', leftNum: 2, content: 'before' },
          { type: 'add', rightNum: 2, content: 'after' },
        ],
      }],
    })
  })

  it('derives the visible focus range from parsed hunks', () => {
    const parsed = parseUnifiedDiff(
      'notes.txt',
      '@@ -8,2 +12,2 @@\n unchanged\n-before\n+after',
    )

    expect(parsed && getParsedFileDiffFocus(parsed)).toEqual({
      startLine: 9,
      endLine: 13,
    })
  })
})

describe('Git popup operation coordination', () => {
  type Review = ReturnType<typeof useWorkspaceGitReview>
  let container: HTMLDivElement, root: Root, review: Review, port: GitPopoverPort

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    review = {
      snapshot: { revision: 'r', workspacePath: 'F:/repo', repositoryPath: 'F:/repo', branch: 'main', head: 'head', files: [], outsideWorkspaceStagedFiles: 0 },
      syncState: null, syncError: null, loading: false, busy: false, error: null, notice: null, pushOutcome: undefined, notGitRepo: false,
      refresh: vi.fn().mockResolvedValue(undefined), mutate: vi.fn().mockResolvedValue(true), commit: vi.fn().mockResolvedValue(true), push: vi.fn().mockResolvedValue(true), synchronize: vi.fn().mockResolvedValue(true),
    }
    port = { openFile: vi.fn().mockResolvedValue(true), branches: vi.fn().mockResolvedValue(['main', 'feature']), switchBranch: vi.fn().mockResolvedValue({ success: true, message: '' }), branchChanged: vi.fn(), notify: vi.fn() }
  })

  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  function Fixture({ state }: { state: Review }) {
    const popup = useGitPopover({ review: state, workspacePath: 'F:/repo', port })
    return <><button onClick={() => popup.open()}>Open Git</button>{popup.popup}</>
  }
  const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!
  const click = async (label: string) => { await act(async () => button(label).click()) }
  const render = async () => { await act(async () => root.render(<Fixture state={review} />)) }

  it('waits for branch switching and its refresh before allowing push', async () => {
    let finish!: (value: { success: boolean; message: string }) => void
    let finishRefresh!: () => void
    vi.mocked(port.switchBranch).mockImplementation(() => new Promise(resolve => { finish = resolve }))
    vi.mocked(review.refresh).mockImplementation(() => new Promise(resolve => { finishRefresh = resolve }))
    await render(); await click('Open Git'); await click('main'); await click('feature')
    expect(port.switchBranch).toHaveBeenCalledWith('feature', false)
    expect(button('推送').getAttribute('aria-disabled')).toBe('true')
    await click('推送'); expect(review.push).not.toHaveBeenCalled()
    await act(async () => finish({ success: true, message: '' }))
    expect(review.refresh).toHaveBeenCalledOnce()
    expect(button('推送').getAttribute('aria-disabled')).toBe('true')
    await click('推送'); expect(review.push).not.toHaveBeenCalled()
    await act(async () => finishRefresh())
    expect(button('推送').getAttribute('aria-disabled')).toBe('false')
    await click('推送'); expect(review.push).toHaveBeenCalledOnce()
  })

  it('does not push or switch branch using a snapshot that is still being refreshed', async () => {
    await render(); await click('Open Git'); await click('main')
    review = { ...review, loading: true }; await render()
    expect(button('推送').getAttribute('aria-disabled')).toBe('true')
    await click('推送'); await click('feature')
    expect(review.push).not.toHaveBeenCalled(); expect(port.switchBranch).not.toHaveBeenCalled()
    review = { ...review, loading: false }; await render()
    await click('feature'); expect(port.switchBranch).toHaveBeenCalledWith('feature', false)
  })

  it('shows completed work alongside the subsequent failure', async () => {
    review = { ...review, notice: '本地提交 abc123 已创建。', error: '远端拒绝推送。' }
    await render(); await click('Open Git')
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('本地提交 abc123 已创建。')
    expect(dialog.textContent).toContain('远端拒绝推送。')
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe('本地提交 abc123 已创建。')
    expect(dialog.querySelector<HTMLDetailsElement>('.workspace-git-diagnostic')?.open).toBe(false)
    expect(dialog.textContent).toContain('工作树没有未提交变更')
  })

  it('does not commit when Ctrl+Enter is used inside the remote editor', async () => {
    review = { ...review, syncState: { revision: 's', repositoryPath: 'F:/repo', branch: 'main', upstream: null, ahead: null, behind: null, remotes: [], operation: null, conflicts: [], outsideWorkspaceConflicts: 0 } }
    await render(); await click('Open Git'); await click('添加远端')
    const input = document.querySelector<HTMLInputElement>('.workspace-git-sync input')!
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })))
    expect(review.commit).not.toHaveBeenCalled()
    expect(review.push).not.toHaveBeenCalled()
  })

  it('marks the staged scope chip as disabled with tooltip help instead of firing a toast', async () => {
    review = {
      ...review,
      snapshot: {
        ...review.snapshot!,
        files: [{ path: 'a.ts', status: 'modified', indexStatus: 'M', worktreeStatus: ' ', worktreeFingerprint: null, staged: { diffText: '', hunks: [], additions: 1, deletions: 0 }, unstaged: null }],
      },
    }
    await render(); await click('Open Git')
    const staged = [...document.querySelectorAll('button')].find(item => item.textContent?.includes('已采纳'))!
    expect(staged.getAttribute('aria-disabled')).toBe('true')
    expect(staged.getAttribute('data-hbs-tooltip')).toContain('已采纳的变更将一起提交')
    await act(async () => staged.click())
    expect(port.notify).not.toHaveBeenCalled()
  })
})

describe('Git sync controls', () => {
  const initial: WorkspaceGitSyncState = {
    revision: 's',
    repositoryPath: 'F:/repo',
    branch: 'main',
    upstream: 'origin/main',
    ahead: 1,
    behind: 2,
    remotes: [{ name: 'origin', fetchUrls: ['https://example.invalid/repo.git'], pushUrls: ['https://example.invalid/repo.git'] }],
    operation: null,
    conflicts: [],
    outsideWorkspaceConflicts: 0,
  }
  let container: HTMLDivElement, root: Root
  const sync = vi.fn(), mutate = vi.fn(), openFile = vi.fn(), refresh = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    sync.mockReset().mockResolvedValue(true); mutate.mockReset(); openFile.mockReset().mockResolvedValue(true); refresh.mockReset()
  })

  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent === label)!
  const click = async (label: string) => { await act(async () => button(label).click()) }
  async function mount(state: WorkspaceGitSyncState | null = initial, readOnly = false, syncError: string | null = null) {
    const review = { syncState: state, syncError, busy: false, loading: false, synchronize: sync, mutate, refresh } as unknown as ReturnType<typeof useWorkspaceGitReview>
    await act(async () => root.render(<WorkspaceGitSyncPanel review={review} readOnly={readOnly} branchBusy={false} openFile={openFile} />))
  }

  it('opens a failed status read so its reason and retry are visible', async () => {
    await mount(null, false, 'Cannot read remote configuration')
    expect(container.querySelector('details')?.open).toBe(true)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Cannot read remote configuration')
    await click('刷新'); expect(refresh).toHaveBeenCalledOnce()
    expect(sync).not.toHaveBeenCalled()
  })

  it('keeps an unsaved remote draft across status refreshes and failed adds', async () => {
    await mount()
    await click('添加远端')
    const inputs = [...container.querySelectorAll('input')]
    await act(async () => {
      for (const [index, value] of ['team', 'https://example.invalid/team/repository.git'].entries()) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(inputs[index], value)
        inputs[index].dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    await mount({ ...initial, revision: 'refreshed', ahead: 2 })
    sync.mockResolvedValueOnce(false)
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(sync).toHaveBeenCalledWith({ action: 'add-remote', remote: 'team', url: 'https://example.invalid/team/repository.git' })
    expect(inputs.map(input => input.value)).toEqual(['team', 'https://example.invalid/team/repository.git'])
    await click('取消')
    expect(container.querySelector('form')).toBeNull()
  })

  it('uses the chosen pull policy and exposes fetch separately from remote checking', async () => {
    await mount()
    expect(container.textContent).toContain('领先 1 · 落后 2')
    await click('获取更新'); expect(sync).toHaveBeenLastCalledWith({ action: 'fetch', remote: 'origin' })
    const select = container.querySelector<HTMLSelectElement>('[aria-label="拉取方式"]')!
    await act(async () => { select.value = 'rebase'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    await click('拉取'); expect(sync).toHaveBeenLastCalledWith({ action: 'pull', strategy: 'rebase' })
    await click('检查远端'); expect(sync).toHaveBeenLastCalledWith({ action: 'check-remote', remote: 'origin' })
    expect(container.textContent).not.toContain('已登录')
  })

  it('opens a conflicted file, marks only it resolved, and requires a separate abort choice', async () => {
    await mount({ ...initial, operation: 'rebase', conflicts: ['src/文件.ts'] })
    expect(container.querySelector('details')?.open).toBe(true)
    expect(button('继续').disabled).toBe(true)
    await click('src/文件.ts'); expect(openFile).toHaveBeenCalledWith('src/文件.ts')
    await click('标记已解决'); expect(mutate).toHaveBeenCalledWith('stage', 'src/文件.ts')
    await click('中止操作'); expect(sync).not.toHaveBeenCalled()
    await click('取消'); expect(sync).not.toHaveBeenCalled()
    await click('中止操作'); await click('确认中止'); expect(sync).toHaveBeenCalledWith({ action: 'abort' })
    await mount({ ...initial, operation: 'rebase' }); expect(button('继续').disabled).toBe(false)
  })

  it('keeps read-only Git views read-only while allowing a remote read check', async () => {
    await mount({ ...initial, operation: 'merge', conflicts: ['file.txt'] }, true)
    for (const label of ['获取更新', '拉取', '添加远端', '标记已解决', '中止操作']) expect(button(label).disabled, label).toBe(true)
    expect(button('检查远端').disabled).toBe(false)
  })

  it('offers explicit publication when there is no upstream', async () => {
    await mount({ ...initial, upstream: null, ahead: null, behind: null })
    expect(button('拉取')).toBeUndefined()
    await click('推送并设置上游'); expect(sync).toHaveBeenCalledWith({ action: 'publish', remote: 'origin' })
    await click('设置上游'); expect(sync).toHaveBeenLastCalledWith({ action: 'set-upstream', remote: 'origin' })
    await mount({ ...initial, upstream: null, ahead: null, behind: null }, true)
    expect(button('设置上游').disabled).toBe(true)
  })

  it('keeps confirmed remote success visible and offers local repair after a partial push', async () => {
    const snapshot = { revision: 'r', workspacePath: 'F:/repo', repositoryPath: 'F:/repo', branch: 'main', head: 'head', files: [], outsideWorkspaceStagedFiles: 0 }
    const state = { ...initial, upstream: null, ahead: null, behind: null }
    const push = vi.fn(async () => ({ ok: false, snapshot, pushed: true, pushOutcome: { remote: 'succeeded' as const, localTracking: 'failed' as const }, error: 'Permission denied: .git/config', commitHash: 'abc123' }))
    const port: WorkspaceGitReviewPort = { read: async () => snapshot, syncState: async () => state, mutate, commit: push, push, sync }
    const binding = { identity: 'partial', port }
    let model!: ReturnType<typeof useWorkspaceGitReview>
    function Fixture() {
      model = useWorkspaceGitReview('F:/repo', null, true, binding)
      return <><output>{model.notice}</output><WorkspaceGitSyncPanel review={model} readOnly={false} branchBusy={false} openFile={openFile} /></>
    }
    await act(async () => root.render(<Fixture />))
    await act(async () => { expect(await model.push()).toBe(false) })
    expect(container.textContent).toContain('本地提交 abc123 已创建')
    expect(container.textContent).toContain('远端已接收推送，但本地跟踪未更新')
    expect(container.querySelector('details')?.open).toBe(true)
    sync.mockResolvedValueOnce({ ok: true, snapshot, syncState: initial, completedAction: 'set-upstream' })
    await click('修复本地跟踪')
    expect(sync).toHaveBeenCalledWith({ action: 'set-upstream', remote: 'origin', expectedRevision: 'r', expectedSyncRevision: 's' })
    expect(push).toHaveBeenCalledOnce()
    expect(model.error).toBeNull()
    expect(model.pushOutcome).toBeUndefined()
  })

  it('does not attach a late remote status to a different workspace', async () => {
    let finish!: (state: WorkspaceGitSyncState) => void
    const read = vi.fn(async () => ({ revision: 'r', workspacePath: 'F:/repo', repositoryPath: 'F:/repo', branch: 'main', head: 'head', files: [], outsideWorkspaceStagedFiles: 0 }))
    const port: WorkspaceGitReviewPort = { read, syncState: vi.fn(() => new Promise<WorkspaceGitSyncState>(resolve => { finish = resolve })), mutate, commit: mutate, push: mutate, sync }
    let model!: ReturnType<typeof useWorkspaceGitReview>
    function Fixture({ folder }: { folder: string }) { model = useWorkspaceGitReview(folder, null, true, folder === 'F:/repo' ? bindingA : bindingB); return <output>{model.syncState?.upstream}</output> }
    const bindingA = { identity: 'a', port }, bindingB = { identity: 'b', port: { ...port, read: async () => ({ ...(await read()), workspacePath: 'F:/other' }), syncState: async () => ({ ...initial, repositoryPath: 'F:/other', upstream: 'other/main' }) } }
    await act(async () => root.render(<Fixture folder="F:/repo" />))
    await act(async () => root.render(<Fixture folder="F:/other" />))
    await act(async () => finish(initial))
    expect(container.textContent).toBe('other/main')
    sync.mockResolvedValue({ ok: true, snapshot: { ...(await read()), workspacePath: 'F:/other' }, syncState: { ...initial, repositoryPath: 'F:/other', upstream: 'other/main' } })
    await act(async () => { await model.synchronize({ action: 'fetch', remote: 'origin' }) })
    expect(sync).toHaveBeenCalledWith({ action: 'fetch', remote: 'origin', expectedRevision: 'r', expectedSyncRevision: 's' })
    sync.mockResolvedValue({ ok: false, snapshot: { ...(await read()), workspacePath: 'F:/other' }, syncState: null, completedAction: 'fetch', error: 'Git status could not be refreshed' })
    await act(async () => { await model.synchronize({ action: 'fetch', remote: 'origin' }) })
    expect(model.error).toBe('Git status could not be refreshed')
    expect(model.notice).toContain('Git 命令已完成')
  })
})
