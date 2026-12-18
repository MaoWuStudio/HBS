// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
let hostSupport: Promise<boolean> | undefined

export function windowsLongPathsEnabled(): Promise<boolean> {
  const root = process.env.SystemRoot
  if (process.platform !== 'win32' || !root || !path.isAbsolute(root)) return Promise.resolve(false)
  hostSupport ??= execute(path.join(root, 'System32', 'reg.exe'), [
    'query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem', '/v', 'LongPathsEnabled',
  ], { windowsHide: true }).then(({ stdout }) => /^\s*LongPathsEnabled\s+REG_DWORD\s+(?:0x0*1|1)\s*$/imu.test(stdout), () => false)
  return hostSupport
}

/** Query Git itself so includes, linked worktrees and environment config use Git's own semantics. */
export async function canDefaultGitLongPaths(cwd: string, target: Record<string, string>): Promise<boolean> {
  const root = process.env.SystemRoot
  if (!root || target.GIT_CONFIG !== undefined) return false
  const env: NodeJS.ProcessEnv = { SystemRoot: root, PATH: process.env.PATH,
    HOME: target.HOME, USERPROFILE: target.USERPROFILE ?? process.env.USERPROFILE, ProgramData: process.env.ProgramData }
  for (const [key, value] of Object.entries(target)) {
    if (/^GIT_(?:CONFIG(?:_.*)?|COMMON_DIR|DIR|WORK_TREE|CEILING_DIRECTORIES)$/iu.test(key)) env[key.toUpperCase()] = value
  }
  try {
    const { stdout } = await execute('git', ['-C', cwd, 'config', '--includes', '--show-scope', '--name-only', '--get-regexp', '^core\\.longpaths$'],
      { cwd: root, env, windowsHide: true })
    return !/^(?:local|worktree|command)\s/mu.test(stdout)
  } catch (error) {
    // --get-regexp exits with 1 when no key matches. Other failures leave the target untouched.
    return error instanceof Error && 'code' in error && error.code === 1
  }
}
