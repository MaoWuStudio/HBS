// SPDX-License-Identifier: MPL-2.0
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'
import { parseHongbaoshuShellAddress as parseHongbaoshuAddress } from '@shared/links/codec'
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'

export function appResourceLabel(path: unknown, action: 'read' | 'list' | 'search', completed: boolean, t: (key: TranslationKey, params?: TranslationParams) => string, result?: Record<string, unknown> | null, pattern?: unknown): string | null {
  const address = parseHongbaoshuAddress(path)
  const attachment = action === 'read' && isChatAttachmentReadAddress(path)
  if (!attachment && (!address || address.kind === 'settings')) return null
  const resource = t(attachment ? 'sessionContextDrawer.tab.attachments' : address?.kind === 'help' ? 'resources.help' : 'resources.sessions')
  const label = t(completed ? action === 'read' ? 'resources.read' : action === 'list' ? 'resources.listed' : 'resources.searched' : action === 'read' ? 'resources.reading' : action === 'list' ? 'resources.listing' : 'resources.searching', { resource })
  const titleValue = attachment ? result?.name : result?.title
  const title = typeof titleValue === 'string' ? titleValue.replace(/\s+/gu, ' ') : undefined
  if (action === 'read') return title ? `${label} · ${title}` : label
  if (action === 'search' && typeof pattern === 'string') return `${label} · 「${pattern}」${Array.isArray(result?.matches) ? ` · ${t('resources.matches', { count: result.matches.length })}` : ''}`
  return label
}
