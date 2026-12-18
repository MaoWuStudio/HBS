// SPDX-License-Identifier: MPL-2.0
import type { TerminalProgramStatus } from '@shared/terminal/terminalWorkbench'

// OSC 7501 revision 0.4 protocol limits, not HBS command or output limits.
const MAX_SEQUENCE = 4096
const MAX_RECORDS = 256
const token = /^[A-Za-z0-9_.+-]{1,32}$/u
const decoder = new TextDecoder('utf-8', { fatal: true })

function text(value: string, encodedLimit: number, decodedLimit: number): string {
  if (value.length > encodedLimit || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/u.test(value)) throw new Error('invalid text')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > decodedLimit) throw new Error('oversized text')
  const decoded = decoder.decode(bytes)
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(decoded)) throw new Error('control in text')
  // These are labels outside the terminal grid. Disarm invisible formatting.
  return decoded.replace(/\p{Cf}/gu, '')
}

function report(body: string): (Omit<TerminalProgramStatus, 'state'> & { state: TerminalProgramStatus['state'] | 'clear' }) | undefined {
  const pairs = new Map<string, string>()
  try {
    for (const pair of body.split(':')) {
      const separator = pair.indexOf('=')
      if (separator < 0) continue
      const key = pair.slice(0, separator).trim(), value = pair.slice(separator + 1).trim()
      if (key.length > 16) return
      if (key === 'id' && (value.length > 128 || value.split('/').length > 8 || value.split('/').some(segment => !token.test(segment)))) return
      if (!/^[a-z]+$/u.test(key) || !/^[A-Za-z0-9_.,+/=-]*$/u.test(value)) continue
      // Validate every pair before applying anything, including overwritten keys.
      if (key === 'msg') text(value, 2732, 2048)
      if (key === 'title') text(value, 256, 192)
      if (key === 'app' && value.length > 32) return
      pairs.set(key, value)
    }
    const state = pairs.get('state')
    if (state !== 'idle' && state !== 'working' && state !== 'blocked' && state !== 'done' && state !== 'error' && state !== 'clear') return
    const result: NonNullable<ReturnType<typeof report>> = { id: pairs.get('id') ?? '', state }
    const kind = pairs.get('kind'), app = pairs.get('app'), progress = pairs.get('progress')
    if (state === 'blocked' && (kind === 'permission' || kind === 'question' || kind === 'auth')) result.kind = kind
    if (app && token.test(app)) result.app = app
    if ((state === 'working' || state === 'blocked') && progress !== undefined && /^\d+$/u.test(progress) && Number(progress) <= 100) result.progress = Number(progress)
    if (pairs.has('msg')) result.msg = text(pairs.get('msg')!, 2732, 2048)
    if (pairs.has('title')) result.title = text(pairs.get('title')!, 256, 192)
    return result
  } catch { return }
}

/** Observes the live PTY stream only. It never rewrites output or command facts. */
export class TerminalProgramStatusTracker {
  revision = 0
  private records = new Map<string, TerminalProgramStatus>()
  private mode: 'ground' | 'escape' | 'osc' | 'csi' | 'string' = 'ground'
  private body = ''
  private bytes = 0
  private escaped = false
  private overflow = false
  constructor(private readonly reply: (data: string) => void, private readonly promptNonce?: string) {}

  snapshot(): TerminalProgramStatus[] {
    return [...this.records.values()].map(record => {
      const result = { ...record }
      let id = record.id
      while (!result.app && id) {
        id = id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : ''
        result.app = this.records.get(id)?.app
      }
      return result
    })
  }

  endProgram(): void {
    for (const [id, record] of this.records) {
      if (record.state === 'working' || record.state === 'blocked' || record.state === 'idle') {
        this.records.delete(id)
        this.revision++
      }
    }
  }

  acknowledge(): void {
    for (const [id, record] of this.records) {
      if (record.state === 'done' || record.state === 'error') {
        this.records.delete(id)
        this.revision++
      }
    }
  }

  push(chunk: Buffer): void {
    for (const byte of chunk) {
      if (this.mode === 'ground') {
        if (byte === 0x1b) this.mode = 'escape'
      } else if (this.mode === 'escape') {
        this.body = ''; this.bytes = 2; this.overflow = false; this.escaped = false
        if (byte === 0x5d) this.mode = 'osc'
        else if (byte === 0x5b) this.mode = 'csi'
        else if ([0x50, 0x58, 0x5e, 0x5f].includes(byte)) this.mode = 'string'
        else {
          if (byte === 0x63 && this.records.size) {
            this.records.clear()
            this.revision++
          }
          this.mode = byte === 0x1b ? 'escape' : 'ground'
        }
      } else if (this.mode === 'string') {
        if (this.escaped && byte === 0x5c) this.mode = 'ground'
        this.escaped = byte === 0x1b
      } else if (this.mode === 'csi') {
        if (byte === 0x1b) { this.mode = 'escape'; continue }
        if (byte >= 0x40 && byte <= 0x7e) {
          // DA1 is the OSC probe's ordering fence. Answer in the same Host queue
          // even with no renderer; the renderer suppresses its duplicate answer.
          if (byte === 0x63 && (this.body === '' || this.body === '0')) this.reply('\x1b[?1;2c')
          this.mode = 'ground'
        } else if (this.body.length < 64) this.body += String.fromCharCode(byte)
        else this.mode = 'ground'
      } else {
        this.bytes++
        if (this.bytes > MAX_SEQUENCE) this.overflow = true
        if (byte === 0x07 || this.escaped && byte === 0x5c) {
          if (!this.overflow) this.osc(this.body)
          this.mode = 'ground'; this.body = ''; this.escaped = false
        } else if (this.escaped) {
          // ESC cancels an incomplete OSC; process the next escape normally.
          this.mode = 'escape'
          this.push(Buffer.from([byte]))
        } else if (byte === 0x1b) this.escaped = true
        else if (byte === 0x18 || byte === 0x1a) { this.mode = 'ground'; this.body = '' }
        else if (!this.overflow) this.body += String.fromCharCode(byte)
      }
    }
  }

  private osc(body: string): void {
    if (body === '133;A' || body.startsWith('133;A;') || this.promptNonce && body.startsWith(`633;HBS;${this.promptNonce};P;`)) {
      this.endProgram()
      return
    }
    if (!body.startsWith('7501;')) return
    const payload = body.slice(5)
    if (payload === '?') { this.reply('\x1b]7501;?\x1b\\'); return }
    const next = report(payload)
    if (!next) return
    this.revision++
    if (next.state === 'clear') {
      for (const id of this.records.keys()) if (!next.id || id === next.id || id.startsWith(`${next.id}/`)) this.records.delete(id)
      return
    }
    this.records.delete(next.id)
    if (this.records.size === MAX_RECORDS) this.records.delete(this.records.keys().next().value!)
    this.records.set(next.id, { ...next, state: next.state })
  }
}
