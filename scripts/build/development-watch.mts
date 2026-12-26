// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

// The four Electron builds share one directory. Only their dev chunks carry
// the Vite owner's PID. Entry points and packaged output keep their names.
export const developmentChunkFileNames = `hbs-dev-${process.pid}-[name]-[hash].js`

function ownerExited(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

export function cleanPreviousElectronChunks(repositoryRoot: string): Plugin {
  return {
    name: 'hbs-clean-previous-electron-chunks',
    apply: 'serve',
    configureServer({ httpServer, config }) {
      if (!httpServer || config.server.middlewareMode) return
      const directory = path.join(repositoryRoot, 'dist-electron')
      try {
        // Do not follow a redirected output directory or recurse into other builds.
        if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return
        const owners = new Set<number>()
        const chunks: string[] = []
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          if (!entry.isFile()) continue
          const match = /^hbs-dev-([1-9]\d*)-.+-[\w-]{8}\.js$/u.exec(entry.name)
          if (!match) continue
          owners.add(Number(match[1]))
          chunks.push(entry.name)
        }
        if (!chunks.length || ![...owners].every(ownerExited)) return
        if (process.platform === 'win32') {
          // An orphaned Electron can outlive its dev server. A running image
          // denies write access on Windows. Probe without modifying the file.
          const executable = path.join(repositoryRoot, 'node_modules/electron/dist/electron.exe')
          fs.closeSync(fs.openSync(executable, 'r+'))
        }
        for (const chunk of chunks) fs.unlinkSync(path.join(directory, chunk))
      } catch (error) {
        config.logger.warn(`[HBS] Skipped Electron dev cleanup: ${String(error)}`)
      }
    },
  }
}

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
