// SPDX-License-Identifier: MPL-2.0
// Shared by the Host text codec and the application-owned Office worker.
// Keep this module self-contained so the same fixed source can be embedded in
// that worker without resolving code relative to an untrusted document path.
function detectBom(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return 'utf-8'
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf-16le'
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return 'utf-16be'
  return null
}

function detectUtf16WithoutBom(buffer) {
  const sampleLength = Math.min(buffer.length - buffer.length % 2, 512)
  if (sampleLength < 8) return null
  let evenZeroCount = 0, oddZeroCount = 0
  for (let i = 0; i < sampleLength; i += 2) {
    if (buffer[i] === 0) evenZeroCount++
    if (buffer[i + 1] === 0) oddZeroCount++
  }
  const pairCount = sampleLength / 2
  if (oddZeroCount / pairCount > 0.35 && evenZeroCount / pairCount < 0.08) return 'utf-16le'
  if (evenZeroCount / pairCount > 0.35 && oddZeroCount / pairCount < 0.08) return 'utf-16be'
  return null
}

function looksBinary(buffer) {
  const sample = buffer.subarray(0, 1024)
  let controls = 0
  for (const byte of sample) {
    if (byte === 0) return true
    if (byte >= 1 && byte <= 8 || byte === 0x0b || byte === 0x0c || byte >= 0x0e && byte <= 0x1f || byte === 0x7f) controls++
  }
  return sample.length > 0 && controls / sample.length > 0.12
}

function looksLikeText(content) {
  let controls = 0, inspected = 0
  for (const char of content.slice(0, 2048)) {
    const code = char.charCodeAt(0)
    inspected++
    if (code <= 8 || code === 0x0b || code === 0x0c || code >= 0x0e && code <= 0x1f || code === 0x7f) controls++
  }
  return inspected === 0 || controls / inspected < 0.02
}

/** Validate the entire input before choosing an encoding. A sample can end in
 * the middle of a character or precede the first non-ASCII text. */
function createWorkspaceTextEncodingDetector(sample, onDecoded) {
  const bom = detectBom(sample)
  const guess = bom ? null : detectUtf16WithoutBom(sample)
  // Retain the file tools' binary NUL guard while letting UTF-16's decoder
  // interpret its expected zero bytes.
  const hasBinaryNul = sample.subarray(0, 8192).includes(0)
  const candidates = []
  const add = (encoding, encodingSource, encodingConfidence) => {
    candidates.push({ encoding, encodingSource, encodingConfidence, decoder: new TextDecoder(encoding, { fatal: true, ignoreBOM: true }), prefix: '', valid: true })
  }
  if (bom) add(bom, 'bom', 'certain')
  else {
    if (guess) add(guess, 'utf16-heuristic', 'medium')
    if (!looksBinary(sample)) {
      add('utf-8', sample.length ? 'utf8' : 'empty', 'high')
      add('gb18030', 'gb18030', 'medium')
    }
  }
  let first = true
  const consume = (bytes) => {
    const body = first && bom && bytes ? bytes.subarray(bom === 'utf-8' ? 3 : 2) : bytes
    first = false
    for (const candidate of candidates) {
      if (!candidate.valid) continue
      let text
      try {
        text = body === undefined ? candidate.decoder.decode() : candidate.decoder.decode(body, { stream: true })
      } catch {
        candidate.valid = false
        continue
      }
      if (candidate.prefix.length < 2048) candidate.prefix += text.slice(0, 2048 - candidate.prefix.length)
      // Observers may collect speculative text. Only end() selects an encoding.
      onDecoded?.(candidate.encoding, text)
    }
  }
  return {
    write: (bytes) => consume(bytes),
    end: ({ complete = true } = {}) => {
      // A bounded preview may stop inside a character. Complete reads still
      // flush every decoder and reject malformed trailing bytes.
      if (complete) consume()
      const selected = candidates.find(candidate => candidate.valid
        && (!hasBinaryNul || candidate.encoding.startsWith('utf-16'))
        && (bom || looksLikeText(candidate.prefix)))
      return selected ? { encoding: selected.encoding, encodingSource: selected.encodingSource, encodingConfidence: selected.encodingConfidence } : null
    },
  }
}

function createWorkspaceTextDecoder(encoding) {
  return new TextDecoder(encoding.encoding, { fatal: true, ignoreBOM: encoding.encodingSource !== 'bom' })
}

function decodeWorkspaceText(buffer) {
  const detector = createWorkspaceTextEncodingDetector(buffer)
  detector.write(buffer)
  const encoding = detector.end()
  return encoding ? { ...encoding, content: createWorkspaceTextDecoder(encoding).decode(buffer) } : null
}

module.exports = { createWorkspaceTextEncodingDetector, createWorkspaceTextDecoder, decodeWorkspaceText }
