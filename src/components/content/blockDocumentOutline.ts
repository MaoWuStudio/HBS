// SPDX-License-Identifier: MPL-2.0
export interface BlockDocumentOutlineItem {
  id: string
  label: string
  level: number
}

export const BLOCK_DOCUMENT_TITLE_OUTLINE_ID = '__document-title'

export function createBlockDocumentTitleOutlineItem(title: string | null | undefined): BlockDocumentOutlineItem | null {
  const label = title?.trim()
  if (!label) {
    return null
  }
  return {
    id: BLOCK_DOCUMENT_TITLE_OUTLINE_ID,
    label,
    level: 1,
  }
}

export function composeBlockDocumentOutline(input: {
  blocks: unknown[]
  documentTitle?: string | null
  maxItems?: number
}): BlockDocumentOutlineItem[] {
  const items = [
    createBlockDocumentTitleOutlineItem(input.documentTitle),
    ...collectBlockDocumentOutline(input.blocks),
  ].filter((item): item is BlockDocumentOutlineItem => Boolean(item))

  return typeof input.maxItems === 'number'
    ? items.slice(0, input.maxItems)
    : items
}

export function isBlockDocumentTitleOutlineItem(item: BlockDocumentOutlineItem): boolean {
  return item.id === BLOCK_DOCUMENT_TITLE_OUTLINE_ID
}

export function collectBlockDocumentOutline(blocks: unknown[]): BlockDocumentOutlineItem[] {
  const items: BlockDocumentOutlineItem[] = []

  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') {
      return
    }

    const candidate = value as Record<string, unknown>
    if (candidate.type === 'heading') {
      const label = extractBlockText(candidate.content).trim()
      if (label) {
        const props = candidate.props as Record<string, unknown> | undefined
        const level = typeof props?.level === 'number' ? props.level : 1
        items.push({
          id: typeof candidate.id === 'string' ? candidate.id : `${items.length}`,
          label,
          level: Math.min(3, Math.max(1, level)),
        })
      }
    }

    if (Array.isArray(candidate.children)) {
      for (const child of candidate.children) {
        visit(child)
      }
    }
  }

  for (const block of blocks) {
    visit(block)
  }

  return items
}

export function scrollBlockDocumentOutlineItem(
  id: string,
  root: ParentNode = document,
  behavior: ScrollBehavior = 'smooth',
): boolean {
  const target = findBlockElementById(id, root)
  target?.scrollIntoView({ block: 'center', behavior })
  return Boolean(target)
}

export function resolveActiveBlockDocumentOutlineId(input: {
  outline: BlockDocumentOutlineItem[]
  root?: ParentNode
  scroller?: HTMLElement | null
  activationOffset?: number
}): string | null {
  const { outline, root = document, scroller = null, activationOffset = 150 } = input
  if (outline.length === 0) {
    return null
  }

  const scrollerTop = scroller?.getBoundingClientRect().top ?? 0
  let activeId = outline[0]?.id ?? null

  for (const item of outline) {
    const target = findBlockElementById(item.id, root)
    if (!target) {
      continue
    }

    if (target.getBoundingClientRect().top - scrollerTop <= activationOffset) {
      activeId = item.id
    }
  }

  return activeId
}

export function findBlockElementById(id: string, root: ParentNode = document): HTMLElement | null {
  const escapedId = escapeCssAttribute(id)
  return root.querySelector<HTMLElement>(`[data-id="${escapedId}"], [data-block-id="${escapedId}"]`)
}

function extractBlockText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }

  if (Array.isArray(value)) {
    return value.map((item) => extractBlockText(item)).join('').trim()
  }

  if (!value || typeof value !== 'object') {
    return ''
  }

  const candidate = value as Record<string, unknown>
  if (typeof candidate.text === 'string') {
    return candidate.text
  }
  if ('content' in candidate) {
    return extractBlockText(candidate.content)
  }
  return ''
}

function escapeCssAttribute(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}
