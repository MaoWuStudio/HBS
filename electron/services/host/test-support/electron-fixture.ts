// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'esbuild'

// Embedded Main entry points need a quoted module specifier, including on Windows.
export const hostLocationModule = JSON.stringify(path.resolve('electron/services/host/host-pinned-app-location.ts'))

export const fixtureRawSources: Plugin = {
  name: 'fixture-raw-sources',
  setup(builder) {
    builder.onResolve({ filter: /\?raw$/ }, args => ({
      path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'fixture-raw',
    }))
    builder.onLoad({ filter: /.*/, namespace: 'fixture-raw' }, async args => ({
      contents: await fs.readFile(args.path, 'utf8'), loader: 'text',
    }))
  },
}
