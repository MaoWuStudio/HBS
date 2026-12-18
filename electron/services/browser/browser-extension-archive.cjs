// SPDX-License-Identifier: MPL-2.0
const fs = require('node:fs/promises')
const { createRequire } = require('node:module')
const { types } = require('node:util')
const { Worker } = require('node:worker_threads')

// The Host pins the selected file before transferring its handle. The worker
// exposes the central directory attributes before any entry becomes a file.
const archiveWorker = String.raw`
  const { parentPort, workerData } = require('node:worker_threads')
  const { createHash, createPublicKey, createVerify } = require('node:crypto')
  function invalid() { throw new Error('扩展 CRX 格式或签名无效。') }

  // CRX3 uses protobuf. Ignore unknown fields, but never accept a truncated
  // field or choose between conflicting copies of a signed value.
  function fields(buffer) {
    let at = 0
    const result = new Map()
    const number = () => {
      let value = 0
      for (let scale = 1; at < buffer.length && scale <= 2 ** 63; scale *= 128) {
        const byte = buffer[at++]
        value += (byte & 127) * scale
        if (!(byte & 128)) return value
      }
      invalid()
    }
    while (at < buffer.length) {
      const tag = number(), field = Math.floor(tag / 8)
      if (!field || tag > 0xffffffff) invalid()
      switch (tag % 8) {
        case 0: number(); break
        case 1: at += 8; break
        case 2: {
          const size = number()
          if (size > buffer.length - at) invalid()
          if (!result.has(field)) result.set(field, [])
          result.get(field).push(buffer.subarray(at, at + size))
          at += size
          break
        }
        case 5: at += 4; break
        default: invalid()
      }
      if (at > buffer.length) invalid()
    }
    return result
  }
  function one(message, field) {
    const values = message.get(field)
    if (values?.length !== 1 || !values[0].length) invalid()
    return values[0]
  }
  function verifyArchive(bytes) {
    if (bytes.length < 12) invalid()
    const version = bytes.readUInt32LE(4), size = bytes.readUInt32LE(8)
    if (version === 2 && bytes.length >= 16) {
      const start = 16 + size + bytes.readUInt32LE(12)
      if (start >= bytes.length) invalid()
      const key = bytes.subarray(16, 16 + size)
      const publicKey = createPublicKey({ key, format: 'der', type: 'spki' })
      const archive = bytes.subarray(start)
      if (publicKey.asymmetricKeyType !== 'rsa' || !createVerify('sha1').update(archive).verify(publicKey, bytes.subarray(16 + size, start))) invalid()
      return { key, archive }
    }
    if (version !== 3 || 12 + size >= bytes.length) invalid()
    const header = fields(bytes.subarray(12, 12 + size)), archive = bytes.subarray(12 + size)
    const signed = one(header, 10000), id = one(fields(signed), 1)
    const length = Buffer.alloc(4)
    length.writeUInt32LE(signed.length)
    let developerKey
    for (const tag of [2, 3]) {
      for (const proof of header.get(tag) ?? []) {
        const parts = fields(proof), key = one(parts, 1)
        const publicKey = createPublicKey({ key, format: 'der', type: 'spki' })
        if (publicKey.asymmetricKeyType !== (tag === 2 ? 'rsa' : 'ec')) invalid()
        const signature = createVerify('sha256').update('CRX3 SignedData\x00').update(length).update(signed).update(archive)
        if (!signature.verify(publicKey, one(parts, 2))) invalid()
        if (createHash('sha256').update(key).digest().subarray(0, 16).equals(id)) developerKey = key
      }
    }
    if (!developerKey) invalid()
    return { key: developerKey, archive }
  }
  async function decode() {
    let bytes
    try { bytes = await workerData.archive.readFile() } finally { await workerData.archive.close() }
    const digest = require('node:crypto').createHash('sha256').update(bytes).digest('hex')
    if (workerData.expectedDigest && workerData.expectedDigest !== digest) throw new Error('所选扩展 ZIP 已更改，请重新选择。')
    let crxKey
    if (bytes.subarray(0, 4).equals(Buffer.from('Cr24'))) {
      try {
        const verified = verifyArchive(bytes)
        crxKey = verified.key.toString('base64')
        bytes = verified.archive
      } catch { invalid() }
    } else if (workerData.crx) invalid()
    const zip = await require(workerData.decoder).fromBufferPromise(bytes, { strictFileNames: true })
    const { arrayBuffer } = require('node:stream/consumers')
    // Picker previews use manifest, locale and image files. Keep every name for conflict checks.
    const previewAsset = /(?:^|\/)manifest\.json$|(?:^|\/)_locales\/[^/]+\/messages\.json$|\.(?:png|jpe?g|webp|gif)$/iu
    const entries = []
    try {
      for await (const entry of zip.eachEntry()) {
        if (((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000 || (entry.externalFileAttributes & 0x400)) {
          throw new Error('扩展包不能包含符号链接。')
        }
        const skipData = entry.fileName.endsWith('/') || (workerData.preview && !previewAsset.test(entry.fileName))
        const data = skipData ? null : new Uint8Array(await arrayBuffer(await zip.openReadStreamPromise(entry)))
        entries.push([entry.fileName, data])
      }
    } finally { zip.close() }
    parentPort.postMessage({ entries, digest, crxKey }, entries.flatMap(([, value]) => value ? [value.buffer] : []))
  }
  void decode().catch(error => { setImmediate(() => { throw error }) })
`

async function readChromeArchiveEntries(filename, { expectedDigest, preview = false }) {
  const archive = await fs.open(filename, 'r')
  let worker
  try {
    worker = new Worker(archiveWorker, {
      eval: true, workerData: { archive, crx: /\.crx$/iu.test(filename), expectedDigest, preview, decoder: createRequire(__filename).resolve('yauzl') }, transferList: [archive],
    })
  } catch (error) {
    await archive.close()
    throw error
  }
  return new Promise((resolve, reject) => {
    const exited = (code) => reject(new Error(`扩展 ZIP 解包进程已退出（${code}）。`))
    worker.once('error', reject)
    worker.once('exit', exited)
    worker.once('message', (result) => {
      worker.off('exit', exited)
      if (typeof result?.digest !== 'string' || !Array.isArray(result.entries) || !result.entries.every(entry =>
        Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string'
        && (entry[1] === null || types.isUint8Array(entry[1])))) {
        reject(new Error('扩展 ZIP 解包结果无效。'))
      } else resolve(result)
    })
  })
}

module.exports = { readChromeArchiveEntries }
