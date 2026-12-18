// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

/** Keep the PDF renderer's fonts/decoders local in both dev and packaged builds. */
export function pdfPreviewAssets(): Plugin {
  const root = path.resolve('node_modules/pdfjs-dist')
  const files = ['LICENSE', ...['cmaps', 'standard_fonts', 'wasm', 'iccs', 'web/images'].flatMap(directory => fs.readdirSync(path.join(root, directory)).map(name => `${directory}/${name}`))]
  const allowed = new Set(files)
  return {
    name: 'hbs-pdf-preview-assets',
    configureServer(server) {
      server.middlewares.use('/pdf-preview', (request, response, next) => {
        const file = request.url?.split('?')[0]?.slice(1)
        if (!file || !allowed.has(file)) { next(); return }
        response.setHeader('Content-Type', file.endsWith('.wasm') ? 'application/wasm' : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.gif') ? 'image/gif' : 'application/octet-stream')
        fs.createReadStream(path.join(root, file)).pipe(response)
      })
    },
    generateBundle() {
      for (const file of files) this.emitFile({ type: 'asset', fileName: `pdf-preview/${file}`, source: fs.readFileSync(path.join(root, file)) })
    },
  }
}
