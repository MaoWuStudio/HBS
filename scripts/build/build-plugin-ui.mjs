// SPDX-License-Identifier: MPL-2.0
import { build } from 'esbuild'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
export async function buildPluginUi(destination = path.join(root, 'build/plugin-ui')) {
  const source = path.join(root, 'src/components/ui/portable')
  await build({
    entryPoints: ['controls', 'calendar', 'prediction'].map(name => path.join(source, name + '.ts')),
    outdir: path.join(destination, 'v1'), outExtension: { '.js': '.mjs' },
    platform: 'browser', target: 'es2022', format: 'esm', bundle: true,
    minify: true, legalComments: 'inline',
  })
  return destination
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(await buildPluginUi())
