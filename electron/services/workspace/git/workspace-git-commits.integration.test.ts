// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceGitSyncAction } from '@shared/workspace/workspaceGitReview'
import { materializeWorkspaceGitEnvironment, runWorkspaceGit, type WorkspaceGitOptions } from '../registry/workspace-git-process'
import { WorkspaceGitReviewService } from './workspace-git-review-service'
import { WorkspaceGitSyncService } from './workspace-git-sync'
import { useGitReviewFixture, useWorkspaceGitLocaleGuard } from './test-support/git-review-fixture'

useWorkspaceGitLocaleGuard()

describe('Git staging, commits, and diagnostics against real repositories', { timeout: 30_000 }, () => {
  const fixture = useGitReviewFixture()

  it('stages one hunk and commits only the index while preserving the other dirty hunk', async () => {
    const { root, service, git, original, edited } = await fixture()
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    const review = await service.getSnapshot(root)
    expect(review.files[0].unstaged?.hunks).toHaveLength(2)
    const staged = await service.mutate(root, { expectedRevision: review.revision, path: 'sample.txt', action: 'stage', hunkId: review.files[0].unstaged!.hunks[0].id })
    expect(staged.ok, staged.error).toBe(true)
    expect(staged.snapshot?.files[0].staged?.hunks).toHaveLength(1)
    expect(staged.snapshot?.files[0].unstaged?.hunks).toHaveLength(1)
    const committed = await service.commit(root, { expectedRevision: staged.snapshot!.revision, message: 'Accept first change\n\nKeep the other change pending.' })
    expect(committed.ok, committed.error).toBe(true)
    expect(await git(['show', 'HEAD:sample.txt'])).toBe(original.replace('line 2\n', 'accepted change\n'))
    expect(await fs.readFile(path.join(root, 'sample.txt'), 'utf8')).toBe(edited)
    expect(committed.snapshot?.files[0].staged).toBeNull()
    expect(committed.snapshot?.files[0].unstaged?.hunks).toHaveLength(1)
  })

  it('discards only the pending hunk and keeps a preexisting staged edit in the same file', async () => {
    const { root, service, git, original, edited } = await fixture()
    const accepted = original.replace('line 2\n', 'accepted change\n')
    await fs.writeFile(path.join(root, 'sample.txt'), accepted)
    await git(['add', '--', 'sample.txt'])
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    const review = await service.getSnapshot(root)
    const discarded = await service.mutate(root, { expectedRevision: review.revision, path: 'sample.txt', action: 'discard', hunkId: review.files[0].unstaged!.hunks[0].id })
    expect(discarded.ok, discarded.error).toBe(true)
    expect(await fs.readFile(path.join(root, 'sample.txt'), 'utf8')).toBe(accepted)
    expect(await git(['show', ':sample.txt'])).toBe(accepted)
    const unstaged = await service.mutate(root, { expectedRevision: discarded.snapshot!.revision, path: 'sample.txt', action: 'unstage', hunkId: discarded.snapshot!.files[0].staged!.hunks[0].id })
    expect(unstaged.ok, unstaged.error).toBe(true)
    expect(await fs.readFile(path.join(root, 'sample.txt'), 'utf8')).toBe(accepted)
    expect(await git(['diff', '--cached'])).toBe('')
  })

  it('rejects a stale displayed patch and keeps newer edits unchanged', async () => {
    const { root, service, edited } = await fixture()
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    const review = await service.getSnapshot(root)
    const newer = `${edited}new work after review\n`
    await fs.writeFile(path.join(root, 'sample.txt'), newer)
    const result = await service.mutate(root, { expectedRevision: review.revision, path: 'sample.txt', action: 'discard' })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('更新')
    expect(await fs.readFile(path.join(root, 'sample.txt'), 'utf8')).toBe(newer)
  })

  it('does not publish private staging when the worktree changes while preparing include-pending commit', async () => {
    const { root, run, git, edited } = await fixture()
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    let inject = false
    const service = new WorkspaceGitReviewService(async (cwd, args, options) => {
      const result = await run(cwd, args, options)
      if (inject && args.includes('add') && options?.indexFile) { inject = false; await fs.appendFile(path.join(root, 'sample.txt'), 'concurrent writer\n') }
      return result
    })
    const review = await service.getSnapshot(root)
    const head = await git(['rev-parse', 'HEAD'])
    inject = true
    const result = await service.commit(root, { expectedRevision: review.revision, message: 'must not commit newer data', includeUnstaged: true })
    expect(result.ok).toBe(false)
    expect(await git(['rev-parse', 'HEAD'])).toBe(head)
    expect(await git(['diff', '--cached'])).toBe('')
    expect(await fs.readFile(path.join(root, 'sample.txt'), 'utf8')).toContain('concurrent writer')
  })

  it('supports an unborn HEAD, quoted Unicode paths and no-final-newline content', async () => {
    const { root, service, git } = await fixture(true)
    const name = "新文件 ' [1].txt"
    await fs.writeFile(path.join(root, name), '第一行\nlast line')
    const review = await service.getSnapshot(root)
    const staged = await service.mutate(root, { expectedRevision: review.revision, path: name, action: 'stage', hunkId: review.files[0].unstaged!.hunks[0].id })
    expect(staged.ok, staged.error).toBe(true)
    const unstaged = await service.mutate(root, { expectedRevision: staged.snapshot!.revision, path: name, action: 'unstage' })
    expect(unstaged.ok, unstaged.error).toBe(true)
    const committed = await service.commit(root, { expectedRevision: unstaged.snapshot!.revision, message: 'Initial files', includeUnstaged: true })
    expect(committed.ok, committed.error).toBe(true)
    expect(await git(['show', `HEAD:${name}`])).toBe('第一行\nlast line')
  })

  it('commits a selected workspace subdirectory without including or resetting outside staged changes', async () => {
    const { root, service, git, original, edited } = await fixture()
    await fs.mkdir(path.join(root, 'sub'))
    await fs.writeFile(path.join(root, 'sub', 'inside.txt'), original)
    await git(['add', '--', 'sub/inside.txt'])
    await git(['commit', '-m', 'inside baseline'])
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    await git(['add', '--', 'sample.txt'])
    await fs.writeFile(path.join(root, 'sub', 'inside.txt'), edited)
    const review = await service.getSnapshot(path.join(root, 'sub'))
    expect(review.outsideWorkspaceStagedFiles).toBe(1)
    const committed = await service.commit(path.join(root, 'sub'), { expectedRevision: review.revision, message: 'Only visible workspace', includeUnstaged: true })
    expect(committed.ok, committed.error).toBe(true)
    expect(await git(['show', 'HEAD:sample.txt'])).toBe(original)
    expect(await git(['show', ':sample.txt'])).toBe(edited)
    expect(await git(['show', 'HEAD:sub/inside.txt'])).toBe(edited)
    expect(committed.snapshot?.outsideWorkspaceStagedFiles).toBe(1)
  })

  it('rejects a commit from an old branch view even when both branches point at the same commit', async () => {
    const { root, git, service, edited } = await fixture()
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    await git(['add', 'sample.txt'])
    const before = await service.getSnapshot(root)
    await git(['switch', '-c', 'other'])
    const result = await service.commit(root, { expectedRevision: before.revision, message: 'must not land on other' })
    expect(result.ok).toBe(false)
    expect(result.snapshot?.branch).toBe('other')
    expect((await git(['rev-parse', 'HEAD'])).trim()).toBe(before.head)
    expect(await git(['show', ':sample.txt'])).toBe(edited)
  })

  it('rejects an old push view after changing the configured destination', async () => {
    const { root, git, service } = await fixture()
    const remote = path.join(root, 'destination.git')
    await git(['init', '--bare', remote])
    await git(['remote', 'add', 'origin', remote])
    await git(['config', 'push.default', 'current'])
    const before = await service.getSnapshot(root)
    await git(['config', 'remote.origin.push', 'HEAD:refs/heads/unexpected'])
    const result = await service.push(root, before.revision)
    expect(result.ok).toBe(false)
    expect(await git(['--git-dir', remote, 'for-each-ref', '--format=%(refname)'])).toBe('')
  })

  it('reports a failed push after a successful local commit without losing the commit result', async () => {
    const { root, service, git, edited } = await fixture()
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    const review = await service.getSnapshot(root)
    const result = await service.commit(root, { expectedRevision: review.revision, message: 'Local success', includeUnstaged: true, push: true })
    expect(result.ok).toBe(false)
    expect(result.commitHash).toBe((await git(['rev-parse', 'HEAD'])).trim())
    expect(result.pushed).toBe(false)
    expect(result.error).toContain('已创建')
    expect(result.snapshot?.files).toEqual([])
  })

  it('restores binary worktree bytes from the index and removes an untracked file without resetting staged data', async () => {
    const { root, service, git } = await fixture()
    const original = Buffer.from([0, 255, 128, 1, 2, 3])
    await fs.writeFile(path.join(root, 'image.bin'), original)
    await git(['add', '--', 'image.bin'])
    await git(['commit', '-m', 'binary baseline'])
    await fs.writeFile(path.join(root, 'image.bin'), Buffer.from([0, 9, 8, 7]))
    await fs.writeFile(path.join(root, 'untracked.txt'), 'new file')
    const review = await service.getSnapshot(root)
    const result = await service.mutate(root, { expectedRevision: review.revision, action: 'discard' })
    expect(result.ok, result.error).toBe(true)
    expect(await fs.readFile(path.join(root, 'image.bin'))).toEqual(original)
    await expect(fs.stat(path.join(root, 'untracked.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await git(['diff', '--cached'])).toBe('')
  })

  it('keeps the original index when a real pre-commit hook rejects an include-pending commit', async () => {
    const { root, service, git, edited } = await fixture()
    await fs.writeFile(path.join(root, 'sample.txt'), edited)
    await fs.mkdir(path.join(root, '.git', 'hooks-disabled'), { recursive: true })
    await fs.writeFile(path.join(root, '.git', 'hooks-disabled', 'pre-commit'), '#!/bin/sh\necho "intentional hook rejection" >&2\nexit 1\n', { mode: 0o755 })
    const review = await service.getSnapshot(root)
    const beforeHead = await git(['rev-parse', 'HEAD'])
    const result = await service.commit(root, { expectedRevision: review.revision, message: 'rejected', includeUnstaged: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('intentional hook rejection')
    expect(result.commitHash).toBeUndefined()
    expect(await git(['rev-parse', 'HEAD'])).toBe(beforeHead)
    expect(await git(['diff', '--cached'])).toBe('')
    expect(await fs.readFile(path.join(root, 'sample.txt'), 'utf8')).toBe(edited)
  })

  it('reports only Git no-repository diagnostic as a stable plain-folder code', async () => {
    // The Git runner owns a stable diagnostic locale. Other exit-128 failures
    // must retain their cause instead of hiding the repository entry in the UI.
    const localized = vi.fn(async (_cwd: string, args: string[]) => args.includes('rev-parse')
      ? { stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git', exitCode: 128 }
      : { stdout: '', stderr: '', exitCode: 0 })
    const service = new WorkspaceGitReviewService(localized)

    await expect(service.getSnapshot('F:/plain-folder')).rejects.toThrow('workspace_not_a_git_repository')
    await expect(service.getSummary('F:/plain-folder')).rejects.toThrow('workspace_not_a_git_repository')
    // The probe stops at the first answer instead of running the rest of the review.
    expect(localized.mock.calls).toHaveLength(2)
  })

  it.each([
    'fatal: detected dubious ownership in repository at F:/repo',
    'fatal: bad config line 1 in file .git/config',
    'fatal: cannot open .git/config: Permission denied',
  ])('preserves repository discovery failure: %s', async (stderr) => {
    const broken = vi.fn(async () => ({ stdout: '', stderr, exitCode: 128 }))
    const service = new WorkspaceGitReviewService(broken)
    await expect(service.getSnapshot('F:/repo')).rejects.toThrow(stderr)
    await expect(service.getSummary('F:/repo')).rejects.toThrow(stderr)
  })

  it('keeps reporting real Git failures with their own message', async () => {
    const broken = vi.fn(async (_cwd: string, args: string[]) => args.includes('--show-toplevel')
      ? { stdout: 'F:/repo', stderr: '', exitCode: 0 }
      : { stdout: '', stderr: 'index file corrupt', exitCode: 1 })

    await expect(new WorkspaceGitReviewService(broken).getSnapshot('F:/repo')).rejects.toThrow('index file corrupt')
  })
})

describe('Git push evidence', () => {
  it.each([
    { stdout: '*\trefs/heads/main:refs/heads/main\t[new branch]\n!\trefs/heads/other:refs/heads/other\t[rejected]\n', stderr: 'error: failed to push some refs', exitCode: 1, remote: 'partial', localTracking: 'unknown', failed: true },
    { stdout: '!\trefs/heads/main:refs/heads/main\t[rejected]\n', stderr: 'error: failed to push some refs', exitCode: 1, remote: 'rejected', localTracking: 'unknown', failed: true },
    { stdout: '', stderr: 'fatal: connection lost', exitCode: 128, remote: 'unknown', localTracking: 'unknown', failed: true },
    { stdout: '=\trefs/heads/main:refs/heads/main\t[up to date]\n', stderr: 'remote: ordinary server notice\n', exitCode: 0, remote: 'succeeded', localTracking: 'ok', failed: false },
    { stdout: '-\t:refs/heads/obsolete\t[deleted]\n', stderr: '', exitCode: 0, remote: 'succeeded', localTracking: 'ok', failed: false },
  ] as const)('reports $remote/$localTracking without replaying the push', async ({ remote, localTracking, failed, ...result }) => {
    const run = vi.fn(async () => result)
    const execution = await new WorkspaceGitSyncService(run).push('F:/workspace')
    expect(execution.outcome).toEqual({ remote, localTracking })
    expect(Boolean(execution.error)).toBe(failed)
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0]).toEqual(['F:/workspace', ['--literal-pathspecs', 'push', '--porcelain'], { configuration: 'user-action' }])
  })
})

describe('Git remote transport through the workspace review owner', { timeout: 60_000 }, () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts')
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  }, 30_000)

  /** Real Git smart HTTP, confined to a disposable repository and loopback listener. */
  async function transportFixture() {
    await fs.mkdir(artifactRoot, { recursive: true })
    const base = await fs.mkdtemp(path.join(artifactRoot, 'git-transport-'))
    cleanups.push(async () => {
      if (!base.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Unexpected test cleanup target')
      await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })
    const root = path.join(base, 'work'), remote = path.join(base, 'remote.git')
    await fs.mkdir(root); await fs.mkdir(remote)
    const run = (cwd: string, args: string[], options?: WorkspaceGitOptions) => runWorkspaceGit(cwd, [
      '-c', 'user.name=HBS transport tests', '-c', 'user.email=hbs-tests@example.invalid',
      '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', '-c', 'credential.helper=',
      '-c', 'http.proxy=', '-c', 'http.extraHeader=', ...args,
    ], {
      ...options,
      // Exercise the real process/transport without reading user credentials, Git configuration or hooks.
      configuration: 'registry', timeoutMs: 15_000,
    })
    const git = async (args: string[], cwd = root) => {
      const result = await run(cwd, args)
      if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout)
      return result.stdout.trim()
    }
    await git(['init', '--initial-branch=main'])
    await fs.writeFile(path.join(root, 'shared.txt'), 'base\n')
    await git(['add', '.']); await git(['commit', '-m', 'base'])
    await git(['init', '--bare', '--initial-branch=main'], remote)
    await git(['config', 'http.receivepack', 'true'], remote)
    await git(['remote', 'add', 'origin', remote]); await git(['push', '-u', 'origin', 'main'])

    const policy = { requireAuth: false, allowPush: false }
    const requests: Array<{ path: string; authenticated: boolean; status: number }> = []
    const pending = new Set<Promise<void>>()
    const server = http.createServer((request, response) => {
      const serve = async () => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        const authenticated = request.headers.authorization === `Basic ${Buffer.from('fixture:fixture-password').toString('base64')}`
        const record = { path: `${url.pathname}${url.search}`, authenticated, status: 200 }
        requests.push(record)
        if (policy.requireAuth && !authenticated) {
          record.status = 401
          response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="HBS Git transport fixture"' })
          response.end('Authentication required'); return
        }
        if (!policy.allowPush && (url.pathname.endsWith('/git-receive-pack') || url.searchParams.get('service') === 'git-receive-pack')) {
          record.status = 403
          response.writeHead(403); response.end('Push permission denied'); return
        }
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const input = Buffer.concat(chunks)
        const output = await new Promise<Buffer>((resolve, reject) => {
          const child = execFile('git', ['http-backend'], {
            cwd: base, windowsHide: true, encoding: 'buffer', timeout: 15_000,
            env: {
              ...materializeWorkspaceGitEnvironment(process.env),
              GIT_PROJECT_ROOT: base, GIT_HTTP_EXPORT_ALL: '1',
              REQUEST_METHOD: request.method ?? 'GET', PATH_INFO: url.pathname,
              QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers['content-type'] ?? '',
              CONTENT_LENGTH: String(input.length), REMOTE_USER: authenticated ? 'fixture' : '',
              GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
            },
          }, (error, stdout, stderr) => error ? reject(new Error(stderr.toString() || error.message)) : resolve(stdout))
          child.stdin?.on('error', () => { /* The child completion carries the actual failure. */ })
          child.stdin?.end(input)
        })
        const separator = output.indexOf('\r\n\r\n')
        if (separator < 0) throw new Error('Missing Git CGI response headers')
        for (const header of output.subarray(0, separator).toString().split('\r\n')) {
          const colon = header.indexOf(':')
          const name = header.slice(0, colon), value = header.slice(colon + 1).trim()
          if (name.toLowerCase() === 'status') response.statusCode = Number.parseInt(value, 10)
          else response.setHeader(name, value)
        }
        record.status = response.statusCode
        response.end(output.subarray(separator + 4))
      }
      const task = serve().catch(error => {
        if (!response.headersSent) response.writeHead(500)
        response.end(error instanceof Error ? error.message : String(error))
      })
      pending.add(task)
      void task.finally(() => pending.delete(task))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
    })
    cleanups.push(async () => {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await Promise.all(pending)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing loopback fixture address')
    const url = `http://127.0.0.1:${address.port}/remote.git`
    await git(['remote', 'set-url', 'origin', url])
    const service = new WorkspaceGitReviewService(run)
    const sync = async (input: WorkspaceGitSyncAction) => service.synchronize(root, {
      ...input, expectedRevision: (await service.getSnapshot(root)).revision,
      expectedSyncRevision: (await service.getSyncState(root)).revision,
    })
    return { root, remote, git, url, service, sync, policy, requests }
  }

  it('reports a real HTTP authentication failure and succeeds after credentials are corrected', async () => {
    const { root, git, url, service, sync, policy, requests } = await transportFixture()
    policy.requireAuth = true
    const before = await git(['rev-parse', 'HEAD'])
    const denied = await sync({ action: 'check-remote', remote: 'origin' })
    expect(denied.ok).toBe(false)
    expect(denied.error).toMatch(/terminal prompts disabled|Authentication failed|could not read Username/iu)
    expect(denied.remoteReadable).toBeUndefined()
    expect(requests.some(request => request.status === 401)).toBe(true)
    expect(await git(['rev-parse', 'HEAD'])).toBe(before)

    await git(['remote', 'set-url', 'origin', url.replace('http://', 'http://fixture:fixture-password@')])
    expect(JSON.stringify(await service.getSyncState(root))).not.toContain('fixture-password')
    const allowed = await sync({ action: 'check-remote', remote: 'origin' })
    expect(allowed).toMatchObject({ ok: true, remoteReadable: true, completedAction: 'check-remote' })
    expect(requests.some(request => request.authenticated && request.status === 200)).toBe(true)
    expect(JSON.stringify(allowed)).not.toContain('fixture-password')
  })

  it('keeps a successful local commit after remote push rejection and retries only the push', async () => {
    const { root, remote, git, service, sync, policy, requests } = await transportFixture()
    expect(await sync({ action: 'check-remote', remote: 'origin' })).toMatchObject({ ok: true, remoteReadable: true })
    const before = await git(['rev-parse', 'HEAD'])
    await fs.writeFile(path.join(root, 'shared.txt'), 'submitted change\n')
    const committed = await service.commit(root, {
      expectedRevision: (await service.getSnapshot(root)).revision,
      message: 'retained local commit', includeUnstaged: true, push: true,
    })
    expect(committed).toMatchObject({ ok: false, pushed: false })
    expect(committed.error).toContain('403')
    expect(committed.commitHash).toBe(await git(['rev-parse', 'HEAD']))
    expect(committed.commitHash).not.toBe(before)
    expect(committed.snapshot?.files).toEqual([])
    expect(await git(['rev-parse', 'refs/heads/main'], remote)).toBe(before)
    expect(requests.some(request => request.path.includes('git-receive-pack') && request.status === 403)).toBe(true)

    policy.allowPush = true
    const retried = await service.push(root, (await service.getSnapshot(root)).revision)
    expect(retried).toMatchObject({ ok: true, pushed: true })
    expect(await git(['rev-parse', 'HEAD'])).toBe(committed.commitHash)
    expect(await git(['rev-list', '--count', 'HEAD'])).toBe('2')
    expect(await git(['rev-parse', 'refs/heads/main'], remote)).toBe(committed.commitHash)
    expect(await service.getSyncState(root)).toMatchObject({ ahead: 0, behind: 0 })
    expect(requests.some(request => request.path.endsWith('/git-receive-pack') && request.status === 200)).toBe(true)
  })
})
