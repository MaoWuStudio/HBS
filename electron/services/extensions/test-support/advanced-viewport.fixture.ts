// SPDX-License-Identifier: MPL-2.0
import { app, protocol } from 'electron'
import path from 'node:path'
import { strict as assert } from 'node:assert'
import { promises as fs } from 'node:fs'
import { ExtensionManager } from '../extension-manager'

const directory = process.argv[2]
app.setPath('userData', path.join(directory, 'electron'))
protocol.registerSchemesAsPrivileged([{ scheme: 'hbs-extension', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
app.on('window-all-closed', () => { /* Keep the fixture alive until the receipt is verified. */ })
app.whenReady().then(async () => {
  const manager = new ExtensionManager(path.join(directory, 'extensions'))
  const extension = await manager.installDirectory(path.join(directory, 'snapshot'))
  const doc = await manager.readAppDocument(extension.id, 'canvas')
  const receipt = await manager.advancedRequest(extension.id, 'canvas', doc.url, { type: 'viewport-snapshot:capture',
    request: { appId: 'canvas', width: 160, height: 120, deviceScaleFactor: 1.25, context: { fill: '#13a955' } } })
  assert(receipt && typeof receipt === 'object' && 'fileName' in receipt && typeof receipt.fileName === 'string')
  const png = await fs.readFile(path.join(directory, 'extensions', 'data', extension.id, 'mcp/media', receipt.fileName))
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16), 200)
  assert.equal(png.readUInt32BE(20), 150)
  const { nativeImage } = await import('electron')
  const pixel = nativeImage.createFromBuffer(png).toBitmap()
  assert.deepEqual([...pixel.subarray(0, 3)], [85, 169, 19], 'corner=' + pixel.subarray(0, 3).toString('hex') + ', center=' + pixel.subarray((75*200+100)*4, (75*200+100)*4+3).toString('hex'))
  await fs.writeFile(path.join(directory, 'snapshot-result'), 'snapshot-ok')
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
