// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** The Browser owner admits the URL; a native save picker supplies destination. */
export async function saveBrowserLink(input: {
  url: string
  destination: string
  signal: AbortSignal
  fetch: (url: string, init: RequestInit) => Promise<Response>
}): Promise<{ path: string }> {
  input.signal.throwIfAborted()
  const response = await input.fetch(input.url, { signal: input.signal, credentials: 'include', redirect: 'follow' })
  if (!response.ok) { await response.body?.cancel(); throw new Error(`browser_link_download_http_${response.status}`) }
  const temporary = path.join(path.dirname(input.destination), `.hbs-download-${randomUUID()}.tmp`)
  let file: Awaited<ReturnType<typeof open>> | undefined
  let promoted = false
  try {
    input.signal.throwIfAborted()
    file = await open(temporary, 'wx')
    if (response.body) {
      await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), file.createWriteStream(), { signal: input.signal })
    }
    await file.close()
    input.signal.throwIfAborted()
    await rename(temporary, input.destination)
    promoted = true
    return { path: input.destination }
  } catch (error) {
    await response.body?.cancel().catch(() => undefined)
    throw error
  } finally {
    // Only our unique partial file is removed; the selected target changes only
    // after the complete response has been written successfully beside it.
    if (file) { await file.close().catch(() => undefined); if (!promoted) await rm(temporary, { force: true }).catch(() => undefined) }
  }
}
