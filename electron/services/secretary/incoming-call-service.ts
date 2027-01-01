// SPDX-License-Identifier: MPL-2.0
import { SECRETARY_RING_TIMEOUT_MS, type SecretaryCall } from '@shared/secretary/secretaryCall'

export class IncomingCallService {
  private current?: SecretaryCall
  private timer?: ReturnType<typeof setTimeout>
  constructor(private readonly ports: {
    isBusy(session: string, invitationId: string): boolean
    accept?(id: string): boolean
    isQuiet(): boolean
    changed(call: SecretaryCall): void
    message(call: SecretaryCall): void
  }) {}
  ring(input: Omit<SecretaryCall, 'state'>, urgent = false) {
    if (this.current || this.ports.isBusy(input.sessionId,input.id)) return { status: 'busy' }
    if (!urgent && this.ports.isQuiet()) return { status: 'quiet' }
    const call: SecretaryCall = { ...input, state: 'ringing' }
    this.current = call
    this.timer = setTimeout(() => this.resolve(call.id, 'missed'), SECRETARY_RING_TIMEOUT_MS)
    this.ports.changed(call)
    return { status: 'ringing', id: call.id }
  }
  snapshot() { return this.current }
  resolve(id: string, state: 'connected' | 'declined' | 'missed') {
    if (!this.current || this.current.id !== id || this.current.state !== 'ringing') return false
    if (state === 'connected' && (this.ports.isBusy(this.current.sessionId,id) || this.ports.accept?.(id) === false)) state = 'missed'
    clearTimeout(this.timer)
    this.timer = undefined
    const call = { ...this.current, state }
    this.current = state === 'connected' ? call : undefined
    this.ports.changed(call)
    if (state !== 'connected') this.ports.message(call)
    return true
  }
  release(id: string) {
    const call = this.current
    if (call?.id !== id || call.state !== 'connected') return
    this.current = undefined
    return call
  }
}
