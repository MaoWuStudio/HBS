// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { terminalPlatform } from '../host/platform-composition'
import { selectTerminalPlatform } from './terminal-platform'
import type { TerminalShellDescriptor } from '@shared/terminal/terminalWorkbench'
import { resolveTerminalCommandShell, type TerminalShell } from './terminal-command-shell'

export type { TerminalShellLanguage } from './terminal-platform'

const run = promisify(execFile)

/** Match the picker without launching version probes during prompt assembly. */
export async function resolveDefaultTerminalShell(): Promise<TerminalShell> {
  for (const entry of terminalPlatform.shellChoices(process.env.SHELL)) {
    const shell = await resolveTerminalCommandShell(entry.id).catch(() => undefined)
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
      try { shell = await (this.dependencies.resolve ?? resolveTerminalCommandShell)(entry.id) }
      catch { return null }
      if (!shell) return null
      // sh may be dash, bash or another interpreter. POSIX specifies no
      // version flag, and a probe must not read commands from stdin.
      if (entry.id === 'sh') return { ...shell, ...entry, version: null }
      let version: string | null = null
      let versionError: string | undefined
      try {
        const text = this.dependencies.version ? await this.dependencies.version(shell, entry.id) : (await run(shell.executablePath,
          entry.id === 'cmd' ? ['/d', '/c', 'ver'] : entry.id === 'powershell' ? ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'] : entry.id === 'pwsh' ? ['-v'] : ['--version'],
          { windowsHide: true, timeout: 5000, encoding: 'utf8' })).stdout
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
    const selected = id === 'auto' ? available[0] : available.find(value => value.id === id)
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
