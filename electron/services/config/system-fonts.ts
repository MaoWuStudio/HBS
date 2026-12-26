// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normalizeSystemFontFamilies } from '@shared/app/productBootstrap'
import { resolveWindowsHelperPowerShell } from '../tools/runtime-command/bundled-powershell'

const execFileAsync = promisify(execFile)

const WIN32_DIRECTWRITE_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName PresentationCore',
  '$lang = [Windows.Markup.XmlLanguage]::GetLanguage([Globalization.CultureInfo]::CurrentUICulture.IetfLanguageTag)',
  '[Windows.Media.Fonts]::SystemFontFamilies | ForEach-Object { $n = $null; [void]$_.FamilyNames.TryGetValue($lang, [ref]$n); if ($n) { $n } else { $_.Source } }',
].join('; ')

const WIN32_GDI_FALLBACK_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Drawing',
  '(New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }',
].join('; ')

let cachedSystemFontsPromise: Promise<string[]> | null = null

async function runLines(file: string, args: readonly string[]): Promise<string[]> {
  const { stdout } = await execFileAsync(file, [...args], {
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout.split(/\r?\n/u)
}

export async function enumerateSystemFontFamiliesUncached(platform: NodeJS.Platform = process.platform): Promise<string[]> {
  if (platform === 'win32') {
    const powershell = await resolveWindowsHelperPowerShell().catch(() => undefined)
    if (!powershell) return []
    try {
      const lines = await runLines(powershell, ['-NoProfile', '-NonInteractive', '-Command', WIN32_DIRECTWRITE_SCRIPT])
      const normalized = normalizeSystemFontFamilies(lines)
      if (normalized.length > 0) return normalized
    } catch {
      // Fall through to GDI+ InstalledFontCollection when PresentationCore is unavailable.
    }
    try {
      const lines = await runLines(powershell, ['-NoProfile', '-NonInteractive', '-Command', WIN32_GDI_FALLBACK_SCRIPT])
      return normalizeSystemFontFamilies(lines)
    } catch {
      return []
    }
  }

  try {
    const lines = await runLines('fc-list', [':', 'family'])
    const normalized = normalizeSystemFontFamilies(lines)
    if (normalized.length > 0) return normalized
  } catch {
    // Fall through on macOS without fontconfig.
  }

  if (platform === 'darwin') {
    try {
      const lines = await runLines('atsutil', ['fonts', '-list'])
      return normalizeSystemFontFamilies(lines)
    } catch {
      return []
    }
  }

  return []
}

export function listInstalledSystemFonts(): Promise<string[]> {
  if (!cachedSystemFontsPromise) {
    cachedSystemFontsPromise = enumerateSystemFontFamiliesUncached().then((fonts) => {
      if (fonts.length === 0) cachedSystemFontsPromise = null
      return fonts
    })
  }
  return cachedSystemFontsPromise
}
