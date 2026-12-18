// SPDX-License-Identifier: MPL-2.0
import type { FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'

function rangeHeaders(request:Request, size:bigint, headers:HeadersInit) {
  const responseHeaders = new Headers(headers)
  responseHeaders.set('accept-ranges', 'bytes')
  let status = 200
  let start = 0n, end = size - 1n
  const range = request.headers.get('range')
  if (range !== null) {
    const match = /^bytes=(\d*)-(\d*)$/iu.exec(range.trim())
    if (match && (match[1] || match[2])) {
      if (match[1]) {
        start = BigInt(match[1])
        if (match[2] && BigInt(match[2]) < end) end = BigInt(match[2])
      } else {
        const suffix = BigInt(match[2]!)
        start = suffix < size ? size - suffix : 0n
      }
    } else start = size
    if (start > end) {
      responseHeaders.set('content-range', `bytes */${size}`)
      responseHeaders.set('content-length', '0')
      return {status:416,responseHeaders,start:0n,end:0n}
    }
    status = 206
    responseHeaders.set('content-range', `bytes ${start}-${end}/${size}`)
  }
  responseHeaders.set('content-length', String(end - start + 1n))
  return {status,responseHeaders,start,end}
}

export function createRangeAwareBytesResponse(request:Request, bytes:Buffer, headers:HeadersInit) {
  const {status,responseHeaders,start,end} = rangeHeaders(request,BigInt(bytes.length),headers)
  const body = request.method === 'HEAD' || status === 416 ? null : new Uint8Array(bytes.subarray(Number(start),Number(end+1n)))
  return new Response(body,{status,headers:responseHeaders})
}

/** Takes ownership of the open handle, including HEAD, invalid ranges and cancelled streams. */
export async function createRangeAwareFileResponse(request: Request, opened: { handle: FileHandle; size: bigint }, headers: HeadersInit, lifetime?: AbortSignal) {
  const { size, handle } = opened
  const {status,responseHeaders,start,end} = rangeHeaders(request,size,headers)
  if (request.method === 'HEAD' || size === 0n || status === 416) {
    await handle.close()
    return new Response(null, { status, headers: responseHeaders })
  }
  const signal = lifetime ? AbortSignal.any([request.signal, lifetime]) : request.signal
  const stream = handle.createReadStream({ signal, ...(status === 206 && { start: Number(start), end: Number(end) }) })
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, headers: responseHeaders })
}
