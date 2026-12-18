// SPDX-License-Identifier: MPL-2.0
import { build } from 'esbuild'
import { copyFile, cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const source = path.join(root, 'extensions/airp-studio')
const output = path.join(root, 'build/extensions/airp-studio')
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
  ...['plugin.json', 'mcp.json', 'README.md'].map(name => copyFile(path.join(source, name), path.join(output, name))),
  ...['index.html', 'studio.css', 'icon.svg', 'icon-dark.svg'].map(name => copyFile(path.join(source, 'ui', name), path.join(output, 'ui', name))),
  cp(path.join(source, 'ui/skins'), path.join(output, 'ui/skins'), { recursive: true }),
  cp(path.join(source, 'docs'), path.join(output, 'docs'), { recursive: true }),
  cp(path.join(source, 'prompts'), path.join(output, 'prompts'), { recursive: true }),
])

const packages = new Set()
for (const metafile of [runtimeBundle.metafile, uiBundle.metafile]) {
  for (const input of Object.keys(metafile.inputs)) {
    const parts = path.resolve(root, input).split(path.sep)
    const index = parts.lastIndexOf('node_modules')
    if (index >= 0) packages.add(parts.slice(0, index + (parts[index + 1].startsWith('@') ? 3 : 2)).join(path.sep))
  }
}
const notices = []
for (const directory of [...packages].sort()) {
  const { name, version } = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'))
  const names = (await readdir(directory)).filter(file => /^(?:licen[sc]e|notice)(?:\.|$)/iu.test(file))
  if (!names.length) throw new Error('Missing license for ' + name)
  notices.push(name + '@' + version, ...await Promise.all(names.map(file => readFile(path.join(directory, file), 'utf8'))))
}
await writeFile(path.join(output, 'THIRD-PARTY-LICENSES.txt'), notices.join('\n\n'))
console.log(output)
