// SPDX-License-Identifier: MPL-2.0
export type OfficeLayoutKind = 'word' | 'excel' | 'powerpoint'
export interface OfficeLayoutEngine {
  id: 'collabora' | 'libreoffice'
  name: string
  available: boolean
  version?: string
  reason?: string
}
export interface OfficeLayoutPreviewOptions {
  requestId: string
  refresh?: boolean
}
export interface OfficeLayoutPreview {
  previewUrl: string
  sourceHash: string
  engine: OfficeLayoutEngine
  cached: boolean
  notice?: string
}
export function officeLayoutKind(filename: string): OfficeLayoutKind | undefined {
  const extension = filename.toLowerCase().match(/\.[^./\\]+$/u)?.[0]
  return extension === '.docx' || extension === '.docm' ? 'word'
    : extension === '.xlsx' || extension === '.xlsm' ? 'excel'
      : extension === '.pptx' || extension === '.pptm' ? 'powerpoint' : undefined
}

export const WORKSPACE_OFFICE_LAYOUT_CHANNEL = 'workspace:office-layout-preview'
export const ATTACHMENT_OFFICE_LAYOUT_CHANNEL = 'chat:attachment-office-layout-preview'
