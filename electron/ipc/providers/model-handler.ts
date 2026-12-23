// SPDX-License-Identifier: MPL-2.0
import { startConfiguredRuntimes } from '../../services/providers/local/runtime-control'
import { desktopOllama } from '../../services/providers/local/desktop-ollama'
import { disposeGenerationServices } from '../../services/providers/local/generation-service'
import { registerCatalogExclusions } from '../../services/providers/auth/provider-credential-pool-service'
import { readFileSync, existsSync } from 'node:fs'
import { getDb } from '../../services/persistence/database/app-database'
import { modelDependencies } from '../../services/providers/catalog/model-dependencies'
import { excludedDiscoveryCredentials, executableSources, modelTargetId, registerDirectoryMedia } from '../../services/providers/catalog/model-directory'
import { pluginDirectoryItems } from '../../services/extensions/background-modality-routing'
/** Model discovery for configured APIs and the fixed, Host-owned CLI catalog. */
import { ipcMain, net, type BrowserWindow } from 'electron'
import path from 'node:path'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import { parseProviderModelCatalogRequest, PROVIDER_MODEL_CATALOG_CHANNELS, resolveProviderModelCatalogSelectionMode } from '@shared/providers/providerModelCatalog'
import { ModelFetcher, type ModelEntry } from '../../services/providers/catalog/model-fetcher'
import { loadConfig, saveConfigOrThrow } from '../../services/config/config-store'
import { supplementCatalog } from '../../services/providers/catalog/catalog-recommendation-upgrade'
import { resolveAppStorageBaseDir } from '../../services/persistence/app-storage-paths'
import { replaceMainContextCapabilitySnapshot } from '../../services/providers/capabilities/main-context-capability-registry'
import { ProviderModelCatalogService, installProviderModelCatalogService } from '../../services/providers/catalog/provider-model-catalog'
import { FileProviderModelCatalogStorage } from '../../services/providers/catalog/provider-model-catalog-storage'
import { buildProviderModelSources } from '../../services/providers/catalog/provider-model-catalog-sources'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { sharedCliDetectionCoordinator } from '../../services/providers/cli/cli-detection-coordinator'
import { getMainMaintainedModelCatalog } from '../../services/providers/catalog/main-maintained-model-catalog'
import { CodexCatalogVersionResolver } from '../../services/providers/catalog/codex-catalog-version'

