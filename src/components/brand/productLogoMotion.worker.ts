// SPDX-License-Identifier: MPL-2.0
import { createProductLogoMotion } from './productLogoMotion'

type Frame = { seconds: number; inverse: boolean }
self.onmessage = ({ data }: MessageEvent<{ port: MessagePort; size: number; first: Frame }>) => {
  const { port, size, first } = data
  const canvas = new OffscreenCanvas(size, size)
  let closed = false
  let motion: Awaited<ReturnType<typeof createProductLogoMotion>> | undefined
  function close() { closed = true; motion = undefined; port.close() }
  function fail(error: unknown) {
    if (!closed) port.postMessage({ error: String(error) })
    close()
  }
  function draw(frame: Frame) {
    if (!motion || closed) return
    try {
      motion.draw(frame.seconds, frame.inverse)
      const bitmap = canvas.transferToImageBitmap()
      port.postMessage({ bitmap }, [bitmap])
    } catch (error) { fail(error) }
  }
  port.onmessage = ({ data }: MessageEvent<Frame | null>) => { if (data) draw(data); else close() }
  void createProductLogoMotion(canvas, size).then(value => {
    if (closed) return
    motion = value
    draw(first)
  }, fail)
}
