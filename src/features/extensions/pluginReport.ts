// SPDX-License-Identifier: MPL-2.0
import type { PluginMarketplaceCatalogEntry } from '@shared/extensions/pluginMarketplaceCatalog'

const market = 'https://github.com/MaoWuStudio/HongBaoShu-Plugin-Marketplace'

/** Only public catalog fields, version and an immutable revision may reach the browser. */
export function pluginReportLinks(entry: PluginMarketplaceCatalogEntry, version?: string, revision?: string) {
  const form = new URL(market + '/issues/new')
  form.searchParams.set('template', 'report-plugin.yml')
  form.searchParams.set('title', '[举报] ' + entry.id)
  form.searchParams.set('plugin', entry.id)
  form.searchParams.set('plugin_name', entry.name)
  const repository = entry.source.kind === 'github' ? 'https://github.com/' + entry.source.repository
    : entry.repositoryUrl?.match(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/iu)?.[0]?.replace(/\/$/u, '')
  if (repository) form.searchParams.set('repository', repository)
  const installed = [version, revision && /^[a-f0-9]{40}$/iu.test(revision) ? revision : undefined].filter(Boolean)
  if (installed.length) form.searchParams.set('version', installed.join(' / '))
  return {
    report: form.href,
    security: market + '/security/advisories/new',
    feedback: repository ? repository + '/issues' : undefined,
    link: market + '/blob/main/entries/' + encodeURIComponent(entry.id) + '.json',
  }
}
