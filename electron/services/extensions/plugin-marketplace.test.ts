// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import { createHash, randomUUID } from 'node:crypto'
import { MarketplaceModeration, marketplaceModeration } from './marketplace-moderation'
import * as marketService from './marketplace-catalog-service'
import { installCatalogStdioExtension, updateReviewedLaunchers } from './catalog-mcp-install'
import fs, { promises as fsPromises } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EN_US_MARKETPLACE_CATALOG_MESSAGES, ZH_CN_MARKETPLACE_CATALOG_MESSAGES } from '@shared/i18n/catalogs/marketplaceCatalogMessages'
import type { CapabilityView } from '@shared/extensions/businessCapabilities'
import { parsePluginManagementRequest } from '@shared/contracts/pluginManagement'
import type { ServiceConfigurationRequest, ServiceConfigurationResult, ServiceConnectionSummary } from '@shared/contracts/serviceConnections'
import { resolvePluginInstallScope, readPluginInstallScope, surfaceServers } from '@shared/extensions/pluginInstallScope'
import { normalizePluginMarketplaceCapabilityFilter } from '@shared/extensions/pluginMarketplaceFilters'
import { PLUGIN_MARKETPLACE_CATALOG, searchPluginMarketplaceCatalog, type PluginMarketplaceCatalogEntry } from '@shared/extensions/pluginMarketplaceCatalog'
import { DEFAULT_PLUGIN_MARKETPLACE_CATALOG_URL, parsePluginMarketplaceCatalogDocument, PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION } from '@shared/extensions/pluginMarketplaceCatalogSchema'
import type { SettingsApprovalResult } from '../config/settings-approval-host'
import type { FetchPort } from '../tools/mcp/mcp-remote-http'
import { ExtensionManager } from './extension-manager'
import { PluginManagementService, type PluginManagementContext } from './plugin-management'
import { MARKETPLACE_CATALOG_CACHE_FILENAME, PluginMarketplaceCatalogService, resolveMarketplaceCatalogSourceUrl } from './marketplace-catalog-service'
import { createMarketplaceRepairService } from './marketplace-repairs'
import {
  clearChromeDevtoolsMcpVerificationCache,
  configureChromeDevtoolsMcp,
  readChromeDevtoolsMcpStatus,
  reconcileLegacyCatalogStdioExtensions,
  testChromeDevtoolsMcpConnection,
} from './catalog-mcp-install'

const artifactsRoot = path.resolve('.tmp/test-artifacts')

function sampleEntry(overrides: Partial<PluginMarketplaceCatalogEntry> = {}): PluginMarketplaceCatalogEntry {
  return {
    id: 'demo-plugin', name: 'Demo Plugin', summary: 'Demo summary', description: 'Demo description',
    category: 'coding-dev-tools', featured: true, capabilities: ['MCP', 'Skill'], authMode: 'none', authBadge: '免登录',
    author: 'Demo Author', homepageUrl: 'https://example.com/demo', repositoryUrl: 'https://github.com/example/demo-plugin',
    source: { kind: 'github', repository: 'example/demo-plugin', subdirectory: 'plugins/demo' },
    packageIds: ['demo-plugin'], iconGlyph: 'github', iconAccent: '#059669',
    ...overrides,
  }
}

function fixedEntries(version: string) {
  return PLUGIN_MARKETPLACE_CATALOG.map(entry => entry.source.kind === 'mcp-stdio'
    ? { ...entry, source: { ...entry.source, args: entry.source.args.map(arg => arg.replace(/@\d+\.\d+\.\d+$/u, '@' + version)) } }
    : entry)
}

function revokedFixture(entry: PluginMarketplaceCatalogEntry) {
  const { id, packageIds, source } = entry
  const serialized = JSON.stringify([id, packageIds, Object.fromEntries(Object.entries(source).sort(([a], [b]) => a.localeCompare(b)))])
  const target = createHash('sha256').update(serialized).digest('hex')
  return { schemaVersion: 1, serial: 1, processed: ['issue-33'],
    rules: [{ id, packageIds, source, target, receipt: 'issue-33', issue: 9, actor: 11, revoked: true, action: 'REVOKE' }] }
}

