// SPDX-License-Identifier: MPL-2.0
import { build } from 'esbuild'
import { zipSync } from 'fflate'
import { access, copyFile, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const source = path.join(root, 'extensions/video-studio')
const output = path.join(root, 'build/extensions/video-studio')
const shouldZip = process.argv.includes('--zip')

await rm(output, { recursive: true, force: true })
await mkdir(path.join(output, 'runtime'), { recursive: true })
await mkdir(path.join(output, 'ui'), { recursive: true })

const runtimeBundle = await build({
  absWorkingDir: root,
  entryPoints: [path.join(source, 'runtime/src/server.ts')],
  outfile: path.join(output, 'runtime/server.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['node:*'],
  legalComments: 'eof',
  metafile: true,
})

const uiBundle = await build({
  absWorkingDir: root,
  entryPoints: [path.join(source, 'ui/src/main.ts')],
  outfile: path.join(output, 'ui/bootstrap.mjs'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  legalComments: 'eof',
  metafile: true,
})

await Promise.all([
  ...['plugin.json', 'mcp.json', 'README.md'].map(name =>
    copyFile(path.join(source, name), path.join(output, name)),
  ),
  ...['index.html', 'video-studio.css', 'icon.svg', 'icon-dark.svg'].map(name =>
    copyFile(path.join(source, 'ui', name), path.join(output, 'ui', name)),
  ),
  cp(path.join(source, 'prompts'), path.join(output, 'prompts'), { recursive: true }),
  access(path.join(source, 'ui/i18n'))
    .then(() => cp(path.join(source, 'ui/i18n'), path.join(output, 'ui/i18n'), { recursive: true }))
    .catch(() => {}),
])

const packages = new Set()
for (const metafile of [runtimeBundle.metafile, uiBundle.metafile]) {
  for (const input of Object.keys(metafile.inputs)) {
    const parts = path.resolve(root, input).split(path.sep)
    const index = parts.lastIndexOf('node_modules')
    if (index >= 0 && parts[index + 1]) {
      const span = parts[index + 1].startsWith('@') ? 3 : 2
      if (index + span <= parts.length) {
        packages.add(parts.slice(0, index + span).join(path.sep))
      }
    }
  }
}

const notices = []
for (const directory of [...packages].sort()) {
  const { name, version } = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'))
  const names = (await readdir(directory))
    .filter(file => /^(?:licen[sc]e|notice)(?:\.|$)/iu.test(file))
    .sort()
  if (!names.length) throw new Error('Missing license for ' + name)
  notices.push(
    name + '@' + version,
    ...await Promise.all(names.map(file => readFile(path.join(directory, file), 'utf8'))),
  )
}
await writeFile(path.join(output, 'THIRD-PARTY-LICENSES.txt'), notices.join('\n\n') + '\n', 'utf8')
console.log(output)

if (shouldZip) {
  const manifest = JSON.parse(await readFile(path.join(source, 'plugin.json'), 'utf8'))
  const version = typeof manifest.version === 'string' && manifest.version.trim()
    ? manifest.version.trim()
    : '0.1.0'
  const zipPath = path.join(root, 'build/extensions', `hbs-video-studio-${version}.zip`)
  const entries = {}

  async function collectFiles(currentDir, prefix) {
    const dirents = (await readdir(currentDir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of dirents) {
      const fullPath = path.join(currentDir, entry.name)
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await collectFiles(fullPath, relPath)
      } else if (entry.isFile()) {
        entries[relPath] = new Uint8Array(await readFile(fullPath))
      }
    }
  }

  await collectFiles(output, '')
  const archiveBytes = zipSync(entries, { level: 6 })
  await writeFile(zipPath, archiveBytes)
  console.log(zipPath)
}
