// SPDX-License-Identifier: MPL-2.0
import type { BlockDocumentOutlineItem } from '@/components/content/blockDocumentOutline'

export function safeDecodeHeadingFragment(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    return value
  }
}

export function normalizeHeadingLookup(value: string): string {
  return safeDecodeHeadingFragment(value)
    .normalize('NFKC')
    .replace(/^#+/u, '')
    .replace(/[-_]+/gu, ' ')
    .replace(/[^\w\u4e00-\u9fff\s]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase()
}

export function slugifyHeadingLookup(value: string): string {
  return safeDecodeHeadingFragment(value)
    .normalize('NFKC')
    .replace(/^#+/u, '')
    .replace(/[^\w\u4e00-\u9fff\s-]+/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '')
    .toLowerCase()
}

export function findOutlineItemByHeading(
  outline: BlockDocumentOutlineItem[],
  heading: string,
): BlockDocumentOutlineItem | null {
  const normalizedHeading = normalizeHeadingLookup(heading)
  const headingSlug = slugifyHeadingLookup(heading)
  if (!normalizedHeading && !headingSlug) {
    return null
  }

  return outline.find((item) => {
    const normalizedLabel = normalizeHeadingLookup(item.label)
    const labelSlug = slugifyHeadingLookup(item.label)
    return normalizedLabel === normalizedHeading
      || labelSlug === headingSlug
      || labelSlug === normalizeHeadingLookup(heading).replace(/\s+/gu, '-')
  }) ?? null
}
