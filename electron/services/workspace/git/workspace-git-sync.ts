// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import type { WorkspaceGitOperation, WorkspaceGitPushOutcome, WorkspaceGitSyncAction, WorkspaceGitSyncState } from '@shared/workspace/workspaceGitReview'
import { runWorkspaceGit, type WorkspaceGitOptions, type WorkspaceGitResult } from '../registry/workspace-git-process'
import { gitReviewDigest } from './workspace-git-review-patch'

type GitRunner = (cwd: string, args: string[], options?: WorkspaceGitOptions) => Promise<WorkspaceGitResult>
interface PushExecution { outcome: WorkspaceGitPushOutcome; error?: string }

function fetchDestination(refspec: string, source: string): string | null {
  const [from, to] = refspec.replace(/^\+/, '').split(':')
  if (!to) return null
  if (!from.includes('*')) return from === source ? to : null
  const [prefix, suffix] = from.split('*')
  return source.startsWith(prefix) && source.endsWith(suffix) && source.length >= prefix.length + suffix.length
    ? to.replaceAll('*', source.slice(prefix.length, source.length - suffix.length)) : null
}

async function completeReads<T extends readonly unknown[]>(reads: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  // Even a failed status read must await sibling Git processes before returning to its owner.
  const results = await Promise.allSettled(reads)
  const failure = results.find(result => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
  return results.map(result => (result as PromiseFulfilledResult<unknown>).value) as unknown as T
}

/** Remote URLs and Git diagnostics can contain credentials; they never enter the renderer verbatim. */
export function redactGitRemoteText(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/giu, value => {
    try {
      const url = new URL(value)
      url.username = ''; url.password = ''; url.search = ''; url.hash = ''
      return url.toString()
    } catch { return value.replace(/(^[a-z][a-z0-9+.-]*:\/\/)[^/]*@/iu, '$1').split(/[?#]/u)[0] }
  })
}

/** Repository synchronization shares the same Git runner, user configuration and credentials as commits. */
export class WorkspaceGitSyncService {
  constructor(private readonly runGit: GitRunner = runWorkspaceGit) {}

  private run(root: string, args: string[], configuration: WorkspaceGitOptions['configuration'] = 'user-action') {
    return this.runGit(root, ['--literal-pathspecs', ...args], { configuration })
  }
  private async git(root: string, args: string[], configuration: WorkspaceGitOptions['configuration'] = 'user-action') {
    const result = await this.run(root, args, configuration)
    if (result.exitCode !== 0) throw new Error(redactGitRemoteText(result.stderr.trim() || result.stdout.trim() || `Git exited with code ${result.exitCode}`))
    return result.stdout
  }

  async read(workspacePath: string, root: string): Promise<WorkspaceGitSyncState> {
    const [branchResult, headResult, upstreamResult, remoteText, statusText, configResult, gitDirText] = await completeReads([
      this.run(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
      this.run(root, ['rev-parse', '--verify', 'HEAD']),
      this.run(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
      this.git(root, ['remote', '-v']),
      this.git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'], 'user-read'),
      this.run(root, ['config', '--null', '--get-regexp', '^(remote\\..*|branch\\..*|push\\..*|pull\\..*)$']),
      this.git(root, ['rev-parse', '--absolute-git-dir']),
    ])
    if (branchResult.exitCode !== 0 && branchResult.exitCode !== 1) throw new Error(redactGitRemoteText(branchResult.stderr))
    if (configResult.exitCode !== 0 && configResult.exitCode !== 1) throw new Error(redactGitRemoteText(configResult.stderr))
    const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : null
    const upstream = upstreamResult.exitCode === 0 ? upstreamResult.stdout.trim() : null
    let ahead: number | null = null, behind: number | null = null, upstreamHead: string | null = null
    if (upstream && headResult.exitCode === 0) {
      const [counts, revision] = await completeReads([
        this.git(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']),
        this.git(root, ['rev-parse', '--verify', '@{upstream}']),
      ])
      ;[ahead, behind] = counts.trim().split(/\s+/u).map(Number)
      upstreamHead = revision.trim()
    }
    const remotes = new Map<string, WorkspaceGitSyncState['remotes'][number]>()
    for (const line of remoteText.split(/\r?\n/u)) {
      const match = /^(.*?)\t(.*) \((fetch|push)\)$/u.exec(line)
      if (!match) continue
      const entry = remotes.get(match[1]) ?? { name: match[1], fetchUrls: [], pushUrls: [] }
      entry[match[3] === 'fetch' ? 'fetchUrls' : 'pushUrls'].push(redactGitRemoteText(match[2]))
      remotes.set(entry.name, entry)
    }
    const gitDirectory = gitDirText.trim()
    const markers = await Promise.all(['rebase-merge/head-name', 'rebase-apply/rebasing', 'rebase-apply/applying', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer/todo'].map(async name => {
      try { return [name, await fs.readFile(path.join(gitDirectory, name), 'utf8')] as const }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return [name, null] as const }
    }))
    const marker = Object.fromEntries(markers)
    const operation: WorkspaceGitOperation | null = marker['rebase-merge/head-name'] !== null || marker['rebase-apply/rebasing'] !== null ? 'rebase'
      : marker['rebase-apply/applying'] !== null ? 'am' : marker.MERGE_HEAD !== null ? 'merge'
        : marker.CHERRY_PICK_HEAD !== null ? 'cherry-pick' : marker.REVERT_HEAD !== null ? 'revert'
          : marker['sequencer/todo']?.startsWith('pick ') ? 'cherry-pick' : marker['sequencer/todo']?.startsWith('revert ') ? 'revert' : null
    const prefix = path.relative(root, workspacePath).replace(/\\/gu, '/')
    const conflicts: string[] = []
    let outsideWorkspaceConflicts = 0
    for (const record of statusText.split('\0')) {
      if (!['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(record.slice(0, 2))) continue
      const file = record.slice(3)
      if (!prefix || file.startsWith(`${prefix}/`)) conflicts.push(prefix ? file.slice(prefix.length + 1) : file)
      else outsideWorkspaceConflicts += 1
    }
    return {
      revision: gitReviewDigest(JSON.stringify({ branch, head: headResult.stdout, upstream, upstreamHead, remoteText, config: configResult.stdout, statusText, markers })),
      repositoryPath: root, branch, upstream, ahead, behind, remotes: [...remotes.values()], operation, conflicts, outsideWorkspaceConflicts,
    }
  }

  async push(root: string, publish?: { remote: string; branch: string }): Promise<PushExecution> {
    const result = await this.run(root, ['push', '--porcelain', ...(publish ? ['--set-upstream', '--', publish.remote, `HEAD:refs/heads/${publish.branch}`] : [])])
    // Porcelain reports remote ref acceptance even if local ref/config writes fail.
    const flags = [...result.stdout.matchAll(/^([ =*+!\-])\t[^\r\n\t]*:[^\r\n\t]+\t/gm)].map(match => match[1])
    const accepted = flags.filter(flag => flag !== '!').length
    const rejected = flags.length - accepted
    const localFailure = /^error: (?:could not lock config file|unable to write upstream branch configuration|update_ref failed|cannot lock ref)/mu.test(result.stderr)
    const diagnosticFailure = /^(?:error|fatal):/mu.test(result.stderr)
    const remote: WorkspaceGitPushOutcome['remote'] = accepted
      ? rejected || result.exitCode !== 0 ? 'partial' : 'succeeded'
      : rejected ? 'rejected' : 'unknown'
    const ok = remote === 'succeeded' && result.exitCode === 0 && !diagnosticFailure
    return {
      outcome: { remote, localTracking: localFailure ? 'failed' : ok ? 'ok' : 'unknown' },
      ...(!ok ? { error: redactGitRemoteText([result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n') || `Git push outcome could not be confirmed (exit ${result.exitCode}).`) } : {}),
    }
  }

  async execute(root: string, state: WorkspaceGitSyncState, input: WorkspaceGitSyncAction): Promise<PushExecution | void> {
    if ('remote' in input && input.action !== 'add-remote' && !state.remotes.some(remote => remote.name === input.remote)) throw new Error('远端已变化，请刷新后重新选择。')
    if (input.action === 'check-remote') { await this.git(root, ['ls-remote', '--', input.remote]); return }
    if (input.action === 'fetch') { await this.git(root, ['fetch', '--', input.remote]); return }
    if (input.action === 'add-remote') { await this.git(root, ['remote', 'add', '--', input.remote, input.url]); return }
    if (input.action === 'publish') {
      if (!state.branch) throw new Error('当前处于分离 HEAD，请先创建或切换到分支。')
      return this.push(root, { remote: input.remote, branch: state.branch })
    }
    if (input.action === 'set-upstream') {
      if (!state.branch) throw new Error('当前处于分离 HEAD，请先创建或切换到分支。')
      const [configuredRemote, configuredMerge] = await completeReads([
        this.run(root, ['config', '--get', `branch.${state.branch}.remote`]),
        this.run(root, ['config', '--get', `branch.${state.branch}.merge`]),
      ])
      for (const entry of [configuredRemote, configuredMerge]) if (entry.exitCode !== 0 && entry.exitCode !== 1) throw new Error(redactGitRemoteText(entry.stderr))
      const source = configuredRemote.stdout.trim() === input.remote && configuredMerge.stdout.trim()
        ? configuredMerge.stdout.trim() : `refs/heads/${state.branch}`
      const specs = (await this.git(root, ['config', '--get-all', `remote.${input.remote}.fetch`])).trim().split(/\r?\n/u)
      const excluded = specs.some(spec => spec.startsWith('^') && fetchDestination(`${spec.slice(1)}:excluded`, source))
      const target = excluded ? null : specs.map(spec => fetchDestination(spec, source)).find(Boolean)
      if (!target) throw new Error('该远端没有覆盖当前分支的获取规则，请检查远端配置。')
      // Fetch and repair local tracking only: never repeat a successful remote write.
      await this.git(root, ['fetch', '--no-tags', '--', input.remote, source])
      await this.git(root, ['branch', `--set-upstream-to=${target}`, '--', state.branch])
      return
    }
    if (input.action === 'pull') {
      const strategy = input.strategy === 'configured' ? [] : input.strategy === 'merge' ? ['--no-rebase', '--ff'] : input.strategy === 'rebase' ? ['--rebase', '--ff'] : ['--no-rebase', '--ff-only']
      await this.git(root, ['pull', '--no-edit', ...strategy])
      return
    }
    if (!state.operation) throw new Error('当前没有可继续或中止的 Git 操作，请刷新。')
    // GUI continuation uses the prepared commit message; it cannot host an external editor.
    await this.git(root, ['-c', 'core.editor=true', '-c', 'sequence.editor=true', state.operation, `--${input.action}`])
  }
}
