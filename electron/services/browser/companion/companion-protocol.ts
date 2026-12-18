// SPDX-License-Identifier: MPL-2.0
import { createHash, createHmac, createPublicKey, timingSafeEqual } from 'node:crypto'
export const nativeHostName = 'com.hongbaoshu.browser_companion'
export const COMPANION_PUBLIC_KEY_BASE64 = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3+DVdt8AjyHlr2j2ZkZTn8isst45x1K1TxmB6wHfGF/L0Uhshf+n0qwusqY0bTUeA7VFTeiJc9m/tAeU93nuLCGQSKQc9yDIolMHK9qdxzd8hK790aoriOc2jRZt7acwe6zFQHTr5yuwMSwWs5HEv5Fnde/hkEf+Tk5ph6ZQFG9xZFURatbNrI5m1nv5rsPkuA/YQebp6Qu+utbAzVibY6noCrWKGkl2wLzSkLgv/qxNQghuqErvDlJdnHuiKYEDFtz7ZhEFBm6Ssqf3J3II16asQFB+Hl7AbPFWXHAG5syXikOEUKVzjMnnbQ83qLJOHcvYleaDK5/NTmIi7XW3AQIDAQAB'
export function deriveCompanionExtensionId(key: string) {
  const der = Buffer.from(key, 'base64')
  if (der.toString('base64') !== key || createPublicKey({ key: der, type: 'spki', format: 'der' }).asymmetricKeyType !== 'rsa') throw new Error('companion_public_key_invalid')
  return [...createHash('sha256').update(der).digest('hex').slice(0, 32)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('')
}
export const extensionId = deriveCompanionExtensionId(COMPANION_PUBLIC_KEY_BASE64)
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('companion_message_invalid')
  return value as Record<string, unknown>
}
export function validateOrigin(value: unknown, extra: readonly string[]) {
  if (typeof value !== 'string' || ![extensionId, ...extra.filter(id => /^[a-p]{32}$/.test(id))].some(id => value === 'chrome-extension://' + id + '/')) throw new Error('companion_origin_denied')
}
export function handshakeProof(token: string, role: 'native' | 'desktop', origin: string, challenge: unknown, nonce: unknown) {
  if (typeof challenge !== 'string' || typeof nonce !== 'string' || ![challenge,nonce,token].every(s => /^[a-f0-9]{64}$/u.test(s))) throw new Error('companion_challenge_invalid')
  return createHmac('sha256', Buffer.from(token, 'hex')).update(JSON.stringify([nativeHostName,1,role,origin,challenge,nonce])).digest('hex')
}
export function tokenMatches(actual: unknown, expected: string) {
  return typeof actual === 'string' && /^[0-9a-f]{64}$/.test(actual) && /^[0-9a-f]{64}$/.test(expected)
    && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
}
export function frameBytes(value: object) {
  const body = Buffer.from(JSON.stringify(value))
  if (!body.length || body.length > 512 * 1024) throw new Error('companion_frame_size')
  const prefix = Buffer.alloc(4)
  prefix.writeUInt32LE(body.length)
  return Buffer.concat([prefix, body])
}
export function frameDecoder(onFrame: (value: unknown) => void) {
  const header = Buffer.alloc(4)
  let used = 0, body: Buffer | undefined
  return (bytes: Buffer) => {
    let offset = 0
    while (offset < bytes.length) {
      const dest = body ?? header
      const count = bytes.copy(dest, used, offset, offset + dest.length - used)
      offset += count; used += count
      if (used < dest.length) continue
      used = 0
      if (body) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(body)
        body = undefined
        onFrame(JSON.parse(text))
      } else {
        const length = header.readUInt32LE()
        if (!length || length > 512 * 1024) throw new Error('companion_frame_size')
        body = Buffer.alloc(length)
      }
    }
  }
}
