// SPDX-License-Identifier: MPL-2.0
import {
  decodeHongbaoshuAddressComponent as decodeComponent,
  formatHongbaoshuShellAddress,
  parseHongbaoshuShellAddress,
  type HongbaoshuShellAddress,
} from './codec'

/** Single public codec for all five resource identities; parsing never grants access. */
export type HongbaoshuAddress =
  | HongbaoshuShellAddress
  // Book paragraphs and legacy page coordinates start at zero; chapters start at one.
  | Readonly<{ kind: 'book'; fingerprint: string; chapter?: number; paragraph?: number; page?: number }>
  | Readonly<{ kind: 'doc'; fileId: string; page?: number; block?: string }>

function positionQuery(value: string | undefined, allowedKeys: readonly string[]): Map<string, string> | null {
  const fields = new Map<string, string>()
  if (value === undefined) return fields
  if (!value) return null
  for (const field of value.split('&')) {
    const separator = field.indexOf('=')
    if (separator <= 0) return null
    const key = decodeComponent(field.slice(0, separator))
    const entry = decodeComponent(field.slice(separator + 1))
    if (key === null || !allowedKeys.includes(key) || fields.has(key) || entry === null || !entry) return null
    fields.set(key, entry)
  }
  return fields
}

function positionNumber(value: string | undefined, minimum: number): number | null | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/u.test(value)) return null
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= minimum ? number : null
}

export function parseHongbaoshuAddress(value: unknown): HongbaoshuAddress | null {
  if (typeof value !== 'string') return null
  const match = /^hongbaoshu:\/\/(book|doc)(\/[^?#]*)?(?:\?([^?#]*))?(?:#([^?]*))?$/iu.exec(value)
  if (!match || match[0] !== value) return parseHongbaoshuShellAddress(value)
  const kind = match[1].toLowerCase()
  const rawPath = (match[2] ?? '/').slice(1)
  const segments = rawPath ? rawPath.split('/').map(decodeComponent) : []
  if (segments.some(segment => segment === null || segment === '')) return null
  const path = segments as string[]
  if (path.length !== 1 || match[4] !== undefined) return null
  const query = positionQuery(match[3], kind === 'book' ? ['ch', 'p', 'page'] : ['page', 'block'])
  if (!query) return null
  if (kind === 'book') {
    const chapter = positionNumber(query.get('ch'), 1)
    const paragraph = positionNumber(query.get('p'), 0)
    const page = positionNumber(query.get('page'), 0)
    if (chapter === null || paragraph === null || page === null
      || paragraph !== undefined && page !== undefined
      || chapter === undefined && (paragraph !== undefined || page !== undefined)) return null
    return { kind: 'book', fingerprint: path[0], ...(chapter !== undefined ? { chapter } : {}),
      ...(paragraph !== undefined ? { paragraph } : {}), ...(page !== undefined ? { page } : {}) }
  }
  const page = positionNumber(query.get('page'), 1)
  const block = query.get('block')
  if (page === null || page !== undefined && block !== undefined) return null
  return { kind: 'doc', fileId: path[0], ...(page !== undefined ? { page } : {}), ...(block !== undefined ? { block } : {}) }
}

export function formatHongbaoshuAddress(address: HongbaoshuAddress): string {
  if (address.kind !== 'book' && address.kind !== 'doc') return formatHongbaoshuShellAddress(address)
  const query: string[] = []
  if (address.kind === 'book') {
    if (address.chapter !== undefined) query.push(`ch=${address.chapter}`)
    if (address.paragraph !== undefined) query.push(`p=${address.paragraph}`)
  }
  if (address.page !== undefined) query.push(`page=${address.page}`)
  if (address.kind === 'doc' && address.block !== undefined) query.push(`block=${encodeURIComponent(address.block)}`)
  const id = address.kind === 'book' ? address.fingerprint : address.fileId
  const value = `hongbaoshu://${address.kind}/${encodeURIComponent(id)}${query.length ? `?${query.join('&')}` : ''}`
  if (!parseHongbaoshuAddress(value)) throw new TypeError('Invalid HongBaoShu resource address.')
  return value
}
