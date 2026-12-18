// SPDX-License-Identifier: MPL-2.0
function toWslPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/gu, '/')
  const driveMatch = /^([A-Za-z]):(\/.*)?$/u.exec(normalized)
  if (!driveMatch) return normalized
  const drive = driveMatch[1].toLowerCase()
  const rest = driveMatch[2] ?? ''
  return `/mnt/${drive}${rest}`
}

function quotePosix(value: string): string {
  if (!value) return "''"
  if (/^[A-Za-z0-9_./:@+-]+$/u.test(value)) return value
  return `'${value.replace(/'/gu, "'\\''")}'`
}

function quoteCmd(value: string): string {
  if (!value) return '""'
  if (!/[\s&()[\]{}^=;!'+,`~%"]/u.test(value)) return value
  return `"${value.replace(/"/gu, '""')}"`
}

function quotePowerShell(value: string): string {
  if (!value) return "''"
  if (!/[\s()[\]{}&;$#@`'"|<>]/u.test(value)) return value
  return `'${value.replace(/'/gu, "''")}'`
}

export function quoteTerminalShellPath(rawPath: string, shellId?: string | null): string {
  const trimmed = rawPath.startsWith('/') ? rawPath : rawPath.trim()
  if (!trimmed) return ''
  const shell = (shellId ?? '').toLowerCase()
  if (shell.includes('wsl')) {
    return quotePosix(toWslPath(trimmed))
  }
  if (shell.includes('fish')) {
    return `'${trimmed.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
  }
  if (shell.includes('bash') || shell.includes('zsh') || shell === 'sh') {
    return quotePosix(trimmed.startsWith('/') ? trimmed : trimmed.replace(/\\/gu, '/'))
  }
  if (shell === 'cmd' || shell.includes('cmd.exe')) {
    return quoteCmd(trimmed)
  }
  if (/^\//.test(trimmed) && !shell.includes('pwsh') && !shell.includes('powershell')) {
    return quotePosix(trimmed)
  }
  return quotePowerShell(trimmed)
}

export function quoteTerminalShellPaths(paths: readonly string[], shellId?: string | null): string {
  return paths
    .map((entry) => quoteTerminalShellPath(entry, shellId))
    .filter(Boolean)
    .join(' ')
}
