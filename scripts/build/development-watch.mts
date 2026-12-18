// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

/** Vite's default watcher excludes dist/node_modules, but not these generated trees. */
export function developmentWatchIgnored(repositoryRoot: string): string[] {
  return [
    '.tmp',
    '.codegraph',
    '.codex',
    '.config',
    '.hongbaoshu/runtime',
    '.hongbaoshu/cache',
    '.worktrees',
    '.claude/worktrees',
    'designs',
    'build',
    'dist-electron',
    'release',
    'runtime',
    'native/runtime-command-broker/target',
    'native/computer-use-sidecar/target',
  ].map((directory) => `${path.resolve(repositoryRoot, directory).replace(/\\/gu, '/')}/**`)
}
