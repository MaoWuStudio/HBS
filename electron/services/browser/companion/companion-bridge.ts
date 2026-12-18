// SPDX-License-Identifier: MPL-2.0
import net from 'node:net'
import { addAbortListener } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { MessageAssembler, splitMessage } from './companion-chunks'
import { frameBytes, frameDecoder, handshakeProof, record, tokenMatches, validateOrigin } from './companion-protocol'
import type { CompanionRegistry } from './companion-registry'

type Row = Record<string, unknown>
export interface CompanionPeer {
  request(action: string, fields?: Row, signal?: AbortSignal): Promise<Row>
  close(disconnectProfile?: boolean): void
}
export class CompanionBridge {
  private server?: net.Server
  private sockets = new Set<net.Socket>()
  constructor(private registry: CompanionRegistry, private message: (peer: CompanionPeer, msg: Row) => void, private disconnected: (peer: CompanionPeer) => void) {}
  async start() {
    if (this.server) return
    const token = randomBytes(32).toString('hex')
    const server = net.createServer(socket => {
      const assembler = new MessageAssembler()
      const pending = new Map<string, { resolve: (value: Row) => void; reject: (e: Error) => void }>()
      let authenticated = false, closing = false
      const challenge = randomBytes(32).toString('hex')
      socket.write(frameBytes({ kind: 'challenge', challenge, protocolVersion: 1 }))
      this.sockets.add(socket)
      socket.setTimeout(5000, () => socket.destroy())
      const send = (value: object) => {
        if (socket.destroyed) throw new Error('companion_disconnected')
        for (const part of splitMessage(value)) socket.write(frameBytes(part))
      }
      const peer: CompanionPeer = {
        request(action, fields = {}, signal) {
          signal?.throwIfAborted()
          let unsubscribe: ReturnType<typeof addAbortListener> | undefined
          return new Promise<Row>((resolve, reject) => {
            const id = randomUUID()
            pending.set(id, { resolve, reject })
            if (signal) unsubscribe = addAbortListener(signal, () => { pending.delete(id); reject(signal.reason) })
            try { send({ ...fields, kind: 'request', id, action }) } catch (error) { pending.delete(id); reject(error) }
          }).finally(() => unsubscribe?.[Symbol.dispose]())
        },
        close(disconnectProfile) {
          closing = true
          if (disconnectProfile && !socket.destroyed) socket.end(frameBytes({ kind: 'disconnect' }), () => socket.destroy())
          else socket.destroy()
        },
      }
      const decode = frameDecoder(raw => {
        if (closing) return
        const row = record(raw)
        if (!authenticated) {
          if (row.kind !== 'authenticate' || row.protocolVersion !== 1 || typeof row.origin !== 'string') throw new Error('companion_authentication_failed')
          validateOrigin(row.origin, this.registry.trusted())
          if (!tokenMatches(row.proof, handshakeProof(token, 'native', row.origin, challenge, row.nonce))) throw new Error('companion_authentication_failed')
          authenticated = true; socket.setTimeout(0)
          send({ kind: 'authenticated', proof: handshakeProof(token, 'desktop', row.origin, challenge, row.nonce) }); return
        }
        const value = assembler.accept(row)
        if (value === undefined) return
        const msg = record(value)
        if (msg.kind !== 'result') { this.message(peer, msg); return }
        const reply = pending.get(String(msg.id))
        if (!reply) return
        if (msg.error !== undefined) reply.reject(new Error(typeof msg.error === 'string' ? msg.error : 'companion_request_failed'))
        else reply.resolve(record(msg.value))
        pending.delete(String(msg.id))
      })
      socket.on('data', bytes => { try { decode(bytes) } catch { socket.destroy() } })
      socket.on('error', () => socket.destroy())
      socket.once('close', () => {
        this.sockets.delete(socket); assembler.close()
        for (const reply of pending.values()) reply.reject(new Error('companion_disconnected'))
        pending.clear(); this.disconnected(peer)
      })
    })
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() }) })
    try {
      this.registry.writeEndpoint({ transport: 'loopback', endpoint: (server.address() as net.AddressInfo).port, token, pid: process.pid, startedAt: Date.now(), protocolVersion: 1 })
      this.server = server
    } catch (error) { server.close(); throw error }
  }
  stop() {
    for (const socket of this.sockets) socket.destroy()
    if (this.server) { this.server.close(); this.server = undefined; this.registry.removeEndpoint() }
  }
}
