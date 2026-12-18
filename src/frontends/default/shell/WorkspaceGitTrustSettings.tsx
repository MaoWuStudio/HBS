// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { WorkspaceGitTrustState } from '@shared/workspace/workspaceGitTrust'
import { useI18n } from '@/i18n/I18nProvider'
import './WorkspaceGitTrustSettings.css'

/** An explicit Git setting, independent of model permissions and workspace drafts. */
export function WorkspaceGitTrustSettings({ workspaceId, disabled = false }: { workspaceId?: string; disabled?: boolean }) {
  const { t } = useI18n()
  const [result, setResult] = useState<{ workspaceId: string; state?: WorkspaceGitTrustState; error?: string }>()
  const [refresh, setRefresh] = useState(0)
  const [preparing, setPreparing] = useState(false)
  const pending = useRef(false)
  const active = useRef(true)
  const current = useRef(workspaceId); current.current = workspaceId
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  useEffect(() => {
    let valid = true
    setResult(undefined)
    if (workspaceId) void window.workbench.readWorkspaceGitTrust({ workspaceId }).then(
      state => { if (valid && state) setResult({ workspaceId, state }) },
      error => { if (valid) setResult({ workspaceId, error: String(error) }) },
    )
    return () => { valid = false }
  }, [workspaceId, refresh])
  const displayed = result?.workspaceId === workspaceId ? result : undefined
  const prepare = async () => {
    if (!workspaceId || disabled || pending.current) return
    const selectedId = workspaceId
    pending.current = true; setPreparing(true)
    try {
      // Main owns the confirmation, canonical target and user-level config write.
      const state = await window.workbench.prepareWorkspaceGitTrust({ workspaceId })
      if (state && active.current && current.current === selectedId) setResult({ workspaceId: selectedId, state })
    } catch (error) {
      if (active.current && current.current === selectedId) setResult({ workspaceId: selectedId, error: String(error) })
    } finally {
      pending.current = false
      if (active.current) setPreparing(false)
    }
  }
  // Ordinary user-owned directories need no extra preparation or trust prompt.
  if (!workspaceId || !displayed || (!displayed.error && !displayed.state?.needsTrust && !displayed.state?.configured)) return null
  return <section className="workspace-git-trust" aria-label={t('gitTrust.title')}>
    <div className="workspace-git-trust-row">
      <span>{t('gitTrust.title')}</span>
      {displayed.state?.configured && !displayed.state.needsTrust
        ? <span className="workspace-git-trust-status">{t('gitTrust.trusted')}</span>
        : displayed.state?.isGitRepository && <button type="button" disabled={disabled || preparing}
          data-hbs-tooltip={displayed.state.trustPath} onClick={() => { void prepare() }}>
          {t(preparing ? 'gitTrust.pending' : 'gitTrust.trust')}
        </button>}
    </div>
    {displayed.error && <div className="workspace-git-trust-error" role="alert"><span>{displayed.error}</span>
      <button type="button" aria-label={t('gitTrust.refresh')} disabled={disabled || preparing} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={14} /></button>
    </div>}
  </section>
}
