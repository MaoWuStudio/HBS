// SPDX-License-Identifier: MPL-2.0
import { highlightCodeLines } from './codeHighlight'

self.onmessage = ({ data }: MessageEvent<{ text: string; language: string }>) => {
  self.postMessage(highlightCodeLines(data.text, data.language))
}
