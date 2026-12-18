// SPDX-License-Identifier: MPL-2.0
import type { AssetStoreScope } from './assetContracts'

export const ASSET_DOCUMENT_RESOURCE_CHANNELS = {
  read: 'assets:document-resource:read',
  open: 'assets:document-resource:open',
} as const

/** A source identity selected from the Host inventory, never a filesystem path. */
export interface AssetDocumentSource {
  kind: 'skill' | 'prompt-module'
  id: string
  scope: AssetStoreScope
  installationId?: string
  workspacePath?: string | null
  sessionId?: string | null
}

export interface AssetDocumentResourceRequest {
  source: AssetDocumentSource
  href: string
}

/** An immutable resource snapshot read through its owning asset's boundary. */
export interface AssetDocumentResource {
  fileName: string
  mimeType: string
  previewContentBase64: string
}

export interface AssetDocumentResourceApi {
  readAssetDocumentResource(input: AssetDocumentResourceRequest): Promise<AssetDocumentResource>
  openAssetDocumentLink(input: AssetDocumentResourceRequest): Promise<void>
}

/** Decode a relative Markdown URL once; filesystem containment belongs to Host. */
export function parseAssetDocumentResourceHref(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('asset_document_resource_href_invalid')
  const encodedPath = value.split(/[?#]/u, 1)[0]
  let relative: string
  try { relative = decodeURIComponent(encodedPath) } catch { throw new Error('asset_document_resource_href_invalid') }
  if (!relative || relative.startsWith('/') || /[\\:\u0000-\u001f\u007f]/u.test(relative)) throw new Error('asset_document_resource_href_invalid')
  return relative
}
