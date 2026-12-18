// SPDX-License-Identifier: MPL-2.0
import { analyzeHbsBashAst } from './bash-ast-parser'

type DangerousCommandMatch = 'forced-rm' | 'other'

const MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH = 8
const SHELL_NAMES = new Set(['bash', 'sh', 'zsh'])
const BROWSER_NAMES = new Set([
  'chrome',
  'chrome.exe',
  'msedge',
  'msedge.exe',
  'firefox',
  'firefox.exe',
  'iexplore',
  'iexplore.exe',
])

function executableBasename(value: string): string {
  return value.replace(/^.*[\\/]/u, '').toLowerCase()
}

function executableLookupKey(value: string): string {
  return executableBasename(value).replace(/\.(?:exe|cmd|bat|com)$/iu, '')
}

function isPowerShellExecutable(value: string): boolean {
  return ['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']
    .includes(executableBasename(value))
}

function isCmdExecutable(value: string): boolean {
  const base = executableBasename(value)
  return base === 'cmd' || base === 'cmd.exe'
}

function forceRm(args: readonly string[]): boolean {
  for (const argument of args) {
    if (argument === '--') return false
    if (argument === '--force') return true
    if (/^-[^-]*f/u.test(argument)) return true
  }
  return false
}

function looksLikeUrl(value: string): boolean {
  const lower = value.toLowerCase()
  const httpsIndex = lower.indexOf('https://')
  const httpIndex = lower.indexOf('http://')
  const start = httpsIndex >= 0 ? httpsIndex : httpIndex
  if (start < 0) return false
  const urlish = value.slice(start)
  const candidate = urlish.match(/^[ "'(\s]*([^\s"');]+)[\s;)]*$/u)?.[1] ?? urlish
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function argsHaveUrl(args: readonly string[]): boolean {
  return args.some(looksLikeUrl)
}

function splitLooseWords(source: string): string[] | undefined {
  const words: string[] = []
  let word = ''
  let quote: "'" | '"' | null = null
  const push = () => {
    if (!word) return
    words.push(word)
    word = ''
  }
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!
    if (quote) {
      if (character === quote) {
        if (quote === "'" && source[index + 1] === "'") {
          word += "'"
          index += 1
        } else {
          quote = null
        }
      } else if (character === '\\' && quote === '"' && source[index + 1]) {
        word += source[index + 1]
        index += 1
      } else {
        word += character
      }
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      continue
    }
    if (/\s/u.test(character)) {
      push()
      continue
    }
    word += character
  }
  if (quote) return undefined
  push()
  return words
}

function splitEmbeddedCmdOperators(token: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let index = 0; index < token.length; index += 1) {
    const character = token[index]!
    if (character !== '&' && character !== '|') continue
    if (index > start) parts.push(token.slice(start, index))
    const doubled = token[index + 1] === character
    parts.push(doubled ? `${character}${character}` : character)
    if (doubled) index += 1
    start = index + 1
  }
  if (start < token.length) parts.push(token.slice(start))
  return parts.filter((part) => part.trim())
}

function hasForceDeleteCmdlet(words: readonly string[]): boolean {
  const deleteCmdlets = new Set(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir'])
  const segments: string[][] = [[]]
  for (const word of words) {
    let atom = ''
    for (const character of word) {
      if (';|&\n\r\t'.includes(character)) {
        if (atom.trim()) segments.at(-1)!.push(atom.trim())
        atom = ''
        if (segments.at(-1)!.length > 0) segments.push([])
      } else {
        atom += character
      }
    }
    if (atom.trim()) segments.at(-1)!.push(atom.trim())
  }
  return segments.some((segment) => {
    const atoms = segment.flatMap((word) => word
      .split(/[{}()[\],;]/u)
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean))
    return atoms.some((atom) => deleteCmdlets.has(atom))
      && atoms.some((atom) => atom === '-force' || atom.startsWith('-force:'))
  })
}

export function dangerousPowerShellWordsMatch(
  words: readonly string[],
): DangerousCommandMatch | undefined {
  const normalized = words.map((word) => word
    .replace(/^["']+|["']+$/gu, '')
    .toLowerCase())
  const hasUrl = argsHaveUrl(words)
  if (hasUrl && normalized.some((word) => (
    ['start-process', 'start', 'saps', 'invoke-item', 'ii'].includes(word)
    || word.includes('start-process')
    || word.includes('invoke-item')
  ))) return 'other'
  if (hasUrl && normalized.some((word) => (
    word.includes('shellexecute') || word.includes('shell.application')
  ))) return 'other'
  const first = normalized[0]
  if (
    first === 'rundll32'
    && normalized.some((word) => word.includes('url.dll,fileprotocolhandler'))
    && hasUrl
  ) return 'other'
  if (first === 'mshta' && hasUrl) return 'other'
  if (first && BROWSER_NAMES.has(first) && hasUrl) return 'other'
  if ((first === 'explorer' || first === 'explorer.exe') && hasUrl) return 'other'
  return hasForceDeleteCmdlet(normalized) ? 'other' : undefined
}

function dangerousPowerShellInvocation(command: readonly string[]): boolean {
  const [executable, ...args] = command
  if (!executable || !isPowerShellExecutable(executable)) return false
  let scriptWords: string[] | undefined
  for (let index = 0; index < args.length; index += 1) {
    const lower = args[index]!.toLowerCase()
    if (lower === '-command' || lower === '/command' || lower === '-c') {
      if (index + 2 !== args.length) return false
      scriptWords = splitLooseWords(args[index + 1]!)
      break
    }
    if (lower.startsWith('-command:') || lower.startsWith('/command:')) {
      if (index + 1 !== args.length) return false
      scriptWords = splitLooseWords(args[index]!.slice(args[index]!.indexOf(':') + 1))
      break
    }
    if (!lower.startsWith('-')) {
      scriptWords = args.slice(index)
      break
    }
  }
  return Boolean(scriptWords && dangerousPowerShellWordsMatch(scriptWords))
}

function dangerousCmdInvocation(command: readonly string[]): boolean {
  const [executable, ...args] = command
  if (!executable || !isCmdExecutable(executable)) return false
  let commandIndex = -1
  for (let index = 0; index < args.length; index += 1) {
    const lower = args[index]!.toLowerCase()
    if (lower === '/c' || lower === '/r' || lower === '-c') {
      commandIndex = index + 1
      break
    }
    if (!lower.startsWith('/')) return false
  }
  if (commandIndex < 0 || commandIndex >= args.length) return false
  const remaining = args.slice(commandIndex)
  const initial = remaining.length === 1
    ? splitLooseWords(remaining[0]!) ?? [remaining[0]!]
    : remaining
  const tokens = initial.flatMap(splitEmbeddedCmdOperators)
  const separators = new Set(['&', '&&', '|', '||'])
  let segment: string[] = []
  const dangerousSegment = (candidate: readonly string[]) => {
    const commandName = candidate[0]?.toLowerCase()
    if (!commandName) return false
    if (commandName === 'start' && argsHaveUrl(candidate)) return true
    if ((commandName === 'del' || commandName === 'erase')
      && candidate.some((arg) => arg.toLowerCase() === '/f')) return true
    return (commandName === 'rd' || commandName === 'rmdir')
      && candidate.some((arg) => arg.toLowerCase() === '/s')
      && candidate.some((arg) => arg.toLowerCase() === '/q')
  }
  for (const token of tokens) {
    if (!separators.has(token)) {
      segment.push(token)
      continue
    }
    if (dangerousSegment(segment)) return true
    segment = []
  }
  return dangerousSegment(segment)
}

function directGuiLaunchIsDangerous(command: readonly string[]): boolean {
  const [executable, ...args] = command
  if (!executable) return false
  const base = executableBasename(executable)
  if ((base === 'explorer' || base === 'explorer.exe') && argsHaveUrl(args)) return true
  if ((base === 'mshta' || base === 'mshta.exe') && argsHaveUrl(args)) return true
  if (
    (base === 'rundll32' || base === 'rundll32.exe')
    && args.some((argument) => argument.toLowerCase().includes('url.dll,fileprotocolhandler'))
    && argsHaveUrl(args)
  ) return true
  return BROWSER_NAMES.has(base) && argsHaveUrl(args)
}

async function shellLiteralCommands(
  command: readonly string[],
): Promise<readonly (readonly string[])[] | undefined> {
  if (command.length !== 3) return undefined
  const [shell, flag, source] = command
  if (!shell || !flag || source === undefined) return undefined
  if (!SHELL_NAMES.has(executableLookupKey(shell)) || (flag !== '-c' && flag !== '-lc')) return undefined
  return (await analyzeHbsBashAst(source))?.literalCommands
}

async function dangerousCommandMatchWithDepth(
  command: readonly string[],
  wrapperDepth: number,
): Promise<DangerousCommandMatch | undefined> {
  if (wrapperDepth > MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH) return undefined
  const executable = command[0] ? executableLookupKey(command[0]) : undefined
  if (executable === 'rm' && forceRm(command.slice(1))) return 'forced-rm'
  if (executable === 'sudo') {
    return await dangerousCommandMatchWithDepth(command.slice(1), wrapperDepth + 1)
  }
  if (executable === 'env') {
    let commandIndex = 1
    while (commandIndex < command.length) {
      const argument = command[commandIndex]!
      if (argument === '--') {
        commandIndex += 1
        break
      }
      if (argument === '-i' || argument === '--ignore-environment'
        || /^[^-=][^=]*=/u.test(argument)) {
        commandIndex += 1
        continue
      }
      break
    }
    return await dangerousCommandMatchWithDepth(command.slice(commandIndex), wrapperDepth + 1)
  }
  if (executable === 'trap') {
    let actionIndex = command[1] === '--' ? 2 : 1
    const action = command[actionIndex]
    if (action && !action.startsWith('-')) {
      return await dangerousCommandMatchWithDepth(['sh', '-c', action], wrapperDepth + 1)
    }
  }
  const literalCommands = await shellLiteralCommands(command)
  if (literalCommands) {
    for (const literal of literalCommands) {
      const match = await dangerousCommandMatchWithDepth(literal, wrapperDepth + 1)
      if (match) return match
    }
  }
  if (
    dangerousPowerShellInvocation(command)
    || dangerousCmdInvocation(command)
    || directGuiLaunchIsDangerous(command)
  ) return 'other'
  return undefined
}

export async function dangerousCommandMatch(
  command: readonly string[],
): Promise<DangerousCommandMatch | undefined> {
  return await dangerousCommandMatchWithDepth(command, 0)
}
