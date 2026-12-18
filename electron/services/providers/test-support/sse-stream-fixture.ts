// SPDX-License-Identifier: MPL-2.0

export function createSseResponse(
  frames: readonly unknown[],
  init: ResponseInit = {},
): Response {
  const payload = frames.map((frame) => `data: ${JSON.stringify(frame)}\r\n\r\n`).join('')
  return createRawSseResponse([payload], init)
}

export function createRawSseResponse(
  chunks: readonly string[],
  init: ResponseInit = {},
): Response {
  const encoder = new TextEncoder()
  const headers = new Headers(init.headers)
  if (!headers.has('content-type')) {
    headers.set('content-type', 'text/event-stream')
  }
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk))
        }
        controller.close()
      },
    }),
    {
      status: init.status ?? 200,
      statusText: init.statusText,
      headers,
    },
  )
}

export async function* createAsyncStream<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item
  }
}
