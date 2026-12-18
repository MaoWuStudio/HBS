// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AgentHookRuntime, installAgentHookRuntime } from '../../harness/hooks/agent-hook-runtime'
import { WorkspaceExplorerService } from '../explorer/workspace-explorer-service'
import { splitWorkspaceGitDiff } from './workspace-git-review-patch'
import { WorkspaceGitReviewService } from './workspace-git-review-service'
import { useGitReviewFixture, useWorkspaceGitLocaleGuard } from './test-support/git-review-fixture'

useWorkspaceGitLocaleGuard()

describe('Git bulk patch records', () => {
  it.each(['\r', '\u2028', '\u2029'])('preserves a header-like sequence inside file content separated by %j', (separator) => {
    const original = `diff --git a/real.txt b/real.txt\n--- a/real.txt\n+++ b/real.txt\n@@ -1 +1 @@\n-old\n+content${separator}diff --git a/fake.txt b/fake.txt\n`
    const parts = splitWorkspaceGitDiff(original)
    expect([...parts.keys()]).toEqual(['real.txt']); expect(parts.get('real.txt')).toBe(original)
  })

  it('decodes Git C-quoted UTF-8 paths and preserves every patch byte', () => {
    const header = 'diff --git "a/\\344\\270\\255\\346\\226\\207\\tname.txt" "b/\\344\\270\\255\\346\\226\\207\\tname.txt"\n'
    const patch = `${header}--- /dev/null\n+++ "b/\\344\\270\\255\\346\\226\\207\\tname.txt"\n@@ -0,0 +1 @@\n+hello\n`
    expect(splitWorkspaceGitDiff(patch).get('中文\tname.txt')).toBe(patch)
  })

  it('keeps submodule log metadata out of the preceding ordinary file', () => {
    const first = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n'
    const last = 'diff --git a/z.txt b/z.txt\n--- a/z.txt\n+++ b/z.txt\n@@ -1 +1 @@\n-old\n+new\n'
    const result = splitWorkspaceGitDiff(`${first}Submodule m-sub old..new:\n  > a submodule commit\n${last}`)
    expect(result.get('a.txt')).toBe(first); expect(result.get('z.txt')).toBe(last); expect(result.has('m-sub')).toBe(false)
  })
})

