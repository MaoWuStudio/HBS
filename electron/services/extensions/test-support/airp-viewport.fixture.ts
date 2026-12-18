// SPDX-License-Identifier: MPL-2.0
import { app, nativeImage, protocol } from 'electron'
import { strict as assert } from 'node:assert'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { ExtensionManager } from '../extension-manager'

const directory = process.argv[2], bundle = process.argv[3]
app.setPath('userData', path.join(directory, 'electron'))
protocol.registerSchemesAsPrivileged([{ scheme: 'hbs-extension', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
app.on('window-all-closed', () => { })
app.whenReady().then(async () => {
  const root = path.join(directory, 'capture-extensions'), manager = new ExtensionManager(root)
  const owner = await manager.installDirectory(bundle), doc = await manager.readAppDocument(owner.id, 'hub')
  const capture = async (summary: object) => {
    const r = await manager.advancedRequest(owner.id, 'hub', doc.url, { type: 'viewport-snapshot:capture', request: { appId: 'hub', width: 390, height: 500, context: { summary } } })
    assert(r && typeof r === 'object' && 'fileName' in r && typeof r.fileName === 'string')
    const bytes = await fs.readFile(path.join(root, 'data', owner.id, 'mcp/media', r.fileName))
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.deepEqual(nativeImage.createFromBuffer(bytes).getSize(), { width: 390, height: 500 })
    return r.fileName
  }
  const stage = await capture({ node: { name: 'A3 教学楼' }, clock: { light: '午后' }, lines: [{ text: '走廊里很安静。' }] })
  const device = await capture({ device: { name: '随身手机', network: '5G', battery: 87, skin: 'ios', apps: ['im', 'map'] } })
  assert.notEqual(stage, device, 'The offline document must paint the supplied perspective before capture.')
  manager.closeAppDocument(owner.id, 'hub', doc.url)
  app.exit(0)
}).catch(error => {
  console.error(error);
  app.exit(1)
})
