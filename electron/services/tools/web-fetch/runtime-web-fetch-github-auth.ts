// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { resolveRuntimeExecutable } from '../runtime-command/runtime-executable-resolver'

/** Host-only credential handoff. Neither the token nor CLI output is a tool result. */
export async function resolveGitHubCliAuthorization(input: { url: URL; signal?: AbortSignal; timeoutMs?: number }): Promise<string | undefined> {
  if (input.url.origin !== 'https://api.github.com' || input.signal?.aborted) return undefined
  const executable = resolveRuntimeExecutable({ names: process.platform === 'win32' ? ['gh.exe'] : ['gh'],
    pathValue: (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(entry => path.isAbsolute(entry.trim())).join(path.delimiter) })
  if (executable.status !== 'resolved') return undefined
  return await new Promise(resolve => {
    try {
      execFile(executable.executablePath, ['auth', 'token', '--hostname', 'github.com'], {
        encoding: 'utf8', windowsHide: true, cwd: os.homedir(), ...(input.timeoutMs === undefined ? {} : { timeout: input.timeoutMs }), signal: input.signal,
      }, (error, stdout) => {
        const token = error ? '' : stdout.trim()
        resolve(token && !/\s/.test(token) ? `Bearer ${token}` : undefined)
      })
    } catch {
      resolve(undefined)
    }
  })
}
