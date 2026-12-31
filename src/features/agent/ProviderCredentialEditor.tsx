// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Eye, EyeOff, Upload } from 'lucide-react'
import { GOOGLE_VERTEX_PROVIDER_ID, readGoogleVertexServiceAccount, tryReadGoogleVertexServiceAccountProjectId } from '@shared/providers/googleVertex'
import type { ApiKeyDraft } from '@/features/configuration/components/apiConfigCredentialDrafts'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { hasDroppedFiles, useGlobalDragReset } from '@/lib/useGlobalDragReset'
import type { ProviderConnectionTestResult } from '@shared/providers/providerModelCatalog'
import { ChannelTestButton, ConnectionFailure } from './ChannelFeedback'

const keySites: Record<string, string> = { kimi_code: 'https://www.kimi.com/code/console', moonshotai: 'https://platform.kimi.com/console/api-keys', doubao_voice: 'https://console.volcengine.com/speech/new/setting/apikeys', openai: 'https://platform.openai.com/api-keys', anthropic: 'https://console.anthropic.com/settings/keys', google: 'https://aistudio.google.com/apikey', 'google-vertex': 'https://console.cloud.google.com/apis/credentials', deepseek: 'https://platform.deepseek.com/api_keys', xai: 'https://console.x.ai' }

