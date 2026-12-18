// SPDX-License-Identifier: MPL-2.0
/** Opaque reference to an immutable copy made by the Host. It is never a path. */
export interface ChatStoredFile {
  readonly id: string
  readonly byteLength: number
  readonly sha256: `sha256:${string}`
  /** Verified against the Host receipt before use; not a grant to read a plugin path. */
  readonly mediaDelivery?: 'audio' | 'video'
}

export function readChatStoredFile(value: unknown): ChatStoredFile | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const properties = Object.getOwnPropertyDescriptors(value)
  const mediaDelivery: unknown = properties.mediaDelivery?.value
  if (properties.mediaDelivery && mediaDelivery !== 'video' && mediaDelivery !== 'audio') return null
  if (Reflect.ownKeys(properties).length !== (mediaDelivery ? 4 : 3)) return null
  const id: unknown = properties.id?.value
  const byteLength: unknown = properties.byteLength?.value
  const sha256: unknown = properties.sha256?.value
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/u.test(id)
    || typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 0
    || typeof sha256 !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(sha256)) return null
  return { id, byteLength, sha256: sha256 as ChatStoredFile['sha256'],
    ...(mediaDelivery === 'audio' || mediaDelivery === 'video' ? { mediaDelivery } : {}) }
}
