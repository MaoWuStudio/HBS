// SPDX-License-Identifier: MPL-2.0
type Frame = { seconds: number; inverse: boolean }
type Motion = { draw(seconds: number, inverse: boolean): void }
let sharedWorker: Worker | undefined
const clients = new Set<(error: Error) => void>()

function animationWorker() {
  if (sharedWorker) return sharedWorker
  const worker = new Worker(new URL('./productLogoMotion.worker.ts', import.meta.url), { type: 'module' })
  worker.onerror = event => {
    if (sharedWorker !== worker) return
    sharedWorker = undefined
    worker.terminate()
    for (const fail of [...clients]) fail(new Error(event.message || 'Product logo worker failed'))
  }
  return sharedWorker = worker
}

export async function createActivityMotion(
  target: HTMLCanvasElement, size: number, first: Frame, signal: AbortSignal, onFailure: (error: Error) => void,
): Promise<Motion> {
  signal.throwIfAborted()
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    const { createProductLogoMotion } = await import('./productLogoMotion')
    signal.throwIfAborted()
    return createProductLogoMotion(target, size)
  }
  const context = target.getContext('2d')
  if (!context) throw new Error('The product activity mark requires a 2D canvas')
  const worker = animationWorker()
  const { port1, port2 } = new MessageChannel()
  return new Promise((resolve, reject) => {
    let ready = false, inFlight = true, closed = false
    let sent = first, pending: Frame | undefined
    const close = () => {
      if (closed) return
      closed = true
      clients.delete(fail)
      signal.removeEventListener('abort', abort)
      port1.postMessage(null)
      port1.close()
      if (clients.size === 0 && sharedWorker === worker) {
        sharedWorker = undefined
        worker.terminate()
      }
    }
    const abort = () => { close(); reject(signal.reason) }
    const fail = (error: Error) => { close(); if (ready) onFailure(error); else reject(error) }
    const draw = (seconds: number, inverse: boolean) => {
      if (closed) return
      if (inFlight) { pending = { seconds, inverse }; return }
      if (sent.seconds === seconds && sent.inverse === inverse) return
      sent = { seconds, inverse }
      inFlight = true
      port1.postMessage(sent)
    }
    port1.onmessage = ({ data }: MessageEvent<{ bitmap: ImageBitmap } | { error: string }>) => {
      if ('error' in data) { fail(new Error(data.error)); return }
      try {
        if (closed) return
        if (!ready) { target.width = size; target.height = size }
        context.clearRect(0, 0, size, size)
        context.drawImage(data.bitmap, 0, 0)
        inFlight = false
        if (!ready) { ready = true; resolve({ draw }) }
        if (pending) { const next = pending; pending = undefined; draw(next.seconds, next.inverse) }
      } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
      finally { data.bitmap.close() }
    }
    port1.onmessageerror = () => fail(new Error('Unreadable activity mark frame'))
    clients.add(fail)
    signal.addEventListener('abort', abort, { once: true })
    try { worker.postMessage({ port: port2, size, first }, [port2]) }
    catch (error) { port2.close(); fail(error instanceof Error ? error : new Error(String(error))) }
  })
}
