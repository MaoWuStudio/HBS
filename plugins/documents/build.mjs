// SPDX-License-Identifier: MPL-2.0
import { build } from 'esbuild'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
export async function buildDocumentsCandidate(destination = path.resolve(root, '../../build/plugins/documents')) {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'plugin.json'), 'utf8'))
  await fs.mkdir(path.join(destination, 'ui'), { recursive: true })
  await build({ absWorkingDir: root, entryPoints: ['src/main.tsx'], outfile: path.join(destination, 'ui/main.js'),
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', tsconfig: path.join(root, 'tsconfig.json'),
    loader: { '.woff2': 'file', '.woff': 'file', '.ttf': 'file', '.svg': 'dataurl' }, assetNames: 'assets/[name]-[hash]',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'public-package-boundary', setup(builder) {
      builder.onResolve({ filter: /^@\/|^@shared\/|electron|^node:/ }, args => ({ errors: [{ text: `Plugin cannot import Host implementation: ${args.path}` }] }))
    } }],
  })
  await fs.writeFile(path.join(destination, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n')
  const hbsMeta = manifest?.extensions?.['com.hongbaoshu']
  for (const icon of [hbsMeta?.icon, hbsMeta?.iconDark]) {
    if (typeof icon === 'string' && icon) { await fs.mkdir(path.dirname(path.join(destination, icon)), { recursive: true }); await fs.copyFile(path.join(root, icon), path.join(destination, icon)) }
  }
  await fs.writeFile(path.join(destination, 'ui/index.html'), '<meta charset="utf-8"><link rel="stylesheet" href="main.css"><div id="root"></div><script src="main.js"></script>')
  await fs.cp(path.join(root, 'ui/i18n'), path.join(destination, 'ui/i18n'), { recursive: true })
  await fs.copyFile(path.join(root, 'README.md'), path.join(destination, 'README.md'))
  return destination
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(await buildDocumentsCandidate())
