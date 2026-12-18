// SPDX-License-Identifier: MPL-2.0
import { parseMarkdownSyntax } from './markdownParser'

self.onmessage = ({ data }: MessageEvent<unknown>) => {
  if (!data || typeof data !== 'object' || !('id' in data) || typeof data.id !== 'number'
    || !('text' in data) || typeof data.text !== 'string'
    || !('filePreview' in data) || typeof data.filePreview !== 'boolean') return
  try { self.postMessage({ id: data.id, tree: parseMarkdownSyntax(data.text, data.filePreview) }) }
  catch { self.postMessage({ id: data.id, tree: null }) }
}
