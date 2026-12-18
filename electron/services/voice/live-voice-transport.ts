// SPDX-License-Identifier: MPL-2.0
import type { ConnectVoiceWebSocket, VoiceWebSocketHandle, VoiceWebSocketObserver } from './runtime-voice-service'

/** The call owns the observers, turn buffers and recorder. Only the wire is replaced.
 * Queue new input during handshake; never replay packets sent on the previous wire. */
export class LiveVoiceTransport implements VoiceWebSocketHandle {
  private wire?: VoiceWebSocketHandle
  private generation = 0
  private pending: string[] | undefined
  private timer?: ReturnType<typeof setTimeout>
  private disposed = false
  private observer?: VoiceWebSocketObserver

  constructor(private readonly options: {
    connect: ConnectVoiceWebSocket
    url: string
    headers: Readonly<Record<string, string>>
    refreshHeaders?: () => Promise<Readonly<Record<string, string>>>
    setupTimeout: number
  }) {}

  open(observer: VoiceWebSocketObserver) {
    this.observer = observer
    this.attach(this.options.headers)
  }

  private attach(headers: Readonly<Record<string, string>>) {
    const observer = this.observer!
    const generation = this.generation
    const current = () => !this.disposed && generation === this.generation
    this.wire = this.options.connect(this.options.url, headers, {
      opened: () => { if (current()) observer.opened() },
      message: data => { if (current()) observer.message(data) },
      closed: (code, reason) => {
        if (!current()) return
        if (this.pending) this.fail(reason || '续接握手期间连接关闭。')
        else observer.closed(code, reason)
      },
      error: error => {
        if (!current()) return
        if (this.pending) this.fail(error.message)
        else observer.error(error)
      },
    })
  }

  /** Setup is the only packet allowed before the replacement is ready. */
  sendSetup(data: string) { this.wire!.send(data) }

  resume() {
    if (this.disposed || this.pending) return
    this.pending = []
    this.generation++
    this.wire?.close(1000, 'session_continuation')
    this.timer = setTimeout(() => this.fail('续接握手超时。'), this.options.setupTimeout)
    void (async () => {
      const headers = await this.options.refreshHeaders?.() ?? this.options.headers
      if (!this.disposed) this.attach(headers)
    })().catch((error: unknown) => this.fail(error instanceof Error ? error.message : String(error)))
  }

  get resuming() { return this.pending !== undefined }

  ready(seed?: string) {
    if (!this.pending || this.disposed) return
    clearTimeout(this.timer)
    try {
      if (seed) this.wire!.send(seed)
      for (const packet of this.pending) this.wire!.send(packet)
      this.pending = undefined
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error))
    }
  }

  fail(reason: string) {
    if (this.disposed) return
    this.close(1000, 'continuation_failed')
    this.observer?.closed(1011, reason)
  }

  send(data: string) {
    if (this.disposed) return
    if (this.pending) this.pending.push(data)
    else this.wire!.send(data)
  }

  close(code?: number, reason?: string) {
    this.disposed = true
    this.pending = undefined
    clearTimeout(this.timer)
    this.wire?.close(code, reason)
  }
}

export function isRealtimeDurationLimit(reason: string) {
  const text = reason.replaceAll('_', ' ')
  return /\bsession (?:has )?expired\b|\b(?:session|connection) (?:duration|time) limit\b|\b(?:maximum|max) (?:session|connection) duration\b|\b(?:session|connection)\b.{0,48}\b(?:max(?:imum)? duration|time limit)\b/iu.test(text)
}
