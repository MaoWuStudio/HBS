// SPDX-License-Identifier: MPL-2.0
import { useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { Folder, Pencil } from 'lucide-react'
import { GOOGLE_VERTEX_PROVIDER_ID, resolveProviderCredentialRouteBaseUrl, tryReadGoogleVertexEndpoint } from '@shared/providers/googleVertex'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { ChannelCopy } from './ChannelFeedback'
import type { useProviderChannelManager } from './useProviderChannelManager'

type Channel = ReturnType<typeof useProviderChannelManager>

/** A compact view of the configured URL, never a new source for the request address. */
export function ChannelEndpointField({ state, editRef }: { state: Channel; editRef: Ref<() => void> }) {
  const { draft, patch, provider, saved } = state
  const text = usePrototypeText()
  const id = useId()
  const vertex = provider === GOOGLE_VERTEX_PROVIDER_ID
  const canSummarize = vertex && !saved.apiKeysUnavailable && draft.keys.length <= 1
    && !draft.keys.some(key => key.baseUrl || key.baseUrlUnavailable)
  const endpoint = canSummarize ? tryReadGoogleVertexEndpoint(draft.url) : undefined
  const [editStart, setEditStart] = useState<{ original: string; savedUrl?: string }>()
  const original = editStart?.savedUrl === saved.baseUrl ? editStart?.original : undefined
  const begin = () => setEditStart({ original: draft.url, savedUrl: saved.baseUrl })
  const input = useRef<HTMLInputElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const edit = () => {
    if (input.current) { input.current.focus(); input.current.select() }
    else begin()
  }
  useImperativeHandle(editRef, () => edit)
  const compact = endpoint && original === undefined
  const wasCompact = useRef(Boolean(compact))
  useLayoutEffect(() => {
    if (wasCompact.current === Boolean(compact)) return
    wasCompact.current = Boolean(compact)
    if (compact) editButton.current?.focus()
    else { input.current?.focus(); input.current?.select() }
  }, [compact])
  return <div className="hbs-channel__field">
    <span className="hbs-channel__field-label">
      <label htmlFor={id}>{text('服务地址')}</label>
      {endpoint && <FieldInfo label={text('项目与区域')} hint={text('地址中的项目和区域用于请求。凭据在「身份与凭据」中管理。')} />}
    </span>
    <div className="hbs-channel__endpoint">
      {compact ? <div className="hbs-channel__project">
        <Folder size={14} aria-hidden="true" />
        <span>{endpoint.projectId} / {endpoint.location}</span>
        <button type="button" className="hbs-channel__icon" id={id} ref={editButton}
          aria-label={text('编辑完整地址')} data-hbs-tooltip={text('编辑完整地址')} onClick={edit}>
          <Pencil size={14} aria-hidden="true" />
        </button>
      </div> : <input id={id} ref={input} aria-label={text('服务地址')} value={draft.url} spellCheck={false}
        onChange={event => {
          if (canSummarize && original === undefined) begin()
          patch({ url: event.target.value })
        }}
        onKeyDown={event => {
          if (original === undefined || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'Escape') {
            event.preventDefault(); event.stopPropagation()
            if (draft.url !== original) patch({ url: original })
            setEditStart(undefined)
          } else if (event.key === 'Enter' && endpoint) {
            event.preventDefault(); setEditStart(undefined)
          }
        }} />}
      {vertex && draft.url && <ChannelCopy label={text('复制完整地址')} value={draft.url} />}
    </div>
  </div>
}

/** Compare only recognized official routes. Individual identities may override the channel project. */
export function VertexProjectChanges({ state, keysOnly = false }: { state: Channel; keysOnly?: boolean }) {
  const { provider, draft, saved, fresh } = state
  const text = usePrototypeText()
  if (provider !== GOOGLE_VERTEX_PROVIDER_ID || fresh || saved.baseUrlUnavailable || !state.hasChanges) return null
  const before = saved.baseUrl
  const after = keysOnly && before ? before : draft.url
  const from = tryReadGoogleVertexEndpoint(before)?.projectId
  const to = tryReadGoogleVertexEndpoint(after)?.projectId
  const changes: string[] = []
  const describe = (from: string, to: string) => text('项目将从 {{from}} 改为 {{to}}，扣费归属可能改变。', { from, to })
  if (from && to && from !== to) changes.push(describe(from, to))
  const savedKeys = new Map(saved.apiKeys.map(key => [key.id, key]))
  for (const credential of draft.keys) {
    const prior = savedKeys.get(credential.id)
    if (!prior) continue
    try {
      const previous = tryReadGoogleVertexEndpoint(resolveProviderCredentialRouteBaseUrl({
        provider, channelBaseUrl: before, credential: prior, credentialCount: saved.apiKeys.length,
      }))?.projectId
      const current = tryReadGoogleVertexEndpoint(resolveProviderCredentialRouteBaseUrl({
        provider, channelBaseUrl: after, credential, credentialCount: draft.keys.length,
      }))?.projectId
      if (previous && current && previous !== current && (previous !== from || current !== to)) {
        changes.push(`${credential.name} · ${describe(previous, current)}`)
      }
    } catch { /* Keep unrecognized endpoints as-is and let the route owner validate on save. */ }
  }
  return changes.length ? <div className="hbs-channel__notice hbs-channel__project-changes" role="status">
    {changes.map((message, index) => <div key={index}>{message}</div>)}
  </div> : null
}
