// SPDX-License-Identifier: MPL-2.0
import { PROVIDER_RATE_LIMIT_CHANNELS } from '@shared/providers/providerRateLimits'
import { installDashboardRateTracker, readSessionRateLimits, subscribeRateObservations } from '../../services/providers/usage/provider-rate-observations'
import { ProviderDashboardRateService } from '../../services/providers/usage/provider-dashboard-rate-service'
import { readOpenAIDashboardRates } from '../../services/providers/usage/openai-dashboard-rate-browser'
import { readGoogleStudioDashboardRates } from '../../services/providers/usage/google-studio-rate-browser'
import { readVertexDashboardRates, vertexDashboardBinding } from '../../services/providers/usage/vertex-dashboard-rates'
import { isGooglePublisherModel } from '../../services/providers/google-generate-content/endpoint'
import { ProviderDashboardRateCache } from '../../services/providers/usage/provider-dashboard-rate-cache'
import { getDb } from '../../services/persistence/database/app-database'
import { registerUsageBalances } from '../../services/persistence/agent-usage-assessment'
import { queueUsageAssessment } from '../../services/persistence/agent-usage-governance'
import { lastDashboardRequestRoute } from '../../services/persistence/database/last-dashboard-request-route'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { isOfficialGoogleGenerateContentBaseUrl, isOfficialOpenAIGlobalEndpoint, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { resolveProviderCredentialRouteBaseUrl } from '@shared/providers/googleVertex'
import { ipcMain, type BrowserWindow } from 'electron'
import { PROVIDER_QUOTA_CHANGED_CHANNEL, PROVIDER_QUOTA_CLAUDE_REFRESH_CHANNEL, PROVIDER_QUOTA_READ_CHANNEL, type ProviderQuotaReadInput } from '@shared/providers/providerQuota'
import { ProviderQuotaService } from '../../services/providers/usage/provider-quota-service'
import { registerCredentialPoolQuotaReader } from '../../services/providers/auth/provider-credential-pool-service'
import { GOOGLE_BILLING_CHANNEL, parseGoogleBillingRequest } from '@shared/providers/googleBilling'
import { GoogleBillingService } from '../../services/providers/usage/google-billing-service'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { OPENAI_BILLING_CHANNEL, parseOpenAIBillingRequest } from '@shared/providers/openaiBilling'
import { OpenAIBillingService } from '../../services/providers/usage/openai-billing-service'
import { getProviderApiKeyEntries, loadConfig, registerRuntimeConfigurationListener, withConfigAfterPendingWrites } from '../../services/config/config-store'
import { OPENAI_BILLING_WEB_CHANNEL, parseOpenAIWebBalanceRequest } from '@shared/providers/openaiBillingWeb'
import { OpenAIBillingWebService } from '../../services/providers/usage/openai-billing-web-service'

export function registerProviderQuotaHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation) {
  const changed = (provider: string) => {
    queueUsageAssessment()
    const window = getWindow()
    if (window && !window.isDestroyed()) window.webContents.send(PROVIDER_QUOTA_CHANGED_CHANNEL, provider)
  }
  ipcMain.handle(PROVIDER_RATE_LIMIT_CHANNELS.read, (event, sessionId: unknown, model?: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new TypeError('invalid_rate_limit_session')
    if (model !== undefined && typeof model !== 'string') throw new TypeError('invalid_rate_limit_model')
    return readSessionRateLimits(sessionId, model)
  })
  const rateChanged = (sessionId: string) => {
    const window = getWindow()
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      try { window.webContents.send(PROVIDER_RATE_LIMIT_CHANNELS.changed, sessionId) } catch { /* The renderer can close during dispatch. */ }
    }
  }
  const stopRateEvents = subscribeRateObservations(rateChanged)
  const googleBilling = new GoogleBillingService({ onChanged: () => { changed('google'); studio.refreshBindings() } })
  const openaiBilling = new OpenAIBillingService()
  const openaiBalance = new OpenAIBillingWebService({ onChanged: () => { changed('openai'); dashboard.refreshBindings() } })
  const dashboard = new ProviderDashboardRateService(key => openaiBalance.dashboardBinding(key), readOpenAIDashboardRates, rateChanged, {
    cache: new ProviderDashboardRateCache(),
    restoreRoute: sessionId => {
      const config = loadConfig(['providers']).providers.openai
      const endpoint = resolveProviderRouteBaseUrl('openai', config?.baseUrl)
      if (!config || config.authType === 'oauth' || !isOfficialOpenAIGlobalEndpoint(endpoint)) return
      return lastDashboardRequestRoute(getDb(), sessionId, fingerprintProviderEndpoint(endpoint))
    },
  })
  const detachDashboard = installDashboardRateTracker(dashboard)
  const studio = new ProviderDashboardRateService((keyId, fingerprint) => {
    const channel = loadConfig(['providers']).providers.google
    if (!channel) return
    const keys = getProviderApiKeyEntries(channel), key = keys.find(item => item.id === keyId && item.enabled !== false)
    if (!key) return
    const url = resolveProviderCredentialRouteBaseUrl({ provider: 'google', channelBaseUrl: channel.baseUrl, credential: key, credentialCount: keys.length })
    if (isOfficialGoogleGenerateContentBaseUrl(url) && fingerprintProviderEndpoint(url) === fingerprint) return googleBilling.dashboardBinding(keyId)
  }, readGoogleStudioDashboardRates, rateChanged, { provider: 'google', cache: new ProviderDashboardRateCache(undefined, 'google'),
    restoreRoute: id => lastDashboardRequestRoute(getDb(), id, undefined, 'google') })
  const vertex = new ProviderDashboardRateService(vertexDashboardBinding, readVertexDashboardRates, rateChanged, { provider: 'google-vertex',
    cache: new ProviderDashboardRateCache(undefined, 'google-vertex'), restoreRoute: id => {
      const route = lastDashboardRequestRoute(getDb(), id, undefined, 'google-vertex')
      return route && isGooglePublisherModel(route.model) ? route : undefined
    } })
  const detachStudio = installDashboardRateTracker(studio, 'google', key => googleBilling.dashboardBinding(key)?.projectId)
  const detachVertex = installDashboardRateTracker(vertex, 'google-vertex')
  const detachConfig = registerRuntimeConfigurationListener(change => {
    if (change.providers?.includes('openai')) dashboard.refreshBindings()
    if (change.providers?.includes('google')) studio.refreshBindings()
    if (change.providers?.includes('google-vertex')) vertex.refreshBindings()
  })
  const service = new ProviderQuotaService(undefined, undefined, undefined, googleBilling, openaiBilling, openaiBalance)
  const unregisterBalances = registerUsageBalances(provider => service.peekUsageBalances(provider))
  const unsubscribe = service.subscribe(changed)
  const unregisterPoolReader = registerCredentialPoolQuotaReader(service)
  ipcMain.handle(OPENAI_BILLING_WEB_CHANNEL, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const request = parseOpenAIWebBalanceRequest(payload)
    return withConfigAfterPendingWrites(['providers'], () => {
      assertHostPinnedMainFrame(event, getWindow, location)
      return openaiBalance.command(request).then(result => { assertHostPinnedMainFrame(event, getWindow, location); return result })
    })
  })
  ipcMain.handle(OPENAI_BILLING_CHANNEL, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const request = parseOpenAIBillingRequest(payload)
    return withConfigAfterPendingWrites(['providers'], config => {
      assertHostPinnedMainFrame(event, getWindow, location)
      const result = openaiBilling.command(request, config.providers.openai)
      if (request.action === 'save' || request.action === 'remove') changed('openai')
      return result
    })
  })
  ipcMain.handle(GOOGLE_BILLING_CHANNEL, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return googleBilling.command(parseGoogleBillingRequest(payload))
  })
  ipcMain.handle(PROVIDER_QUOTA_CLAUDE_REFRESH_CHANNEL, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    if (payload !== undefined && payload !== null) throw new TypeError('provider_quota_input_invalid')
    return service.refreshClaude()
  })
  ipcMain.handle(PROVIDER_QUOTA_READ_CHANNEL, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    let input: ProviderQuotaReadInput = {}
    if (payload !== undefined && payload !== null) {
      if (typeof payload !== 'object' || Array.isArray(payload)) throw new TypeError('provider_quota_input_invalid')
      const value = payload as Record<string, unknown>
      if (Object.keys(value).some(key => value[key] !== undefined && key !== 'force' && key !== 'provider' && key !== 'mode') || (value.force != null && typeof value.force !== 'boolean') || (value.provider != null && (typeof value.provider !== 'string' || !value.provider.trim() || value.provider !== value.provider.trim())) || (value.mode != null && value.mode !== 'background' && value.mode !== 'cached')) throw new TypeError('provider_quota_input_invalid')
      input = { ...(typeof value.force === 'boolean' ? { force: value.force } : {}), ...(typeof value.provider === 'string' ? { provider: value.provider } : {}), ...(value.mode == null ? {} : { mode: value.mode as ProviderQuotaReadInput['mode'] }) }
    }
    return service.read(input)
  })
  return () => { unregisterBalances(); detachConfig(); detachDashboard(); detachStudio(); detachVertex(); dashboard.stop(); studio.stop(); vertex.stop(); stopRateEvents(); unsubscribe(); unregisterPoolReader(); service.stop(); googleBilling.stop(); openaiBalance.stop() }
}