/** Transient reveal/import state belongs to the currently edited credential. */
export function ProviderCredentialEditor({ provider, credential, defaultEndpoint, fresh, busy, testDisabled, connection, tokenPlan, projectChanges, onPatch, onImport, onTest, onSave, onCancel }: {
  provider: string; credential: ApiKeyDraft; defaultEndpoint?: string; fresh: boolean; busy: boolean; testDisabled: boolean
  connection: { testing: boolean; result: ProviderConnectionTestResult | null }
  projectChanges?: ReactNode
  tokenPlan: boolean
  onPatch: (update: Partial<ApiKeyDraft>) => void
  onImport: (contents: string, projectId?: string) => void
  onTest: () => void; onSave: () => void; onCancel: () => void
}) {
  const text = usePrototypeText(), { t } = useI18n(), inputId = useId()
  const vertex = provider === GOOGLE_VERTEX_PROVIDER_ID
  const showEndpointField = vertex || credential.hadBaseUrl || Boolean(credential.baseUrl) || Boolean(credential.baseUrlUnavailable)
  const autoProjectId = vertex
    ? (credential.apiKey.trim()
        ? tryReadGoogleVertexServiceAccountProjectId(credential.apiKey)
        : credential.serviceAccountProjectId?.trim())
    : undefined
  const endpointPlaceholder = defaultEndpoint
    ? (vertex && autoProjectId && defaultEndpoint.includes(`/projects/${encodeURIComponent(autoProjectId)}/`)
        ? text('自动跟随 JSON 项目：{{endpoint}}', { endpoint: defaultEndpoint })
        : defaultEndpoint)
    : vertex
      ? 'https://aiplatform.googleapis.com/v1/projects/<project>/locations/global/endpoints/openapi'
      : text('留空跟随渠道服务地址')
  const [reveal, setReveal] = useState(false)
  const [importError, setImportError] = useState('')
  const [importedFile, setImportedFile] = useState('')
  const [reading, setReading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const resetDragOver = useCallback(() => setDragOver(false), [])
  useGlobalDragReset(dragOver, resetDragOver)
  const picker = useRef<HTMLInputElement>(null)
  const secret = useRef<HTMLInputElement>(null)
  const endpoint = useRef<HTMLInputElement>(null)
  const generation = useRef(0)
  useEffect(() => () => { ++generation.current }, [])

  const importFile = async (file: File) => {
    const version = ++generation.current
    setReading(true); setImportError('')
    try {
      const contents = await file.text()
      if (version !== generation.current) return
      const account = readGoogleVertexServiceAccount(contents)
      setReveal(false)
      onImport(contents, account.project_id)
      setImportedFile(file.name)
    } catch {
      if (version === generation.current) setImportError(text('无法读取服务账号 JSON，请选择 Google Cloud 下载的完整私钥文件。'))
    } finally {
      if (version === generation.current) setReading(false)
    }
  }

  return <div
    className="hbs-channel__card"
    data-drag-over={vertex && dragOver ? '1' : undefined}
    style={{
      position: 'relative',
      ...(vertex && dragOver ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 2px var(--accent-soft)' } : {}),
    }}
    onDragEnter={vertex ? (event) => {
      if (!hasDroppedFiles(event.dataTransfer)) return
      event.preventDefault()
      setDragOver(true)
    } : undefined}
    onDragOver={vertex ? (event) => {
      if (!hasDroppedFiles(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      setDragOver(true)
    } : undefined}
    onDragLeave={vertex ? (event) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        setDragOver(false)
      }
    } : undefined}
    onDrop={vertex ? (event) => {
      setDragOver(false)
      const file = event.dataTransfer?.files?.[0]
      if (!file) return
      event.preventDefault()
      event.stopPropagation()
      void importFile(file)
    } : undefined}
  >
    {vertex && dragOver && (
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: '4px',
          zIndex: 8,
          pointerEvents: 'none',
          borderRadius: '10px',
          border: '1.5px dashed var(--accent)',
          background: 'color-mix(in srgb, var(--surface-elevated) 88%, var(--accent) 12%)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--accent)',
          fontSize: '12.5px',
          fontWeight: 500,
        }}
      >
        {text('松开导入 Google Cloud 服务账号 JSON')}
      </div>
    )}
    <div className="hbs-channel__section-head">
      <strong>{text(credential.configured ? '替换密钥' : '添加密钥')}</strong>
      {keySites[provider] && <button className="hbs-channel__link" type="button" onClick={() => { void window.workbench.browserWorkbenchOpenExternalLink({ url: keySites[provider] }) }}>{text(vertex ? 'Google Cloud ↗' : '获取密钥 ↗')}</button>}
    </div>
    <label className="hbs-channel__field"><span>{text('名称')}</span><input aria-label={text('密钥名称')} value={credential.name} onChange={event => onPatch({ name: event.target.value })} /></label>
    <div className="hbs-channel__field">
      <label htmlFor={inputId}>{text(vertex ? 'Cloud 凭证' : '密钥')}</label>
      <div className={`hbs-channel__secret${vertex ? ' hbs-channel__secret--import' : ''}`}>
        <input id={inputId} ref={secret} aria-label={text('密钥内容')} autoComplete="off" spellCheck={false}
          type={reveal ? 'text' : 'password'} value={credential.apiKey}
          placeholder={text(credential.configured ? '留空保留已有密钥' : vertex ? 'Cloud API Key 或服务账号 JSON' : '输入 API Key')}
          onChange={event => {
            ++generation.current; setReading(false); setImportError(''); setImportedFile('')
            onPatch({ apiKey: event.target.value })
          }} />
        <div className="hbs-channel__secret-actions">
          {vertex && <button type="button" className="hbs-channel__icon" disabled={reading} aria-busy={reading}
            aria-label={text('导入服务账号 JSON')} data-hbs-tooltip={text(reading ? '正在导入…' : '导入服务账号 JSON')}
            onClick={() => picker.current?.click()}><Upload size={14} /></button>}
          <button type="button" className="hbs-channel__icon" aria-label={text(reveal ? '隐藏密钥' : '显示密钥')} data-hbs-tooltip={text(reveal ? '隐藏密钥' : '显示密钥')} aria-pressed={reveal} onClick={() => setReveal(!reveal)}>{reveal ? <EyeOff size={14} /> : <Eye size={14} />}</button>
        </div>
      </div>
    </div>
    {showEndpointField && <label className="hbs-channel__field">
      <span>{text(vertex ? '项目服务地址' : '凭据服务地址')}</span>
      <input ref={endpoint} aria-label={text('凭据服务地址')} spellCheck={false} value={credential.baseUrl ?? ''} placeholder={endpointPlaceholder}
        onChange={event => onPatch({ baseUrl: event.target.value, baseUrlUnavailable: undefined })} />
    </label>}
    {credential.baseUrlUnavailable && !credential.baseUrl?.trim() && <div role="status" className="hbs-channel__notice">{t('apiConfig.endpointUnavailable')}</div>}
    {tokenPlan && <label className="hbs-channel__field">
      <span>{t('prototype.channel.tokenPlanGroup')}</span>
      <input aria-label={t('prototype.channel.tokenPlanGroup')} autoComplete="off" value={credential.quotaGroup ?? ''}
        placeholder={t('prototype.channel.tokenPlanGroupHint')} onChange={event => onPatch({ quotaGroup: event.target.value })} />
    </label>}
    {vertex && <>
      <input ref={picker} hidden aria-label={text('服务账号 JSON 文件')} type="file" accept=".json,application/json" onChange={event => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (file) void importFile(file)
      }} />
      {importedFile && <span role="status" className="hbs-channel__import-name" title={importedFile}>{importedFile}</span>}
      {importError && <div role="alert" className="hbs-channel__notice hbs-channel__notice--error">{importError}</div>}
    </>}
    {projectChanges}
    <ConnectionFailure result={connection.result} onCredentials={() => secret.current?.focus()}
      onEndpoint={showEndpointField ? () => endpoint.current?.focus() : undefined} />
    <div className="hbs-channel__actions">
      {provider !== 'doubao_voice' && <ChannelTestButton {...connection} disabled={testDisabled || reading} onTest={onTest} />}
      <button type="button" className="hbs-channel__button hbs-channel__button--primary" disabled={busy || reading} onClick={onSave}>{text(fresh ? '添加到草稿' : '保存密钥')}</button>
      <button type="button" className="hbs-channel__link" onClick={onCancel}>{text('取消')}</button>
    </div>
  </div>
}
