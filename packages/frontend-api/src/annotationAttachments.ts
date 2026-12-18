// SPDX-License-Identifier: Apache-2.0
/** Page size for sending local attachment bytes to Host. The original may contain any number of pages. */
export const HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES = 256 * 1024
export interface HbsAnnotationAttachmentDraft {
  id: string
  type: 'image' | 'file'
  name: string
  mimeType?: string
  byteLength: number
}
