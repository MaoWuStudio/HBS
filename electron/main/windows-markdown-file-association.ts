// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import path from 'node:path'

export const HBS_WINDOWS_MARKDOWN_PROG_ID = 'HongBaoShu.Markdown' as const

export const HBS_MARKDOWN_FILE_EXTENSIONS = Object.freeze([
  '.md',
  '.markdown',
  '.mdown',
  '.mkd',
  '.mdx',
] as const)

export interface WindowsMarkdownAssociationOptions {
  readonly isPackaged: boolean
  readonly platform?: NodeJS.Platform
  readonly execPath: string
  readonly appUserModelId: string
  readonly appDisplayName: string
  readonly markdownTypeDescription?: string
  readonly openWithLabel?: string
  readonly runReg?: (args: readonly string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>
}

function defaultRunReg(
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const regExe = path.win32.join(
    process.env.SystemRoot?.trim() || 'C:\\Windows',
    'System32',
    'reg.exe',
  )
  return new Promise((resolve) => {
    execFile(
      regExe,
      [...args],
      {
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const rawCode = error && typeof (error as { code?: unknown }).code === 'number'
          ? (error as { code: number }).code
          : error
            ? 1
            : 0
        resolve({
          exitCode: rawCode,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        })
      },
    )
  })
}

export function formatWindowsMarkdownOpenCommand(execPath: string): string {
  return `"${execPath}" -- "%1"`
}

/**
 * Registers HongBaoShu into per-user Windows `.md` "Open with -> Suggested apps" (`OpenWithProgids`)
 * for packaged builds without touching the user's existing default `.md` handler (`UserChoice`).
 */
export async function ensureWindowsMarkdownOpenWithAssociation(
  options: WindowsMarkdownAssociationOptions,
): Promise<boolean> {
  const platform = options.platform ?? process.platform
  if (!options.isPackaged || platform !== 'win32') {
    return false
  }
  const execPath = options.execPath.trim()
  if (!execPath || !path.win32.isAbsolute(execPath)) {
    return false
  }

  const runReg = options.runReg ?? defaultRunReg
  const commandValue = formatWindowsMarkdownOpenCommand(execPath)
  const progIdRoot = `HKCU\\Software\\Classes\\${HBS_WINDOWS_MARKDOWN_PROG_ID}`

  const [existingCommand, existingMdProgId] = await Promise.all([
    runReg(['query', `${progIdRoot}\\shell\\open\\command`, '/ve']),
    runReg(['query', 'HKCU\\Software\\Classes\\.md\\OpenWithProgids', '/v', HBS_WINDOWS_MARKDOWN_PROG_ID]),
  ])
  if (
    existingCommand.exitCode === 0
    && existingMdProgId.exitCode === 0
    && existingCommand.stdout.includes(commandValue)
  ) {
    return true
  }

  const exeName = path.win32.basename(execPath)
  const appClassesRoot = `HKCU\\Software\\Classes\\Applications\\${exeName}`
  const defaultIconValue = `"${execPath}",0`
  const iconValue = `"${execPath}"`
  const description = options.markdownTypeDescription?.trim() || 'Markdown 文档'
  const openWithLabel = options.openWithLabel?.trim() || `用${options.appDisplayName}打开`

  const operations: readonly (readonly string[])[] = [
    ['add', progIdRoot, '/ve', '/t', 'REG_SZ', '/d', description, '/f'],
    ['add', progIdRoot, '/v', 'FriendlyTypeName', '/t', 'REG_SZ', '/d', description, '/f'],
    ['add', progIdRoot, '/v', 'AppUserModelID', '/t', 'REG_SZ', '/d', options.appUserModelId, '/f'],
    ['add', `${progIdRoot}\\DefaultIcon`, '/ve', '/t', 'REG_SZ', '/d', defaultIconValue, '/f'],
    ['add', `${progIdRoot}\\shell`, '/ve', '/t', 'REG_SZ', '/d', 'open', '/f'],
    ['add', `${progIdRoot}\\shell\\open`, '/ve', '/t', 'REG_SZ', '/d', openWithLabel, '/f'],
    ['add', `${progIdRoot}\\shell\\open`, '/v', 'Icon', '/t', 'REG_SZ', '/d', iconValue, '/f'],
    ['add', `${progIdRoot}\\shell\\open\\command`, '/ve', '/t', 'REG_SZ', '/d', commandValue, '/f'],
    ['add', appClassesRoot, '/v', 'FriendlyAppName', '/t', 'REG_SZ', '/d', options.appDisplayName, '/f'],
    ['add', appClassesRoot, '/v', 'AppUserModelID', '/t', 'REG_SZ', '/d', options.appUserModelId, '/f'],
    ['add', `${appClassesRoot}\\DefaultIcon`, '/ve', '/t', 'REG_SZ', '/d', defaultIconValue, '/f'],
    ['add', `${appClassesRoot}\\shell\\open\\command`, '/ve', '/t', 'REG_SZ', '/d', commandValue, '/f'],
    ...HBS_MARKDOWN_FILE_EXTENSIONS.flatMap((ext): readonly (readonly string[])[] => [
      ['add', `${appClassesRoot}\\SupportedTypes`, '/v', ext, '/t', 'REG_SZ', '/d', '', '/f'],
      ['add', `HKCU\\Software\\Classes\\${ext}\\OpenWithProgids`, '/v', HBS_WINDOWS_MARKDOWN_PROG_ID, '/t', 'REG_SZ', '/d', '', '/f'],
    ]),
  ]

  let allSucceeded = true
  for (const args of operations) {
    const result = await runReg(args)
    if (result.exitCode !== 0) {
      allSucceeded = false
    }
  }
  return allSucceeded
}
