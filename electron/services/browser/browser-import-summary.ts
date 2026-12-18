// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { browserPlatform } from '../host/platform-composition'
import { app } from 'electron'
import type { HbsBrowserMethods } from '@hongbaoshu/frontend-api/plugin'
import { BrowserImportInspector } from './browser-data-importer'

export async function inspectBrowserImportSources(
  input: unknown,
  inspector: Pick<
    BrowserImportInspector,
    'listImportSources' | 'inspectImportSource'
  > = new BrowserImportInspector(
    browserPlatform.importRoot(process.env),
    path.join(app.getPath('userData'), 'import-temp'),
  ),
): Promise<HbsBrowserMethods['inspectImportSources']['output']> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('browser_request_invalid')
  const id = 'sourceId' in input ? input.sourceId : undefined
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) throw new Error('browser_import_source_invalid')
  const sources = (await inspector.listImportSources()).map(
    ({ id, browser, name, history, requiresElevationForAppBound }) => ({
      id,
      browser,
      name,
      history,
      requiresElevationForAppBound,
    }),
  )
  if (id === undefined) return { sources }
  if (!sources.some((source) => source.id === id)) throw new Error('browser_import_source_missing')
  const { passwords, cookies, history } = await inspector.inspectImportSource(id)
  const counts = ({ status, importable, appBound }: typeof passwords) => ({ status, importable, appBound })
  return {
    sources,
    inspection: {
      passwords: counts(passwords),
      cookies: counts(cookies),
      history: { status: history.status, records: history.records },
    },
  }
}
