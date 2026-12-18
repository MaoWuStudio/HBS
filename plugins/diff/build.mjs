// SPDX-License-Identifier: MPL-2.0
import { build } from 'esbuild'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
export async function buildDiffPlugin(destination = path.resolve(root, '../../build/plugins/diff')) {
  await fs.mkdir(path.join(destination, 'ui'), { recursive: true })
  await build({ absWorkingDir: root, entryPoints: ['src/main.tsx'], outfile: path.join(destination, 'ui/main.js'),
    loader: { '.png': 'dataurl', '.ttf': 'dataurl' }, minify: true, bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', tsconfig: path.join(root, 'tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'public-package-boundary', setup(builder) {
      builder.onResolve({ filter: /^@\/|^@shared\/|^electron$|^node:/ }, args => ({ errors: [{ text: `Plugin cannot import Host implementation: ${args.path}` }] }))
    } }],
  })
  await fs.copyFile(path.join(root, 'plugin.json'), path.join(destination, 'plugin.json'))
  const hbsMeta = JSON.parse(await fs.readFile(path.join(root, 'plugin.json'), 'utf8'))?.extensions?.['com.hongbaoshu']
  for (const icon of [hbsMeta?.icon, hbsMeta?.iconDark]) {
    if (typeof icon === 'string' && icon) { await fs.mkdir(path.dirname(path.join(destination, icon)), { recursive: true }); await fs.copyFile(path.join(root, icon), path.join(destination, icon)) }
  }
  await fs.writeFile(path.join(destination, 'ui/index.html'), '<meta charset="utf-8"><link rel="stylesheet" href="main.css"><div id="root"></div><script src="main.js"></script>')
  await fs.cp(path.join(root, 'ui/i18n'), path.join(destination, 'ui/i18n'), { recursive: true })
  await fs.copyFile(path.join(root, 'README.md'), path.join(destination, 'README.md'))
  await fs.copyFile(path.join(root, '../../src/assets/icons/LICENSES-icons.md'), path.join(destination, 'LICENSES-icons.md'))
  return destination
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(await buildDiffPlugin())
