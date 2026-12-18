// SPDX-License-Identifier: MPL-2.0
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(root, '../..')

async function copyRichMarkdownVendorAssets(destination) {
  const vendorRoot = path.join(destination, 'ui/vendor')
  const katexDir = path.join(vendorRoot, 'katex')
  const katexFontsDir = path.join(katexDir, 'fonts')
  await mkdir(katexFontsDir, { recursive: true })
  await cp(path.join(root, '../shared/rich-markdown.css'), path.join(vendorRoot, 'rich-markdown.css'))

  const katexPkgDir = path.join(repoRoot, 'node_modules/katex')
  const katexCssRaw = await readFile(path.join(katexPkgDir, 'dist/katex.min.css'), 'utf8')
  const katexCss = katexCssRaw.replace(
    /,url\(fonts\/[^)]+\.woff\)\s*format\("woff"\),url\(fonts\/[^)]+\.ttf\)\s*format\("truetype"\)/gu,
    '',
  )
  await writeFile(path.join(katexDir, 'katex.min.css'), katexCss, 'utf8')
  await cp(path.join(katexPkgDir, 'LICENSE'), path.join(katexDir, 'LICENSE'))
  const fontFiles = await readdir(path.join(katexPkgDir, 'dist/fonts'))
  for (const fontFile of fontFiles) {
    if (!fontFile.endsWith('.woff2')) continue
    await cp(path.join(katexPkgDir, 'dist/fonts', fontFile), path.join(katexFontsDir, fontFile))
  }
}

export async function buildSecretaryPlugin(destination = path.resolve(root, '../../build/plugins/secretary')) {
  await mkdir(destination, { recursive: true })
  for (const name of ['plugin.json', 'ui', 'skills']) await cp(path.join(root, name), path.join(destination, name), { recursive: true })
  await copyRichMarkdownVendorAssets(destination)
  await build({ entryPoints: [path.join(root, 'ui/secretary.mjs')], outfile: path.join(destination, 'ui/secretary.mjs'), inject: [path.join(root, '../shared/workbench-shortcuts.ts')], bundle: true, format: 'esm', platform: 'browser', legalComments: 'inline' })
  for (const retired of ['card.html', 'manage.html', 'spaces.mjs', 'space-accounts.mjs', 'space-devices.mjs', 'space-map.mjs', 'space-map-3d.mjs', 'space-network.mjs', 'groups.mjs', 'inspection.mjs', 'moments.mjs', 'moment-publisher.mjs']) await rm(path.join(destination, 'ui', retired), { force: true })
  return destination
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(await buildSecretaryPlugin())
