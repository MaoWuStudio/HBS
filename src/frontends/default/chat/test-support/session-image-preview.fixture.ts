// SPDX-License-Identifier: MPL-2.0
import { createWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'

export function sessionImagePreview(id: number, name: string, byteLength: number, index = 0, digest = id.toString(16).padStart(64, '0')) {
  const token = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
  return {
    index, name, digest, byteLength, mimeType: 'image/png', width: 1200, height: 800,
    src: createWorkbenchMediaUrl(token(id * 2), 'session-image-original'),
    thumbnailSrc: createWorkbenchMediaUrl(token(id * 2 + 1), 'session-image-thumbnail'),
  }
}