describe('PluginMarketplaceCatalogService', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = path.join(artifactsRoot, `marketplace-catalog-${randomUUID()}`)
    await fsPromises.mkdir(tempDir, { recursive: true })
  })

  afterEach(async () => {
    vi.useRealTimers()
    await fsPromises.rm(tempDir, { recursive: true, force: true })
  })

  it('persists revocations offline, ignores stale or corrupt data and matches the exact package, origin, path and SHA', async () => {
    const source = { kind: 'github' as const, repository: 'example/notes', ref: 'a'.repeat(40), subdirectory: 'plugins/notes' }
    const entry = sampleEntry({ source })
    const pkg = { packageId: entry.packageIds[0], origin: { source, identity: 'test', resolvedRevision: source.ref } }
    let data: unknown = revokedFixture(entry)
    const changed = vi.fn(async () => {})
    const live = new MarketplaceModeration()
    live.configure(tempDir, async () => data, changed)
    await live.refresh()
    expect(live.visible([entry])).toEqual([])
    expect(live.blocked(pkg, true)).toBe(true)
    expect(live.blocked({ ...pkg, packageId: 'other' }, true)).toBe(false)
    expect(live.blocked({ ...pkg, origin: { ...pkg.origin, resolvedRevision: 'b'.repeat(40) } }, true)).toBe(false)
    for (const patch of [{ repository: 'other/notes' }, { subdirectory: 'plugins/other' }]) {
      expect(live.blocked({ ...pkg, origin: { ...pkg.origin, source: { ...source, ...patch } } }, true)).toBe(false)
    }
    const restored = new MarketplaceModeration()
    restored.configure(tempDir, async () => data, changed)
    for (const old of [{}, { serial: 0, schemaVersion: 1, rules: [], processed: [] }, { ...revokedFixture(entry), rules: [] }]) {
      data = old
      await restored.refresh()
      expect(restored.blocked(pkg, true)).toBe(true)
    }
    data = { serial: 2, schemaVersion: 1, rules: [], processed: ['issue-33', 'manual-44'] }
    await restored.refresh()
    expect(restored.visible([entry])).toEqual([entry])
    expect(restored.blocked(pkg, true)).toBe(false)
  })

  it('keeps suspended services installed, disables a revoked HTTP endpoint and leaves other endpoints alone', async () => {
    const httpEntry = sampleEntry({ source: { kind: 'mcp-http', name: 'Demo', serverKey: 'demo', url: 'https://example.org/server' } })
    const policy = new MarketplaceModeration()
    const data = revokedFixture(httpEntry)
    data.rules[0].revoked = false
    data.rules[0].action = 'SUSPEND'
    policy.configure(tempDir, async () => data, async () => {})
    await policy.refresh()
    expect(policy.http('https://example.org/server', false)).toBe(true)
    expect(policy.http('https://example.org/server', true)).toBe(false)
    data.rules[0].revoked = true
    data.rules[0].action = 'REVOKE'
    data.serial++
    data.processed.push('issue-34')
    await policy.refresh()
    expect(policy.http('https://example.org/server', true)).toBe(true)
    expect(policy.http('https://example.org/other', true)).toBe(false)
  })

  it('disables a real controlled stdio installation, keeps its files and prevents re-enabling until restored', async () => {
    const manager = new ExtensionManager(path.join(tempDir, 'extensions'))
    const entry = sampleEntry({ source: { kind: 'mcp-stdio', name: 'Demo', command: 'npx', args: ['-y', 'demo@1.0.0'], serverKey: 'demo' } })
    const policy = new MarketplaceModeration()
    policy.configure(tempDir, async () => revokedFixture(entry), async () => {})
    const call = () => installCatalogStdioExtension({ entry, manager: () => manager, changed: () => {}, catalogStorageRoot: path.join(tempDir, 'catalog-mcp') })
    await call()
    const [installed] = (await manager.list()).extensions
    expect(installed.enabled).toBe(true)
    await policy.refresh()
    const active = vi.spyOn(marketplaceModeration, 'active', 'get').mockReturnValue(true)
    const blocked = vi.spyOn(marketplaceModeration, 'blocked').mockImplementation(policy.blocked.bind(policy))
    try {
      expect(await manager.disableRevokedPackages()).toEqual([installed.name])
      expect(await manager.disableRevokedPackages()).toEqual([])
      expect((await manager.list()).extensions).toMatchObject([{ id: installed.id, enabled: false }])
      expect(fs.existsSync(path.join(tempDir, 'catalog-mcp', entry.id, 'plugin.json'))).toBe(true)
      await expect(manager.setEnabled(installed.id, true)).rejects.toThrow(/撤销信任/u)
    } finally {
      active.mockRestore()
      blocked.mockRestore()
    }
    expect((await manager.list()).extensions[0].enabled).toBe(false)
    expect((await manager.setEnabled(installed.id, true)).enabled).toBe(true)
  })

  it('updates only the reviewed version of managed launchers, preserves browser preferences and rejects floating installs', async () => {
    const manager = new ExtensionManager(path.join(tempDir, 'extensions'))
    const storage = path.join(tempDir, 'catalog-mcp')
    const options = { manager: () => manager, changed: () => {}, catalogStorageRoot: storage }
    const floating = sampleEntry({
      source: { kind: 'mcp-stdio', name: 'Demo', serverKey: 'demo', command: 'npx', args: ['-y', '@example/demo@latest'] },
    })
    await expect(installCatalogStdioExtension({ ...options, entry: floating })).rejects.toThrow(/固定/u)
    const spy = vi.spyOn(marketService, 'getActiveMarketplaceCatalogEntries').mockReturnValue(fixedEntries('1.2.3'))
    try {
      await configureChromeDevtoolsMcp({ ...options, mode: 'autoConnect', enabled: true, chromeUserDataDir: tempDir })
      spy.mockReturnValue(fixedEntries('1.2.4'))
      expect(await updateReviewedLaunchers(manager, storage)).toHaveLength(1)
      const file = path.join(storage, 'chrome-devtools-mcp/.mcp.json')
      expect(JSON.parse(await fsPromises.readFile(file, 'utf8')).mcpServers['chrome-devtools'].args)
        .toEqual(['-y', 'chrome-devtools-mcp@1.2.4', '--autoConnect'])
      await fsPromises.appendFile(file, ' ')
      spy.mockReturnValue(fixedEntries('1.2.5'))
      expect(await updateReviewedLaunchers(manager, storage)).toEqual([])
    } finally { spy.mockRestore() }
  })

  it('retains the baseline on 404 and loads hosted skins with a fresh digest on forced refresh', async () => {
    const skin = sampleEntry({ category: 'appearance-themes', capabilities: ['皮肤'], previewUrl: 'https://example.com/skin.png' })
    const published = { ...skin, source: { kind: 'zip', url: 'https://example.com/skin.zip', sha256: 'a'.repeat(64) } }
    const fetchPort = vi.fn<FetchPort>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ schemaVersion: 1, entries: [published, { id: 'unsupported' }] }, { headers: { etag: '"public"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
    const service = new PluginMarketplaceCatalogService({ cacheBaseDirectory: tempDir, fetchPort })
    expect((await service.refresh()).origin).toBe('bundled')
    const remote = await service.refresh({ force: true })
    expect(remote.origin).toBe('remote')
    expect(remote.entries[0]).toMatchObject({ previewUrl: skin.previewUrl, source: { kind: 'https', sha256: published.source.sha256 } })
    expect(searchPluginMarketplaceCatalog({ capability: 'theme', catalog: remote.entries }).entries).toHaveLength(1)
    expect(new PluginMarketplaceCatalogService({ cacheBaseDirectory: tempDir, fetchPort }).getSnapshot().origin).toBe('cache')
    await service.refresh({ force: true })
    expect(new Headers(fetchPort.mock.calls[2][1]?.headers).get('if-none-match')).toBe('"public"')
    for (const capability of ['语言包', '提示词', '渠道适配'] as const) {
      expect(parsePluginMarketplaceCatalogDocument({ schemaVersion: 1, entries: [sampleEntry({ capabilities: [capability] })] }).skippedCount).toBe(0)
    }
  })

  it('validates the bundled canonical catalog JSON and isolates invalid remote entries', async () => {
    const raw = JSON.parse(await fsPromises.readFile(path.resolve('shared/extensions/plugin-marketplace-catalog.json'), 'utf8')) as unknown
    const canonical = parsePluginMarketplaceCatalogDocument(raw)
    expect(canonical.skippedCount).toBe(0)
    expect(canonical.warnings).toEqual([])
    expect(canonical.document.entries.length).toBe(PLUGIN_MARKETPLACE_CATALOG.length)
    expect(canonical.document.entries.length).toBeGreaterThanOrEqual(40)
    for (const { id, source } of canonical.document.entries) {
      if (source.kind === 'github') expect(source.ref, id).toMatch(/^[a-f0-9]{40}$/u)
      if (source.kind === 'mcp-stdio') {
        const index = source.args[0] === '-y' || source.args[0] === '--yes' ? 1 : 0
        expect(source.args[index], id).toMatch(/@\d+\.\d+\.\d+$/u)
      }
    }

    const valid = sampleEntry({ id: 'good-entry' })
    const badStdio = sampleEntry({ id: 'bad-stdio', source: { kind: 'mcp-stdio', serverKey: 'bad', name: 'Bad', command: 'powershell', args: ['-Command', 'whoami'] } })
    const badSubdir = sampleEntry({ id: 'bad-subdir', source: { kind: 'github', repository: 'example/repo', subdirectory: '../escape' } })
    const badHeader = sampleEntry({ id: 'bad-header', source: { kind: 'mcp-http', serverKey: 'bad-http', name: 'Bad HTTP', url: 'https://mcp.example.com/mcp', httpHeaders: [{ key: 'Authorization', value: 'Bearer leaked' }] } })
    const badUrl = sampleEntry({ id: 'bad-url', homepageUrl: 'http://insecure.example.com' })
    const duplicate = sampleEntry({ id: 'good-entry', name: 'Duplicate' })

    const parsed = parsePluginMarketplaceCatalogDocument({
      schemaVersion: PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
      entries: [valid, badStdio, badSubdir, badHeader, badUrl, duplicate],
    })
    expect(parsed.document.entries.map((entry) => entry.id)).toEqual(['good-entry'])
    expect(parsed.skippedCount).toBe(5)
    expect(parsed.warnings).toHaveLength(5)
  })

  it('keeps the Firebase warning across stale catalog refreshes only for the affected source', async () => {
    const bundled = PLUGIN_MARKETPLACE_CATALOG.find(entry => entry.id === 'firebase')!
    const legacy = { ...bundled, name: 'Firebase remote', prerequisiteNote: '包内官方 Firebase 技能安装即生效；内置本地 MCP（npx firebase-tools mcp）依赖本机 Node.js，访问线上 Firebase 项目前请在本机完成 firebase login。' }
    for (const [entry, note] of [
      [legacy, bundled.prerequisiteNote],
      [{ ...legacy, source: { ...legacy.source, ref: '0cda37b501bfe644b95e821bbf872de4f6efe820' } }, bundled.prerequisiteNote],
      [{ ...legacy, source: { ...legacy.source, subdirectory: 'other' } }, legacy.prerequisiteNote],
      [{ ...legacy, prerequisiteNote: 'Updated advisory' }, 'Updated advisory'],
      [{ ...legacy, source: { ...legacy.source, ref: 'a'.repeat(40) } }, legacy.prerequisiteNote],
      [{ ...legacy, source: { ...legacy.source, repository: 'another/agent-skills' } }, legacy.prerequisiteNote],
    ] as const) {
      const service = new PluginMarketplaceCatalogService({
        sourceUrl: 'https://catalog.example.com/marketplace.json', disableDiskCache: true,
        fetchPort: async () => Response.json({ schemaVersion: 1, entries: [entry] }),
      })
      const refreshed = await service.refresh()
      expect(refreshed.origin).toBe('remote')
      expect(refreshed.entries).toMatchObject([{ name: legacy.name, prerequisiteNote: note, source: entry.source }])
      service.dispose()
    }
    const key = 'marketplace.catalog.214'
    expect(bundled.prerequisiteNote).toBe(ZH_CN_MARKETPLACE_CATALOG_MESSAGES[key])
    for (const note of [bundled.prerequisiteNote, EN_US_MARKETPLACE_CATALOG_MESSAGES[key]]) {
      expect(note).toContain('firebase_init')
      expect(note).toContain('firebase-tools@15.32.1')
      expect(note).toContain('15.39.0')
    }
  })

  it('syncs remote catalog with ETag/304, respects TTL, persists disk cache, and invalidates stale or corrupt cache', async () => {
    let now = 1_700_000_000_000
    const bundled = [sampleEntry({ id: 'bundled-one', name: 'Bundled One' })]
    const remoteEntries = [sampleEntry({ id: 'bundled-one', name: 'Bundled One' }), sampleEntry({ id: 'remote-two', name: 'Remote Two', iconUrl: 'https://example.com/icon.png' })]
    const calls: { url: string; ifNoneMatch: string | null }[] = []
    let mode: 'ok' | 'not-modified' | 'error' = 'ok'
    const fetchPort: FetchPort = async (url, init) => {
      calls.push({ url: url.toString(), ifNoneMatch: new Headers(init?.headers).get('if-none-match') })
      if (mode === 'error') return new Response('server error', { status: 503 })
      if (mode === 'not-modified') return new Response(null, { status: 304, headers: { ETag: '"etag-v1"' } })
      return new Response(JSON.stringify({ schemaVersion: 1, entries: remoteEntries }), { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"etag-v1"' } })
    }

    const service = new PluginMarketplaceCatalogService({
      sourceUrl: 'https://catalog.example.com/marketplace.json', cacheBaseDirectory: tempDir, bundledEntries: bundled, fetchPort, now: () => now, ttlMs: 60_000,
    })
    expect(service.getSnapshot().origin).toBe('bundled')
    const observedEvents: string[] = []
    service.subscribe((snap) => observedEvents.push(`${snap.origin}:${snap.entries.length}`))

    const first = await service.refresh()
    expect(first).toMatchObject({ origin: 'remote', etag: '"etag-v1"' })
    expect(first.entries.map((e) => e.id)).toEqual(['bundled-one', 'remote-two'])
    expect(observedEvents).toEqual(['remote:2'])

    now += 10_000
    expect((await service.refresh()).entries.map((e) => e.id)).toEqual(['bundled-one', 'remote-two'])
    expect(calls).toHaveLength(1)

    now += 60_000; mode = 'not-modified'
    const revalidated = await service.refresh()
    expect(calls).toHaveLength(2); expect(calls[1]?.ifNoneMatch).toBe('"etag-v1"')
    expect(revalidated.entries).toBe(first.entries); expect(revalidated.lastError).toBeUndefined()

    now += 70_000; mode = 'error'
    expect((await service.refresh()).lastError).toContain('HTTP 503')

    const restarted = new PluginMarketplaceCatalogService({
      sourceUrl: 'https://catalog.example.com/marketplace.json', cacheBaseDirectory: tempDir, bundledEntries: bundled, fetchPort, now: () => now, ttlMs: 60_000,
    })
    expect(restarted.getSnapshot().origin).toBe('cache')
    expect(searchPluginMarketplaceCatalog({ catalog: restarted.getEntries(), queries: ['remote-two'] }).entries[0]?.id).toBe('remote-two')

    const changedSource = new PluginMarketplaceCatalogService({
      sourceUrl: 'https://different.example.com/marketplace.json', cacheBaseDirectory: tempDir, bundledEntries: bundled, fetchPort, now: () => now,
    })
    expect(changedSource.getSnapshot().origin).toBe('bundled')
    changedSource.dispose()

    const upgraded = new PluginMarketplaceCatalogService({
      sourceUrl: 'https://catalog.example.com/marketplace.json', cacheBaseDirectory: tempDir,
      bundledEntries: [sampleEntry({ id: 'bundled-one', name: 'Bundled One' }), sampleEntry({ id: 'bundled-v2', name: 'Bundled V2' })],
      fetchPort, now: () => now, ttlMs: 60_000,
    })
    expect(upgraded.getSnapshot().origin).toBe('bundled')
    expect(upgraded.getEntries().map((e) => e.id)).toEqual(['bundled-one', 'bundled-v2'])

    await fsPromises.writeFile(path.join(tempDir, '.config', MARKETPLACE_CATALOG_CACHE_FILENAME), '{corrupt json', 'utf8')
    const recovered = new PluginMarketplaceCatalogService({
      sourceUrl: 'https://catalog.example.com/marketplace.json', cacheBaseDirectory: tempDir, bundledEntries: bundled, fetchPort, now: () => now,
    })
    expect(recovered.getSnapshot().origin).toBe('bundled')
    service.dispose(); restarted.dispose(); upgraded.dispose(); recovered.dispose()
  })

  it('supports manual/automatic check scheduling, contract hints indexing, and HTTPS env URL validation', async () => {
    vi.useFakeTimers()
    const contract = {
      id: 'example:roles', version: '1', aliases: ['角色提取'], inputs: ['text'], outputs: ['names'],
      features: ['characters'], platforms: ['win32'], execution: ['local'], authentication: ['api-key'], dependencies: ['chapter'],
    }
    const parsed = parsePluginMarketplaceCatalogDocument({
      schemaVersion: 1,
      entries: [sampleEntry({ aliases: ['角色索引'] }), { ...sampleEntry({ id: 'second' }), contracts: [contract, { id: 'incomplete' }] }],
    })
    expect(parsed.document.entries[1].contracts).toEqual([contract])
    expect(searchPluginMarketplaceCatalog({ catalog: parsed.document.entries, queries: ['角色提取'] }).entries[0]?.id).toBe('second')

    expect(resolveMarketplaceCatalogSourceUrl({})).toBe(DEFAULT_PLUGIN_MARKETPLACE_CATALOG_URL)
    expect(resolveMarketplaceCatalogSourceUrl({ HBS_MARKETPLACE_CATALOG_URL: 'https://cdn.example.com/catalog.json' })).toBe('https://cdn.example.com/catalog.json')
    expect(resolveMarketplaceCatalogSourceUrl({ HBS_MARKETPLACE_CATALOG_URL: 'http://insecure.example.com/catalog.json' })).toBe(DEFAULT_PLUGIN_MARKETPLACE_CATALOG_URL)
    expect(resolveMarketplaceCatalogSourceUrl({ HBS_MARKETPLACE_CATALOG_URL: 'not-a-url' })).toBe(DEFAULT_PLUGIN_MARKETPLACE_CATALOG_URL)

    const stoppedFetch = vi.fn(async () => new Response(JSON.stringify({ schemaVersion: 1, entries: [sampleEntry()] }), { status: 200 }))
    const manualOnly = new PluginMarketplaceCatalogService({ fetchPort: stoppedFetch, disableDiskCache: true })
    manualOnly.startAutomaticChecks(); manualOnly.stopAutomaticChecks(); manualOnly.notifyTrigger('network_online')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(stoppedFetch).not.toHaveBeenCalled()
    const refreshed = await manualOnly.refresh({ force: true })
    expect((await manualOnly.refresh({ force: true })).entries).toBe(refreshed.entries)
    manualOnly.dispose()

    let fetches = 0
    const scheduled = new PluginMarketplaceCatalogService({
      sourceUrl: 'https://catalog.example.com/marketplace.json', disableDiskCache: true, bundledEntries: [sampleEntry({ id: 'initial' })],
      fetchPort: async () => { fetches++; return new Response(JSON.stringify({ schemaVersion: 1, entries: [sampleEntry({ id: `remote-${fetches}` })] }), { status: 200, headers: { 'Content-Type': 'application/json' } }) },
      now: () => Date.now(), startupDelayMs: 5_000, ttlMs: 120_000,
    })
    scheduled.startAutomaticChecks(); expect(fetches).toBe(0)
    await vi.advanceTimersByTimeAsync(5_000); expect(fetches).toBe(1); expect(scheduled.getEntries()[0]?.id).toBe('remote-1')
    await vi.advanceTimersByTimeAsync(120_000); expect(fetches).toBe(2); expect(scheduled.getEntries()[0]?.id).toBe('remote-2')
    scheduled.dispose()
    await vi.advanceTimersByTimeAsync(240_000); expect(fetches).toBe(2)
  })
})

describe('marketplace dependency repair and mount scope', () => {
  const stdio = PLUGIN_MARKETPLACE_CATALOG.find((entry) => entry.id === 'playwright-mcp')!
  const second = PLUGIN_MARKETPLACE_CATALOG.find((entry) => entry.id === 'codegraph')!
  const view = (ids: string[]): CapabilityView => ({
    services: [], consumers: [], previous: [], revisions: {}, drafts: [],
    options: ids.map((id) => ({
      key: 'provider-' + id, revision: 'r1', targetName: id, reason: 'missing_target',
      provider: { id: 'demo', capability: 'example:demo', contractVersion: 1, version: '1', title: 'Demo', purpose: 'Demo', target: { server: 'local', tool: 'demo', packageId: id }, inputSchema: {}, outputSchema: {}, effects: [] },
    })),
  })

  it('resolves install scopes fail-closed and blocks arbitrary, ambiguous, changed, or incompatible repair plans', async () => {
    expect(resolvePluginInstallScope('marketplace', 's')).toEqual({ kind: 'install' })
    expect(resolvePluginInstallScope('agent', '')).toEqual({ kind: 'install' })
    expect(resolvePluginInstallScope('dependency', 's')).toEqual({ kind: 'install' })
    expect(resolvePluginInstallScope('provider', 's')).toEqual({ kind: 'provider' })
    for (const origin of ['chat', 'agent'] as const) expect(resolvePluginInstallScope(origin, 's')).toEqual({ kind: 'session' })
    expect(() => readPluginInstallScope({ kind: 'global', profileId: 'caller' })).toThrow()
    expect(() => readPluginInstallScope({ kind: 'profile' })).toThrow()
    expect(() => resolvePluginInstallScope('marketplace', '', { kind: 'session' })).toThrow()
    expect(surfaceServers({ chat: ['a'], other: ['b'] }, 'chat')).toEqual(['a'])
    expect(surfaceServers({ chat: ['a'] }, 'other')).toEqual([])

    const httpEntry = PLUGIN_MARKETPLACE_CATALOG.find((entry) => entry.source.kind === 'mcp-http')!
    const entries = [stdio, second, { ...second, id: 'duplicate' }, httpEntry]
    const service = vi.fn()
    const repair = createMarketplaceRepairService({
      view: () => view([stdio.packageIds[0], second.packageIds[0], 'missing', httpEntry.packageIds[0]]),
      entries: () => entries, service, permission: () => false,
    })
    const result = await repair({ action: 'review' }, () => {})
    expect(result.plans.map((plan) => plan.blocked)).toEqual([undefined, 'ambiguous', 'missing', 'incompatible'])
    entries[0] = { ...stdio, source: second.source }
    for (const revision of ['invented', ...result.plans.map((plan) => plan.revision)]) {
      await expect(repair({ action: 'install', revisions: [revision] }, () => {})).rejects.toThrow('repair_plan_changed')
    }
    expect(service).not.toHaveBeenCalled()
  })

  it.each([false, true])('uses the actual installer without MCP startup, account access or mounts (automatic=%s)', async (automatic) => {
    await fsPromises.mkdir(artifactsRoot, { recursive: true })
    const directory = await fsPromises.mkdtemp(path.join(artifactsRoot, 'market-repair-'))
    try {
      const manager = new ExtensionManager(path.join(directory, 'extensions'))
      const serviceCalls = vi.fn(), bind = vi.fn(), connections = vi.fn(), fetchPort = vi.fn()
      const installed = new Set<string>(), granted = new Set<string>()
      const ids = [stdio.packageIds[0], second.packageIds[0]]
      const service = new PluginManagementService({
        marketplaceEntries: () => fixedEntries('1.2.3'),
        manager: () => manager, catalogStorageRoot: path.join(directory, 'catalog'), stagingRoot: path.join(directory, 'staging'),
        changed: async () => { for (const item of (await manager.list()).extensions) installed.add(item.packageId) },
        configureService: serviceCalls, bindMarketplaceServers: bind, listConnections: connections, fetchPort,
      })
      const repair = createMarketplaceRepairService({
        view: () => view(ids.filter((id) => !installed.has(id))), entries: () => fixedEntries('1.2.3'), service: () => service,
        permission(revision, value) {
          if (value === true) granted.add(revision)
          if (value === false) granted.delete(revision)
          return granted.has(revision)
        },
      })
      const review = () => repair({ action: 'review' }, () => {})
      const plans = (await review()).plans
      expect(plans).toHaveLength(2); expect(installed.size).toBe(0)
      const revisions = plans.map((plan) => plan.revision)
      if (automatic) {
        await repair({ action: 'allow', revision: revisions[0] }, () => {})
        await repair({ action: 'revoke', revision: revisions[0] }, () => {})
        expect((await review()).receipts).toEqual([])
        for (const revision of revisions) await repair({ action: 'allow', revision }, () => {})
      }
      const { receipts } = automatic ? await review() : await repair({ action: 'install', revisions }, () => {})
      expect(receipts).toEqual(ids.map((packageId) => ({ packageId, state: 'installed' })))
      expect(granted.size).toBe(0)
      expect((await review()).plans).toHaveLength(0)
      expect((await manager.list()).extensions.map((item) => item.packageId).sort()).toEqual([...ids].sort())
      for (const fn of [serviceCalls, bind, connections, fetchPort]) expect(fn).not.toHaveBeenCalled()
    } finally { await fsPromises.rm(directory, { recursive: true, force: true }) }
  })
})

describe('plugin marketplace chat discovery & direct catalog install', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) await fsPromises.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  })

  const makeContext = (overrides: Partial<PluginManagementContext> = {}): PluginManagementContext => ({
    sessionId: 'session-chat-1', invocationId: 'inv-1', assertCurrent: () => {},
    approve: vi.fn(async (): Promise<SettingsApprovalResult> => ({ approved: true })), assertLocalRead: () => {},
    ...overrides,
  })

  const makeConnection = (overrides: Partial<ServiceConnectionSummary> & { serverId: string; name: string; url: string }): ServiceConnectionSummary => ({
    source: 'profile', transport: 'http', enabled: true, configuration: { type: 'none' }, authentication: { serverId: overrides.serverId, state: 'none' }, ...overrides,
  })

  it('searches catalog accurately, validates search_marketplace/catalogId requests, and reads live status without approval', async () => {
    expect(searchPluginMarketplaceCatalog().total).toBe(PLUGIN_MARKETPLACE_CATALOG.length)
    expect(searchPluginMarketplaceCatalog({ queries: ['playwright', 'supabase', 'figma'], limit: 5 }).entries.map((item) => item.id)).toEqual(
      expect.arrayContaining(['playwright-mcp', 'supabase', 'figma']),
    )
    const featured = searchPluginMarketplaceCatalog({ shelf: 'featured' })
    expect(featured.entries.length).toBe(4); expect(featured.entries.every((item) => item.featured)).toBe(true)
    const skillsOnly = searchPluginMarketplaceCatalog({ capability: 'skill' })
    expect(skillsOnly.entries.length).toBeGreaterThan(0); expect(skillsOnly.entries.every((item) => item.capabilities.includes('Skill'))).toBe(true)

    expect(parsePluginManagementRequest({ action: 'search_marketplace', query: 'exa', queries: ['playwright', 'figma'], shelf: 'coding-dev-tools', capability: 'mcp', limit: 5 })).toEqual({
      action: 'search_marketplace', queries: ['exa', 'playwright', 'figma'], shelf: 'coding-dev-tools', capability: 'mcp', limit: 5,
    })
    expect(parsePluginManagementRequest({ action: 'install', catalogId: 'firecrawl' })).toEqual({ action: 'install', catalogId: 'firecrawl' })
    expect(() => parsePluginManagementRequest({ action: 'install', catalogId: 'exa', source: { kind: 'github', repository: 'anthropics/skills' } })).toThrow('plugin_management_invalid')
    expect(() => parsePluginManagementRequest({ action: 'search_marketplace', shelf: 'invalid-shelf' })).toThrow('plugin_management_invalid')

    const tempRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'hbs-mkt-search-')); tempDirs.push(tempRoot)
    const manager = new ExtensionManager(path.join(tempRoot, 'extensions'))
    const liveConnections: ServiceConnectionSummary[] = [
      makeConnection({ serverId: 'srv-exa', name: 'Exa', url: 'https://mcp.exa.ai/mcp', enabled: true, authentication: { serverId: 'srv-exa', state: 'none' } }),
      makeConnection({
        serverId: 'srv-firecrawl', name: 'Firecrawl', url: 'https://mcp.firecrawl.dev/v2/mcp-oauth', enabled: true,
        authentication: { serverId: 'srv-firecrawl', state: 'needs_auth' },
        availability: { state: 'needs_auth', dependencies: 'ready', selection: 'selected', admission: 'not_admitted', toolNames: [], reasonCodes: ['mcp_auth_required'] },
      }),
    ]
    const service = new PluginManagementService({ manager: () => manager, stagingRoot: path.join(tempRoot, 'staging'), changed: vi.fn(), listConnections: async () => liveConnections })
    const ctx = makeContext()
    const result = await service.execute({ action: 'search_marketplace', queries: ['exa', 'firecrawl'] }, ctx)
    expect(result.status).toBe('completed'); expect(ctx.approve).not.toHaveBeenCalled()
    expect(result.marketplace?.items.find((item) => item.id === 'exa')).toMatchObject({ id: 'exa', installed: true, enabled: true, needsAuth: false, serverIds: ['srv-exa'] })
    expect(result.marketplace?.items.find((item) => item.id === 'firecrawl')).toMatchObject({ id: 'firecrawl', installed: true, enabled: true, needsAuth: true, needsAuthServerId: 'srv-firecrawl' })
  })

  it('installs mcp-http catalog entries through approval, mounts to session, reports needsAuth and handles idempotency', async () => {
    const tempRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'hbs-mkt-http-')); tempDirs.push(tempRoot)
    const manager = new ExtensionManager(path.join(tempRoot, 'extensions'))
    const connections: ServiceConnectionSummary[] = [], configureCalls: ServiceConfigurationRequest[] = [], boundProfiles: string[][] = []
    const changed = vi.fn()
    const service = new PluginManagementService({
      manager: () => manager, stagingRoot: path.join(tempRoot, 'staging'), changed, listConnections: async () => connections,
      configureService: async (request): Promise<ServiceConfigurationResult> => {
        configureCalls.push(request)
        if (request.action === 'mcp') {
          const isFirecrawl = request.url?.includes('firecrawl')
          const serverId = isFirecrawl ? 'srv-firecrawl' : 'srv-exa'
          connections.push(makeConnection({ serverId, name: request.name ?? 'MCP', url: request.url ?? '', enabled: request.enabled ?? true, authentication: { serverId, state: isFirecrawl ? 'needs_auth' : 'none' } }))
          return { status: 'completed', configuredMcpServerId: serverId, configurationSaved: true, connections: [...connections] }
        }
        if (request.action === 'inspect') {
          return { status: 'completed', connections: [...connections], authentication: { serverId: request.serverId, state: request.serverId === 'srv-firecrawl' ? 'needs_auth' : 'none' } }
        }
        return { status: 'completed', connections: [...connections] }
      },
      bindMarketplaceServers: (ids) => { boundProfiles.push([...ids]) },
    })

    const ctx1 = makeContext()
    const exaRes = await service.execute({ action: 'install', catalogId: 'exa' }, ctx1)
    expect(exaRes).toMatchObject({ status: 'completed', saved: true, catalogInstall: { catalogId: 'exa', name: 'Exa', authMode: 'none', serverIds: ['srv-exa'], scope: { kind: 'session' } } })
    expect(ctx1.approve).toHaveBeenCalledTimes(1); expect(boundProfiles).toEqual([]); expect(changed).toHaveBeenCalled()

    const ctx2 = makeContext()
    expect(await service.execute({ action: 'install', catalogId: 'exa' }, ctx2)).toMatchObject({ status: 'completed', saved: false })
    expect(ctx2.approve).not.toHaveBeenCalled()

    const firecrawlRes = await service.execute({ action: 'install', catalogId: 'firecrawl' }, makeContext())
    expect(firecrawlRes).toMatchObject({ status: 'completed', saved: true, catalogInstall: { catalogId: 'firecrawl', name: 'Firecrawl', authMode: 'oauth', serverIds: ['srv-firecrawl'], scope: { kind: 'session' }, needsAuthServerId: 'srv-firecrawl' } })
    expect(configureCalls.some((call) => call.action === 'mcp' && call.url === 'https://mcp.firecrawl.dev/v2/mcp-oauth' && call.mount === true)).toBe(true)

    const ctx4 = makeContext()
    expect(await service.execute({ action: 'install', catalogId: 'does-not-exist' }, ctx4)).toMatchObject({ status: 'failed', message: 'plugin_marketplace_entry_not_found' })
    expect(ctx4.approve).not.toHaveBeenCalled()
  })

  it.each(['create', 'replace', 'modify'] as const)('does not retarget the HTTP request during approval (%s)', async (change) => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'hbs-mkt-change-')); tempDirs.push(root)
    const manager = new ExtensionManager(path.join(root, 'extensions'))
    const original = makeConnection({ serverId: 'original', name: 'Mine', url: 'https://mcp.exa.ai/mcp/', enabled: false })
    const connections = change === 'create' ? [] : [original]
    const configureService = vi.fn()
    const service = new PluginManagementService({ manager: () => manager, stagingRoot: root, changed: vi.fn(), listConnections: async () => connections, configureService })
    const result = await service.execute({ action: 'install', catalogId: 'exa' }, makeContext({
      approve: async () => {
        if (change === 'modify') original.name = 'Edited during approval'
        else connections[0] = { ...original, serverId: 'other' }
        return { approved: true }
      },
    }))
    expect(result.saved).toBe(false); expect(configureService).not.toHaveBeenCalled()
  })

  it.each(['workspace', 'profile'] as const)('keeps the personal endpoint and rejects a workspace receipt (%s)', async (source) => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'hbs-mkt-profile-')); tempDirs.push(root)
    const manager = new ExtensionManager(path.join(root, 'extensions'))
    const existing = makeConnection({ serverId: 'server', name: 'Mine', url: 'https://MCP.exa.ai/mcp/', enabled: false, source })
    const bind = vi.fn(), calls: ServiceConfigurationRequest[] = []
    const service = new PluginManagementService({
      manager: () => manager, stagingRoot: root, changed: vi.fn(), listConnections: async () => [existing], bindMarketplaceServers: bind,
      configureService: async (request) => { calls.push(request); return { status: 'completed', configuredMcpServerId: existing.serverId, connections: [{ ...existing, source: 'workspace' }] } },
    })
    const result = await service.execute({ action: 'install', catalogId: 'exa' }, makeContext())
    expect(calls).toHaveLength(1)
    if (source === 'profile') { expect(calls[0]).toMatchObject({ serverId: 'server', enabled: true }); expect(calls[0]).not.toHaveProperty('name'); expect(calls[0]).not.toHaveProperty('url') }
    else { expect(calls[0]).not.toHaveProperty('serverId'); expect(calls[0]).toMatchObject({ url: 'https://mcp.exa.ai/mcp' }) }
    expect(result).toMatchObject({ status: 'partial', catalogInstall: { serverIds: [] } }); expect(bind).not.toHaveBeenCalled()
  })

  it('guards companion connections, binds only saved HTTP receipts, installs mcp-stdio entries, and migrates legacy stdio wrappers', async () => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'hbs-mkt-companion-')); tempDirs.push(root)
    const manager = new ExtensionManager(path.join(root, 'extensions'))
    const existing = makeConnection({ serverId: 'personal', name: 'Mine', url: 'https://example.org/mcp' })
    const entry = fixedEntries('1.2.3').find((item) => item.id === 'playwright-mcp')!
    const compCalls: ServiceConfigurationRequest[] = []
    const compService = new PluginManagementService({
      manager: () => manager, stagingRoot: root, catalogStorageRoot: path.join(root, 'catalog-mcp'), changed: vi.fn(),
      marketplaceEntries: () => [{ ...entry, companionMcp: [{ kind: 'mcp-http', name: 'Extra', serverKey: 'extra', url: existing.url }] }],
      listConnections: async () => [existing],
      configureService: async (request) => { compCalls.push(request); return { status: 'completed' } },
    })
    const compRes = await compService.execute({ action: 'install', catalogId: entry.id }, makeContext({
      approve: async (changes) => { expect(changes[0]?.before).toMatchObject({ companionMcp: [{ serverId: 'personal' }] }); existing.serverId = 'another'; return { approved: true } },
    }))
    expect(compRes).toMatchObject({ status: 'partial', saved: true, catalogInstall: { warning: expect.stringContaining('连接已变更') } })
    expect(compCalls.some((call) => call.action === 'mcp')).toBe(false)

    for (const visible of [true, false]) {
      const r = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'hbs-mkt-receipt-')); tempDirs.push(r)
      const m = new ExtensionManager(path.join(r, 'extensions'))
      const bind = vi.fn(), inspected: string[] = []
      const s = new PluginManagementService({
        manager: () => m, stagingRoot: path.join(r, 'staging'), changed: vi.fn(), listConnections: async () => [], bindMarketplaceServers: bind,
        configureService: async (request) => {
          if (request.action === 'mcp') {
            const target = makeConnection({ serverId: 'saved', name: 'Exa', url: request.url! })
            const concurrent = makeConnection({ serverId: 'concurrent', name: 'Other', url: visible ? target.url : 'https://example.org/mcp' })
            return { status: 'completed', configuredMcpServerId: target.serverId, connections: visible ? [concurrent, target] : [concurrent] }
          }
          if (request.action === 'inspect') { inspected.push(request.serverId); return { status: 'completed', authentication: { serverId: request.serverId, state: 'insufficient_scope' } } }
          throw new Error('Unexpected service action')
        },
      })
      const res = await s.execute({ action: 'install', catalogId: 'exa', scope: { kind: 'global' } }, makeContext())
      expect(inspected).toEqual([])
      if (visible) { expect(res.catalogInstall).toMatchObject({ serverIds: ['saved'], scope: { kind: 'global' } }); expect(bind).toHaveBeenCalledWith(['saved'], { kind: 'global' }) }
      else { expect(res).toMatchObject({ status: 'partial', saved: true, catalogInstall: { serverIds: [], warning: expect.any(String) } }); expect(bind).not.toHaveBeenCalled() }
    }

    const stdioRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'hbs-mkt-stdio-')); tempDirs.push(stdioRoot)
    const stdioManager = new ExtensionManager(path.join(stdioRoot, 'extensions'))
    const mountedServers: string[] = [], boundProfiles: string[][] = []
    const stdioService = new PluginManagementService({
      marketplaceEntries: () => fixedEntries('1.2.3'),
      manager: () => stdioManager, stagingRoot: path.join(stdioRoot, 'staging'), catalogStorageRoot: path.join(stdioRoot, 'catalog-mcp'), changed: vi.fn(), listConnections: async () => [],
      configureService: async (request) => { if (request.action === 'mount' && request.mount) mountedServers.push(request.serverId); return { status: 'completed', connections: [] } },
      bindMarketplaceServers: (ids) => { boundProfiles.push([...ids]) },
    })
    const stdioRes = await stdioService.execute({ action: 'install', catalogId: 'playwright-mcp' }, makeContext())
    expect(stdioRes).toMatchObject({ status: 'completed', saved: true, installation: { name: 'Playwright', version: '' }, catalogInstall: { catalogId: 'playwright-mcp' } })
    expect(mountedServers).toEqual(stdioRes.catalogInstall?.serverIds)
    expect(boundProfiles).toEqual([])

    const catalogStorageRoot = path.join(stdioRoot, 'legacy-catalog-mcp')
    const legacyDir = path.join(catalogStorageRoot, 'codegraph')
    await fsPromises.mkdir(legacyDir, { recursive: true })
    await fsPromises.writeFile(path.join(legacyDir, 'plugin.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'codegraph', version: '1.0.0', description: 'CodeGraph wrapper', extensions: { 'com.hongbaoshu': { schemaVersion: 1, displayName: 'CodeGraph' } } }), 'utf8')
    await fsPromises.writeFile(path.join(legacyDir, '.mcp.json'), JSON.stringify({ mcpServers: { codegraph: { command: 'npx', args: ['-y', '@colbymchenry/codegraph@latest', 'serve', '--mcp'] } } }), 'utf8')
    const installedLegacy = await stdioManager.installDirectory(legacyDir, { initialEnabled: false })
    expect(installedLegacy).toMatchObject({ version: '1.0.0', enabled: false })
    await reconcileLegacyCatalogStdioExtensions(stdioManager, catalogStorageRoot)
    expect((await stdioManager.list()).extensions.find((ext) => ext.id === installedLegacy.id)).toMatchObject({ version: '', enabled: false })
  })
})

