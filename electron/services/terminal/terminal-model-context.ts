// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { TERMINAL_OUTPUT_READ_GUIDANCE } from '@shared/tools/desktopBuiltinToolModelDefinitions'
import { isBuiltinModuleEnabled } from '../extensions/builtin-module-manager'
import { resolveDefaultTerminalShell, type TerminalShellLanguage } from './terminal-shell-catalog'
import { resolveTerminalCommandShell } from './terminal-command-shell'
import { loadTerminalDefaultShell } from '../config/config-store'

function terminalModuleEnabled(): boolean {
  // An unreadable installation registry cannot establish a model-visible capability.
  try { return isBuiltinModuleEnabled('terminal') } catch { return false }
}

/** Called only while constructing an admitted read tool, for both Core and legacy routes. */
export function describeTerminalOutputRead(baseDescription: string | undefined): string | undefined {
  return terminalModuleEnabled()
    ? [baseDescription, TERMINAL_OUTPUT_READ_GUIDANCE].filter(Boolean).join(' ')
    : baseDescription
}

/** Resolve the same default interpreter used when the user creates a terminal. */
export async function resolveTerminalModelShellLanguage(readCallable: boolean): Promise<TerminalShellLanguage | undefined> {
  if (!readCallable || !terminalModuleEnabled()) return undefined
  try {
    const preferred = loadTerminalDefaultShell()
    const shell = preferred === 'auto' ? await resolveDefaultTerminalShell() : await resolveTerminalCommandShell(preferred)
    if (!shell) return undefined
    const rawName = path.basename(shell.executablePath).toLowerCase().replace(/\.exe$/u, '')
    const name = rawName === 'pwsh-preview' ? 'pwsh' : rawName
    return name === 'pwsh' || name === 'powershell' || name === 'cmd' || name === 'bash'
      || name === 'zsh' || name === 'sh' || name === 'fish' ? name : undefined
  } catch { return undefined }
}
