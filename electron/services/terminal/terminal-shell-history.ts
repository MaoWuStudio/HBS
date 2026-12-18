// SPDX-License-Identifier: MPL-2.0
import type { TerminalWorkbenchSession } from '@shared/terminal/terminalWorkbench'

/** PowerShell history at a real prompt supplies command boundaries, never output silence. */
export function powershellHistoryIntegration(nonce: string): string {
  const saved = `__hbsPrompt_${nonce}`
  // The terminal protocol and ConPTY use UTF-8 even on hosts with a legacy OEM code page.
  const encoding = process.platform === 'win32' ? '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' : ''
  return `${encoding}$global:${saved} = $function:prompt; function global:prompt { $ok = $?; $native = $global:LASTEXITCODE; $h = Get-History -Count 1; $i = 0; $c = ''; $result = 'completed'; $code = ''; if ($h) { $i = $h.Id; $c = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($h.CommandLine)); if ($h.ExecutionStatus -eq 'Stopped') { $result = 'stopped' } elseif ($h.ExecutionStatus -eq 'Failed') { $result = 'failed' } }; if ($ok) { $code = '0' } elseif ($null -ne $native -and $native -ne 0) { $code = [string]$native }; $location = Get-Location; $directory = ''; if ($location.Provider.Name -eq 'FileSystem') { $directory = $location.ProviderPath }; $promptText = & $global:${saved}; [Console]::Write(([string][char]27 + ']633;HBS;${nonce};' + $i + ';' + $c + [char]7)); [Console]::Write(([string][char]27 + ']633;HBS;${nonce};D;' + $directory + [char]7)); [Console]::Write(([string][char]27 + ']633;HBS;${nonce};P;' + $code + ';' + $result + [char]7)); $promptText }`
}

export interface TerminalShellPrompt { startOffset: number; endOffset: number; exitCode: number | null; outcome: 'completed' | 'stopped' | 'failed'; historyId?: string }

export class TerminalShellHistory {
  private pending = Buffer.alloc(0)
  private pendingOffset = 0
  private previousEnd?: number
  private historyId = '0'
  private readonly prefix: Buffer
  constructor(nonce: string, private readonly onPrompt?: (prompt: TerminalShellPrompt) => void, private readonly onDirectory?: (cwd: string | null) => void, private readonly onDirectoryReceipt?: (id: string) => void) { this.prefix = Buffer.from(`\x1b]633;HBS;${nonce};`) }
  push(chunk: Buffer, offset: number): TerminalWorkbenchSession['lastCommand'] | undefined {
    if (!this.pending.length) this.pendingOffset = offset
    this.pending = Buffer.concat([this.pending, chunk])
    let result: TerminalWorkbenchSession['lastCommand']
    while (true) {
      const start = this.pending.indexOf(this.prefix)
      if (start < 0) {
        const retained = Math.min(this.pending.length, this.prefix.length - 1)
        this.pendingOffset += this.pending.length - retained
        this.pending = this.pending.subarray(this.pending.length - retained)
        return result
      }
      const bell = this.pending.indexOf(7, start + this.prefix.length)
      const st = this.pending.indexOf('\x1b\\', start + this.prefix.length)
      const end = bell < 0 ? st : st < 0 ? bell : Math.min(bell, st)
      const terminatorLength = end === st ? 2 : 1
      if (end < 0) { this.pendingOffset += start; this.pending = this.pending.subarray(start); return result }
      const payload = this.pending.subarray(start + this.prefix.length, end).toString('utf8')
      if (payload.startsWith('D;')) this.onDirectory?.(payload.slice(2) || null)
      if (payload.startsWith('A;')) this.onDirectoryReceipt?.(payload.slice(2))
      const prompt = /^P;(-?\d*);(completed|stopped|failed)$/u.exec(payload)
      if (prompt && (prompt[1] === '' || Number.isSafeInteger(Number(prompt[1])))) this.onPrompt?.({ startOffset: this.pendingOffset + start, endOffset: this.pendingOffset + end + terminatorLength, exitCode: prompt[1] === '' ? null : Number(prompt[1]), outcome: prompt[2] as TerminalShellPrompt['outcome'], ...(this.previousEnd !== undefined ? { historyId: this.historyId } : {}) })
      const separator = payload.indexOf(';')
      const id = payload.slice(0, separator), encoded = payload.slice(separator + 1)
      if (separator > 0 && /^\d+$/u.test(id) && /^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) {
        if (this.previousEnd !== undefined && id !== '0' && id !== this.historyId) result = { command: Buffer.from(encoded, 'base64').toString('utf8'), startOffset: this.previousEnd, endOffset: this.pendingOffset + start }
        this.historyId = id
        this.previousEnd = this.pendingOffset + end + 1
      }
      this.pendingOffset += end + terminatorLength
      this.pending = this.pending.subarray(end + terminatorLength)
    }
  }
}
