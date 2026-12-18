// SPDX-License-Identifier: MPL-2.0
import { mkdir, copyFile, writeFile, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const example = path.dirname(fileURLToPath(import.meta.url))

/** Output is the installable root; the source folder itself has an unbuilt entry. */
export async function buildMcpExample(destination = path.resolve(example, '../../../build/examples/mcp-only'), source = example) {
  await mkdir(path.join(destination, 'runtime'), { recursive: true })
  const result = await build({ absWorkingDir: source, entryPoints: ['src/server.mjs'], outfile: path.join(destination, 'runtime/server.cjs'),
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', legalComments: 'eof', metafile: true })
  for (const name of ['plugin.json', 'mcp.json', 'README.md']) await copyFile(path.join(source, name), path.join(destination, name))
  const dependencies = new Set(Object.keys(result.metafile.inputs).flatMap(input => {
    const parts = path.resolve(source, input).split(path.sep), offset = parts.lastIndexOf('node_modules')
    if (offset < 0) return []
    return [parts.slice(0, offset + (parts[offset + 1].startsWith('@') ? 3 : 2)).join(path.sep)]
  }))
  const licenses = await Promise.all([...dependencies].sort().map(async directory => {
    const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'))
    const names = (await readdir(directory)).filter(name => /^(license|licence|notice)(\.|$)/iu.test(name))
    if (!names.length) throw new Error(`Missing bundled dependency license: ${manifest.name}`)
    return `${manifest.name}@${manifest.version}\n${(await Promise.all(names.map(name => readFile(path.join(directory, name), 'utf8')))).join('\n')}`
  }))
  await writeFile(path.join(destination, 'THIRD-PARTY-LICENSES.txt'), licenses.join('\n\n'))
  return destination
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(await buildMcpExample(process.argv[2] && path.resolve(process.argv[2])))
}
