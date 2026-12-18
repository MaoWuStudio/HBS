// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import type { PluginPackageSource } from '@shared/contracts/pluginManagement'
import { assembleInstalledPlugin } from '@/features/extensions/pluginAutoAssembly'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useWorkbenchStore } from '@/store'
import './serviceConnections.css'

export interface InstalledPluginMcpHandoff {
  readonly installationId?: string
  readonly serverIds: readonly string[]
  readonly needsAuthServerId?: string
}

const MANIFEST_SUFFIXES = [
  '.hbs/extension.json',
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.github/plugin/plugin.json',
  '.plugin/plugin.json',
  'plugin.json',
  'SKILL.md',
] as const

function stripManifestFileFromSubdirectory(rawSubdirectory: string | undefined): string | undefined {
  if (!rawSubdirectory) return undefined
  const normalized = rawSubdirectory.replace(/^\/+|\/+$/gu, '')
  if (!normalized) return undefined
  const lower = normalized.toLowerCase()
  for (const suffix of MANIFEST_SUFFIXES) {
    const suffixLower = suffix.toLowerCase()
    if (lower === suffixLower) return undefined
    if (lower.endsWith(`/${suffixLower}`)) {
      const parent = normalized.slice(0, -(suffix.length + 1)).replace(/\/+$/gu, '')
      return parent || undefined
    }
  }
  return normalized
}

