// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileContent } from '@shared/workspace/workspaceFiles'

export interface WorkspaceTextEncoding {
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030'
  encodingConfidence: WorkspaceFileContent['encodingConfidence']
  encodingSource: WorkspaceFileContent['encodingSource']
}

export interface WorkspaceDecodedText extends WorkspaceTextEncoding {
  content: string
}

export function createWorkspaceTextEncodingDetector(sample: Buffer, onDecoded?: (encoding: WorkspaceTextEncoding['encoding'], text: string) => void): {
  write(bytes: Buffer): void
  end(options?: { complete?: boolean }): WorkspaceTextEncoding | null
}
export function createWorkspaceTextDecoder(encoding: Pick<WorkspaceTextEncoding, 'encodingSource'> & { encoding: string }): TextDecoder
export function decodeWorkspaceText(buffer: Buffer): WorkspaceDecodedText | null
