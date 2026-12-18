// SPDX-License-Identifier: MPL-2.0
import { fork } from 'node:child_process'
import type { Create, CreateRaw } from 'sharp'

type ImageSource = { create: Create } | { pixels: Buffer; raw: CreateRaw } | Buffer
type Encoding =
  | { format: 'png' }
  | { format: 'jpeg'; orientation?: number }
  | { format: 'webp'; quality?: number }
  | { format: 'gif'; delay: number[] }
type Request =
  | { op: 'encode'; encoding: Encoding }
  | { op: 'pixels'; alpha: boolean }
  | { op: 'metadata' }

// Keep the fixture encoder and pixel assertions independent of the production
// image pipeline. Loading libvips in a Linux Electron test process can segfault.
async function execute(request: Request, input: ImageSource) {
  const { default: sharp } = await import('sharp')
  const image = Buffer.isBuffer(input) ? sharp(input)
    : 'pixels' in input ? sharp(input.pixels, { raw: input.raw }) : sharp(input)
  if (request.op === 'metadata') {
    const { width, height, format, pages } = await image.metadata()
    return { width, height, format, pages }
  }
  if (request.op === 'pixels') {
    if (request.alpha) image.ensureAlpha()
    return image.raw().toBuffer({ resolveWithObject: true })
  }
  const encoding = request.encoding
  switch (encoding.format) {
    case 'png': return image.png().toBuffer()
    case 'jpeg':
      image.jpeg()
      if (encoding.orientation !== undefined) image.withMetadata({ orientation: encoding.orientation })
      return image.toBuffer()
    case 'webp': return image.webp({ quality: encoding.quality }).toBuffer()
    case 'gif': return image.gif({ delay: encoding.delay }).toBuffer()
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Only accept the fixture operations sent by this module. Sharp checks the
// dimensions and encoder options when it creates the image.
function isFixtureMessage(value: unknown): value is { request: Request; create?: Create; raw?: CreateRaw } {
  if (!record(value) || !record(value.request)) return false
  const { request, create, raw } = value
  if (create !== undefined && !record(create)) return false
  if (raw !== undefined && !record(raw)) return false
  if (request.op === 'encode') {
    const encoding = request.encoding
    return record(encoding) && typeof encoding.format === 'string' && ['png', 'jpeg', 'webp', 'gif'].includes(encoding.format)
  }
  return request.op === 'metadata' || (request.op === 'pixels' && typeof request.alpha === 'boolean')
}

// Electron and the Node binary that started npm can have incompatible V8
// serializers. Send only JSON over IPC, with binary data on the stdio pipes.
if (import.meta.main) {
  if (process.versions.electron || !process.send) throw new Error('Image fixture worker requires plain Node IPC')
  const { buffer } = await import('node:stream/consumers')
  process.once('message', async (value: unknown) => {
    if (!isFixtureMessage(value)) throw new Error('Invalid image fixture request')
    const { request, create, raw } = value
    const bytes = await buffer(process.stdin)
    const result = await execute(request, create ? { create } : raw ? { pixels: bytes, raw } : bytes)
    if (Buffer.isBuffer(result)) process.stdout.write(result)
    else if ('data' in result) {
      process.send!(result.info)
      process.stdout.write(result.data)
    } else process.send!(result)
  })
}

async function run(request: Request, source: ImageSource) {
  if (process.platform !== 'linux' || !process.versions.electron) return execute(request, source)
  const worker = fork(import.meta.filename, [], {
    execPath: process.env.npm_node_execpath || 'node', execArgv: [], stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
  })
  return new Promise<unknown>((resolve, reject) => {
    let info: unknown
    const chunks: Buffer[] = []
    worker.once('error', reject)
    worker.once('message', value => { info = value })
    worker.stdout!.on('data', chunk => chunks.push(chunk)).once('error', reject)
    worker.stdin!.once('error', reject)
    worker.once('close', (code, signal) => {
      if (code !== 0) return reject(new Error(`Image fixture worker failed: ${signal ?? code}`))
      if (request.op === 'metadata') return resolve(info)
      const data = Buffer.concat(chunks)
      resolve(request.op === 'pixels' ? { data, info } : data)
    })
    worker.send({ request, create: 'create' in source ? source.create : undefined, raw: 'raw' in source ? source.raw : undefined })
    worker.stdin!.end(Buffer.isBuffer(source) ? source : 'pixels' in source ? source.pixels : undefined)
  })
}

export async function encodeFixture(source: ImageSource, encoding: Encoding = { format: 'png' }) {
  const value = await run({ op: 'encode', encoding }, source)
  if (!Buffer.isBuffer(value)) throw new Error('Expected fixture bytes')
  return value
}

export async function fixturePixels(source: Buffer, alpha = false) {
  const value = await run({ op: 'pixels', alpha }, source)
  if (!record(value) || !Buffer.isBuffer(value.data) || !record(value.info)) throw new Error('Expected decoded fixture pixels')
  const { width, height, channels } = value.info
  if (typeof width !== 'number' || typeof height !== 'number' || typeof channels !== 'number') throw new Error('Invalid pixel dimensions')
  return { data: value.data, info: { width, height, channels } }
}

export async function fixtureMetadata(source: Buffer) {
  const value = await run({ op: 'metadata' }, source)
  if (!record(value) || typeof value.width !== 'number' || typeof value.height !== 'number'
    || typeof value.format !== 'string') throw new Error('Expected image metadata')
  return value
}
