// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceGitSyncAction } from '@shared/workspace/workspaceGitReview'
import { runWorkspaceGit, type WorkspaceGitOptions } from '../registry/workspace-git-process'
import { WorkspaceGitReviewService } from './workspace-git-review-service'
import { useWorkspaceGitLocaleGuard } from './test-support/git-review-fixture'

useWorkspaceGitLocaleGuard()

describe('Git synchronization through the workspace review owner', { timeout: 60_000 }, () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts')
  const roots: string[] = []

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      if (!root.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Unexpected test cleanup target')
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }, 30_000)

  async function fixture(setup: 'published' | 'local' = 'published') {
    await fs.mkdir(artifactRoot, { recursive: true })
    const base = await fs.mkdtemp(path.join(artifactRoot, 'git-sync-'))
    roots.push(base)
    const root = path.join(base, 'work'), remote = path.join(base, 'remote.git'), peer = path.join(base, 'peer')
    await Promise.all([fs.mkdir(root), fs.mkdir(remote)])
    const run = (cwd: string, args: string[], options?: WorkspaceGitOptions) => runWorkspaceGit(cwd, [
      '-c', 'user.name=HBS Git sync tests', '-c', 'user.email=hbs-tests@example.invalid', '-c', 'commit.gpgSign=false',
      '-c', `core.hooksPath=${path.join(base, 'no-hooks')}`, '-c', 'core.autocrlf=false', ...args,
    ], { configuration: 'user-action', ...options })
    const git = async (args: string[], cwd = root) => {
      const result = await run(cwd, args)
      if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout)
      return result.stdout.trim()
    }
    await Promise.all([
      git(['init', '--initial-branch=main']),
      git(['init', '--bare', '--initial-branch=main'], remote),
    ])
    await fs.writeFile(path.join(root, 'shared.txt'), 'base\n')
    await git(['add', '.']); await git(['commit', '-m', 'base'])
    const service = new WorkspaceGitReviewService(run)
    const sync = async (input: WorkspaceGitSyncAction) => {
      const [snapshot, state] = await Promise.all([service.getSnapshot(root), service.getSyncState(root)])
      return service.synchronize(root, { ...input, expectedRevision: snapshot.revision, expectedSyncRevision: state.revision })
    }
    // Publication has its own end-to-end case. Other actions need only its real Git state.
    if (setup === 'published') {
      await git(['remote', 'add', 'origin', remote])
      await git(['push', '--set-upstream', 'origin', 'main'])
    }
    let peerReady = false
    const peerCommit = async (content: string) => {
      if (!peerReady) {
        await git(['clone', remote, peer], base)
        peerReady = true
      }
      await fs.writeFile(path.join(peer, 'shared.txt'), content)
      await git(['add', '.'], peer); await git(['commit', '-m', 'upstream change'], peer); await git(['push'], peer)
    }
    return { root, remote, run, git, service, sync, peerCommit }
  }

  it('retains the new commit and accepted remote push when only tracking updates fail', async () => {
    const { root, remote, git, service } = await fixture()
    await fs.writeFile(path.join(root, 'shared.txt'), 'new local commit\n')
    const lock = path.join(root, '.git/refs/remotes/origin/main.lock')
    await fs.writeFile(lock, 'fixture lock')
    const result = await service.commit(root, { expectedRevision: (await service.getSnapshot(root)).revision, message: 'commit and push', includeUnstaged: true, push: true })
    expect(result, result.error).toMatchObject({ ok: false, pushed: true, commitHash: expect.any(String), pushOutcome: { remote: 'succeeded', localTracking: 'failed' } })
    expect(result.commitHash).toBe(await git(['rev-parse', 'HEAD']))
    expect(result.commitHash).toBe(await git(['rev-parse', 'main'], remote))
    await fs.unlink(lock)
  })

  it('retains confirmed remote success when local upstream and tracking writes fail, then repairs without another push', async () => {
    const { root, remote, run, git } = await fixture()
    await fs.writeFile(path.join(root, 'shared.txt'), 'published despite local bookkeeping failure\n')
    await git(['add', '.']); await git(['commit', '-m', 'publish'])
    await git(['branch', '--unset-upstream'])
    await git(['update-ref', '-d', 'refs/remotes/origin/main'])
    const measured = vi.fn(run), service = new WorkspaceGitReviewService(measured)
    const sync = async (action: WorkspaceGitSyncAction) => service.synchronize(root, {
      ...action, expectedRevision: (await service.getSnapshot(root)).revision, expectedSyncRevision: (await service.getSyncState(root)).revision,
    })
    const configLock = path.join(root, '.git/config.lock'), refLock = path.join(root, '.git/refs/remotes/origin/main.lock')
    await fs.mkdir(path.dirname(refLock), { recursive: true })
    await fs.writeFile(configLock, 'fixture lock'); await fs.writeFile(refLock, 'fixture lock')
    const result = await sync({ action: 'publish', remote: 'origin' })
    expect(result, result.error).toMatchObject({ ok: false, pushed: true, pushOutcome: { remote: 'succeeded', localTracking: 'failed' } })
    expect(await git(['rev-parse', 'main'], remote)).toBe(await git(['rev-parse', 'HEAD']))
    expect(result.syncState?.upstream).toBeNull()
    await fs.unlink(configLock); await fs.unlink(refLock)
    const pushes = measured.mock.calls.filter(([, args]) => args.includes('push')).length
    const repaired = await sync({ action: 'set-upstream', remote: 'origin' })
    expect(repaired, repaired.error).toMatchObject({ ok: true, syncState: { upstream: 'origin/main', ahead: 0, behind: 0 } })
    expect(measured.mock.calls.filter(([, args]) => args.includes('push'))).toHaveLength(pushes)
    expect(await fs.readFile(path.join(root, 'shared.txt'), 'utf8')).toBe('published despite local bookkeeping failure\n')
  })

  it('sets an existing remote branch as upstream through a custom fetch mapping', async () => {
    const { git, sync } = await fixture()
    await git(['branch', '--unset-upstream'])
    await git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/team/*'])
    const result = await sync({ action: 'set-upstream', remote: 'origin' })
    expect(result, result.error).toMatchObject({ ok: true, syncState: { upstream: 'team/main', ahead: 0, behind: 0 } })
  })

  it('keeps an existing upstream branch name when repairing local tracking', async () => {
    const { git, sync, peerCommit } = await fixture()
    await git(['branch', '-m', 'feature'])
    await peerCommit('remote main changed\n')
    const result = await sync({ action: 'set-upstream', remote: 'origin' })
    expect(result, result.error).toMatchObject({ ok: true, syncState: { branch: 'feature', upstream: 'origin/main', behind: 1 } })
  })

  it('adds a remote, publishes a new upstream, fetches without changing files, and fast-forwards on pull', async () => {
    const { service, root, remote, sync, peerCommit } = await fixture('local')
    expect(await sync({ action: 'add-remote', remote: 'origin', url: remote })).toMatchObject({ ok: true })
    expect(await sync({ action: 'publish', remote: 'origin' })).toMatchObject({ ok: true })
    expect(await service.getSyncState(root)).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, remotes: [{ name: 'origin', fetchUrls: [remote], pushUrls: [remote] }] })
    const checked = await sync({ action: 'check-remote', remote: 'origin' })
    expect(checked).toMatchObject({ ok: true, remoteReadable: true, completedAction: 'check-remote' })
    await peerCommit('upstream\n')
    expect((await service.getSyncState(root)).behind).toBe(0)
    const fetched = await sync({ action: 'fetch', remote: 'origin' })
    expect(fetched).toMatchObject({ ok: true, syncState: { behind: 1 } })
    expect(await fs.readFile(path.join(root, 'shared.txt'), 'utf8')).toBe('base\n')
    await fs.writeFile(path.join(root, 'retained.txt'), 'untracked work\n')
    const pulled = await sync({ action: 'pull', strategy: 'ff-only' })
    expect(pulled).toMatchObject({ ok: true, syncState: { ahead: 0, behind: 0 } })
    expect(await fs.readFile(path.join(root, 'shared.txt'), 'utf8')).toBe('upstream\n')
    expect(await fs.readFile(path.join(root, 'retained.txt'), 'utf8')).toBe('untracked work\n')
  })

  it('reports a diverged pull and conflict, stages the saved resolution, and continues the real merge', async () => {
    const { root, remote, git, service, sync, peerCommit } = await fixture()
    await fs.writeFile(path.join(root, 'shared.txt'), 'local\n'); await git(['add', '.']); await git(['commit', '-m', 'local'])
    await peerCommit('remote\n')
    const before = await git(['rev-parse', 'HEAD'])
    await git(['config', 'pull.ff', 'only'])
    expect((await sync({ action: 'pull', strategy: 'ff-only' })).ok).toBe(false)
    expect(await git(['rev-parse', 'HEAD'])).toBe(before)
    const merge = await sync({ action: 'pull', strategy: 'merge' })
    expect(merge).toMatchObject({ ok: false, syncState: { operation: 'merge', conflicts: ['shared.txt'], ahead: 1, behind: 1 } })
    await fs.writeFile(path.join(root, 'shared.txt'), 'local and remote\n')
    const snapshot = await service.getSnapshot(root)
    expect((await service.mutate(root, { expectedRevision: snapshot.revision, action: 'stage', path: 'shared.txt' })).ok).toBe(true)
    expect((await service.getSyncState(root)).conflicts).toEqual([])
    expect(await sync({ action: 'continue' })).toMatchObject({ ok: true, syncState: { operation: null, conflicts: [], behind: 0 } })
    expect((await git(['rev-list', '--parents', '-n', '1', 'HEAD'])).split(' ')).toHaveLength(3)
    expect(await service.push(root, (await service.getSnapshot(root)).revision)).toMatchObject({ ok: true, pushed: true })
    expect(await git(['rev-parse', 'main'], remote)).toBe(await git(['rev-parse', 'HEAD']))
  })

  it('preserves local edits on a blocked pull and recovers through commit and merge abort', async () => {
    const { root, git, service, sync, peerCommit } = await fixture()
    const draft = Buffer.from('\ufeffunsaved local work\r\n')
    await fs.writeFile(path.join(root, 'shared.txt'), draft)
    await peerCommit('remote change\n')
    const head = await git(['rev-parse', 'HEAD'])
    const denied = await sync({ action: 'pull', strategy: 'merge' })
    expect(denied.ok).toBe(false)
    expect(denied.syncState).toMatchObject({ operation: null, conflicts: [] })
    expect(await git(['rev-parse', 'HEAD'])).toBe(head)
    expect(await fs.readFile(path.join(root, 'shared.txt'))).toEqual(draft)
    expect(await service.commit(root, { expectedRevision: (await service.getSnapshot(root)).revision, message: 'keep local work', includeUnstaged: true })).toMatchObject({ ok: true })
    expect((await sync({ action: 'pull', strategy: 'merge' })).syncState).toMatchObject({ operation: 'merge', conflicts: ['shared.txt'] })
    expect(await sync({ action: 'abort' })).toMatchObject({ ok: true })
    expect(await fs.readFile(path.join(root, 'shared.txt'))).toEqual(draft)
  })

  it('recognizes a conflicted rebase and aborts it without losing the original local commit', async () => {
    const { root, git, sync, peerCommit } = await fixture()
    await fs.writeFile(path.join(root, 'shared.txt'), 'local\n'); await git(['add', '.']); await git(['commit', '-m', 'local'])
    const before = await git(['rev-parse', 'HEAD'])
    await peerCommit('remote\n')
    expect(await sync({ action: 'pull', strategy: 'rebase' })).toMatchObject({ ok: false, syncState: { operation: 'rebase', conflicts: ['shared.txt'] } })
    expect(await sync({ action: 'abort' })).toMatchObject({ ok: true, syncState: { operation: null, conflicts: [] } })
    expect(await git(['rev-parse', 'HEAD'])).toBe(before)
    expect(await fs.readFile(path.join(root, 'shared.txt'), 'utf8')).toBe('local\n')
  })

  it('requires merge continuation instead of a scoped commit and retains all resolved files', async () => {
    const { root, git, service, run } = await fixture()
    const sub = path.join(root, 'sub')
    await fs.mkdir(sub)
    await fs.writeFile(path.join(sub, 'inside.txt'), 'base\n')
    await git(['add', '.']); await git(['commit', '-m', 'nested baseline'])
    await git(['switch', '-c', 'side'])
    for (const file of ['shared.txt', 'sub/inside.txt']) await fs.writeFile(path.join(root, file), 'side\n')
    await git(['add', '.']); await git(['commit', '-m', 'side'])
    await git(['switch', 'main'])
    for (const file of ['shared.txt', 'sub/inside.txt']) await fs.writeFile(path.join(root, file), 'main\n')
    await git(['add', '.']); await git(['commit', '-m', 'main'])
    expect((await run(root, ['merge', 'side', '--no-edit'])).exitCode).not.toBe(0)
    for (const file of ['shared.txt', 'sub/inside.txt']) await fs.writeFile(path.join(root, file), 'resolved\n')
    await git(['add', '.'])
    const head = await git(['rev-parse', 'HEAD']), index = await git(['write-tree'])
    const result = await service.commit(sub, { expectedRevision: (await service.getSnapshot(sub)).revision, message: 'incorrect scoped merge' })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('继续')
    expect(await git(['rev-parse', 'HEAD'])).toBe(head)
    expect(await git(['write-tree'])).toBe(index)
    const continued = await service.synchronize(sub, {
      action: 'continue', expectedRevision: (await service.getSnapshot(sub)).revision,
      expectedSyncRevision: (await service.getSyncState(sub)).revision,
    })
    expect(continued.ok).toBe(true)
    expect(await git(['show', 'HEAD:shared.txt'])).toBe('resolved')
    expect(await git(['show', 'HEAD:sub/inside.txt'])).toBe('resolved')
    expect((await git(['rev-list', '--parents', '-n', '1', 'HEAD'])).split(' ')).toHaveLength(3)
  })

  it('continues a rebase after a saved resolution and keeps its original commit message', async () => {
    const { root, git, service, sync, peerCommit } = await fixture()
    await fs.writeFile(path.join(root, 'shared.txt'), 'local\n'); await git(['add', '.']); await git(['commit', '-m', 'retained message'])
    await git(['config', 'pull.ff', 'only'])
    await peerCommit('remote\n')
    expect(await sync({ action: 'pull', strategy: 'rebase' })).toMatchObject({ ok: false, syncState: { operation: 'rebase' } })
    await fs.writeFile(path.join(root, 'shared.txt'), 'resolved\n')
    expect((await service.mutate(root, { expectedRevision: (await service.getSnapshot(root)).revision, action: 'stage', path: 'shared.txt' })).ok).toBe(true)
    expect(await sync({ action: 'continue' })).toMatchObject({ ok: true, syncState: { operation: null, behind: 0, ahead: 1 } })
    expect(await git(['log', '-1', '--format=%s'])).toBe('retained message')
  })

  it('rejects changed remote configuration and repository-wide writes outside the granted workspace', async () => {
    const { root, service, git, remote } = await fixture()
    const expectedRevision = (await service.getSnapshot(root)).revision
    const expectedSyncRevision = (await service.getSyncState(root)).revision
    await git(['remote', 'set-url', 'origin', `${remote}-different`])
    const stale = await service.synchronize(root, { action: 'fetch', remote: 'origin', expectedRevision: (await service.getSnapshot(root)).revision, expectedSyncRevision })
    expect(stale.ok).toBe(false); expect(stale.error).toContain('远端或同步状态已变化')
    await git(['remote', 'set-url', 'origin', remote])
    const denied = await service.synchronize(root, { action: 'pull', strategy: 'merge', expectedRevision, expectedSyncRevision: (await service.getSyncState(root)).revision }, { authorizeRepository: () => { throw new Error('repository root is outside the workspace grant') } })
    expect(denied.ok).toBe(false); expect(denied.error).toContain('outside the workspace grant')
  })

  it('keeps a real authentication failure visible while removing credentials from URLs and diagnostics', async () => {
    const { root, run, git } = await fixture()
    await git(['remote', 'set-url', 'origin', 'https://user:private-secret@example.invalid/repo.git?token=hidden'])
    const service = new WorkspaceGitReviewService((cwd, args, options) => args.includes('ls-remote')
      ? Promise.resolve({ stdout: '', stderr: 'Authentication failed for https://user:private-secret@example.invalid/repo.git?token=hidden', exitCode: 128 }) : run(cwd, args, options))
    const state = await service.getSyncState(root)
    expect(JSON.stringify(state)).not.toMatch(/private-secret|token=hidden/u)
    const result = await service.synchronize(root, { action: 'check-remote', remote: 'origin', expectedRevision: (await service.getSnapshot(root)).revision, expectedSyncRevision: state.revision })
    expect(result.ok).toBe(false); expect(result.error).toContain('Authentication failed')
    expect(result.remoteReadable).toBeUndefined(); expect(JSON.stringify(result)).not.toMatch(/private-secret|token=hidden/u)
  })

  it('retains command success when the following snapshot refresh fails', async () => {
    const { root, run } = await fixture()
    let checked = false
    const service = new WorkspaceGitReviewService(async (cwd, args, options) => {
      if (checked && args.includes('status')) return { stdout: '', stderr: 'fixture refresh unavailable', exitCode: 1 }
      const result = await run(cwd, args, options)
      if (args.includes('ls-remote')) checked = true
      return result
    })
    const result = await service.synchronize(root, { action: 'check-remote', remote: 'origin', expectedRevision: (await service.getSnapshot(root)).revision, expectedSyncRevision: (await service.getSyncState(root)).revision })
    expect(result).toMatchObject({ ok: false, completedAction: 'check-remote', syncState: null })
    expect(result.error).toContain('refresh unavailable')
  })
})
