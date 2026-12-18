// SPDX-License-Identifier: MPL-2.0
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import type { HbsPluginUiModule } from '@hongbaoshu/frontend-api/plugin'

/** Only Host-built assets. A document URL can never select a local filesystem path. */
export class PluginUiResources {
  private readonly files = new Map<string, { file: string; mime: string }>()
  readonly modules: readonly HbsPluginUiModule[]

  constructor(root: string) {
    const available: HbsPluginUiModule[] = []
    for (const name of ['controls', 'calendar', 'prediction'] as const) {
      const base = path.join(root, 'v1', name)
      if (!existsSync(base + '.mjs') || !existsSync(base + '.css')) continue
      available.push(name)
      for (const ext of ['mjs', 'css']) {
        this.files.set('/__hbs-ui/v1/' + name + '.' + ext, {
          file: base + '.' + ext, mime: ext === 'css' ? 'text/css' : 'text/javascript',
        })
      }
    }
    this.modules = available
  }

  async read(pathname: string, head: boolean) {
    const resource = this.files.get(pathname)
    if (!resource) return
    const data = await fs.readFile(resource.file)
    return new Response(head ? null : data, { headers: {
      'content-type': resource.mime + '; charset=utf-8',
      'content-length': String(data.byteLength),
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    } })
  }
}
