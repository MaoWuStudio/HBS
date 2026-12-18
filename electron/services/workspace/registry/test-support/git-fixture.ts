// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from 'node:child_process'
import { materializeWorkspaceGitEnvironment } from '../workspace-git-process'

// Only fixture commands use this identity. The Host still runs its own Git commands.
export function fixtureGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', [
    '-c', 'user.name=HBS Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false',
    ...args,
  ], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
    env: materializeWorkspaceGitEnvironment(process.env),
  }).trimEnd()
}

export function initializeGitFixture(root: string) {
  fixtureGit(root, 'init', '--template=', '-b', 'main')
  // Subsequent checkouts may run through the user-action Host with a different environment.
  fixtureGit(root, 'config', 'core.autocrlf', 'false')
  return (args: string[]) => fixtureGit(root, ...args)
}
