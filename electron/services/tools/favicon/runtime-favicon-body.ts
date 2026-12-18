// SPDX-License-Identifier: MPL-2.0
import { readIcoFavicon } from './runtime-favicon-ico'
import { encodeRuntimeFaviconBytes, RUNTIME_FAVICON_MAX_BUFFERED_BYTES } from './runtime-favicon-image'

const EMPTY_CHUNK = new Uint8Array(0)

/** A forward-only view of the decoded HTTP body. Skips never retain bytes from earlier chunks. */
class FaviconStreamReader {
  private chunk: Uint8Array = EMPTY_CHUNK
  private offset = 0
  private ended = false

  constructor(private readonly source: ReadableStreamDefaultReader<Uint8Array>, private readonly signal?: AbortSignal) {}

  private async consume(length: number, copy?: (part: Uint8Array, position: number) => void): Promise<number> {
    let consumed = 0
    while (consumed < length) {
      if (!this.chunk.length) {
        if (this.ended) break
        const next = await this.source.read()
        this.signal?.throwIfAborted()
        if (next.done) {
          this.ended = true
          break
        }
        this.chunk = next.value
        if (!this.chunk.length) continue
      }
      const count = Math.min(length - consumed, this.chunk.length - this.offset)
      copy?.(this.chunk.subarray(this.offset, this.offset + count), consumed)
      this.offset += count
      consumed += count
      if (this.offset === this.chunk.length) {
        this.chunk = EMPTY_CHUNK
        this.offset = 0
      }
    }
    return consumed
  }

  async read(length: number): Promise<Uint8Array> {
    let bytes = new Uint8Array(0)
    const received = await this.consume(length, (part, position) => {
      const end = position + part.length
      if (end > bytes.length) {
        // Grow as bytes arrive. A declared length alone never allocates its full buffer.
        const grown = new Uint8Array(Math.min(length, Math.max(end, bytes.length * 2)))
        grown.set(bytes)
        bytes = grown
      }
      bytes.set(part, position)
    })
    return bytes.subarray(0, received)
  }

  async skip(length: number): Promise<boolean> {
    return await this.consume(length) === length
  }
}

/** Both browser-session fetch and the public web tools keep ownership of their own network transport. */
export async function readFaviconResponse(
  response: { body: ReadableStream<Uint8Array> | null; headers: Pick<Headers, 'get'> },
  options: { signal?: AbortSignal; maxBufferedBytes?: number; encodeIcon?: typeof encodeRuntimeFaviconBytes } = {},
): Promise<string | undefined> {
  if (!response.body) return undefined
  const source = response.body.getReader()
  const { signal, maxBufferedBytes = RUNTIME_FAVICON_MAX_BUFFERED_BYTES, encodeIcon = encodeRuntimeFaviconBytes } = options
  const cancel = () => { void source.cancel(signal?.reason).catch(() => undefined) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(maxBufferedBytes) || maxBufferedBytes < 0) return undefined
    const reader = new FaviconStreamReader(source, signal)
    const header = await reader.read(6)
    if (header.length === 6 && header[0] === 0 && header[1] === 0 && header[2] === 1 && header[3] === 0) {
      return await readIcoFavicon(header, reader, encodeIcon, maxBufferedBytes)
    }
    // Other image formats still go to the existing whole-raster decoder. A compressed HTTP
    // length describes wire bytes; the actual decoded stream enforces the memory budget.
    const coding = response.headers.get('content-encoding')?.trim().toLowerCase()
    if (!header.length || header.length > maxBufferedBytes
      || ((!coding || coding === 'identity') && Number(response.headers.get('content-length')) > maxBufferedBytes)) return undefined
    const rest = await reader.read(maxBufferedBytes - header.length + 1)
    if (header.length + rest.length > maxBufferedBytes) return undefined
    const bytes = rest.length ? Buffer.concat([header, rest]) : header
    return encodeIcon(bytes, response.headers.get('content-type') ?? '')
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
    source.releaseLock()
  }
}
