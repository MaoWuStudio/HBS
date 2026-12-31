// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import { Readable } from 'node:stream'

import { resolveIssuedSessionImage } from './session-image-preview-capability'
import { openIssuedWorkbenchMediaPreview, resolveMemoryMediaPreview } from './workbench-media-preview-registry'

type ByteRange = Readonly<{ start: number; end: number }>

function parseSingleByteRange(value: string | null, byteLength: number): ByteRange | null | 'invalid' {
  if (value === null) return null
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value.trim())
  if (!match || byteLength <= 0) return 'invalid'

  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return 'invalid'
  if (rawStart === '') {
    const suffixLength = Number(rawEnd)
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'invalid'
    return Object.freeze({
      start: Math.max(0, byteLength - suffixLength),
      end: byteLength - 1,
    })
  }

  const start = Number(rawStart)
  const end = rawEnd === '' ? byteLength - 1 : Number(rawEnd)
  if (
    !Number.isSafeInteger(start)
    || !Number.isSafeInteger(end)
    || start < 0
    || end < start
    || start >= byteLength
  ) return 'invalid'
  return Object.freeze({ start, end: Math.min(end, byteLength - 1) })
}

function closeQuietly(descriptor: number) {
  try {
    fs.closeSync(descriptor)
  } catch {
    // The protocol response is already terminal.
  }
}

function unavailableResponse(status = 404) {
  return new Response(null, {
    status,
    headers: { 'cache-control': 'no-store' },
  })
}

function invalidRangeResponse(byteLength: number) {
  return new Response(null, {
    status: 416,
    headers: {
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      'content-range': `bytes */${byteLength}`,
    },
  })
}

async function sessionImageResponse(
  request: Request,
  preview: NonNullable<ReturnType<typeof resolveIssuedSessionImage>>,
  rendererOrigin?: string,
) {
  if (!rendererOrigin || request.headers.get('origin') !== rendererOrigin) return unavailableResponse()
  try {
    request.signal.throwIfAborted()
    const image = await preview.open()
    if (!image || request.signal.aborted) return unavailableResponse()
    const range = parseSingleByteRange(request.headers.get('range'), image.size)
    if (range === 'invalid') return invalidRangeResponse(image.size)
    const body = range ? image.slice(range.start, range.end + 1) : image
    const headers = new Headers({
      'accept-ranges': 'bytes',
      'access-control-allow-origin': rendererOrigin,
      'access-control-expose-headers': 'Accept-Ranges, Content-Length, Content-Range',
      'cache-control': 'private, max-age=31536000, immutable',
      'content-length': String(body.size),
      'content-security-policy': "default-src 'none'; sandbox",
      'content-type': image.type || 'application/octet-stream',
      'vary': 'Origin',
      'x-content-type-options': 'nosniff',
    })
    if (range) headers.set('content-range', `bytes ${range.start}-${range.end}/${image.size}`)
    const stream = request.method === 'HEAD' || body.size === 0 ? null : body.stream().pipeThrough(
      new TransformStream(), { signal: AbortSignal.any([request.signal, preview.owner]) },
    )
    return new Response(stream, { status: range ? 206 : 200, headers })
  } catch {
    return unavailableResponse()
  }
}

/**
 * Serves only opaque, Main-issued preview capabilities. No path is accepted
 * from the Renderer and the opened file identity is revalidated per request.
 */
export function createWorkbenchMediaProtocolHandler(rendererOrigin?: string, sessionImageOrigin = rendererOrigin) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, {
        status: 405,
        headers: {
          allow: 'GET, HEAD',
          'cache-control': 'no-store',
        },
      })
    }
    const sessionImage = resolveIssuedSessionImage(request.url)
    if (sessionImage) return sessionImageResponse(request, sessionImage, sessionImageOrigin)
    const opened = resolveMemoryMediaPreview(request.url) ?? await openIssuedWorkbenchMediaPreview(request.url)
    if (!opened) return unavailableResponse()

    const range = parseSingleByteRange(request.headers.get('range'), opened.byteLength)
    if (range === 'invalid') {
      if ('descriptor' in opened) closeQuietly(opened.descriptor)
      return invalidRangeResponse(opened.byteLength)
    }

    const start = range?.start ?? 0
    const end = range?.end ?? Math.max(0, opened.byteLength - 1)
    const contentLength = opened.byteLength === 0 ? 0 : end - start + 1
    const headers = new Headers({
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      'content-length': String(contentLength),
      'content-type': opened.mimeType,
    })
    // PDF.js and thumbnail derivation read the same issued capability as the native viewer. Only the
    // configured application origin can read its body; no filesystem authority is added.
    const requestOrigin = request.headers.get('origin')
    const allowedOrigin = rendererOrigin
      ? requestOrigin === rendererOrigin
        ? rendererOrigin
        : rendererOrigin === 'null' && sessionImageOrigin === 'file://' && requestOrigin === 'file://'
          ? 'file://'
          : undefined
      : undefined
    if (allowedOrigin) {
      headers.set('access-control-allow-origin', allowedOrigin)
      headers.set('access-control-expose-headers', 'Accept-Ranges, Content-Length, Content-Range')
      headers.set('vary', 'Origin')
    }
    if (opened.displayName) {
      const name = encodeURIComponent(opened.displayName).replace(/[!'()*]/gu, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
      headers.set('content-disposition', `inline; filename*=UTF-8''${name}`)
    }
    if (range) headers.set('content-range', `bytes ${start}-${end}/${opened.byteLength}`)

    if (request.method === 'HEAD' || opened.byteLength === 0) {
      if ('descriptor' in opened) closeQuietly(opened.descriptor)
      return new Response(null, { status: range ? 206 : 200, headers })
    }

    if ('bytes' in opened) {
      return new Response(Uint8Array.from(opened.bytes.subarray(start, end + 1)), { status: range ? 206 : 200, headers })
    }
    const stream = fs.createReadStream(opened.absolutePath ?? '', {
      fd: opened.descriptor,
      autoClose: true,
      signal: request.signal,
      start,
      end,
    })
    return new Response(Readable.toWeb(stream) as unknown as BodyInit, {
      status: range ? 206 : 200,
      headers,
    })
  }
}
