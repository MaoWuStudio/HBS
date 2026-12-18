// SPDX-License-Identifier: MPL-2.0
export type RuntimeCommandTerminalTextState =
  | 'text'
  | 'escape'
  | 'escape-intermediate'
  | 'csi'
  | 'osc'
  | 'osc-escape'
  | 'control-string'
  | 'control-string-escape'

/**
 * Removes terminal control sequences without retaining their payloads. The
 * state is intentionally streaming because process chunks may split ESC/CSI,
 * OSC hyperlinks, or their terminators at any byte boundary.
 */
export class RuntimeCommandTerminalTextSanitizer {
  private state: RuntimeCommandTerminalTextState

  constructor(initialState: RuntimeCommandTerminalTextState = 'text') {
    this.state = initialState
  }

  append(value: string): string {
    let output = ''
    for (let index = 0; index < value.length; index += 1) {
      const character = value[index]!
      const codeUnit = value.charCodeAt(index)
      switch (this.state) {
        case 'text':
          output += this.consumeTextCharacter(character, codeUnit)
          break
        case 'escape':
          if (character === '[') this.state = 'csi'
          else if (character === ']') this.state = 'osc'
          else if (character === 'P' || character === 'X' || character === '^' || character === '_') {
            this.state = 'control-string'
          } else if (codeUnit >= 0x20 && codeUnit <= 0x2f) {
            this.state = 'escape-intermediate'
          } else if (codeUnit >= 0x30 && codeUnit <= 0x7e) {
            this.state = 'text'
          } else if (codeUnit !== 0x1b) {
            this.state = 'text'
            output += this.consumeTextCharacter(character, codeUnit)
          }
          break
        case 'escape-intermediate':
          if (codeUnit >= 0x20 && codeUnit <= 0x2f) break
          if (codeUnit >= 0x30 && codeUnit <= 0x7e) {
            this.state = 'text'
            break
          }
          this.state = codeUnit === 0x1b ? 'escape' : 'text'
          if (codeUnit !== 0x1b) output += this.consumeTextCharacter(character, codeUnit)
          break
        case 'csi':
          if (codeUnit >= 0x20 && codeUnit <= 0x7e) {
            if (codeUnit >= 0x40) this.state = 'text'
            break
          }
          this.state = codeUnit === 0x1b ? 'escape' : 'text'
          if (codeUnit !== 0x1b) output += this.consumeTextCharacter(character, codeUnit)
          break
        case 'osc':
          if (codeUnit === 0x07 || codeUnit === 0x9c) this.state = 'text'
          else if (codeUnit === 0x1b) this.state = 'osc-escape'
          break
        case 'osc-escape':
          if (character === '\\' || codeUnit === 0x9c) this.state = 'text'
          else if (codeUnit !== 0x1b) this.state = 'osc'
          break
        case 'control-string':
          if (codeUnit === 0x9c) this.state = 'text'
          else if (codeUnit === 0x1b) this.state = 'control-string-escape'
          break
        case 'control-string-escape':
          if (character === '\\' || codeUnit === 0x9c) this.state = 'text'
          else if (codeUnit !== 0x1b) this.state = 'control-string'
          break
      }
    }
    return output
  }

  snapshotState(): RuntimeCommandTerminalTextState {
    return this.state
  }

  private consumeTextCharacter(character: string, codeUnit: number): string {
    if (codeUnit === 0x1b) {
      this.state = 'escape'
      return ''
    }
    if (codeUnit === 0x9b) {
      this.state = 'csi'
      return ''
    }
    if (codeUnit === 0x9d) {
      this.state = 'osc'
      return ''
    }
    if (codeUnit === 0x90 || codeUnit === 0x98 || codeUnit === 0x9e || codeUnit === 0x9f) {
      this.state = 'control-string'
      return ''
    }
    if (
      (codeUnit < 0x20 && codeUnit !== 0x09 && codeUnit !== 0x0a && codeUnit !== 0x0d)
      || (codeUnit >= 0x7f && codeUnit <= 0x9f)
    ) return ''
    return character
  }
}

export function sanitizeRuntimeCommandTerminalText(value: string): string {
  return new RuntimeCommandTerminalTextSanitizer().append(value)
}

export function sanitizeRuntimeCommandTerminalTextChunk(
  value: string,
  initialState: RuntimeCommandTerminalTextState = 'text',
): Readonly<{
  text: string
  state: RuntimeCommandTerminalTextState
}> {
  const sanitizer = new RuntimeCommandTerminalTextSanitizer(initialState)
  const text = sanitizer.append(value)
  return Object.freeze({ text, state: sanitizer.snapshotState() })
}
