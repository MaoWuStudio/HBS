// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Check, ChevronDown, Eye, EyeOff, Upload, X } from 'lucide-react'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { CredentialStorageNotice } from '@/features/agent/CredentialStorageNotice'
import { OFFICIAL_API_PROVIDER_PRESETS, UNREADABLE_PROVIDER_ROUTE_ENDPOINT } from '@shared/providers/providerDefaults'
import { xaiChannels } from '@shared/providers/providerOAuth'
import { allowedChannelProtocolPreferences, selectedProtocolBaseUrl, supportsGoogleProtocolSelection, type OpenAIProtocolPreference } from '@shared/providers/openaiProtocol'
import { resolveCredentialRequestMode, type ProviderRequestMode } from '@shared/providers/providerRequestMode'
import {
  GOOGLE_VERTEX_PROVIDER_ID,
  googleVertexBaseUrl,
  readGoogleVertexServiceAccount,
  tryReadGoogleVertexServiceAccountProjectId,
} from '@shared/providers/googleVertex'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import type { ProviderConnectionTestResult } from '@shared/providers/providerModelCatalog'
import { buildProviderApiKeyMutations, createApiKeyDraft } from '@/features/configuration/components/apiConfigCredentialDrafts'
import { useI18n } from '@/i18n/I18nProvider'
import { ApiProtocolInfoTooltip } from '@/features/agent/ChannelInfoTooltip'
import { FirstRunActions } from './FirstRunActions'
import { GoogleProtocolInfo, ProviderProtocolSelect } from '@/features/configuration/components/ProviderProtocolSelect'

const KEY_SITES: Record<string, string> = {
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  google: 'https://aistudio.google.com/apikey',
  'google-vertex': 'https://console.cloud.google.com/apis/credentials',
  deepseek: 'https://platform.deepseek.com/api_keys',
  xai: 'https://console.x.ai',
  xai_api: 'https://console.x.ai',
  tencent_hunyuan: 'https://console.cloud.tencent.com/tokenhub/apikey',
  meta_muse: 'https://dev.meta.ai/',
  xiaomi_mimo: 'https://mimo.mi.com/platform/console/api-keys',
  volcengine: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
}

const VERTEX_ENDPOINT_PLACEHOLDER = 'https://aiplatform.googleapis.com/v1/projects/<project>/locations/global/endpoints/openapi'

export interface FirstRunChannelChoice {
  id: string
  name: string
  config: RendererApiProviderConfig
}

export interface FirstRunChannelDraft {
  provider: string
  apiKey: string
  endpoint: string
  endpointEdited?: boolean
  customName?: string
  protocol?: OpenAIProtocolPreference
  requestMode?: ProviderRequestMode
}

