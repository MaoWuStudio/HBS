// SPDX-License-Identifier: MPL-2.0
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { terminalPlatform } from '../host/platform-composition'
import type { TerminalShell } from './terminal-command-shell'
import { powershellHistoryIntegration } from './terminal-shell-history'

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`
const { startupPath: shellPath } = terminalPlatform

/** Startup integration runs in the real interactive interpreter. User source is
 * evaluated in that same shell only after its first private prompt marker. */
export async function preparePersistentTerminalCommand(input: {
  shell: TerminalShell; command?: string; directory: string; nonce: string; environment: NodeJS.ProcessEnv
}): Promise<{ argv: readonly string[]; env: NodeJS.ProcessEnv; initialInput?: string }> {
  const rawName = path.basename(input.shell.executablePath).toLowerCase().replace(/\.exe$/u, '')
  const name = rawName === 'pwsh-preview' ? 'pwsh' : rawName
  const { nonce, directory, shell, environment } = input
  const prompt = `\x1b]633;HBS;${nonce};P;`
  const interpreterEnvironment = terminalPlatform.interpreterEnvironment(name, shell.executablePath, environment)
  if (name === 'cmd') {
    // /K returns to the same cmd interpreter after its foreground command.
    // PROMPT has no trustworthy dynamic ERRORLEVEL expansion: keep it unknown.
    const command = (input.command ?? '').replace(/\r?\n$/u, '')
    let initialInput = `${command}\r`
    if (/[\r\n]/u.test(command)) {
      await mkdir(directory, { recursive: true })
      const batch = path.join(directory, 'command.cmd')
      await writeFile(batch, input.command!, 'utf8')
      initialInput = `chcp 65001>nul & call "${batch}"\r`
    }
    return { argv: [...shell.argv, '/d', '/k'], env: { PROMPT: `${environment.PROMPT ?? '$P$G'}$E]633;HBS;${nonce};D;$P$E\\$E]633;HBS;${nonce};P;;completed$E\\` }, ...(input.command === undefined ? {} : { initialInput }) }
  }
  if (name === 'powershell' || name === 'pwsh') {
    if (input.command === undefined) return { argv: [...shell.argv, '-NoExit', '-Command', powershellHistoryIntegration(nonce)], env: {} }
    const command = input.command.replace(/\r?\n$/u, '')
    if (!/[\r\n]/u.test(command)) {
      // Submit ordinary lines as actual terminal input so echo and ↑ history
      // contain the user's source. Incomplete syntax keeps native continuation.
      return { argv: [...shell.argv, '-NoExit', '-Command', powershellHistoryIntegration(nonce)], env: {}, initialInput: `${command}\r` }
    }
  }
  await mkdir(directory, { recursive: true })
  const source = path.join(directory, `command.${name === 'powershell' || name === 'pwsh' ? 'ps1' : name === 'fish' ? 'fish' : 'sh'}`)
  if (input.command !== undefined) await writeFile(source, input.command, 'utf8')
  if (name === 'powershell' || name === 'pwsh') {
    return { argv: [...shell.argv, '-NoExit', '-Command', powershellHistoryIntegration(nonce)], env: {},
      initialInput: `. ([ScriptBlock]::Create([IO.File]::ReadAllText(${psQuote(source)})))\r` }
  }
  const sourcePath = shellPath(source)
  const marker = `\\033]633;HBS;${nonce};P;%s;completed\\007`
  const directoryMarker = `\\033]633;HBS;${nonce};D;%s\\007`
  const functionName = `__hbs_prompt_${nonce}`
  if (name === 'fish') {
    const fishQuote = (value: string) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
    // Fish can clear pending input without calling fish_prompt again. Report
    // the idle prompt directly and have the line editor redraw after cancellation.
    const startup = [
      `functions -c fish_prompt ${functionName}_original`,
      `function fish_prompt; set -l hbs_status $status; ${functionName}_original; printf '${directoryMarker}' $PWD; printf '${marker}' $hbs_status; end`,
      `function ${functionName}_cancel --on-event fish_cancel; set -l hbs_status $status; printf '${directoryMarker}' $PWD; printf '${marker}' $hbs_status; commandline -f repaint; end`,
    ].join('; ')
    return { argv: [...shell.argv, '-i', '-C', startup], env: interpreterEnvironment, ...(input.command === undefined ? {} : { initialInput: `source ${fishQuote(sourcePath)}\r` }) }
  }
  const startup = path.join(directory, name === 'zsh' ? '.zshrc' : 'init.sh')
  const startupPath = shellPath(startup)
  if (name === 'bash') {
    await writeFile(startup, `[ ! -r "$HOME/.bashrc" ] || . "$HOME/.bashrc"
${functionName}_save() { __hbs_status_${nonce}=$?; return "$__hbs_status_${nonce}"; }
${functionName}() { printf '${directoryMarker}' "$(pwd -W 2>/dev/null || pwd)"; printf '${marker}' "$__hbs_status_${nonce}"; return "$__hbs_status_${nonce}"; }
if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == 'declare -a'* ]]; then
  PROMPT_COMMAND=(${functionName}_save "\${PROMPT_COMMAND[@]}" ${functionName})
else
  PROMPT_COMMAND="${functionName}_save; \${PROMPT_COMMAND:-:}; ${functionName}"
fi
`, 'utf8')
    return { argv: [...shell.argv, '--rcfile', startupPath, '-i'], env: interpreterEnvironment, ...(input.command === undefined ? {} : { initialInput: `. ${quote(sourcePath)}\r` }) }
  }
  if (name === 'sh') {
    const previousEnv = environment.ENV
    await writeFile(startup, `${previousEnv ? `[ ! -r ${quote(previousEnv)} ] || . ${quote(previousEnv)}\n` : ''}PS1="\${PS1:-$ }"'$(hbs_status=$?; printf "${directoryMarker}" "$PWD"; printf "${marker}" "$hbs_status")'\n`, 'utf8')
    return { argv: [...shell.argv, '-i'], env: { ...interpreterEnvironment, ENV: startupPath }, ...(input.command === undefined ? {} : { initialInput: `. ${quote(sourcePath)}\r` }) }
  }
  if (name === 'zsh') {
    // Preserve the user's startup files while installing a final prompt hook.
    const original = environment.ZDOTDIR
    await writeFile(path.join(directory, '.zshenv'), `ZDOTDIR=${original ? quote(original) : '"$HOME"'}
[[ ! -r "$ZDOTDIR/.zshenv" ]] || source "$ZDOTDIR/.zshenv"
__hbs_zdot_${nonce}=$ZDOTDIR
ZDOTDIR=${quote(shellPath(directory))}
`, 'utf8')
    await writeFile(startup, `ZDOTDIR=$__hbs_zdot_${nonce}
[[ ! -r "$ZDOTDIR/.zshrc" ]] || source "$ZDOTDIR/.zshrc"
${functionName}() { printf '${directoryMarker}' "$PWD"; printf '${prompt.replaceAll('\x1b', '\\033')};completed\\007'; }
precmd_functions+=( ${functionName} )
`, 'utf8')
    return { argv: [...shell.argv, '-i'], env: { ...interpreterEnvironment, ZDOTDIR: shellPath(directory) }, ...(input.command === undefined ? {} : { initialInput: `. ${quote(sourcePath)}\r` }) }
  }
  throw new Error(`terminal_shell_command_unsupported: ${name}`)
}
