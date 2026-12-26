// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { terminalPlatform } from '../host/platform-composition'
import { selectTerminalPlatform } from './terminal-platform'
import type { TerminalShellDescriptor } from '@shared/terminal/terminalWorkbench'
import { resolveTerminalShellById, type TerminalShell } from './terminal-command-shell'

export type { TerminalShellLanguage } from './terminal-platform'

const run = promisify(execFile)

async function readShellVersion(shell: TerminalShell, id: string): Promise<string> {
  const options = { windowsHide: true, timeout: 5000, encoding: 'utf8' } as const
  if (id === 'powershell') {
    // Listing shells should not start the legacy interpreter. Only the Windows
    // system installation is described by this registry key.
    const root = process.env.SystemRoot ?? process.env.WINDIR
    if (!root) return ''
    const system = path.join(root, 'System32')
    const legacy = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (shell.executablePath.toLowerCase() !== legacy.toLowerCase()) return ''
    const { stdout } = await run(path.join(system, 'reg.exe'), [
      'query', 'HKLM\\SOFTWARE\\Microsoft\\PowerShell\\3\\PowerShellEngine', '/v', 'PowerShellVersion',
    ], options)
    return /PowerShellVersion\s+REG_SZ\s+(\d+\.\d+)/iu.exec(stdout)?.[1] ?? ''
  }
  const args = id === 'cmd' ? ['/d', '/c', 'ver'] : id === 'pwsh' ? ['-v'] : ['--version']
  return (await run(shell.executablePath, args, options)).stdout
}

export function selectTerminalShell<T extends { id?: string }>(available: readonly T[], id: string): T | undefined {
  return available.find(entry => id === 'auto' ? entry.id !== 'powershell' : entry.id === id)
}

/** Match the picker without launching version probes during prompt assembly. */
export async function resolveDefaultTerminalShell(): Promise<TerminalShell> {
  for (const entry of terminalPlatform.shellChoices(process.env.SHELL)) {
    if (entry.id === 'powershell') continue
    const shell = await resolveTerminalShellById(entry.id).catch(() => undefined)
    if (shell) return { ...shell, ...entry }
  }
  throw new Error('terminal_shell_not_found: auto')
}

/** Detection is independent of user shell startup, profiles and terminal sessions. */
export class TerminalShellCatalog {
  private discovery?: Promise<TerminalShell[]>
  constructor(private readonly dependencies: {
    platform?: NodeJS.Platform
    resolve?: (id: string) => Promise<TerminalShell | undefined>
    version?: (shell: TerminalShell, id: string) => Promise<string>
  } = {}) {
    this.platform = dependencies.platform ? selectTerminalPlatform({ platform: dependencies.platform }) : terminalPlatform
  }
  private readonly platform: typeof terminalPlatform
  private detect(refresh = false): Promise<TerminalShell[]> {
    if (!this.discovery || refresh) this.discovery = Promise.all(this.platform.shellChoices(process.env.SHELL).map(async entry => {
      let shell: TerminalShell | undefined
      try { shell = await (this.dependencies.resolve ?? resolveTerminalShellById)(entry.id) }
      catch { return null }
      if (!shell) return null
      // sh may be dash, bash or another interpreter. POSIX specifies no
      // version flag, and a probe must not read commands from stdin.
      if (entry.id === 'sh') return { ...shell, ...entry, version: null }
      let version: string | null = null
      let versionError: string | undefined
      try {
        const text = await (this.dependencies.version ?? readShellVersion)(shell, entry.id)
        version = /\d+\.\d+(?:\.\d+)*(?:[-\w.]*)?/u.exec(text)?.[0] ?? null
      } catch (error) { versionError = error instanceof Error ? error.message : String(error) }
      // A failed version probe does not remove a usable interpreter.
      return { ...shell, ...entry, version, ...(versionError ? { versionError } : {}) }
    })).then(values => values.filter((value): value is NonNullable<typeof value> => value !== null)).catch(error => { this.discovery = undefined; throw error })
    return this.discovery
  }
  async list(refresh = false): Promise<TerminalShellDescriptor[]> {
    return (await this.detect(refresh)).map(({ id, name, version, ...rest }) => ({ id: id!, name: name!, version: version ?? null, ...('versionError' in rest ? { versionError: rest.versionError as string } : {}) }))
  }
  async resolve(id = 'auto'): Promise<TerminalShell> {
    const available = await this.detect()
    const selected = selectTerminalShell(available, id)
    if (!selected) throw new Error(`terminal_shell_not_found: ${id}`)
    return selected
  }
  async describe(shell: TerminalShell): Promise<TerminalShell> {
    if (shell.name && shell.version !== undefined) return shell
    const { pathKey } = this.platform
    const detected = (await this.detect()).find(value => pathKey(value.executablePath) === pathKey(shell.executablePath))
    return detected ? { ...detected, ...shell } : shell
  }
}