export function FirstRunChannel({ draft, onChange, onBack, onSkip, onSaved, onCustom, onSubscription }: {
  draft: FirstRunChannelDraft
  onChange: (draft: FirstRunChannelDraft) => void
  onBack: () => void
  onSkip: () => void
  onCustom: () => void
  onSubscription?: () => void
  onSaved: (channel: FirstRunChannelChoice) => void
}) {
  const { t } = useI18n()
  const protocolSelectId = useId()
  const [configs, setConfigs] = useState<Record<string, RendererApiProviderConfig> | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [visible, setVisible] = useState(false)
  const [importedFile, setImportedFile] = useState('')
  const [importError, setImportError] = useState('')
  const [readingFile, setReadingFile] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ProviderConnectionTestResult | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const filePickerRef = useRef<HTMLInputElement>(null)
  const testGeneration = useRef(0)
  const { provider, apiKey, endpoint } = draft

  useEffect(() => {
    if (!window.workbench?.loadConfig) {
      setError(t('welcome.channelReadFailed'))
      return
    }
    let current = true
    void window.workbench.loadConfig().then(value => {
      if (current) setConfigs(value.providers)
    }).catch(() => { if (current) setError(t('welcome.channelReadFailed')) })
    return () => { current = false }
  }, [attempt, t])

  const resetTest = () => {
    ++testGeneration.current
    setTesting(false)
    setTestResult(null)
  }

  const xai = xaiChannels(configs ?? {})
  const options = new Map<string, string>(OFFICIAL_API_PROVIDER_PRESETS.map(preset => [preset.id === 'xai' ? xai.api : preset.id, preset.name]))
  for (const [id, config] of Object.entries(configs ?? {})) {
    if (id === 'openai-codex' || config.authType === 'oauth') options.delete(id)
    else options.set(id, config.displayName || options.get(id) || id)
  }
  const custom = draft.customName !== undefined
  const id = custom || options.has(provider) ? provider : ''
  const vertex = !custom && id === GOOGLE_VERTEX_PROVIDER_ID
  const channels = [...options].sort(([left], [right]) =>
    Number(!!configs?.[right]?.apiKeys.length) - Number(!!configs?.[left]?.apiKeys.length))

  useLayoutEffect(() => {
    // Reveal a previously selected row on return without scrolling the whole window.
    const list = listRef.current
    const row = list?.querySelector<HTMLInputElement>('input:checked')?.closest('label')
    if (!list || !row) return
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
    }
  }, [configs, id])

  useEffect(() => {
    resetTest()
    setImportedFile('')
    setImportError('')
  }, [id, custom])

  const name = custom ? draft.customName!.trim() : options.get(id) ?? id
  const config = configs?.[id]
  const savedKey = config?.apiKeys.find(entry => entry.enabled && entry.id === config.activeApiKeyId)
    ?? config?.apiKeys.find(entry => entry.enabled)
  const usingSaved = !apiKey.trim() && !!savedKey
  const preset = OFFICIAL_API_PROVIDER_PRESETS.find(item => item.id === (id === 'xai_api' ? 'xai' : id))
  const savedBaseUrl = config?.baseUrlUnavailable ? '' : config?.baseUrl?.trim() ?? ''
  const presetEndpoint = preset?.defaultEndpoint ?? ''
  const channelDefaultEndpoint = savedBaseUrl || presetEndpoint
  const needsEndpoint = !channelDefaultEndpoint && !usingSaved
  const endpointInputValue = draft.endpointEdited ? endpoint : (needsEndpoint ? endpoint : channelDefaultEndpoint)
  const trimmedEndpoint = endpointInputValue.trim()
  const channelUrl = draft.endpointEdited
    ? (trimmedEndpoint || presetEndpoint)
    : (needsEndpoint ? endpoint.trim() : channelDefaultEndpoint)
  const destination = usingSaved && !draft.endpointEdited ? (savedKey.baseUrl ?? channelUrl) : channelUrl
  const endpointChanged = needsEndpoint
    ? Boolean(endpoint.trim())
    : Boolean(draft.endpointEdited && (trimmedEndpoint ? trimmedEndpoint !== channelDefaultEndpoint : Boolean(savedBaseUrl)))
  const nextBaseUrl = needsEndpoint
    ? endpoint.trim()
    : trimmedEndpoint
      ? (trimmedEndpoint === presetEndpoint && !savedBaseUrl ? '' : trimmedEndpoint)
      : ''
  const hasCustomEndpoint = Boolean(
    presetEndpoint && (
      (draft.endpointEdited ? Boolean(trimmedEndpoint && trimmedEndpoint !== presetEndpoint) : Boolean(savedBaseUrl && savedBaseUrl !== presetEndpoint))
      || (usingSaved && !draft.endpointEdited && Boolean(savedKey?.baseUrl && savedKey.baseUrl !== presetEndpoint))
    ),
  )

  const savedProtocol = config?.openaiProtocol ?? 'auto'
  const protocol = draft.protocol ?? savedProtocol
  const editableProtocol = allowedChannelProtocolPreferences(id).length > 0 && !config?.protocolAdapterId && !config?.protocolAdapterIdUnavailable
  const displayUrl = editableProtocol && destination ? selectedProtocolBaseUrl(id, destination, protocol) : destination
  let savedMode: ProviderRequestMode | undefined
  try {
    savedMode = resolveCredentialRequestMode(id, { ...config, baseUrl: config?.baseUrlUnavailable && !needsEndpoint && !endpointChanged
      ? UNREADABLE_PROVIDER_ROUTE_ENDPOINT : channelUrl }, usingSaved ? savedKey : {}, destination)
  } catch { /* Leave an unreadable endpoint preference unselected until the user chooses. */ }
  const mode = draft.requestMode ?? savedMode
  const protocolChanged = editableProtocol && draft.protocol !== undefined && draft.protocol !== savedProtocol
  const modeChanged = draft.requestMode !== undefined && draft.requestMode !== savedMode
  const missingEndpoint = (needsEndpoint && !endpoint.trim()) || (vertex && draft.endpointEdited && !trimmedEndpoint && !savedKey?.baseUrl)
  const canContinue = !!configs && !!id && !!name && (usingSaved || !!apiKey.trim()) && !missingEndpoint
  const supportsConnectionTest = typeof window.workbench?.testProviderConnection === 'function'
  const keySite = !custom ? KEY_SITES[id] : undefined

  const importVertexJson = async (file: File) => {
    setReadingFile(true)
    setImportError('')
    try {
      const contents = await file.text()
      const account = readGoogleVertexServiceAccount(contents)
      setVisible(false)
      setImportedFile(file.name)
      resetTest()
      onChange({
        ...draft,
        apiKey: contents,
        ...(account.project_id && !endpointInputValue.trim() ? { endpoint: googleVertexBaseUrl(account.project_id), endpointEdited: true } : {}),
      })
      setError('')
    } catch {
      setImportError(t('welcome.vertexJsonInvalid'))
    } finally {
      setReadingFile(false)
    }
  }

  const runConnectionTest = async () => {
    if (!supportsConnectionTest || !canContinue || busy || testing) return
    const version = ++testGeneration.current
    setTesting(true)
    setTestResult(null)
    try {
      const result = await window.workbench.testProviderConnection({
        provider: id,
        force: true,
        draft: {
          ...(destination ? { baseUrl: destination } : {}),
          ...(editableProtocol ? { openaiProtocol: protocol } : {}),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : savedKey ? { keyId: savedKey.id } : {}),
        },
      })
      if (version === testGeneration.current) setTestResult(result)
    } catch (failure) {
      if (version === testGeneration.current) {
        setTestResult({
          success: false,
          message: failure instanceof Error ? failure.message : String(failure),
          checkedAt: Date.now(),
        })
      }
    } finally {
      if (version === testGeneration.current) setTesting(false)
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !canContinue) return
    setError('')
    if (usingSaved && config && !endpointChanged && !protocolChanged && !modeChanged) { onSaved({ id, name, config }); return }
    setBusy(true)
    try {
      const key = usingSaved ? undefined : createApiKeyDraft(id, name, (config?.apiKeys.length ?? 0) + 1, true)
      const saved = await window.workbench.updateConfig({
        provider: id, ...(!config ? { displayName: name } : {}),
        ...(endpointChanged ? { baseUrl: nextBaseUrl } : {}),
        ...(key ? { activeApiKeyId: key.id, apiKeyMutations: buildProviderApiKeyMutations([{ ...key, apiKey: apiKey.trim() }]) } : {}),
        ...(protocolChanged ? { openaiProtocol: protocol } : {}),
        ...(modeChanged ? { requestMode: mode, ...(usingSaved && !endpointChanged && savedKey.baseUrl ? { requestModeKeyId: savedKey.id } : {}) } : {}),
      })
      onSaved({ id, name, config: saved })
    } catch (failure) {
      const duplicate = failure instanceof Error && failure.message.includes('config_api_key_duplicate_credential')
      setError(t(duplicate ? 'welcome.duplicateKey' : 'welcome.channelSaveFailed'))
    } finally { setBusy(false) }
  }

  const connectionFields = <>
    {!custom && !needsEndpoint && !vertex && id && <div className="first-run-field">
      <label htmlFor="welcome-endpoint">{t('welcome.endpoint')}</label>
      <input
        id="welcome-endpoint"
        type="url"
        spellCheck={false}
        disabled={!configs || busy}
        placeholder={presetEndpoint || t('welcome.customEndpointPlaceholder')}
        value={endpointInputValue}
        onChange={event => {
          resetTest()
          onChange({ ...draft, endpoint: event.target.value, endpointEdited: true })
          setError('')
        }}
      />
    </div>}
    {editableProtocol && <div className="first-run-field">
      <span className="first-run-field__label-row">
        <label htmlFor={protocolSelectId}>{t('prototype.channel.protocol')}</label>
        {supportsGoogleProtocolSelection(id) ? <GoogleProtocolInfo /> : <ApiProtocolInfoTooltip />}
      </span>
      <ProviderProtocolSelect
        id={protocolSelectId}
        provider={id}
        baseUrl={destination}
        value={protocol}
        disabled={!configs || busy}
        onChange={value => {
          resetTest()
          onChange({ ...draft, protocol: value })
        }}
      />
    </div>}
    <fieldset className="first-run-request-mode" disabled={!configs || busy}>
      <legend>{t('prototype.channel.requestMode')}</legend>
      <div>{(['streaming', 'non_streaming'] as const).map(value => <label key={value}>
        <input
          type="radio"
          name="request-mode"
          value={value}
          className="hbs-sr-only"
          checked={mode === value}
          onChange={() => onChange({ ...draft, requestMode: value })}
        />
        {t(value === 'streaming' ? 'prototype.chat.streamingRequest' : 'prototype.chat.nonStreamingRequest')}
      </label>)}</div>
    </fieldset>
  </>

  const connectionOutcome = !testResult
    ? null
    : testResult.status === 'not_verified'
      ? 'unverified'
      : testResult.success
        ? testResult.modelCount === 0 ? 'empty' : 'success'
        : 'failure'
  const connectionLabel = connectionOutcome === 'success' && testResult?.modelCount !== undefined ? 'catalog' : connectionOutcome

  const summaryBadge = vertex
    ? t(mode === 'non_streaming' ? 'prototype.chat.nonStreamingRequest' : 'prototype.chat.streamingRequest')
    : hasCustomEndpoint
      ? t('welcome.endpointCustomBadge')
      : presetEndpoint
        ? t('welcome.endpointOfficialKeyOnly')
        : ''

  return <form className="first-run-form" onSubmit={submit}>
    <div className={custom ? 'first-run-custom' : 'first-run-channel'}>
      {!custom && <fieldset className="first-run-providers" disabled={!configs || busy}>
        <legend>
          <span>{t('welcome.provider')}</span>
          <span className="first-run-providers__legend-actions">
            {onSubscription && (
              <button type="button" className="first-run-link first-run-providers__action" disabled={busy} onClick={onSubscription}>
                {t('welcome.subscriptionLogin')}
              </button>
            )}
            <button type="button" className="first-run-link first-run-providers__custom" disabled={busy} onClick={onCustom}>
              {t('prototype.ui.custom')}
            </button>
          </span>
        </legend>
        <div ref={listRef} className="first-run-providers__list">
          {channels.map(([value, label]) => {
            const saved = configs?.[value]
            return <label key={value} className="first-run-providers__row">
              <input type="radio" className="hbs-sr-only" name="welcome-provider" value={value} checked={value === id}
                onChange={() => {
                  onChange({ provider: value, apiKey: '', endpoint: '' })
                  setVisible(false)
                  setError('')
                }} />
              <span className="first-run-providers__logo" aria-hidden="true">
                <ProviderIcon provider={value + ' ' + label} size={23} variant="color" fallback={Array.from(label)[0]} />
              </span>
              <span className="first-run-providers__name">{label}</span>
              <span className="first-run-providers__meta">{saved?.apiKeysUnavailable
                ? t('apiConfig.credentialStatusUnavailable')
                : saved?.apiKeys.length ? t('prototype.ui.keys', { p0: saved.apiKeys.length }) : null}</span>
              <Check size={16} className="first-run-providers__check" aria-hidden="true" />
            </label>
          })}
        </div>
      </fieldset>}
      <div className="first-run-channel__fields">
        {custom && <div className="first-run-field">
          <label htmlFor="welcome-channel-name">{t('apiConfig.addProviderPrompt')}</label>
          <input
            id="welcome-channel-name"
            required
            disabled={busy}
            placeholder={t('welcome.customNamePlaceholder')}
            value={draft.customName}
            onChange={event => onChange({ ...draft, customName: event.target.value })}
          />
        </div>}
        {id && (needsEndpoint || vertex) && <div className="first-run-field">
          <label htmlFor="welcome-endpoint">{t(vertex ? 'welcome.vertexEndpoint' : 'welcome.endpoint')}</label>
          <input
            id="welcome-endpoint"
            type="url"
            spellCheck={false}
            required={needsEndpoint}
            disabled={busy}
            placeholder={vertex ? VERTEX_ENDPOINT_PLACEHOLDER : t('welcome.customEndpointPlaceholder')}
            value={endpointInputValue}
            onChange={event => {
              resetTest()
              onChange({ ...draft, endpoint: event.target.value, endpointEdited: true })
              setError('')
            }}
          />
        </div>}
        <div className="first-run-field">
          <div className="first-run-field__head">
            <label htmlFor="welcome-key">{vertex ? t('welcome.vertexCredential') : 'API Key'}</label>
            {keySite && typeof window.workbench?.browserWorkbenchOpenExternalLink === 'function' && (
              <button
                type="button"
                className="first-run-link first-run-field__head-link"
                disabled={busy}
                onClick={() => { void window.workbench.browserWorkbenchOpenExternalLink({ url: keySite }) }}
              >
                {t(vertex ? 'welcome.openCloudConsole' : 'welcome.getApiKey')}
              </button>
            )}
          </div>
          <div className={`first-run-input${vertex ? ' first-run-input--import' : ''}`}>
            <input
              id="welcome-key"
              type={visible ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              disabled={!configs || !id || busy || readingFile}
              placeholder={t(savedKey ? 'welcome.savedKey' : vertex ? 'welcome.enterVertexCredential' : 'welcome.enterKey')}
              value={apiKey}
              onChange={event => {
                resetTest()
                setImportedFile('')
                setImportError('')
                const nextApiKey = event.target.value
                const projectId = vertex ? tryReadGoogleVertexServiceAccountProjectId(nextApiKey) : undefined
                onChange({
                  ...draft,
                  apiKey: nextApiKey,
                  ...(projectId && !endpointInputValue.trim()
                    ? { endpoint: googleVertexBaseUrl(projectId), endpointEdited: true }
                    : {}),
                })
                setError('')
              }}
            />
            <div className="first-run-input__actions">
              {vertex && (
                <button
                  type="button"
                  className="first-run-input__action"
                  disabled={!configs || busy || readingFile}
                  aria-label={t('welcome.importVertexJson')}
                  data-hbs-tooltip={t('welcome.importVertexJson')}
                  onClick={() => filePickerRef.current?.click()}
                >
                  <Upload size={15} />
                </button>
              )}
              <button
                type="button"
                className="first-run-input__action"
                disabled={!apiKey || busy}
                aria-label={t(visible ? 'welcome.hideKey' : 'welcome.showKey')}
                onClick={() => setVisible(!visible)}
              >
                {visible ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>
          </div>
          <CredentialStorageNotice className="first-run-field__meta" />
          {vertex && <>
            <input
              ref={filePickerRef}
              hidden
              type="file"
              accept=".json,application/json"
              aria-label={t('welcome.importVertexJson')}
              onChange={event => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) void importVertexJson(file)
              }}
            />
            {importedFile && <span role="status" className="first-run-field__meta">{importedFile}</span>}
            {importError && <span role="alert" className="first-run-field__error">{importError}</span>}
          </>}
        </div>
        {custom ? connectionFields : <details key={id} className="first-run-channel__options">
          <summary title={t('welcome.connectionOptions')} aria-label={[t('welcome.connectionSettings'), summaryBadge, displayUrl].filter(Boolean).join(' · ')}>
            <span className="first-run-channel__summary-main">
              <span className="first-run-channel__summary-title">{t('welcome.connectionSettings')}</span>
              {summaryBadge && <span className="first-run-channel__summary-badge">{summaryBadge}</span>}
            </span>
            <ChevronDown size={13} aria-hidden="true" />
            {displayUrl && !vertex && <span className="first-run-channel__summary-url">{displayUrl}</span>}
          </summary>
          <div className="first-run-channel__options-body">
            {connectionFields}
          </div>
        </details>}
        {supportsConnectionTest && (
          <div className="first-run-connection-test">
            <button
              type="button"
              className="first-run-secondary-btn"
              disabled={!canContinue || busy || testing}
              onClick={() => { void runConnectionTest() }}
            >
              {t('welcome.testConnection')}
            </button>
            {testing && <span role="status" className="first-run-connection-test__status">{t('prototype.channel.connection.testing')}</span>}
            {!testing && testResult && connectionOutcome && connectionLabel && (
              <span
                role="status"
                className="first-run-connection-test__status"
                data-outcome={connectionOutcome}
                title={testResult.message}
              >
                {connectionOutcome === 'success' && <Check size={14} aria-hidden="true" />}
                {connectionOutcome === 'failure' && <X size={14} aria-hidden="true" />}
                <span>
                  {t(`prototype.channel.connection.${connectionLabel}`)}
                  {connectionOutcome === 'success' && testResult.modelCount !== undefined ? ` · ${testResult.modelCount}` : ''}
                  {connectionOutcome === 'failure' && testResult.message ? `：${testResult.message}` : ''}
                </span>
              </span>
            )}
          </div>
        )}
      </div>
    </div>
    {error && <p role="alert">{error} {!configs && <button type="button" className="first-run-link" onClick={() => { setError(''); setAttempt(attempt + 1) }}>{t('welcome.retry')}</button>}</p>}
    <FirstRunActions label={t('welcome.saveContinue')} disabled={!canContinue} busy={busy} onBack={onBack} onSkip={custom ? undefined : onSkip} />
  </form>
}
