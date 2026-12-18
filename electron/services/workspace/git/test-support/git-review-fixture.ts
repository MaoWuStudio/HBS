// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeAll } from 'vitest'
import { createRuntimeOutputDecoder, createRuntimeProcessLocaleGuard } from '../../../harness/runtime-control/runtime-locale-guard'
import { installWorkspaceRuntimeLocaleGuardPort } from '../../registry/runtime-locale-guard-port'
import { runWorkspaceGit, type WorkspaceGitOptions } from '../../registry/workspace-git-process'
import { WorkspaceGitReviewService } from '../workspace-git-review-service'

export const gitTestArtifactRoot = path.resolve('.tmp/test-artifacts')

export function useWorkspaceGitLocaleGuard(): void {
  beforeAll(() => installWorkspaceRuntimeLocaleGuardPort({ createRuntimeOutputDecoder, createRuntimeProcessLocaleGuard }))
}

export function useGitReviewFixture() {
  const roots: string[] = []

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      if (!root.startsWith(`${gitTestArtifactRoot}${path.sep}`)) throw new Error('Unexpected test cleanup target')
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }, 30_000)

  return async function fixture(unborn = false) {
    await fs.mkdir(gitTestArtifactRoot, { recursive: true })
    const root = await fs.mkdtemp(path.join(gitTestArtifactRoot, 'git-review-'))
    roots.push(root)
    const run = (cwd: string, args: string[], options?: WorkspaceGitOptions) => runWorkspaceGit(cwd, [
      '-c', 'user.name=HBS Git review tests', '-c', 'user.email=hbs-tests@example.invalid',
      '-c', 'commit.gpgSign=false', '-c', `core.hooksPath=${path.join(root, '.git', 'hooks-disabled')}`,
      '-c', 'core.autocrlf=false', ...args,
    ], { configuration: 'user-action', ...options })
    const git = async (args: string[]) => {
      const result = await run(root, args)
      if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout)
      return result.stdout
    }
    await git(['init', '--initial-branch=main'])
    const original = Array.from({ length: 32 }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
    const edited = original.replace('line 2\n', 'accepted change\n').replace('line 27\n', 'pending change\n')
    if (!unborn) {
      await fs.writeFile(path.join(root, 'sample.txt'), original)
      await git(['add', '--', 'sample.txt'])
      await git(['commit', '-m', 'baseline'])
    }
    return { root, run, git, original, edited, service: new WorkspaceGitReviewService(run) }
  }
}
