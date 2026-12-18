// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import type { HostEnvironment } from '../host/platform-environment'

const windowsShells = [{ id: 'pwsh', name: 'PowerShell' }, { id: 'powershell', name: 'Windows PowerShell' }, { id: 'cmd', name: 'Command Prompt' }, { id: 'bash', name: 'Git Bash' }] as const
const posixShells = [{ id: 'bash', name: 'Bash' }, { id: 'zsh', name: 'Zsh' }, { id: 'fish', name: 'Fish' }, { id: 'sh', name: 'sh' }, { id: 'pwsh', name: 'PowerShell' }] as const

/** An interactive user terminal is a different capability from a model command. */
export function selectTerminalPlatform({ platform }: Pick<HostEnvironment, 'platform'>) {
  const windows = platform === 'win32'
  const pty = windows ? 'conpty' : platform === 'linux' || platform === 'darwin' ? 'posix-pty' : 'unsupported'
  return Object.freeze({
    pty,
    shellSearch: windows ? 'windows' : 'posix',
    searchPath(env: NodeJS.ProcessEnv) {
      return windows ? Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '' : env.PATH ?? ''
    },
    shellChoices(login: string | undefined) {
      if (windows) return windowsShells
      const shell = path.posix.basename(login ?? '')
      const preferred = posixShells.some(entry => entry.id === shell) ? shell : platform === 'darwin' ? 'zsh' : 'bash'
      return [...posixShells].sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred))
    },
    pathKey(value: string) {
      return windows ? path.win32.normalize(value).toLowerCase() : path.posix.normalize(value)
    },
    startupPath(value: string) {
      return windows ? value.replaceAll('\\', '/') : value
    },
    interpreterEnvironment(name: string, executable: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
      if (!windows || !['bash', 'sh', 'zsh', 'fish'].includes(name)) return {}
      // Direct Git/MSYS interpreters need their own standard utilities.
      const key = Object.keys(env).find(entry => entry.toLowerCase() === 'path') ?? 'Path'
      return { [key]: path.win32.dirname(executable) + path.win32.delimiter + (env[key] ?? '') }
    },
    // Only Git Bash on Windows needs MSYS drive mapping. On POSIX a
    // backslash can be part of a filename and /c/ can be a real directory.
    toPosixShellPath(value: string) {
      return windows ? value.replaceAll('\\', '/').replace(/^([a-z]):\//iu, (_, drive: string) => '/' + drive.toLowerCase() + '/') : value
    },
    fromShellDirectory(value: string) {
      return windows ? path.win32.normalize(value.replace(/^\/([a-z])\//iu, (_, drive: string) => drive.toUpperCase() + ':/')) : value
    },
  })
}

export type TerminalShellLanguage = (typeof windowsShells | typeof posixShells)[number]['id']
