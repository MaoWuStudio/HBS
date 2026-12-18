#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Build-time acquisition only. Runtime loading never consults the network or PATH.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { unzipSync } = require('fflate')
const manifest = require('../../third_party/microsoft-conpty/manifest.json')
const cache = path.resolve(__dirname, '../..', 'build', 'native-vendor', 'conpty', manifest.version)
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex')

async function prepare(arch) {
  const artifacts = manifest.artifacts[arch]
  if (!artifacts) throw new Error('Unsupported ConPTY architecture')
  const destination = path.join(cache, arch)
  if (Object.entries(artifacts).every(([name, item]) => {
    const file = path.join(destination, name)
    return fs.existsSync(file) && !fs.lstatSync(file).isSymbolicLink()
      && digest(fs.readFileSync(file)) === item.sha256
  })) return
  fs.mkdirSync(destination, { recursive: true })
  const archive = path.join(cache, 'conpty.nupkg')
  let bytes = fs.existsSync(archive) ? fs.readFileSync(archive) : undefined
  if (!bytes || digest(bytes) !== manifest.sha256) {
    const response = await fetch(manifest.url)
    if (!response.ok) throw new Error(`ConPTY download failed: ${response.status}`)
    bytes = Buffer.from(await response.arrayBuffer())
    if (digest(bytes) !== manifest.sha256) throw new Error('ConPTY package digest mismatch')
    fs.writeFileSync(archive, bytes)
  }
  const entries = unzipSync(bytes, { filter: entry => Object.values(artifacts).some(item => item.entry === entry.name) })
  for (const [name, item] of Object.entries(artifacts)) {
    const content = entries[item.entry]
    if (!content || digest(content) !== item.sha256) throw new Error(`ConPTY artifact digest mismatch: ${name}`)
    fs.writeFileSync(path.join(destination, name), content)
  }
}

if (require.main === module) {
  prepare(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1 })
}
