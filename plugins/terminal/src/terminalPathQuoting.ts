// SPDX-License-Identifier: MPL-2.0
export const HBS_FILESYSTEM_PATHS_MIME = 'application/x-hbs-filesystem-paths'

function toWslPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/gu, '/')
  const driveMatch = /^([A-Za-z]):(\/.*)?$/u.exec(normalized)
  if (!driveMatch) return normalized
  return `/mnt/${driveMatch[1].toLowerCase()}${driveMatch[2] ?? ''}`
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

export function quoteTerminalShellPaths(paths: readonly string[], shellId?: string | null): string {
  const shell = (shellId ?? '').toLowerCase()
  return paths
    .map((raw) => {
      const trimmed = raw.trim()
      if (!trimmed) return ''
      if (shell.includes('wsl')) return quotePosix(toWslPath(trimmed))
      if (shell.includes('bash') || shell.includes('zsh') || shell === 'sh') return quotePosix(trimmed.replace(/\\/gu, '/'))
      if (shell === 'cmd' || shell.includes('cmd.exe')) return quoteCmd(trimmed)
      if (/^\//.test(trimmed) && !shell.includes('pwsh') && !shell.includes('powershell')) return quotePosix(trimmed)
      return quotePowerShell(trimmed)
    })
    .filter(Boolean)
    .join(' ')
}

export function readDroppedFilesystemPaths(dataTransfer: DataTransfer | null | undefined): string[] {
  if (!dataTransfer) return []
  const raw = dataTransfer.getData(HBS_FILESYSTEM_PATHS_MIME)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
  } catch {
    return []
  }
}