export function registerModelHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
) {
  const notifyUpdated = () => {
    const window = windowGetter()
    if (window && !window.isDestroyed()) window.webContents.send(PROVIDER_MODEL_CATALOG_CHANNELS.updated)
  }
  const maintainedCatalog = getMainMaintainedModelCatalog()
  const discoveryController = new AbortController()
  const fetcher = new ModelFetcher({ maintainedCatalog })
  const refreshMaintained = (force = false) => {
    const previous = maintainedCatalog?.peek?.()?.identity
    return maintainedCatalog?.get({ force }).then((snapshot) => {
      if (!snapshot || snapshot.identity === previous || discoveryController.signal.aborted) return false
      if (!force) notifyUpdated()
      return true
    }).catch(() => false)
  }
  const catalog = new ProviderModelCatalogService({
    codexVersions: new CodexCatalogVersionResolver({
      fetch: net.fetch.bind(net) as unknown as typeof fetch,
      cachePath: path.join(resolveAppStorageBaseDir(), '.config', 'codex-catalog-version.v1.json'),
    }),
    fetchModels: (provider, config) => fetcher.fetchProviderCatalog(provider, { ...config,
      request: { ...config.request, signal: config.request?.signal
        ? AbortSignal.any([config.request.signal, discoveryController.signal]) : discoveryController.signal } }),
    dependencies: (provider, ids, sources) => {
      const config = loadConfig()
      const settings = config.providers[provider]
      if (!settings) return []
      const target = modelTargetId(provider, settings, executableSources(provider, settings, sources))
      const file = path.join(resolveAppStorageBaseDir(), 'secretary', 'profile.json')
      let profile: unknown
      try { if (existsSync(file)) profile = JSON.parse(readFileSync(file, 'utf8')) }
      catch { /* An unreadable optional assistant profile must not block other saved bindings. */ }
      return modelDependencies(provider, new Map(ids.map(id => [id, target(id)])), config, getDb,
        profile && typeof profile === 'object' && 'defaultModel' in profile ? profile.defaultModel : undefined)
    },
    projectModels: (provider, config, models) => fetcher.projectProviderCatalog(provider, config, models),
    storage: new FileProviderModelCatalogStorage(path.join(resolveAppStorageBaseDir(), '.config', 'provider-model-catalog')),
    onChanged: (snapshot) => {
      if (discoveryController.signal.aborted) return
      if (snapshot.direct && snapshot.status === 'ready') {
        // Credentials or selections may have changed while the discovery was in flight.
        const provider = snapshot.provider
        try {
          const config = loadConfig()
          const settings = config.providers[provider]
          if (settings && !settings.catalogRecommendationsApplied) {
            const saved = catalog.executableSnapshot(provider, settings)
            const next = saved.sourceCount && supplementCatalog(settings, saved)
            if (next) {
              saveConfigOrThrow({ ...config, providers: { ...config.providers, [provider]: next } }, { id: provider, persistApiKeys: false })
              snapshot = catalog.snapshot(provider, buildProviderModelSources(provider, next))
            }
          }
        } catch {
          console.warn('[ModelCatalog] Could not supplement the saved model list.', provider)
        }
      }
      const window = windowGetter()
      if (window && !window.isDestroyed()) window.webContents.send(PROVIDER_MODEL_CATALOG_CHANNELS.changed, snapshot)
      notifyUpdated()
    },
  })
  const unregisterMedia = registerDirectoryMedia(pluginDirectoryItems)
  const unregisterExclusions = registerCatalogExclusions(excludedDiscoveryCredentials)
  const uninstallCatalog = installProviderModelCatalogService(catalog)
  startConfiguredRuntimes()
  void refreshMaintained()

  let cliModels: Record<string, ModelEntry[]> = {}
  let cliRefresh: Promise<void> | undefined
  const refreshCli = () => {
    if (cliRefresh) return
    cliRefresh = sharedCliDetectionCoordinator.detectAll()
      .then((backends) => fetcher.fetchAll({}, backends))
      .then((models) => {
        if (JSON.stringify(models) !== JSON.stringify(cliModels)) {
          cliModels = models
          notifyUpdated()
        }
      })
      .catch(() => {})
      .finally(() => { cliRefresh = undefined })
  }

  ipcMain.handle(PROVIDER_MODEL_CATALOG_CHANNELS.read, async (event, input: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const request = parseProviderModelCatalogRequest(input)
    const config = loadConfig().providers[request.provider] ?? {}
    const sources = buildProviderModelSources(request.provider, config, request.draft)
    if (request.scopePreview) {
      const { ids, active, pool } = request.scopePreview
      const selected = sources.filter(s => s.config.credentialIdentity && ids.includes(s.config.credentialIdentity))
        .map(s => ({ ...s, scopePolicy: { active, pool } }))
      return { ...catalog.snapshot(request.provider, selected), draft: true }
    }
    if (request.cachedOnly) {
      return catalog.snapshot(request.provider, sources, resolveProviderModelCatalogSelectionMode(config.modelAllowlist, config.modelAllowlistMode))
    }
    const snapshot = await catalog.read(request.provider, sources, {
      force: request.force, draft: request.draft !== undefined,
      modelAllowlistMode: resolveProviderModelCatalogSelectionMode(config.modelAllowlist, config.modelAllowlistMode),
      metadataRefresh: request.force && request.provider === GOOGLE_VERTEX_PROVIDER_ID
        ? refreshMaintained(true) : undefined,
    })
    // A synchronous refresh can finish the one-time upgrade before read() returns.
    // Its original sources still describe the previous list.
    if (request.force && !request.draft && snapshot.direct && !config.catalogRecommendationsApplied) {
      const saved = loadConfig().providers[request.provider]
      if (saved?.catalogRecommendationsApplied) {
        return catalog.snapshot(request.provider, buildProviderModelSources(request.provider, saved),
          resolveProviderModelCatalogSelectionMode(saved.modelAllowlist, saved.modelAllowlistMode))
      }
    }
    return snapshot
  })

  ipcMain.handle(PROVIDER_MODEL_CATALOG_CHANNELS.test, async (event, input: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const request = parseProviderModelCatalogRequest(input)
    const config = loadConfig().providers[request.provider] ?? {}
    return catalog.testConnection(request.provider, buildProviderModelSources(request.provider, config, request.draft)
      .map(source => ({ ...source, config: { ...source.config, request: { signal: discoveryController.signal } } })))
  })

  let inflightFetchAll: Promise<Record<string, ModelEntry[]>> | null = null
  let forcedFetchRevision = 0
  ipcMain.handle('models:fetch-all', async (event, input: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    const forceRequested = input !== null && typeof input === 'object' && 'force' in input && input.force === true
    if (forceRequested) forcedFetchRevision += 1
    if (inflightFetchAll) return inflightFetchAll
    inflightFetchAll = (async () => {
      let force = forceRequested
      while (true) {
        const revision = forcedFetchRevision
        const config = loadConfig()
        // API last-success snapshots must not wait for CLI probing/app-server startup.
        refreshCli()
        void refreshMaintained()
        const chatProviders = Object.entries(config.providers).filter(([, settings]) =>
          !settings.localRuntimeUnavailable && settings.localRuntime?.engine !== 'generation')
        const snapshots = await Promise.allSettled(chatProviders.map(async ([provider, settings]) => {
          const sources = buildProviderModelSources(provider, settings)
          const snapshot = await catalog.read(provider, sources, {
            force, waitForRefresh: false, modelAllowlistMode: resolveProviderModelCatalogSelectionMode(settings.modelAllowlist, settings.modelAllowlistMode),
          })
          // Management sees all identities. Ordinary chat projects the effective credential pool.
          const pool = executableSources(provider, settings, sources)
          const effective = pool.length === sources.length ? snapshot : catalog.snapshot(provider, pool)
          return { snapshot: effective, primaryConfig: pool[0]?.config }
        }))
        const results = { ...cliModels }
        for (const result of snapshots) {
          if (result.status !== 'fulfilled') continue
          const { snapshot, primaryConfig } = result.value
          const models: ModelEntry[] = [...snapshot.models]
          const missingEnabledModels: ModelEntry[] = (snapshot.enabledModelIds ?? [])
            .filter((id) => !models.some((model) => model.id === id))
            .map((id) => ({
              id, displayName: id, provider: snapshot.provider, supportsThinking: false,
              contextWindowStatus: 'unknown' as const, catalogDefaultEnabled: true,
            }))
          if (missingEnabledModels.length > 0) {
            models.push(...(primaryConfig
              ? fetcher.projectProviderCatalog(snapshot.provider, primaryConfig, missingEnabledModels).map((model) => ({
                  ...model, catalogDefaultEnabled: true,
                }))
              : missingEnabledModels))
          }
          results[`api:${snapshot.provider}`] = models
          results[snapshot.provider] = models
        }
        replaceMainContextCapabilitySnapshot(results)
        if (revision === forcedFetchRevision) return results
        force = true
      }
    })()
    try { return await inflightFetchAll } finally { inflightFetchAll = null }
  })
  return () => { discoveryController.abort(); desktopOllama.dispose(); disposeGenerationServices(); unregisterMedia(); unregisterExclusions(); uninstallCatalog() }
}
