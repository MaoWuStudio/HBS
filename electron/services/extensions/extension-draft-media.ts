// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import { EXTENSION_RESOURCE_SCHEME } from '@shared/extensions/extensionContracts'
import { detectPreviewMimeTypeFromSignature } from '@shared/workspace/mediaPreview'
import { discardUnpublishedChatStoredFile, retainChatStoredFile, verifyChatStoredFile } from '../persistence/chat-stored-file'
import type { ExtensionManager } from './extension-manager'
import { mediaMime, openPluginMedia, safeMediaName } from './extension-plugin-service-bridge'
import { openWorkspaceAsset, type WorkspaceAssetLease } from './extension-workspace-files'

function version(stats: BigIntStats) {
  if (!stats.isFile()) throw new Error('Invalid media source.')
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':')
}

async function digestFileHandle(handle: FileHandle, byteLength: number, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, byteLength)))
  let offset = 0
  while (offset < byteLength) {
    signal.throwIfAborted()
    const length = Math.min(buffer.length, byteLength - offset)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    if (bytesRead <= 0) throw new Error('Media export unavailable or changed.')
    hash.update(buffer.subarray(0, bytesRead))
    offset += bytesRead
  }
  return `sha256:${hash.digest('hex')}`
}

/** A caller supplies expectations, never read authority. Only the active
 * document's own media area or an active mount lease can supply the handle. */
export async function retainExtensionDraftMedia(input: {
  manager: ExtensionManager
  root: string
  installationId: string
  token: string
  media?: boolean
  slotAssets?: Map<string, WorkspaceAssetLease>
  retained: Map<string, ChatStoredFile>
  raw: Readonly<Record<string, unknown>>
  signal: AbortSignal
  assertCurrent(): void
}) {
  const { raw, installationId, retained } = input
  const unavailable = () => new Error('Media export unavailable or changed.')
  if (typeof raw.url !== 'string' || typeof raw.name !== 'string' || !raw.name.trim()
    || !Number.isSafeInteger(raw.byteLength) || Number(raw.byteLength) <= 0
    || typeof raw.revision !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(raw.revision)
    || (raw.destination !== 'main' && raw.destination !== 'side')) throw unavailable()
  const url = new URL(raw.url)
  if (url.protocol !== EXTENSION_RESOURCE_SCHEME + ':' || url.hostname !== input.token
    || url.username || url.password || url.hash || url.port) throw unavailable()
  const slotKey = JSON.stringify([url.pathname, url.searchParams.get('slot')])
  const slot = url.pathname.startsWith('/__slot-asset/') ? input.slotAssets?.get(slotKey) : undefined
  const privatePrefix = '/__plugin-data/media/'
  const privateName = input.media && url.pathname.startsWith(privatePrefix) && !url.search
    ? safeMediaName(decodeURIComponent(url.pathname.slice(privatePrefix.length))) : undefined
  if (!privateName && !slot) throw unavailable()
  const signal = slot ? AbortSignal.any([input.signal, slot.lifetime.signal]) : input.signal
  const current = () => {
    signal.throwIfAborted()
    input.assertCurrent()
    if (slot && (input.slotAssets?.get(slotKey) !== slot || slot.nonce !== url.searchParams.get('lease'))) throw unavailable()
  }
  const open = () => {
    current()
    return slot ? openWorkspaceAsset(input.manager, installationId, slot)
      : openPluginMedia(input.root, installationId, privateName!)
  }
  const source = await open()
  let unpublished: ChatStoredFile | undefined
  try {
    const info = await source.handle.stat({ bigint: true })
    const identity = version(info)
    if (info.size !== BigInt(Number(raw.byteLength))) throw unavailable()
    const header = Buffer.alloc(128)
    const { bytesRead } = await source.handle.read(header, 0, header.length, 0)
    const mimeType = detectPreviewMimeTypeFromSignature(header.subarray(0, bytesRead))
    if (!mimeType || mimeType !== mediaMime(source.absolutePath)) throw unavailable()
    const kind = mimeType.startsWith('audio/') ? 'audio' : mimeType.startsWith('video/') ? 'video' : null
    if (!kind) throw unavailable()
    const ext = path.extname(source.absolutePath).toLowerCase()
    const title = safeMediaName(raw.name.trim())
    const name = title.toLowerCase().endsWith(ext) ? title : title + ext
    const key = JSON.stringify([identity, raw.revision, kind])
    current()
    let existing = retained.get(key)
    if (existing) {
      try { verifyChatStoredFile(existing) } catch { retained.delete(key); existing = undefined }
      if (existing && (await digestFileHandle(source.handle, Number(info.size), signal)) !== raw.revision) {
        retained.delete(key)
        throw unavailable()
      }
    }
    if (!existing) {
      unpublished = await retainChatStoredFile(source.handle.fd, Number(info.size), signal, kind)
      if (unpublished.sha256 !== raw.revision) throw unavailable()
    }
    // Reopen via the document grant to detect replacement or unmount during the copy.
    const reopened = await open()
    try {
      if (version(await reopened.handle.stat({ bigint: true })) !== identity) throw unavailable()
    } finally { await reopened.handle.close() }
    current()
    const storedFile = existing ?? retained.get(key) ?? unpublished!
    retained.set(key, storedFile)
    if (storedFile === unpublished) unpublished = undefined
    return { name, mimeType, storedFile }
  } finally {
    await source.handle.close()
    if (unpublished) await discardUnpublishedChatStoredFile(unpublished)
  }
}
