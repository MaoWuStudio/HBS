// SPDX-License-Identifier: MPL-2.0
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function downloadArtifact(cache, { filename, sha256: expected, url }) {
  if (!filename || path.basename(filename) !== filename || !/^[a-f0-9]{64}$/u.test(expected)) {
    throw new Error('Invalid locked artifact')
  }
  fs.mkdirSync(cache, { recursive: true })
  const destination = path.join(cache, filename)
  if (fs.existsSync(destination) && sha256(fs.readFileSync(destination)) === expected) return destination
  console.log('[native-vendor] ' + filename)
  const response = await fetch(url)
  if (!response.ok) throw new Error('Artifact download failed: ' + filename + ' (' + response.status + ')')
  const bytes = Buffer.from(await response.arrayBuffer())
  if (sha256(bytes) !== expected) throw new Error('Artifact checksum mismatch: ' + filename)
  const temporary = destination + '.' + randomUUID()
  fs.writeFileSync(temporary, bytes, { flag: 'wx' })
  fs.renameSync(temporary, destination)
  return destination
}

module.exports = { downloadArtifact }
