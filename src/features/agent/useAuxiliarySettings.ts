// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSectionDraft } from '@/features/configuration/sectionDrafts'
import { useNavigate } from 'react-router-dom'
import { auxiliaryTargetIssue, resolveAuxiliaryPlan, type AuxiliarySettings, type AuxiliarySnapshot } from '@shared/providers/auxiliaryRouting'
import { useAgentConfigurationRevision } from './useAgentConfigurationRevision'
import { auxiliaryIssueLabel, useAuxiliaryText } from './auxiliaryRoutingText'

type Draft = { initial: AuxiliarySettings; settings: AuxiliarySettings }
type View = 'models' | 'plugins' | 'conversation' | 'detail'

function merge(view: View, base: AuxiliarySettings, from: AuxiliarySettings, installationId?: string): AuxiliarySettings {
  switch (view) {
    case 'conversation': return { ...base, tasks: { ...base.tasks, prediction: from.tasks.prediction, compaction: from.tasks.compaction } }
    case 'detail': return { ...base, routes: [
      ...(base.routes ?? []).filter(row => row.installationId !== installationId),
      ...(from.routes ?? []).filter(row => row.installationId === installationId),
    ] }
    case 'models': return { ...base, default: from.default, tasks: from.tasks, groups: from.groups }
    case 'plugins': return { ...base, routes: from.routes, modelTiers: from.modelTiers }
  }
}

function differs(view: View, base: AuxiliarySettings, next: AuxiliarySettings, installationId?: string) {
  return JSON.stringify(merge(view, base, base, installationId)) !== JSON.stringify(merge(view, base, next, installationId))
}

// The two global entry points share a draft, as do plugin details and task
// routing. Never save a hidden draft or replace a separately saved local choice.
export function useAuxiliarySettings(view: View, installationId?: string) {
  const area = view === 'plugins' || view === 'detail' ? 'plugins' : 'models'
  const revision = useAgentConfigurationRevision()
  const [snapshot, setSnapshot] = useState<AuxiliarySnapshot>()
  const [draft, setDraft] = useSectionDraft<Draft | undefined>('auxiliaryDraft:' + area, undefined)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useSectionDraft('auxiliarySaving', false)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (saving) return
    let current = true
    setLoading(true)
    void window.workbench.getAuxiliaryRouting().then(data => {
      if (current) {
        setSnapshot(data)
        setError(previous => previous === '无法读取辅助模型配置' ? '' : previous)
      }
    }).catch(() => {
      if (current) setError('无法读取辅助模型配置')
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [reload, saving, revision])
  const settings = useMemo(() => draft && snapshot ? merge(view, snapshot.settings, draft.settings, installationId) : snapshot?.settings,
    [view, installationId, draft, snapshot])
  const dirty = !!draft && differs(view, draft.initial, draft.settings, installationId)
  const conflict = dirty && !!snapshot && differs(view, draft.initial, snapshot.settings, installationId)
  // A partial save or discard rebases just the visible fields. Work in another
  // editor keeps its original comparison point and conflict detection.
  const finish = (actual: AuxiliarySettings) => {
    if (!draft) return
    const initial = merge(view, draft.initial, actual, installationId)
    const remaining = merge(view, draft.settings, actual, installationId)
    setDraft(differs(area, initial, remaining) ? { initial, settings: remaining } : undefined)
  }
  const discard = () => { if (snapshot) finish(snapshot.settings); setError(''); setSaved(false) }
  const edit = (next: AuxiliarySettings) => {
    if (!snapshot || saving) return
    const initial = draft?.initial ?? snapshot.settings
    const edited = merge(view, draft?.settings ?? initial, next, installationId)
    setDraft(differs(area, initial, edited) ? { initial, settings: edited } : undefined)
    setSaved(false)
    setError('')
  }
  const save = async () => {
    if (!draft || !dirty || saving || conflict || loading) return
    setSaving(true)
    setError('')
    try {
      const latest = await window.workbench.getAuxiliaryRouting()
      if (differs(view, draft.initial, latest.settings, installationId)) {
        if (mounted.current) setSnapshot(latest)
        return
      }
      const update = await window.workbench.setAuxiliaryRouting({
        ...merge(view, latest.settings, draft.settings, installationId),
        ...(view === 'models' && { groups: draft.settings.groups.map(group => ({ ...group, name: group.name.trim() })) }),
      }, latest.settings)
      finish(update.settings)
      if (mounted.current) { setSnapshot(update); setSaved(true) }
    } catch {
      if (mounted.current) setError('保存失败，请检查配置后重试')
    } finally {
      setSaving(false)
    }
  }
  return {
    settings, models: snapshot?.models ?? [], original: snapshot?.original, modalities: snapshot?.modalities,
    dirty, conflict, saving, saved, loading, error,
    edit, save, discard, refresh: () => setReload(value => value + 1),
  }
}

/** Explain an active override next to the existing independent selection. Only saved values count. */
export function useAuxiliaryOverride(task: 'compaction' | 'prediction') {
  const t = useAuxiliaryText()
  const navigate = useNavigate()
  const revision = useAgentConfigurationRevision()
  const [snapshot, setSnapshot] = useState<AuxiliarySnapshot>()
  useEffect(() => {
    let current = true
    void window.workbench.getAuxiliaryRouting?.().then(value => {
      if (current) setSnapshot(value)
    }).catch(() => { if (current) setSnapshot(undefined) })
    return () => { current = false }
  }, [revision])
  const plan = snapshot && resolveAuxiliaryPlan(snapshot.settings, task)
  if (!plan) return []
  const target = plan.targets[0]
  const model = snapshot?.models.find(item => item.provider === target?.provider && item.modelId === target?.modelId)
  const issue = target ? auxiliaryIssueLabel(auxiliaryTargetIssue(model, target, plan.localOnly)) : '组合已移除，请重新选择'
  return [{
    label: t('辅助模型'), isRO: true, roValue: t('跟随全局'),
    desc: issue ? t(issue) : t('当前使用 {{model}}。上方选择保留，取消跟随后生效。', { model: model?.channel + ' · ' + target.modelId }),
    roLink: t('管理路由'), roClick: () => navigate('/agent?section=exec&tab=auxiliary'),
  }]
}
