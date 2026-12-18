// SPDX-License-Identifier: MPL-2.0
/** Streaming VT-to-transcript projection. The original VT log remains authoritative.
 * Cursor/colour controls are omitted; carriage-return updates retain their text
 * as separate transcript lines, rather than destroying earlier progress output.
 */
export class TerminalTextDecoder {
  private readonly utf8 = new TextDecoder()
  private state: 'text' | 'escape' | 'csi' | 'string' | 'string-escape' | 'charset' = 'text'
  private carriageReturn = false
  push(bytes: Uint8Array, final = false): string {
    const source = this.utf8.decode(bytes, { stream: !final })
    let result = ''
    for (const character of source) {
      if (this.state === 'string-escape') { this.state = character === '\\' ? 'text' : 'string'; continue }
      if (this.state === 'string') { if (character === '\x07' || character === '\x9c') this.state = 'text'; else if (character === '\x1b') this.state = 'string-escape'; continue }
      if (this.state === 'csi') { if (character >= '@' && character <= '~') this.state = 'text'; continue }
      if (this.state === 'charset') { this.state = 'text'; continue }
      if (this.state === 'escape') {
        this.state = character === '[' ? 'csi' : [']', 'P', '_', '^', 'X'].includes(character) ? 'string' : ['(', ')', '*', '+'].includes(character) ? 'charset' : 'text'
        continue
      }
      if (character === '\x1b') { this.state = 'escape'; continue }
      if (character === '\x9b') { this.state = 'csi'; continue }
      if (character === '\x9d') { this.state = 'string'; continue }
      if (character === '\r') { result += '\n'; this.carriageReturn = true; continue }
      if (character === '\n' && this.carriageReturn) { this.carriageReturn = false; continue }
      this.carriageReturn = false
      if (character === '\n' || character === '\t' || character >= ' ' && character !== '\x7f') result += character
    }
    return result
  }
}
