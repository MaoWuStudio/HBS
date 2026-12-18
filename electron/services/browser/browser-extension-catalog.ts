// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import catalog from '@shared/browser/browser-extension-catalog.json'
import { parseBrowserCatalog, type BrowserCatalogEntry } from '@shared/browser/browserExtensionCatalog'
import { MarketplaceCatalogService, resolveMarketplaceCatalogSourceUrl } from '../extensions/marketplace-catalog-service'
import { createPinnedHttpFetch, defaultRemoteMcpDnsResolver, type FetchPort } from '../tools/mcp/mcp-remote-http'
import { object, unpackChromeArchive } from './browser-extension-packages'

let service: MarketplaceCatalogService<BrowserCatalogEntry> | undefined
export function browserCatalog() {
  if (service) return service
  const bundledEntries = parseBrowserCatalog(catalog).document.entries
  service = new MarketplaceCatalogService({
    sourceUrl: resolveMarketplaceCatalogSourceUrl(process.env, 'browser-extensions.v1.json'),
    bundledEntries,
  }, parseBrowserCatalog, 'browser-extensions.v1.json')
  return service
}

// On shared networks the anonymous REST quota may already be exhausted.
// Use only GitHub's own latest tag and its published asset checksums. Never
// interpret release notes as download links or construct a guessed version.
async function publishedAsset(entry: BrowserCatalogEntry, signal: AbortSignal, fetchPort: FetchPort) {
  const { repository, assetPattern } = entry.source
  const root = 'https://github.com/' + repository + '/releases/'
  const init = { signal, redirect: 'manual', headers: { 'User-Agent': 'HBS' } } as const
  const latest = await fetchPort(new URL(root + 'latest'), init)
  const target = latest.headers.get('location') ?? ''
  await latest.body?.cancel()
  if (latest.status !== 302 || !target.startsWith(root + 'tag/')) throw new Error('无法确定扩展的正式版本。')
  const tag = target.slice((root + 'tag/').length)
  if (!/^[\w-][\w.-]*$/u.test(tag)) throw new Error('扩展发布标签无效。')
  const assets = await fetchPort(new URL(root + 'expanded_assets/' + tag), init)
  if (!assets.ok) throw new Error(`GitHub Release HTTP ${assets.status}`)
  const prefix = '/' + repository + '/releases/download/' + tag + '/'
  const matches = []
  for (const row of (await assets.text()).split('</li>')) {
    const href = /<a\s+href="([^"]+)"/u.exec(row)?.[1]
    if (!href?.startsWith(prefix)) continue
    const name = href.slice(prefix.length)
    if (!/^[\w.-]+\.zip$/u.test(name) || !releaseName(assetPattern, name)) continue
    const digest = />(sha256:[a-f0-9]{64})<\/span>/u.exec(row)?.[1]
    if (!digest) throw new Error('扩展发布包缺少校验摘要。')
    matches.push({ url: new URL(href, root), id: digest, digest, size: undefined })
  }
  if (matches.length !== 1) throw new Error('未找到唯一的 Chromium 发布包。')
  return matches[0]
}

function releaseName(pattern: string, name: string) {
  const [start, end] = pattern.split('*')
  return end === undefined ? name === start : name.startsWith(start) && name.endsWith(end) && name.length > start.length + end.length
}

export async function latestRelease(entry: BrowserCatalogEntry, signal: AbortSignal, fetchPort: FetchPort = createPinnedHttpFetch(defaultRemoteMcpDnsResolver)) {
  const { repository, assetPattern } = entry.source
  const response = await fetchPort(new URL(`https://api.github.com/repos/${repository}/releases/latest`), {
    signal, redirect: 'manual', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'HBS' },
  })
  if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
    await response.body?.cancel()
    return publishedAsset(entry, signal, fetchPort)
  }
  if (!response.ok) throw new Error(`GitHub Release HTTP ${response.status}`)
  const release = object(await response.json())
  if (!Array.isArray(release.assets) || release.draft || release.prerelease) throw new Error('未找到正式发布的扩展包。')
  const assets = release.assets.map(object).filter(asset => typeof asset.name === 'string' && releaseName(assetPattern, asset.name))
  const asset = assets[0]
  if (assets.length !== 1 || typeof asset.browser_download_url !== 'string' || typeof asset.id !== 'number') throw new Error('未找到唯一的 Chromium 发布包。')
  const url = new URL(asset.browser_download_url)
  if (url.origin !== 'https://github.com' || !url.pathname.startsWith('/' + repository + '/releases/download/') || url.pathname.split('/').at(-1) !== asset.name) throw new Error('扩展发布地址无效。')
  return { url, id: typeof asset.digest === 'string' ? asset.digest : String(asset.id), digest: asset.digest, size: asset.size }
}

export async function downloadRelease(release: Awaited<ReturnType<typeof latestRelease>>, staging: string, signal: AbortSignal,
  fetchPort: FetchPort = createPinnedHttpFetch(defaultRemoteMcpDnsResolver)) {
  let url = release.url
  const seen = new Set<string>()
  while (true) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || seen.has(url.href)
      || !['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'].includes(url.hostname)) throw new Error('扩展下载重定向无效。')
    seen.add(url.href)
    const response = await fetchPort(url, { signal, redirect: 'manual', headers: { 'User-Agent': 'HBS' } })
    const location = response.headers.get('location')
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      await response.body?.cancel()
      url = new URL(location, url)
      continue
    }
    if (!response.ok || !response.body) throw new Error(`GitHub ZIP HTTP ${response.status}`)
    const filename = path.join(staging, 'release.zip')
    const hash = createHash('sha256')
    const reader = response.body.getReader()
    let size = 0
    async function* stream() {
      try {
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) break
          size += chunk.value.byteLength
          hash.update(chunk.value)
          yield chunk.value
        }
      } finally { await reader.cancel() }
    }
    await pipeline(stream(), createWriteStream(filename, { flags: 'wx' }), { signal })
    const digest = hash.digest('hex')
    if (release.size !== undefined && size !== release.size || release.digest != null && release.digest !== 'sha256:' + digest) throw new Error('扩展下载不完整或校验失败。')
    return unpackChromeArchive(filename, path.join(staging, 'unpacked'), { expectedDigest: digest })
  }
}
