// SPDX-License-Identifier: MPL-2.0
/** Shared shell codec used by the full address entry and desktop startup consumers. */
export type HongbaoshuShellAddress =
  | Readonly<{ kind: 'session'; sessionId?: string }>
  | Readonly<{ kind: 'help'; path: string }>
  | Readonly<{ kind: 'settings'; section?: string; key?: string }>

export function decodeHongbaoshuAddressComponent(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value)
    return /[\x00-\x1f\x7f]/.test(decoded) ? null : decoded
  } catch { return null }
}

/** Parse without URL's dot-segment normalization, so help traversal is rejected rather than rewritten. */
export function parseHongbaoshuShellAddress(value: unknown): HongbaoshuShellAddress | null {
  if (typeof value !== 'string') return null
  const match = /^hongbaoshu:\/\/(session|help|settings)(\/[^?#]*)?(?:#([^?]*))?$/iu.exec(value)
  if (!match || match[0] !== value) return null
  const kind = match[1].toLowerCase() as HongbaoshuShellAddress['kind']
  const slicedPath = (match[2] ?? '').slice(1)
  const rawPath = kind === 'help' ? slicedPath.replace(/\/$/, '') : slicedPath
  const path: string[] = []
  for (const raw of rawPath ? rawPath.split('/') : []) {
    const segment = decodeHongbaoshuAddressComponent(raw)
    if (!segment) return null
    path.push(segment)
  }
  if (kind === 'help') {
    if (match[3] !== undefined || !path.every(segment => segment !== '.' && segment !== '..' && !/[\\/]/.test(segment))) return null
    return { kind, path: path.join('/') }
  }
  if (path[1]) return null
  if (kind === 'session') {
    if (match[3] !== undefined) return null
    return { kind, ...(path[0] ? { sessionId: path[0] } : {}) }
  }
  const key = match[3] === undefined ? undefined : decodeHongbaoshuAddressComponent(match[3])
  if (key !== undefined && (!key || !path[0])) return null
  return { kind: 'settings', ...(path[0] ? { section: path[0] } : {}), ...(key !== undefined ? { key } : {}) }
}

export function formatHongbaoshuShellAddress(address: HongbaoshuShellAddress): string {
  const encode = encodeURIComponent
  const path = address.kind === 'help' ? address.path.split('/').map(encode).join('/')
    : encode(address.kind === 'session' ? address.sessionId ?? '' : address.section ?? '')
  const value = `hongbaoshu://${address.kind}/${path}${address.kind === 'settings' && address.key !== undefined ? `#${encode(address.key)}` : ''}`
  if (!parseHongbaoshuShellAddress(value)) throw new TypeError('Invalid HongBaoShu resource address.')
  return value
}

/** Only a routing candidate: the full address is validated by the protocol Host. */
export function isHongbaoshuProductLinkCandidate(value: string): boolean {
  return Boolean(parseHongbaoshuShellAddress(value)) || /^hongbaoshu:\/\/(book|doc)\//iu.test(value)
}