describe('Chrome DevTools MCP real target detection and connection verification', () => {
  let tempRoot = '', storageRoot = '', chromeUserDataDir = '', manager: ExtensionManager

  beforeEach(() => {
    vi.spyOn(marketService, 'getActiveMarketplaceCatalogEntries').mockReturnValue(fixedEntries('1.2.3'))
    clearChromeDevtoolsMcpVerificationCache()
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-devtools-mcp-test-'))
    storageRoot = path.join(tempRoot, 'catalog-mcp')
    chromeUserDataDir = path.join(tempRoot, 'chrome-user-data')
    fs.mkdirSync(chromeUserDataDir, { recursive: true })
    manager = new ExtensionManager(path.join(tempRoot, 'extensions'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearChromeDevtoolsMcpVerificationCache()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('never reports autoConnect as connected without DevToolsActivePort and invalidates verification if Chrome closes or changes port', async () => {
    const configured = await configureChromeDevtoolsMcp({ mode: 'autoConnect', enabled: true, manager: () => manager, changed: () => {}, catalogStorageRoot: storageRoot, chromeUserDataDir })
    expect(configured).toMatchObject({ enabled: true, mode: 'autoConnect', connection: { state: 'target_missing', verified: false } })

    const runner = vi.fn()
    expect((await testChromeDevtoolsMcpConnection({ manager: () => manager, catalogStorageRoot: storageRoot, chromeUserDataDir, runConnectionCheck: runner })).connection).toMatchObject({ state: 'target_missing', verified: false })
    expect(runner).not.toHaveBeenCalled()

    const activePortPath = path.join(chromeUserDataDir, 'DevToolsActivePort')
    fs.writeFileSync(activePortPath, '9333\n/devtools/browser/test-session-1\n', 'utf8')
    expect((await readChromeDevtoolsMcpStatus({ manager: () => manager, catalogStorageRoot: storageRoot, chromeUserDataDir })).connection).toMatchObject({ state: 'target_ready', verified: false, targetPort: 9333 })

    runner.mockResolvedValueOnce({ ok: true, pageCount: 3 })
    expect((await testChromeDevtoolsMcpConnection({ manager: () => manager, catalogStorageRoot: storageRoot, chromeUserDataDir, runConnectionCheck: runner })).connection).toMatchObject({ state: 'connected', verified: true, targetPort: 9333, pageCount: 3 })
    expect(runner).toHaveBeenCalledOnce()

    fs.writeFileSync(activePortPath, '9334\n/devtools/browser/test-session-2\n', 'utf8')
    expect((await readChromeDevtoolsMcpStatus({ manager: () => manager, catalogStorageRoot: storageRoot, chromeUserDataDir })).connection).toMatchObject({ state: 'target_ready', verified: false, targetPort: 9334 })

    runner.mockResolvedValueOnce({ ok: false, error: 'ECONNREFUSED 127.0.0.1:9334' })
    const errored = await testChromeDevtoolsMcpConnection({ manager: () => manager, catalogStorageRoot: storageRoot, chromeUserDataDir, runConnectionCheck: runner })
    expect(errored.connection).toMatchObject({ state: 'error', verified: false })
    expect(errored.connection?.detail).toContain('ECONNREFUSED')

    fs.unlinkSync(activePortPath)
    expect((await readChromeDevtoolsMcpStatus({ manager: () => manager, catalogStorageRoot: storageRoot, chromeUserDataDir })).connection).toMatchObject({ state: 'target_missing', verified: false })
  })

  it('probes loopback /json/version for browserUrl mode and clears verification on reconfigure', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ Browser: 'Chrome/146.0.0.0', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/mock-guid' }))
        return
      }
      res.writeHead(404); res.end()
    })
    const { port } = await listenOnFetchLoopback(server)
    try {
      const configured = await configureChromeDevtoolsMcp({ mode: 'browserUrl', browserUrl: `http://127.0.0.1:${port}`, enabled: true, manager: () => manager, changed: () => {}, catalogStorageRoot: storageRoot, chromeUserDataDir })
      expect(configured.connection).toMatchObject({ state: 'target_ready', verified: false, targetPort: port, browserVersion: 'Chrome/146.0.0.0' })
      expect((await testChromeDevtoolsMcpConnection({ manager: () => manager, catalogStorageRoot: storageRoot, chromeUserDataDir, runConnectionCheck: async () => ({ ok: true, pageCount: 1 }) })).connection).toMatchObject({ state: 'connected', verified: true, browserVersion: 'Chrome/146.0.0.0', pageCount: 1 })
      expect((await configureChromeDevtoolsMcp({ mode: 'isolated', enabled: true, manager: () => manager, changed: () => {}, catalogStorageRoot: storageRoot, chromeUserDataDir })).connection).toMatchObject({ state: 'target_ready', verified: false })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('parsePluginMarketplaceCatalogDocument updatedAt handling', () => {
  it('preserves valid ISO or epoch updatedAt values and omits malformed ones without dropping entries', () => {
    const parsed = parsePluginMarketplaceCatalogDocument({
      schemaVersion: PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
      entries: [
        sampleEntry({ id: 'iso-entry', updatedAt: '2026-12-20T08:30:00Z' }),
        { ...sampleEntry({ id: 'epoch-entry' }), updatedAt: Date.UTC(2026, 11, 15, 0, 0, 0) },
        { ...sampleEntry({ id: 'bad-entry' }), updatedAt: 'not-a-timestamp' },
      ],
    })
    expect(parsed.skippedCount).toBe(0)
    expect(parsed.document.entries.map(item => [item.id, item.updatedAt])).toEqual([
      ['iso-entry', '2026-12-20T08:30:00Z'],
      ['epoch-entry', '2026-12-15T00:00:00.000Z'],
      ['bad-entry', undefined],
    ])
  })

  it('supports native tool and hook capabilities in catalog schema and filter normalization', () => {
    const parsed = parsePluginMarketplaceCatalogDocument({
      schemaVersion: PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
      entries: [sampleEntry({ id: 'tool-hook-entry', capabilities: ['工具', '钩子', 'Skill'] })],
    })
    expect(parsed.skippedCount).toBe(0)
    expect(parsed.document.entries[0]?.capabilities).toEqual(['工具', '钩子', 'Skill'])
    expect(normalizePluginMarketplaceCapabilityFilter('工具')).toBe('tool')
    expect(normalizePluginMarketplaceCapabilityFilter('tools')).toBe('tool')
    expect(normalizePluginMarketplaceCapabilityFilter('钩子')).toBe('hook')
    expect(normalizePluginMarketplaceCapabilityFilter('hooks')).toBe('hook')
  })
})
