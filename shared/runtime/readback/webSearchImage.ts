// SPDX-License-Identifier: MPL-2.0
import { isRedactedWebSourceUrl, projectWebSourceUrl } from './webSourceUrl'

type Segment = { type: 'text'; text: string } | { type: 'image'; img_url: string; img_alt: string }
interface SearchImageFields {
  image?: {
    originurl?: string
    image_alt: string
    url?: string
    thumbnail_url?: string
    expiresAt?: string
    expired?: true
  }
  content?: Segment[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Revalidate the same fields on the way to the model, including replay of older results. */
export function projectWebSearchImageFields(
  row: Record<string, unknown>,
  checkUrl: (url: unknown) => string | null | undefined = projectWebSourceUrl,
): SearchImageFields {
  const image = row.image
  if (!isRecord(image)) return {}
  // Temporary links are opaque. Never rewrite or return a credential-bearing URL.
  function link(value: unknown) {
    const safe = checkUrl(value)
    return typeof value === 'string' && safe && !isRedactedWebSourceUrl(safe) ? value : undefined
  }
  const originurl = link(image.originurl)
  const expires = typeof image.expiresAt === 'string' ? Date.parse(image.expiresAt) : NaN
  const live = expires > Date.now()
  const url = live && link(image.url)
  const thumbnail = live && link(image.thumbnail_url)
  const content: Segment[] = []
  if (Array.isArray(row.content)) {
    for (const segment of row.content) {
      if (!isRecord(segment)) continue
      if (segment.type === 'text' && typeof segment.text === 'string') {
        content.push({ type: 'text', text: segment.text })
      } else if (segment.type === 'image') {
        const src = link(segment.img_url)
        if (src) content.push({ type: 'image', img_url: src, img_alt: typeof segment.img_alt === 'string' ? segment.img_alt : '' })
      }
    }
  }
  return {
    image: {
      image_alt: typeof image.image_alt === 'string' ? image.image_alt : '',
      ...(originurl ? { originurl } : {}),
      ...(url ? { url } : {}),
      ...(thumbnail ? { thumbnail_url: thumbnail } : {}),
      ...(Number.isFinite(expires) ? { expiresAt: new Date(expires).toISOString() } : {}),
      ...(Number.isFinite(expires) && !live ? { expired: true } : {}),
    },
    content,
  }
}
