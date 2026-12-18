// SPDX-License-Identifier: MPL-2.0
import { readSync } from 'node:fs'
import { encode } from 'iconv-lite'
import type { WorkspaceFileContent } from '@shared/workspace/workspaceFiles'

import { createWorkspaceTextDecoder, createWorkspaceTextEncodingDetector, type WorkspaceTextEncoding } from './workspace-text-decoder.cjs'
export { createWorkspaceTextDecoder, createWorkspaceTextEncodingDetector, decodeWorkspaceText } from './workspace-text-decoder.cjs'
export type { WorkspaceTextEncoding, WorkspaceDecodedText } from './workspace-text-decoder.cjs'

export function readWorkspaceTextEncodingFromDescriptor(descriptor: number): WorkspaceTextEncoding | null {
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let offset = 0
  let detector: ReturnType<typeof createWorkspaceTextEncodingDetector> | undefined
  while (true) {
    const length = readSync(descriptor, buffer, 0, buffer.length, offset)
    detector ??= createWorkspaceTextEncodingDetector(buffer.subarray(0, length))
    if (!length) return detector.end()
    detector.write(buffer.subarray(0, length))
    offset += length
  }
}

/** Page decoded Unicode code points, retaining only the requested window. */
export function readWorkspaceTextCharacterWindow(chunks: Iterable<string>, offset: number, length: number): {
  content: string; offset: number; nextOffset: number | null
} {
  const selected: string[] = []
  let position = 0
  for (const chunk of chunks) for (const character of chunk) {
    if (position >= offset) {
      if (selected.length === length) return { content: selected.join(''), offset, nextOffset: position }
      selected.push(character)
    }
    position++
  }
  return { content: selected.join(''), offset, nextOffset: null }
}

/** Determine the encoding from the complete entry before decoding any page. */
export function readWorkspaceTextCharacterWindowFromDescriptor(descriptor: number, offset: number, length: number, knownEncoding?: WorkspaceTextEncoding) {
  const encoding = knownEncoding ?? readWorkspaceTextEncodingFromDescriptor(descriptor)
  if (!encoding) throw new Error('ZIP entry has no recognized text encoding. Use format=zip_entry_bytes for its exact bytes.')
  function* chunks() {
    const decoder = createWorkspaceTextDecoder(encoding!)
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let position = 0
    while (true) {
      const count = readSync(descriptor, buffer, 0, buffer.length, position)
      if (!count) { yield decoder.decode(); return }
      yield decoder.decode(buffer.subarray(0, count), { stream: true })
      position += count
    }
  }
  return { ...encoding, ...readWorkspaceTextCharacterWindow(chunks(), offset, length) }
}

export function encodeWorkspaceText(content: string, encoding: string, encodingSource: WorkspaceFileContent['encodingSource']): Buffer | null {
  const normalized = encoding.trim().toLowerCase().replace(/^utf(8|16le|16be)$/u, 'utf-$1') || 'utf-8'
  let bytes: Buffer, bom: Buffer
  switch (normalized) {
    case 'utf-8': bytes = Buffer.from(content, 'utf8'); bom = Buffer.from([0xef, 0xbb, 0xbf]); break
    case 'utf-16le': bytes = Buffer.from(content, 'utf16le'); bom = Buffer.from([0xff, 0xfe]); break
    case 'utf-16be': bytes = Buffer.from(content, 'utf16le').swap16(); bom = Buffer.from([0xfe, 0xff]); break
    case 'gb18030': bytes = encode(content, 'gb18030'); bom = Buffer.alloc(0); break
    default: return null
  }
  try {
    // Buffer and legacy encoders can silently replace unrepresentable input.
    if (new TextDecoder(normalized, { fatal: true, ignoreBOM: true }).decode(bytes) !== content) return null
  } catch { return null }
  return encodingSource === 'bom' ? Buffer.concat([bom, bytes]) : bytes
}
