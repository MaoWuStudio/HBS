// SPDX-License-Identifier: MPL-2.0
export const sceneFormats = ['glb', 'gltf', 'obj', 'stl', 'ply'] as const
export type SceneFormat = typeof sceneFormats[number]

export function sceneFormat(path: string): SceneFormat | undefined {
  const lower = path.toLowerCase()
  return sceneFormats.find(extension => lower.endsWith('.' + extension))
}

export interface ScenePacket {
  format: SceneFormat
  bytes: Uint8Array
  revision: string
  resources: { uri: string; bytes: Uint8Array }[]
  bundleRevision: string
}

function sceneJson(bytes: Uint8Array, binary: boolean) {
  const decoder = new TextDecoder()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let json = bytes
  if (binary) {
    if (bytes.length < 20 || decoder.decode(bytes.subarray(0,4)) !== 'glTF' || view.getUint32(4,true) !== 2
      || view.getUint32(8,true) !== bytes.length || decoder.decode(bytes.subarray(16,20)) !== 'JSON') throw new Error('scene_invalid_glb')
    const size = view.getUint32(12,true)
    if (size % 4 || size > bytes.length - 20) throw new Error('scene_invalid_glb')
    json = bytes.subarray(20, 20 + size)
  }
  const data: unknown = JSON.parse(decoder.decode(json).replace(/^\uFEFF/u, ''))
  if (!data || typeof data !== 'object') throw new Error('scene_invalid_gltf')
  return data
}

function resourceUris(data: object) {
  const uris = new Set<string>()
  for (const group of ['buffers', 'images']) {
    const list: unknown = Reflect.get(data, group)
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      const uri: unknown = entry?.uri
      if (typeof uri !== 'string' || uri.startsWith('data:')) continue
      const local = decodeURIComponent(uri)
      if (/^\/|[\\:?#\0\r\n]/u.test(local) || local.split('/').includes('..')) throw new Error('scene_external_resource')
      uris.add(uri)
    }
  }
  return uris
}

export function sceneResourceUris(bytes: Uint8Array, binary: boolean) {
  return resourceUris(sceneJson(bytes, binary))
}

/** Generated GLBs are independent artifacts. Never let an untrusted generated
 * buffer or texture bind to an existing neighbour of the destination file. */
export function validateGeneratedGlb(bytes: Uint8Array): void {
  const data = sceneJson(bytes, true)
  if (resourceUris(data).size) throw new Error('scene_external_resource')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const fail = (): never => { throw new Error('scene_invalid_glb') }
  if (!('asset' in data) || !data.asset || typeof data.asset !== 'object'
    || !('version' in data.asset) || data.asset.version !== '2.0'
    || !('meshes' in data) || !Array.isArray(data.meshes) || !data.meshes.length) fail()
  let binLength: number | undefined
  let offset = 20 + view.getUint32(12, true)
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) fail()
    const size = view.getUint32(offset, true)
    const kind = view.getUint32(offset + 4, true)
    if (size % 4 || offset + 8 + size > bytes.length || kind === 0x4e4f534a) fail()
    if (kind === 0x004e4942) {
      if (binLength !== undefined) fail()
      binLength = size
    }
    offset += size + 8
  }
  const buffers: unknown = Reflect.get(data, 'buffers')
  if (!Array.isArray(buffers) || !buffers.length) return fail()
  const sizes = buffers.map((buffer: unknown, index) => {
    if (!buffer || typeof buffer !== 'object') return fail()
    const length: unknown = Reflect.get(buffer, 'byteLength')
    const uri: unknown = Reflect.get(buffer, 'uri')
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length <= 0) return fail()
    if (uri === undefined) {
      if (index || binLength === undefined || binLength < length || binLength - length > 3) fail()
    } else if (typeof uri !== 'string' || !uri.startsWith('data:')) fail()
    return length
  })
  const views: unknown = Reflect.get(data, 'bufferViews')
  if (views !== undefined && !Array.isArray(views)) fail()
  if (Array.isArray(views)) for (const entry of views as unknown[]) {
    if (!entry || typeof entry !== 'object') return fail()
    const buffer: unknown = Reflect.get(entry, 'buffer')
    const start: unknown = Reflect.get(entry, 'byteOffset') ?? 0
    const size: unknown = Reflect.get(entry, 'byteLength')
    if (typeof buffer !== 'number' || !Number.isSafeInteger(buffer) || sizes[buffer] === undefined
      || typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0
      || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || start + size > sizes[buffer]!) fail()
  }
}