// Each case starts many real Git processes; the aggregate app run shares CPU and disk with other suites.
describe('Git review against real repositories', { timeout: 30_000 }, () => {
  const fixture = useGitReviewFixture()

  it('does not launch configured fsmonitor commands while displaying summary, patches or synchronization state', async () => {
    const { root, git, service, edited } = await fixture()
    const marker = path.join(root, '.git', 'fsmonitor-ran'), script = path.join(root, '.git', 'fsmonitor.sh')
    await fs.writeFile(script, `#!/bin/sh\nprintf invoked > '${marker.replace(/\\/gu, '/')}'\nprintf 'fixture\\0'\n`)
    await git(['config', 'core.fsmonitor', `sh '${script.replace(/\\/gu, '/')}'`])
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    expect((await service.getSummary(root)).files).toHaveLength(1)
    expect((await service.getSnapshot(root)).files).toHaveLength(1)
    expect((await service.getSyncState(root)).branch).toBe('main')
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    // Explicit manual Git retains its configured programs, proving the fixture
    // would execute without the observation boundary.
    await git(['status', '--porcelain'])
    expect(await fs.readFile(marker, 'utf8')).toBe('invoked')
  })

  it('reads a many-file snapshot with a constant number of tracked diff processes', async () => {
    const { root, run, git } = await fixture()
    const names = Array.from({ length: 64 }, (_, index) => `file-${index}.ts`)
    for (const name of names) await fs.writeFile(path.join(root, name), 'export const value = 1\n')
    await git(['add', '--', ...names]); await git(['commit', '-m', 'many file baseline'])
    for (const name of names) await fs.writeFile(path.join(root, name), 'export const value = 2\n')
    await git(['add', '--', ...names.filter((_name, index) => index % 2 === 0)])
    for (const name of names) await fs.writeFile(path.join(root, name), 'export const value = 3\n')
    const measured = vi.fn(run), service = new WorkspaceGitReviewService(measured), started = performance.now()
    const snapshot = await service.getSnapshot(root)
    const diffProcesses = measured.mock.calls.filter(([, args]) => args.includes('diff') && args.includes('--unified=3')).length
    console.info('[GitReviewPerf]', JSON.stringify({ files: snapshot.files.length, elapsedMs: Math.round(performance.now() - started), diffProcesses }))
    expect(snapshot.files).toHaveLength(64)
    expect(snapshot.files.filter((file) => file.staged)).toHaveLength(32)
    expect(snapshot.files.every((file) => file.unstaged?.diffText.includes('value = 3'))).toBe(true)
    expect(diffProcesses).toBe(2)
  })

  it('reads path/status summary without complete patches or file contents', async () => {
    const { root, run, git } = await fixture()
    await fs.writeFile(path.join(root, 'sample.txt'), 'changed\n')
    await fs.writeFile(path.join(root, 'added.txt'), 'new file\n')
    await git(['add', '--', 'sample.txt'])
    const measured = vi.fn(run), service = new WorkspaceGitReviewService(measured), readFile = vi.spyOn(fs, 'readFile'), authorize = vi.fn()
    const started = performance.now(), summary = await service.getSummary(root, { authorizePath: authorize })
    console.info('[GitSummaryPerf]', JSON.stringify({ elapsedMs: Math.round(performance.now() - started), gitProcesses: measured.mock.calls.length, diffProcesses: measured.mock.calls.filter(([, args]) => args.includes('diff')).length, contentReads: readFile.mock.calls.length }))
    expect(summary.branch).toBe('main')
    expect(summary.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'sample.txt', indexStatus: 'M' }), expect.objectContaining({ path: 'added.txt', status: 'added' })]))
    expect(authorize).toHaveBeenCalledWith('sample.txt', 'read'); expect(authorize).toHaveBeenCalledWith('added.txt', 'read')
    expect(measured.mock.calls.some(([, args]) => args.includes('diff'))).toBe(false); expect(readFile).not.toHaveBeenCalled()
    readFile.mockRestore()
    await expect(service.getSummary(root, { authorizePath: () => { throw new Error('denied path') } })).rejects.toThrow('denied path')
  })

  it('reports the actual branch before the first commit, after a switch, and in detached HEAD', async () => {
    const { root, service, git } = await fixture(true)
    await git(['symbolic-ref', 'HEAD', 'refs/heads/trunk'])
    expect(await service.getSummary(root)).toMatchObject({ branch: 'trunk', files: [] })
    await fs.writeFile(path.join(root, 'first.txt'), 'first commit\n')
    await git(['add', '--', 'first.txt']); await git(['commit', '-m', 'first'])
    await git(['switch', '-c', 'feature/current'])
    expect(await service.getSummary(root)).toMatchObject({ branch: 'feature/current', files: [] })
    await git(['checkout', '--detach'])
    expect(await service.getSummary(root)).toMatchObject({ branch: null, files: [] })
  })

  it('does not describe a failed branch read as detached HEAD', async () => {
    const { root, run } = await fixture()
    const service = new WorkspaceGitReviewService((cwd, args, options) => args.includes('symbolic-ref')
      ? Promise.resolve({ stdout: '', stderr: 'Cannot read repository HEAD', exitCode: 128 })
      : run(cwd, args, options))
    await expect(service.getSummary(root)).rejects.toThrow('Cannot read repository HEAD')
  })

  it('preserves per-file staged and unstaged text for renames, binary changes and paths with spaces or Unicode', async () => {
    const { root, service, git } = await fixture()
    const names = ['a b/nested b/name.txt', '中文 文件.txt', 'old-name.txt', 'binary.bin']
    await fs.mkdir(path.join(root, 'a b', 'nested b'), { recursive: true })
    for (const name of names) await fs.writeFile(path.join(root, name), name === 'binary.bin' ? Buffer.from([0, 1, 2]) : 'original\n')
    await git(['add', '--', ...names]); await git(['commit', '-m', 'path baseline'])
    await fs.rename(path.join(root, 'old-name.txt'), path.join(root, 'new name.txt'))
    await git(['add', '--', 'old-name.txt', 'new name.txt'])
    for (const name of names.filter((value) => value !== 'old-name.txt')) await fs.writeFile(path.join(root, name), name === 'binary.bin' ? Buffer.from([0, 3, 4]) : 'edited\rwith separator\u2028diff --git a/fake b/fake\n')
    const snapshot = await service.getSnapshot(root)
    for (const file of snapshot.files) for (const side of ['staged', 'unstaged'] as const) if (file[side]) {
      const original = await git(['diff', ...(side === 'staged' ? ['--cached'] : []), '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', '--', file.path])
      expect(file[side]!.diffText, `${file.path} ${side}`).toBe(original)
    }
    expect(snapshot.files.map((file) => file.path)).toEqual(expect.arrayContaining(['old-name.txt', 'new name.txt', '中文 文件.txt', 'binary.bin']))
  })

  it.each(['log', 'diff'])('preserves submodule %s presentation alongside ordinary patches', async (format) => {
    const { root, run, git } = await fixture(), sub = path.join(root, 'm-sub')
    await fs.mkdir(sub)
    const subGit = async (args: string[]) => { const result = await run(sub, args); if (result.exitCode) throw new Error(result.stderr); return result.stdout }
    await subGit(['init', '--initial-branch=main']); await fs.writeFile(path.join(sub, 'inside.txt'), 'first\n'); await subGit(['add', '.']); await subGit(['commit', '-m', 'first submodule'])
    await fs.writeFile(path.join(root, 'a-before.txt'), 'before\n'); await fs.writeFile(path.join(root, 'z-after.txt'), 'before\n')
    await git(['add', '--', 'm-sub', 'a-before.txt', 'z-after.txt']); await git(['commit', '-m', 'gitlink baseline'])
    await fs.writeFile(path.join(sub, 'inside.txt'), 'next\n'); await subGit(['add', '.']); await subGit(['commit', '-m', 'next submodule'])
    await fs.writeFile(path.join(root, 'a-before.txt'), 'after\n'); await fs.writeFile(path.join(root, 'z-after.txt'), 'after\n')
    await git(['config', 'diff.submodule', format])
    const service = new WorkspaceGitReviewService(run), snapshot = await service.getSnapshot(root)
    for (const file of snapshot.files) expect(file.unstaged?.diffText, file.path).toBe(await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', '--', file.path]))
    expect(snapshot.files.find((file) => file.path === 'm-sub')?.unstaged?.diffText).toContain('Submodule m-sub')
  })

  it('keeps combined conflict output separate from ordinary batched patches', async () => {
    const { root, run, git, service } = await fixture()
    await fs.writeFile(path.join(root, 'ordinary.txt'), 'original\n'); await git(['add', '.']); await git(['commit', '-m', 'ordinary baseline'])
    await git(['switch', '-c', 'conflict-side']); await fs.writeFile(path.join(root, 'sample.txt'), 'side change\n'); await git(['add', 'sample.txt']); await git(['commit', '-m', 'side'])
    await git(['switch', 'main']); await fs.writeFile(path.join(root, 'sample.txt'), 'main change\n'); await git(['add', 'sample.txt']); await git(['commit', '-m', 'main'])
    expect((await run(root, ['merge', '--no-edit', 'conflict-side'])).exitCode).not.toBe(0)
    await fs.writeFile(path.join(root, 'ordinary.txt'), 'ordinary change\n')
    const snapshot = await service.getSnapshot(root)
    expect(snapshot.files.find((file) => file.path === 'sample.txt')).toMatchObject({ indexStatus: 'U', worktreeStatus: 'U' })
    for (const file of snapshot.files) for (const side of ['staged', 'unstaged'] as const) if (file[side]) expect(file[side]!.diffText).toBe(await git(['diff', ...(side === 'staged' ? ['--cached'] : []), '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', '--', file.path]))
  })

  it('generates from the accepted patch alone and commits the AI message while keeping the pending hunk', async () => {
    const { root, service, git, original, edited } = await fixture()
    const accepted = original.replace('line 2\n', 'accepted change\n')
    await fs.writeFile(path.join(root, 'sample.txt'), accepted)
    await git(['add', '--', 'sample.txt'])
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    const review = await service.getSnapshot(root)
    const generate = vi.fn(async (snapshot: typeof review) => {
      expect(snapshot.files).toHaveLength(1)
      expect(snapshot.files[0].staged?.diffText).toContain('accepted change')
      expect(snapshot.files[0].staged?.diffText).not.toContain('pending change')
      expect(snapshot.files[0].unstaged).toBeNull()
      await expect(fs.stat(path.join(root, '.git', 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
      return 'Describe the accepted behavior\n\nKeep unrelated work pending.'
    })
    const result = await service.commit(root, { expectedRevision: review.revision, message: ' ' }, {}, generate)
    expect(result.ok, result.error).toBe(true)
    expect(generate).toHaveBeenCalledOnce()
    expect(await git(['log', '-1', '--format=%B'])).toContain('Describe the accepted behavior\n\nKeep unrelated work pending.')
    expect(await git(['show', 'HEAD:sample.txt'])).toBe(accepted)
    expect(await fs.readFile(path.join(root, 'sample.txt'), 'utf8')).toBe(edited)
  })

  it('preserves the index and new edits when generation fails or the selected revision changes', async () => {
    const { root, service, git, edited } = await fixture()
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    const review = await service.getSnapshot(root)
    const head = await git(['rev-parse', 'HEAD'])
    const failed = await service.commit(root, { expectedRevision: review.revision, message: '', includeUnstaged: true }, {}, async () => { throw new Error('Provider quota exceeded') })
    expect(failed).toMatchObject({ ok: false, error: 'Provider quota exceeded' })
    expect(await git(['diff', '--cached'])).toBe('')
    const stale = await service.commit(root, { expectedRevision: review.revision, message: '', includeUnstaged: true }, {}, async () => {
      await fs.writeFile(path.join(root, 'sample.txt'), 'newer work\n')
      return 'Summarize the old patch'
    })
    expect(stale.ok).toBe(false)
    expect(stale.error).toContain('变更已在其他位置更新')
    expect(await git(['rev-parse', 'HEAD'])).toBe(head)
    expect(await git(['diff', '--cached'])).toBe('')
    expect(await fs.readFile(path.join(root, 'sample.txt'), 'utf8')).toBe('newer work\n')
  })

  it('summarizes the final included tree, excluding canceled edits and outside staged paths', async () => {
    const { root, service, git, original, edited } = await fixture()
    const workspacePath = path.join(root, 'sub')
    await fs.mkdir(workspacePath)
    await fs.writeFile(path.join(workspacePath, 'cancel.txt'), original)
    await git(['add', '--', 'sub/cancel.txt'])
    await git(['commit', '-m', 'nested baseline'])
    await fs.writeFile(path.join(workspacePath, 'cancel.txt'), edited)
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    await git(['add', '--', 'sub/cancel.txt', 'sample.txt'])
    await fs.writeFile(path.join(workspacePath, 'cancel.txt'), original)
    await fs.writeFile(path.join(workspacePath, 'new.txt'), 'new behavior\n')
    const review = await service.getSnapshot(workspacePath)
    const result = await service.commit(workspacePath, { expectedRevision: review.revision, message: '', includeUnstaged: true }, {}, async (snapshot) => {
      expect(snapshot.files.map((file) => file.path)).toEqual(['new.txt'])
      expect(snapshot.files[0].staged?.diffText).toContain('new behavior')
      return 'Add the new behavior'
    })
    expect(result.ok, result.error).toBe(true)
    expect(await git(['show', 'HEAD:sample.txt'])).toBe(original)
    expect(await git(['show', ':sample.txt'])).toBe(edited)
    expect(await git(['show', 'HEAD:sub/cancel.txt'])).toBe(original)
    expect(await git(['show', 'HEAD:sub/new.txt'])).toBe('new behavior\n')
  })

  it('keeps HEAD and the working file when a configured pre-commit hook fails', async () => {
    const { root, service, git, edited } = await fixture()
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    const beforeHead = await git(['rev-parse', 'HEAD'])
    const review = await service.getSnapshot(root)
    const execute = vi.fn().mockResolvedValue({ exitCode: 2, stdout: '', stderr: 'tests failed' })
    const release = installAgentHookRuntime(new AgentHookRuntime({ read: () => [{ id: 'precommit', name: 'Test check', event: 'before-commit', command: 'configured command', enabled: true }], execute, completed: vi.fn() }))
    try {
      const result = await service.commit(root, { expectedRevision: review.revision, message: 'Cannot commit', includeUnstaged: true })
      expect(result.ok).toBe(false)
      expect(result.error).toContain('tests failed')
      expect(await git(['rev-parse', 'HEAD'])).toBe(beforeHead)
      expect(await fs.readFile(path.join(root, 'sample.txt'), 'utf8')).toBe(edited)
    } finally { release() }
  })

  it.each(['.hongbaoshu/file-annotations/versioned.json', '.hongbaoshu/recent-work/entries/versioned.json'])('keeps generated records out of automatic commits while retaining user-tracked %s', async trackedPath => {
    const { root, service, git, edited } = await fixture()
    const privatePaths = [
      '.hongbaoshu/file-annotations/file-key/thread.json',
      '.hongbaoshu/annotation-attachments/image-hash.png',
      '.hongbaoshu/file-recovery/items/recovery.json',
      '.hongbaoshu/recent-work/ledger.json',
      '.hongbaoshu/recent-work/entries/one.json',
      '.hongbaoshu/cache/documents/document-title/README.json',
      '子工程 space/.hongbaoshu/cache/documents/document-card/README.json',
      '子工程 space/.hongbaoshu/recent-work/ledger.json',
      '子工程 space/.hongbaoshu/recent-work/entries/one.json',
    ]
    await fs.mkdir(path.dirname(path.join(root, trackedPath)), { recursive: true })
    await fs.writeFile(path.join(root, trackedPath), 'user-tracked baseline')
    await git(['add', '--', trackedPath])
    await git(['commit', '-m', 'Track explicitly selected metadata'])
    await fs.writeFile(path.join(root, trackedPath), 'user-tracked changed')
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    for (const entry of privatePaths) {
      await fs.mkdir(path.dirname(path.join(root, entry)), { recursive: true })
      await fs.writeFile(path.join(root, entry), 'private generated record')
    }
    const explorer = new WorkspaceExplorerService({
      git: { getStatus: async () => ({ isGitRepo: true }), git: async (_cwd, args) => ({ stdout: await git(args), stderr: '', exitCode: 0 }) },
      codec: { readFile: () => { throw new Error('Automatic change listing must not read annotation bodies') } },
      paths: { resolveWorkspacePath: (folder, relative) => path.join(folder, relative) },
    })
    expect((await explorer.listChangedFiles(root)).map((file) => file.path).sort()).toEqual([trackedPath, 'sample.txt'])
    const review = await service.getSnapshot(root)
    expect(review.files.map((file) => file.path).sort()).toEqual([trackedPath, 'sample.txt'])
    const committed = await service.commit(root, { expectedRevision: review.revision, message: 'Only user changes', includeUnstaged: true })
    expect(committed.ok, committed.error).toBe(true)
    expect((await git(['ls-tree', '-r', '--name-only', 'HEAD'])).trim().split('\n').sort()).toEqual([trackedPath, 'sample.txt'])
    expect(await git(['show', `HEAD:${trackedPath}`])).toBe('user-tracked changed')
    for (const entry of privatePaths) expect(await fs.readFile(path.join(root, entry), 'utf8')).toBe('private generated record')
    await git(['rm', '--cached', '--', trackedPath])
    const deletion = await service.getSnapshot(root)
    expect(deletion.files).toHaveLength(1)
    expect(deletion.files[0]).toMatchObject({ path: trackedPath, indexStatus: 'D' })
    const deleted = await service.commit(root, { expectedRevision: deletion.revision, message: 'Stop tracking selected metadata' })
    expect(deleted.ok, deleted.error).toBe(true)
    expect(await git(['ls-tree', '-r', '--name-only', 'HEAD'])).toBe('sample.txt\n')
    expect(await fs.readFile(path.join(root, trackedPath), 'utf8')).toBe('user-tracked changed')
  })

})
