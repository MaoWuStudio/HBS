// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { frameBytes, frameDecoder, handshakeProof, record, tokenMatches, validateOrigin } from './companion-protocol'
import { localPath } from './companion-paths'

function main() {
  const origin = process.argv.slice(2).find(arg => arg.startsWith('chrome-extension://')) ?? process.argv[2]
  const root = localPath(__dirname)
  const config = localPath(path.join(root, 'trusted.json'))
  const settings = fs.existsSync(config) ? record(JSON.parse(fs.readFileSync(config, 'utf8'))) : { extraExtensionIds: [] }
  if (!Array.isArray(settings.extraExtensionIds) || !settings.extraExtensionIds.every((id): id is string => typeof id === 'string')) throw new Error('companion_config_invalid')
  validateOrigin(origin, settings.extraExtensionIds)
  const offline = () => { process.stdout.write(frameBytes({ kind: 'host_offline' })); process.stdin.pause() }
  let endpoint
  try { endpoint = record(JSON.parse(fs.readFileSync(localPath(path.join(root, 'bridge-endpoint.json')), 'utf8'))) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { offline(); return } throw error }
  if (endpoint.transport !== 'loopback' || endpoint.protocolVersion !== 1 || !Number.isInteger(endpoint.endpoint) || typeof endpoint.token !== 'string' || !/^[a-f0-9]{64}$/.test(endpoint.token)) throw new Error('companion_endpoint_invalid')
  const socket = net.createConnection(Number(endpoint.endpoint), '127.0.0.1')
  const nonce = randomBytes(32).toString('hex'), token = endpoint.token
  let challenge: string | undefined, authenticated = false
  socket.setTimeout(5000, () => socket.destroy())
  const decode = frameDecoder(value => {
    const row = record(value)
    if (!challenge && row.kind === 'challenge' && row.protocolVersion === 1 && typeof row.challenge === 'string') {
      challenge = row.challenge
      socket.write(frameBytes({ kind: 'authenticate', origin, protocolVersion: 1, nonce, proof: handshakeProof(token, 'native', origin, challenge, nonce) }))
      return
    }
    if (!authenticated) {
      if (!challenge || row.kind !== 'authenticated' || !tokenMatches(row.proof, handshakeProof(token, 'desktop', origin, challenge, nonce))) throw new Error('companion_peer_denied')
      authenticated = true; socket.setTimeout(0)
      process.stdout.write(frameBytes({ kind: 'ready' }))
      process.stdin.pipe(socket)
      return
    }
    if (!process.stdout.write(frameBytes(row))) { socket.pause(); process.stdout.once('drain', () => socket.resume()) }
  })
  socket.on('data', bytes => { try { decode(bytes) } catch { socket.destroy() } })
  socket.on('error', () => socket.destroy())
  socket.once('close', () => { if (!authenticated) offline() })
  socket.on('close', () => { process.stdin.unpipe(socket); process.stdin.destroy() })
  process.stdout.on('error', () => socket.destroy())
}
try { main() } catch { process.exitCode = 1 }
