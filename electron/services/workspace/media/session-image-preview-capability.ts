// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { createWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'

type Variant = 'original' | 'thumbnail'
type PreviewUrls = Readonly<{ src: string; thumbnailSrc: string }>
type ImageGrant = Readonly<{
  owner: AbortSignal
  sessionId: string
  messageId: string
  digest: string
  isCurrent: () => boolean
  open: (variant: Variant) => Promise<Blob | null>
}>

type ImageEntry = {
  urls: PreviewUrls
  grant: ImageGrant
}

const owners = new WeakMap<AbortSignal, Map<string, ImageEntry>>()
const issued = new Map<string, { entry: ImageEntry; variant: Variant }>()

/** The issuer owns the renderer document and database lifetime through its signal. */
export function issueSessionImagePreviewUrls(grant: ImageGrant): PreviewUrls {
  grant.owner.throwIfAborted()
  let images = owners.get(grant.owner)
  if (!images) {
    const owned = new Map<string, ImageEntry>()
    images = owned
    owners.set(grant.owner, owned)
    grant.owner.addEventListener('abort', () => {
      for (const { urls } of owned.values()) {
        issued.delete(urls.src)
        issued.delete(urls.thumbnailSrc)
      }
      owned.clear()
    }, { once: true })
  }
  const key = JSON.stringify([grant.sessionId, grant.messageId, grant.digest])
  const existing = images.get(key)
  if (existing) {
    existing.grant = grant
    return existing.urls
  }

  const token = randomUUID()
  const urls = Object.freeze({
    src: createWorkbenchMediaUrl(token, 'session-image-original'),
    thumbnailSrc: createWorkbenchMediaUrl(token, 'session-image-thumbnail'),
  })
  const entry = { urls, grant }
  images.set(key, entry)
  issued.set(urls.src, { entry, variant: 'original' })
  issued.set(urls.thumbnailSrc, { entry, variant: 'thumbnail' })
  return urls
}

export function resolveIssuedSessionImage(url: string) {
  const match = issued.get(url)
  if (!match) return undefined
  const { grant } = match.entry
  return {
    owner: grant.owner,
    async open() {
      if (grant.owner.aborted || !grant.isCurrent()) return null
      const image = await grant.open(match.variant)
      if (grant.owner.aborted || !grant.isCurrent()) return null
      return image
    },
  }
}
