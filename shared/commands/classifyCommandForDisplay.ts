// SPDX-License-Identifier: MPL-2.0
import { SHELL_COMMAND_HOST_SHELL } from './shellCommandContract'

export interface CommandDisplayClassification { readonly kind: 'command' | 'read' | 'search' | 'list'; readonly target?: string }
type Language = 'powershell' | 'bash' | 'cmd'
const generic: CommandDisplayClassification = { kind: 'command' }
function language(shell: string): Language | null {
  const name = shell.replaceAll('\\', '/').split('/').at(-1)?.toLowerCase().replace(/\.exe$/u, '')
  return name === 'powershell' || name === 'pwsh' ? 'powershell' : ['bash', 'sh', 'zsh'].includes(name ?? '') ? 'bash' : name === 'cmd' ? 'cmd' : null
}
/** Display only. Unknown syntax/stages keep the full execution label; this never authorizes a command. */
function commands(script: string, shell: Language): string[][] | null {
  if (/[|&]$/u.test(script)) return null
  const parts: string[][] = [], tokens: string[] = []
  let token = '', quote = '', started = false
  const word = () => { if (started) tokens.push(token); token = ''; started = false }
  const segment = () => { word(); if (!tokens.length) return false; parts.push(tokens.splice(0)); return true }
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index], next = script[index + 1]
    if (quote) {
      if (char === quote) {
        if (shell === 'powershell' && next === quote) { token += char; index += 1; continue }
        quote = ''; continue
      }
      if (quote === '"' && (char === '$' || char === '`' || shell === 'bash' && char === '\\') || shell === 'cmd' && (char === '%' || char === '!')) return null
      token += char; continue
    }
    if (char === '"' || char === "'") {
      if (shell === 'cmd' && char === "'") { token += char; started = true; continue }
      if (shell === 'powershell' && !tokens.length && !started) return null
      quote = char; started = true; continue
    }
    if ('<>`$(){}#'.includes(char) || shell === 'cmd' && '%!^'.includes(char) || shell === 'bash' && char === '\\') return null
    if (char === '&' && next !== '&') return null
    if (char === '|' || char === ';' || char === '\n' || char === '&') {
      if (!segment()) return null
      if ((char === '|' || char === '&') && next === char) index += 1
      continue
    }
    if (/\s/u.test(char)) { word(); continue }
    started = true; token += char
  }
  if (quote) return null
  word(); if (tokens.length) parts.push(tokens)
  return parts.length ? parts : null
}
function positional(args: readonly string[], valueFlags: readonly string[] = []): string[] {
  const result: string[] = []
  let literal = false
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]
    if (value === '--') { literal = true; continue }
    if (!literal && valueFlags.includes(value.toLowerCase())) { index += 1; continue }
    if (literal || !value.startsWith('-')) result.push(value)
  }
  return result
}
function classify(tokens: readonly string[], shell: Language): CommandDisplayClassification {
  const name = tokens[0].replaceAll('\\', '/').split('/').at(-1)!.toLowerCase().replace(/\.exe$/u, ''), args = tokens.slice(1)
  if (['rg', 'grep', 'egrep', 'fgrep', 'findstr'].includes(name) || name === 'select-string' && shell === 'powershell' || name === 'find' && shell === 'cmd') {
    if (args.some((arg) => /^(?:--pre|--hostname-bin)(?:=|$)/u.test(arg))) return generic
    const namedPattern = name === 'select-string' ? args.findIndex((arg) => arg.toLowerCase() === '-pattern') : -1
    const target = namedPattern >= 0 ? args[namedPattern + 1] : positional(args, ['-g', '--glob', '-t', '--type', '--type-not', '-a', '-b', '-c', '--context', '--max-count', '--encoding', '--color', '--colors'])[0]
    return { kind: name === 'rg' && args.includes('--files') ? 'list' : 'search', ...(target ? { target } : {}) }
  }
  if (name === 'git') {
    let index = 0
    while (args[index] === '-C' || args[index] === '--no-pager') index += args[index] === '-C' ? 2 : 1
    const action = args[index]
    if (!['log', 'status', 'diff', 'show', 'grep'].includes(action) || args.some((arg) => /^(?:--output|--ext-diff|--textconv)(?:=|$)/u.test(arg))) return generic
    return { kind: action === 'grep' ? 'search' : 'read', target: action === 'grep' ? positional(args.slice(index + 1))[0] ?? 'git grep' : `git ${action}` }
  }
  if (name === 'sed') {
    if (args[0] !== '-n' || !/^(?:\d+|\$)(?:,(?:\d+|\$))?p$/u.test(args[1] ?? '') || args.slice(2).some((arg) => arg.startsWith('-'))) return generic
    return { kind: 'read', target: args[2] }
  }
  if (name === 'find' && shell === 'bash') {
    if (args.some((arg) => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/u.test(arg))) return generic
    return { kind: 'list', target: args[0]?.startsWith('-') ? '.' : args[0] ?? '.' }
  }
  if (['ls', 'dir', 'tree'].includes(name) || name === 'get-childitem' && shell === 'powershell') {
    if (args.some((arg) => arg === '-o' || arg.startsWith('--output'))) return generic
    return { kind: 'list', target: positional(args, ['-depth', '-filter', '-include', '-exclude'])[0] ?? '.' }
  }
  if (['cat', 'head', 'tail'].includes(name) || name === 'type' && shell !== 'bash' || name === 'get-content' && shell === 'powershell') {
    return { kind: 'read', target: positional(args, ['-n', '-c', '-totalcount', '-tail', '-encoding'])[0] }
  }
  if (shell === 'powershell' && ['select-object', 'sort-object', 'format-table', 'format-list'].includes(name)) return { kind: 'read' }
  return generic
}
export function classifyCommandForDisplay(command: unknown, shell = SHELL_COMMAND_HOST_SHELL as string): CommandDisplayClassification {
  if (typeof command !== 'string' || !command.trim()) return generic
  const dialect = language(shell)
  if (!dialect) return generic
  const parsed = commands(command.trim(), dialect)
  if (!parsed) return generic
  const results = parsed.map((tokens) => classify(tokens, dialect))
  if (results.some((result) => result.kind === 'command')) return generic
  return results.find((result) => result.kind === 'search') ?? results.find((result) => result.kind === 'list') ?? results[0]
}
