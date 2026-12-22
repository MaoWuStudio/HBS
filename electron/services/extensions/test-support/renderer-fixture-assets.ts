// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import type { Plugin } from 'esbuild'

// These frames load shared UI modules but never mount the Monaco file editor.
export const rendererFixtureAssets: Plugin = {
  name: 'renderer-fixture-assets',
  setup(builder) {
    // Vite loads these modules in a worker/worklet global, never in the page.
    builder.onResolve({ filter: /\?worker&url$/ }, async args => {
      const resolved = await builder.resolve(args.path.split('?')[0]!, { kind: args.kind, resolveDir: args.resolveDir })
      return resolved.errors.length ? { errors: resolved.errors }
        : { path: resolved.path + '.js', namespace: 'vite-worker-url', pluginData: resolved.path }
    })
    builder.onLoad({ filter: /.*/, namespace: 'vite-worker-url' }, async args => {
      const worker = await builder.esbuild.build({
        entryPoints: [args.pluginData], bundle: true, platform: 'browser', format: 'esm', write: false,
      })
      return { contents: worker.outputFiles[0]!.contents, loader: 'file' }
    })
    builder.onResolve({ filter: /\?url$/ }, async args => {
      const resolved = await builder.resolve(args.path.slice(0, -4), { kind: args.kind, resolveDir: args.resolveDir })
      return resolved.errors.length ? { errors: resolved.errors } : { path: resolved.path, namespace: 'vite-url-asset' }
    })
    builder.onLoad({ filter: /.*/, namespace: 'vite-url-asset' }, async args => ({
      contents: await fs.readFile(args.path), loader: 'file',
    }))
    builder.onResolve({ filter: /\?worker$/ }, args => ({ path: args.path, namespace: 'unused-editor-worker' }))
    builder.onLoad({ filter: /.*/, namespace: 'unused-editor-worker' }, () => ({
      contents: 'export default class { constructor() { throw new Error("Unexpected editor worker in extension fixture") } }',
      loader: 'js',
    }))
  },
}
