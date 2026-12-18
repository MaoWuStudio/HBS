// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SessionCacheChoice, SessionCacheTarget, SessionCacheView } from '@shared/chat/sessionPromptCache'
import { useI18n } from '@/i18n/I18nProvider'
import { PromptCacheField } from '@/features/configuration/PromptCacheField'
import type { ModelOption } from '@/store'
import { modelContextKey } from './modelContextWindowPresentation'
import './SessionPromptCache.css'

type Snapshot = { target: SessionCacheTarget; view: SessionCacheView; busy?: boolean; error?: string }

export function useSessionPromptCache(active: boolean, sessionId: string | null | undefined, model?: ModelOption) {
  const { t } = useI18n()
  const provider = model?.channelType === 'api' && model.backendType === 'native_agent' ? model.providerId : undefined
  const modelId = model?.modelId
  const route = active && model ? modelContextKey(model) : null
  const target = useMemo(() => route && sessionId && provider && modelId ? { sessionId, provider, model: modelId } : null,
    [route, sessionId, provider, modelId])
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const serial = useRef(0)
  useEffect(() => {
    const host = window.workbench
    if (!target || !host?.readSessionPromptCache) return
    const read = async () => {
      const seq = ++serial.current
      try {
        const result = await host.readSessionPromptCache(target)
        if (serial.current === seq) setSnapshot(result.ok && result.value ? { target, view: result.value } : undefined)
      } catch { if (serial.current === seq) setSnapshot(undefined) }
    }
    void read()
    const release = host.onSessionPromptCacheChanged?.(id => {
      if (id === target.sessionId) void read()
    })
    const unwatch = host.onAgentConfigurationChanged?.(() => {
      setSnapshot(current => current?.target === target ? { ...current, busy: true } : undefined)
      void read()
    })
    return () => { serial.current++; release?.(); unwatch?.() }
  }, [target])
  if (!target || snapshot?.target !== target || !snapshot.view.choices.length) return null
  const update = async (value: SessionCacheChoice | null) => {
    const seq = ++serial.current
    setSnapshot({ ...snapshot, busy: true, error: undefined })
    try {
      const result = await window.workbench.updateSessionPromptCache({ ...target, value, expectedRevision: snapshot.view.revision })
      if (serial.current !== seq) return
      if (result.ok) { setSnapshot(result.value ? { target, view: result.value } : undefined); return }
      if (result.error.code === 'conflict') {
        const latest = await window.workbench.readSessionPromptCache(target)
        if (serial.current === seq) setSnapshot(latest.ok && latest.value
          ? { target, view: latest.value, error: t('prototype.channel.cacheConflict') } : undefined)
        return
      }
    } catch { /* Retain the last confirmed value. */ }
    if (serial.current === seq) setSnapshot({ ...snapshot, busy: false, error: t('prototype.channel.cacheSaveError') })
  }
  return { ...snapshot, update }
}

export function SessionPromptCache({ control }: { control: NonNullable<ReturnType<typeof useSessionPromptCache>> }) {
  return <div className="hbs-session-cache">
    <PromptCacheField view={control.view} model={control.target.model} provider={control.target.provider}
      value={control.view.override} disabled={control.busy} onChange={control.update} />
    {control.error && <span role="alert">{control.error}</span>}
  </div>
}