export function parseGitHubRepositoryInput(raw: string): {
  repository: string
  ref?: string
  subdirectory?: string
} {
  const trimmed = raw.trim()
  if (!trimmed) return { repository: '' }
  const rawMatch = /^https?:\/\/raw\.githubusercontent\.com\/([^/\s#?]+)\/([^/\s#?]+)\/([^/\s#?]+)(?:\/([^#?]+))?(?:[?#].*)?$/iu.exec(trimmed)
  if (rawMatch) {
    const owner = decodeURIComponent(rawMatch[1]!)
    const repo = decodeURIComponent(rawMatch[2]!).replace(/\.git$/iu, '')
    const ref = decodeURIComponent(rawMatch[3]!)
    const rawSub = rawMatch[4] ? rawMatch[4].split('/').filter(Boolean).map(decodeURIComponent).join('/') : undefined
    const sub = stripManifestFileFromSubdirectory(rawSub)
    return {
      repository: `${owner}/${repo}`,
      ...(ref ? { ref } : {}),
      ...(sub ? { subdirectory: sub } : {}),
    }
  }
  const match = /^https?:\/\/github\.com\/([^/\s#?]+)\/([^/\s#?]+?)(?:\.git)?(?:\/(tree|blob)\/([^/\s#?]+)(?:\/([^#?]+))?)?\/?(?:[?#].*)?$/iu.exec(trimmed)
  if (match) {
    const owner = decodeURIComponent(match[1]!)
    const repo = decodeURIComponent(match[2]!).replace(/\.git$/iu, '')
    const mode = match[3]?.toLowerCase()
    const ref = match[4] ? decodeURIComponent(match[4]) : undefined
    const rawSub = match[5] ? match[5].split('/').filter(Boolean).map(decodeURIComponent).join('/') : undefined
    const sub = mode === 'blob' ? stripManifestFileFromSubdirectory(rawSub) : rawSub
    return {
      repository: `${owner}/${repo}`,
      ...(ref ? { ref } : {}),
      ...(sub ? { subdirectory: sub } : {}),
    }
  }
  return {
    repository: trimmed
      .replace(/^https?:\/\/github\.com\//iu, '')
      .replace(/[?#].*$/u, '')
      .replace(/\/+$/u, '')
      .replace(/\.git$/iu, ''),
  }
}

export type ParsedSmartPluginSource =
  | Readonly<{ kind: 'github'; repository: string; ref?: string; subdirectory?: string }>
  | Readonly<{ kind: 'https'; url: string; subdirectory?: string }>

/**
 * SillyTavern / Tampermonkey-style unified source parser.
 * Accepts `owner/repo`, GitHub repository / tree / blob manifest URLs,
 * `raw.githubusercontent.com` manifest URLs, GitHub Release ZIP URLs, and arbitrary HTTPS ZIP URLs.
 */
export function parseSmartPluginSourceInput(raw: string): ParsedSmartPluginSource | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^https?:\/\//iu.test(trimmed)) {
    const isGitHubReleaseOrArchive = /^https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:releases\/download|archive)\//iu.test(trimmed)
      || /^https?:\/\/codeload\.github\.com\//iu.test(trimmed)
      || /\.zip(?:[?#].*)?$/iu.test(trimmed)
    if (isGitHubReleaseOrArchive) {
      return { kind: 'https', url: trimmed }
    }
    if (/^https?:\/\/(?:github\.com|raw\.githubusercontent\.com)\//iu.test(trimmed)) {
      const parsed = parseGitHubRepositoryInput(trimmed)
      if (parsed.repository.includes('/')) {
        return {
          kind: 'github',
          repository: parsed.repository,
          ...(parsed.ref ? { ref: parsed.ref } : {}),
          ...(parsed.subdirectory ? { subdirectory: parsed.subdirectory } : {}),
        }
      }
    }
    return { kind: 'https', url: trimmed }
  }
  const parsed = parseGitHubRepositoryInput(trimmed)
  if (!parsed.repository) return null
  return {
    kind: 'github',
    repository: parsed.repository,
    ...(parsed.ref ? { ref: parsed.ref } : {}),
    ...(parsed.subdirectory ? { subdirectory: parsed.subdirectory } : {}),
  }
}

export function ExtensionSourceDialog({
  onClose,
  onInstalledMcp,
}: {
  onClose(): void
  onInstalledMcp?(handoff: InstalledPluginMcpHandoff): void | Promise<void>
}) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const modal = usePrototypeModalFocus(true)
  const currentSessionId = useWorkbenchStore(state => state.currentSessionId)
  const [sourceInput, setSourceInput] = useState('')
  const [refOverride, setRefOverride] = useState('')
  const [subdirectoryOverride, setSubdirectoryOverride] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [enableMcp, setEnableMcp] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const closedRef = useRef(false)
  useNativeSurfaceOverlay(true)

  useEffect(() => {
    closedRef.current = false
    return () => {
      closedRef.current = true
    }
  }, [])

  const handleClose = () => {
    closedRef.current = true
    onClose()
  }

  const parsedSource = useMemo(() => parseSmartPluginSourceInput(sourceInput), [sourceInput])

  const handleSourceInputChange = (nextValue: string) => {
    setSourceInput(nextValue)
    setError('')
    const parsed = parseSmartPluginSourceInput(nextValue)
    if (parsed?.kind === 'github') {
      if (parsed.ref && !refOverride.trim()) setRefOverride(parsed.ref)
      if (parsed.subdirectory && !subdirectoryOverride.trim()) setSubdirectoryOverride(parsed.subdirectory)
    }
  }

  const installFromLocalPicker = async () => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const result = await window.workbench.extensionsInstallFromPicker()
      if (closedRef.current) return
      if (!result.ok) {
        setError(result.error.message)
        return
      }
      if (result.value.status === 'installed') {
        await onInstalledMcp?.({
          installationId: result.value.extension.id,
          serverIds: [],
        })
        if (!closedRef.current) handleClose()
      }
    } catch (failure) {
      if (!closedRef.current) {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    } finally {
      pending.current = false
      if (!closedRef.current) setBusy(false)
    }
  }

  const install = async () => {
    if (pending.current || !parsedSource) return
    let source: Exclude<PluginPackageSource, { kind: 'local' }>
    const cleanedSub = subdirectoryOverride.trim().replace(/^\/+|\/+$/gu, '')
    if (parsedSource.kind === 'https') {
      source = {
        kind: 'https',
        url: parsedSource.url,
        ...(cleanedSub ? { subdirectory: cleanedSub } : {}),
      }
    } else {
      const effectiveRef = refOverride.trim() || parsedSource.ref
      const effectiveSub = cleanedSub || parsedSource.subdirectory
      source = {
        kind: 'github',
        repository: parsedSource.repository,
        ...(effectiveRef ? { ref: effectiveRef } : {}),
        ...(effectiveSub ? { subdirectory: effectiveSub } : {}),
      }
    }

    pending.current = true
    setBusy(true)
    setError('')
    try {
      const result = await window.workbench.extensionsInstallFromSource(source)
      if (closedRef.current) return
      if (!result.ok) {
        setError(result.error.message)
        return
      }
      if (result.value.status !== 'completed') {
        setError(result.value.message ?? t('tools.installIncomplete'))
        return
      }

      if (enableMcp) {
        const assembled = await assembleInstalledPlugin({
          result: result.value,
          currentSessionId,
          enableMcp: true,
          scope: { kind: 'session' },
        })
        if (closedRef.current) return
        if (assembled.serverIds.length > 0 || result.value.installation?.components.mcp) {
          await onInstalledMcp?.(assembled)
        }
      }

      if (!closedRef.current) handleClose()
    } catch (failure) {
      if (!closedRef.current) {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    } finally {
      pending.current = false
      if (!closedRef.current) setBusy(false)
    }
  }

  const detectedHint = useMemo(() => {
    if (!parsedSource) return ''
    if (parsedSource.kind === 'https') {
      return uiText('识别为 HTTPS 归档直链：{{url}}', { url: parsedSource.url })
    }
    const parts = [`GitHub：${parsedSource.repository}`]
    const effectiveRef = refOverride.trim() || parsedSource.ref
    const effectiveSub = subdirectoryOverride.trim().replace(/^\/+|\/+$/gu, '') || parsedSource.subdirectory
    if (effectiveRef) parts.push(`${uiText('分支')} ${effectiveRef}`)
    if (effectiveSub) parts.push(`${uiText('目录')} ${effectiveSub}`)
    return parts.join(' · ')
  }, [parsedSource, refOverride, subdirectoryOverride, uiText])

  return (
    <div className="hbs-service-backdrop" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); handleClose() } }}>
      <div
        className="hbs-service-dialog hbs-service-detail"
        role="dialog"
        aria-modal="true"
        aria-label={t('tools.installGithub')}
        ref={modal.rootRef}
        tabIndex={-1}
        onKeyDownCapture={modal.onKeyDownCapture}
        onKeyDown={modal.onKeyDown}
      >
        <header>
          <h2>{uiText('从链接或仓库安装插件')}</h2>
          <button type="button" ref={modal.closeRef} onClick={handleClose} aria-label={t('chatHistory.close')}>×</button>
        </header>
        <form className="hbs-service-form" onSubmit={event => { event.preventDefault(); void install() }}>
          <label>
            {uiText('仓库地址或插件链接')}
            <input
              required
              autoFocus
              placeholder={uiText('粘贴 GitHub 仓库、子目录、plugin.json 或 .zip 链接（如 owner/repo）')}
              value={sourceInput}
              onChange={event => handleSourceInputChange(event.target.value)}
              disabled={busy}
            />
          </label>
          {detectedHint && (
            <p className="hbs-service-message" style={{ marginTop: -4, color: 'var(--text-tertiary)' }}>
              {detectedHint}
            </p>
          )}
          <div>
            <button
              type="button"
              onClick={() => setShowAdvanced(prev => !prev)}
              aria-expanded={showAdvanced}
              style={{
                border: 0,
                background: 'transparent',
                color: 'var(--text-tertiary)',
                fontSize: 12,
                padding: 0,
                cursor: 'pointer',
              }}
            >
              {showAdvanced ? uiText('收起高级选项 ▴') : uiText('高级选项（分支 / 子目录）▾')}
            </button>
          </div>
          {showAdvanced && (
            <>
              {parsedSource?.kind !== 'https' && (
                <label>
                  {t('tools.ref')}
                  <input value={refOverride} onChange={event => setRefOverride(event.target.value)} disabled={busy} />
                </label>
              )}
              <label>
                {t('tools.subdirectory')}
                <input value={subdirectoryOverride} onChange={event => setSubdirectoryOverride(event.target.value)} disabled={busy} />
              </label>
            </>
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, flexDirection: 'row' }}>
            <input
              type="checkbox"
              checked={enableMcp}
              onChange={event => setEnableMcp(event.target.checked)}
              disabled={busy || !currentSessionId}
            />
            <span>{uiText('安装后将 MCP 服务挂载到当前会话')}</span>
          </label>
          {error && <p role="status" className="hbs-service-message">{error}</p>}
          <div className="hbs-service-actions" style={{ justifyContent: 'space-between' }}>
            <button
              type="button"
              onClick={() => { void installFromLocalPicker() }}
              disabled={busy}
            >
              {uiText('选择本地文件夹…')}
            </button>
            <button type="submit" disabled={busy || !parsedSource}>
              {t(busy ? 'tools.installing' : 'tools.install')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
