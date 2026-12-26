// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildKitWorker } from './collabora/build-kit.mjs'

const root = path.dirname(fileURLToPath(import.meta.url))
export async function buildOfficePlugin(destination = path.resolve(root, '../../build/plugins/office')) {
  const worker = await buildKitWorker()
  await fs.mkdir(destination, { recursive: true })
  await fs.copyFile(path.join(root, 'plugin.json'), path.join(destination, 'plugin.json'))
  const hbsMeta = JSON.parse(await fs.readFile(path.join(root, 'plugin.json'), 'utf8'))?.extensions?.['com.hongbaoshu']
  for (const icon of [hbsMeta?.icon, hbsMeta?.iconDark]) {
    if (typeof icon === 'string' && icon) { await fs.mkdir(path.dirname(path.join(destination, icon)), { recursive: true }); await fs.copyFile(path.join(root, icon), path.join(destination, icon)) }
  }
  await fs.copyFile(path.join(root, 'README.md'), path.join(destination, 'README.md'))
  for (const name of ['word', 'excel', 'powerpoint', 'pdf']) {
    const target = path.join(destination, 'skills', name)
    await fs.mkdir(target, { recursive: true })
    await fs.cp(path.join(root, 'skills', name), target, { recursive: true })
    const scripts = path.resolve(target, 'scripts')
    if (path.dirname(scripts) !== path.resolve(target)) throw new Error('Office helper output escaped its skill')
    await fs.rm(scripts, { recursive: true, force: true })
    await fs.cp(path.join(root, 'runtime'), scripts, { recursive: true, filter: source => !source.split(path.sep).includes('__pycache__') && !source.endsWith('.pyc') })
    if (worker && name !== 'pdf') await fs.writeFile(path.join(scripts, 'hbs_artifact', 'hbs-office-kit.exe'), worker)
  }
  return destination
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(await buildOfficePlugin())
