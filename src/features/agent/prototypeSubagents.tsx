// SPDX-License-Identifier: MPL-2.0
import { useSectionDraft, useSectionDraftRef } from '@/features/configuration/sectionDrafts'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SubagentProfile, SubagentProfilesSnapshot } from '@shared/agents/subagentProfiles'
import { resolveReasoningCapability } from '@shared/runtime/reasoningRuntime'
import { isConversationInputBudget, resolveConversationInputBudget } from '@shared/chat/conversationContextPolicy'
import { contextWindowPresets } from '@shared/providers/contextWindowOverrides'
import { resolveRuntimeContextWindowCapability } from '@shared/runtime/context/runtimeContextBudget'
import { useWorkbenchStore } from '@/store'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { ConfiguredModelPicker } from '@/features/chat/models/ConfiguredModelPicker'
import { contextWindowCount } from '@/features/chat/models/modelContextWindowPresentation'
import type { PrototypeFormBlockInput, PrototypeFormRowInput } from '@/features/configuration/prototypeFormModel'
import type { PrototypeAgentResources } from './prototypeAgentResources'
import { SubagentProfilesPanel } from './SubagentProfilesPanel'

import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'
import { useAgentConfigurationRevision } from './useAgentConfigurationRevision'

const profilesRead = createConfigurationReadCache<SubagentProfilesSnapshot>((host, invalidate) => {
  host.onExtensionsChanged?.(invalidate)
  host.onProductBootstrapChanged?.(invalidate)
})

function editableSnapshot(value: SubagentProfilesSnapshot): SubagentProfilesSnapshot {
  return { ...value, profiles: value.profiles.filter(profile => !profile.extensionAgent) }
}

/** The product owns profile management; dispatch cards retain the existing configuration contract. */
export function usePrototypeSubagents(owner: PrototypeAgentResources, active: boolean) {
  const uiText = usePrototypeText(), ui = useWorkbenchUi()
  const models = useWorkbenchStore(state => state.availableModels)
  const { extensions, subscribed, loading } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const configurationRevision = useAgentConfigurationRevision()
  const key = safeMode ? 'safe' : 'regular'
  const warm = profilesRead.peek(key)
  const [snapshot, setSnapshot] = useSectionDraft<SubagentProfilesSnapshot | null>('snapshot', () => warm ? editableSnapshot(warm) : null)
  const [profiles, setProfiles] = useSectionDraft<readonly SubagentProfile[]>('profiles', () => snapshot?.profiles ?? [])
  const [extensionProfiles, setExtensionProfiles] = useState<readonly SubagentProfile[]>(() => warm?.profiles.filter(profile => profile.extensionAgent) ?? [])
  const lastExtensions = useRef(extensions)
  const [selectedId, setSelectedId] = useSectionDraft<string | null>('selectedId', null)
  const [popup, setPopup] = useState<string | null>(null)
  const [modelAnchor, setModelAnchor] = useState<HTMLElement | null>(null)
  const [customBudget, setCustomBudget] = useSectionDraft('customBudget', false)
  const [budgetText, setBudgetText] = useSectionDraft('budgetText', '')
  const [budgetError, setBudgetError] = useState<string | undefined>()
  const [error, setError] = useSectionDraft<string | null>('error', null)
  const [saving, setSaving] = useSectionDraft('saving', false)
  const pending = useSectionDraftRef('sub.pending', false)
  const currentSnapshot = useSectionDraftRef('sub.snapshot', snapshot)
  const currentProfiles = useSectionDraftRef('sub.profiles', profiles)
  const acceptSnapshot = (loaded: SubagentProfilesSnapshot) => {
    setExtensionProfiles(loaded.profiles.filter(profile => profile.extensionAgent))
    const value = editableSnapshot(loaded)
    currentSnapshot.current = value; currentProfiles.current = value.profiles
    setSnapshot(value); setProfiles(value.profiles); setError(null)
  }
  useEffect(() => {
    if (!active) return
    let current = true
    const force = lastExtensions.current !== extensions
    lastExtensions.current = extensions
    void profilesRead.read(key, () => window.workbench.loadSubagentProfiles(), force).then(value => {
      if (!current) return
      const previous = currentSnapshot.current
      if (!previous || !pending.current && value.revision >= previous.revision
        && JSON.stringify(previous.profiles) === JSON.stringify(currentProfiles.current)) acceptSnapshot(value)
      else setExtensionProfiles(value.profiles.filter(profile => profile.extensionAgent))
    }).catch(failure => { if (current) setError(String(failure)) })
    return () => { current = false; setModelAnchor(null); setPopup(null) }
  }, [active, extensions, key, configurationRevision])
  const visible = [...profiles, ...(safeMode ? [] : extensionProfiles.flatMap(profile => {
    const source = profile.extensionAgent!
    const localized = extensions.find(item => item.enabled && item.packageId === source.packageId)?.contributes.agents?.find(item => item.id === source.agentId)
    if (localized) return [{ ...profile, name: localized.name, description: localized.description }]
    return subscribed && !loading ? [] : [profile]
  }))]
  const selected = visible.find(profile => profile.id === selectedId) ?? visible[0]
  const budgetOwner = useSectionDraftRef('sub.budgetOwner', selected?.id)
  useEffect(() => {
    if (budgetOwner.current !== selected?.id) {
      budgetOwner.current = selected?.id
      setCustomBudget(false); setBudgetError(undefined)
    }
  }, [budgetOwner, selected?.id, setCustomBudget])
  const personas = owner.profiles.filter(profile => !profile.backendType || profile.backendType === 'native_agent')
  const model = models.find(item => item.providerId === selected?.model?.provider && item.modelId === selected?.model?.model)
  const closeModel = useCallback(() => setModelAnchor(null), [])
  const dirty = snapshot && JSON.stringify(snapshot.profiles) !== JSON.stringify(profiles)
  const save = async () => {
    if (!currentSnapshot.current || pending.current) return
    pending.current = true; setSaving(true)
    try {
      // Keep edits made during an IPC save, then submit them against its returned revision.
      while (JSON.stringify(currentSnapshot.current.profiles) !== JSON.stringify(currentProfiles.current)) {
        const submitted = currentProfiles.current
        const saved = await window.workbench.saveSubagentProfiles({ expectedRevision: currentSnapshot.current.revision, profiles: submitted })
        profilesRead.write(key, saved)
        const next = editableSnapshot(saved)
        currentSnapshot.current = next; setSnapshot(next)
        if (currentProfiles.current === submitted) { currentProfiles.current = next.profiles; setProfiles(next.profiles) }
      }
      setError(null)
    } catch (failure) { setError(String(failure).includes('subagent_profiles_revision_conflict') ? uiText('配置已在别处更新，本页修改仍保留。请重新加载后再编辑。') : String(failure)) }
    finally { pending.current = false; setSaving(false) }
  }
  const updateProfiles = (update: (profiles: readonly SubagentProfile[]) => readonly SubagentProfile[]) => {
    if (!currentSnapshot.current) return
    const next = update(currentProfiles.current)
    currentProfiles.current = next; setProfiles(next); void save()
  }
  const edit = (id: string, update: Partial<SubagentProfile>) => updateProfiles(current => current.map(profile => profile.id === id ? { ...profile, ...update } : profile))
  const patch = (update: Partial<SubagentProfile>) => { if (selected) edit(selected.id, update) }
  const select = (label: string, id: string, value: string, desc: string, choices: Array<{ name: string; selected: boolean; pick: () => void }>): PrototypeFormRowInput => ({
    label: uiText(label), desc: uiText(desc), isSelect: true, value, ddClose: () => setPopup(null), ddOpen: popup === id,
    click: () => setPopup(popup === id ? null : id),
    ddOptions: choices.map(choice => ({ name: choice.name, active: choice.selected, click: () => { choice.pick(); setPopup(null) } })),
  })
  const available = (profile: SubagentProfile) => profile.enabled && personas.some(persona => persona.id === profile.personaId && persona.active)
  const modelName = (profile: SubagentProfile) => profile.model
    ? models.find(item => item.providerId === profile.model!.provider && item.modelId === profile.model!.model)?.name ?? profile.model.model
    : uiText('跟随会话模型')
  const blocks: PrototypeFormBlockInput[] = [{ content: <SubagentProfilesPanel profiles={visible} selected={selected} canCreate={Boolean(snapshot && personas.some(persona => persona.active))} available={available} modelName={modelName}
    onSelect={id => { setSelectedId(id); setPopup(null); setModelAnchor(null); setCustomBudget(false) }}
    onCreate={() => {
      const persona = personas.find(item => item.active)
      if (!snapshot || !persona) return
      const id = `subagent-${crypto.randomUUID()}`
      updateProfiles(current => [...current, { id, name: uiText('新建子智能体'), description: '', enabled: true, personaId: persona.id }])
      setSelectedId(id); setPopup(null); setModelAnchor(null); setCustomBudget(false)
    }}
    onEdit={edit} onEnabled={(ids, enabled) => updateProfiles(current => current.map(profile => ids.includes(profile.id) ? { ...profile, enabled } : profile))}
    onDelete={async ids => {
      const targets = currentProfiles.current.filter(profile => ids.includes(profile.id))
      if (!targets.length) return false
      const ok = await ui.confirm({ title: uiText('删除配置'), body: `${targets.map(profile => profile.name).join('、')}\n\n${uiText('删除此派遣配置，已有子会话与人格预设保留。')}`, label: uiText('删除') })
      if (!ok) return false
      updateProfiles(current => current.filter(profile => !ids.includes(profile.id)))
      setPopup(null); setModelAnchor(null); setCustomBudget(false)
      return true
    }} /> }]
  if (selected && !selected.extensionAgent) {
    const reasoning = model ? resolveReasoningCapability({ backendType: model.backendType, provider: model.provider, apiProvider: model.providerId, model: model.modelId, modelCapability: model.reasoningCapability, endpointFingerprint: model.endpointFingerprint }) : null
    const tiers = reasoning ? [...(reasoning.offMode !== 'unsupported' ? ['off' as const] : []), ...reasoning.supportedTiers] : ['off', 'low', 'mid', 'high', 'xhigh', 'max'] as const
    const tierNames = { off: '关闭', low: '低', mid: '中', high: '高', xhigh: '极高', max: '最大' }
    // ModelOption already contains the effective channel/model capacity. Do not
    // apply the base-window reserve again or borrow the main conversation's model.
    const capability = resolveRuntimeContextWindowCapability(model)
    const capacity = capability.status === 'known' ? capability.tokens : undefined
    const budget = resolveConversationInputBudget(capability, selected.inputBudgetTokens)
    const budgetDescription = capacity !== undefined
      ? uiText('模型可用 {{capacity}}，子会话实际输入上限 {{budget}}', { capacity: contextWindowCount(capacity), budget: contextWindowCount(budget) })
      : uiText(selected.model ? '模型容量未知，仍可自定义子会话的输入上限' : '默认跟随派遣时所用模型；可自定义子会话的输入上限')
    const budgetPresets = contextWindowPresets(capacity)
    blocks.push({ isCard: true, rows: [
      select('人格预设', 'persona', personas.find(persona => persona.id === selected.personaId)?.name ?? selected.personaId, '它被派遣时采用的协作方式；主会话与子会话可以共用', personas.map(persona => ({ name: `${persona.name}${persona.active ? '' : ` · ${uiText('已停用')}`}`, selected: persona.id === selected.personaId, pick: () => patch({ personaId: persona.id }) }))),
      { label: uiText('模型'), desc: uiText('从用户已启用的模型名单中选择'), isSelect: true, value: modelName(selected), click: event => { setPopup(null); setModelAnchor(event.currentTarget) } },
      select('推理强度', 'reasoning', selected.thinkingTier ? uiText(tierNames[selected.thinkingTier]) : uiText('跟随当前会话'), '按所选模型支持的选项设置', [
        { name: uiText('跟随当前会话'), selected: !selected.thinkingTier, pick: () => patch({ thinkingTier: undefined }) },
        ...tiers.map(tier => ({ name: uiText(tierNames[tier]), selected: selected.thinkingTier === tier, pick: () => patch({ thinkingTier: tier }) })),
      ]),
      select('权限档位', 'permission', uiText(selected.permissionMode === 'request' ? '请求批准' : selected.permissionMode === 'approve_for_me' ? '帮我批准' : '跟随父会话权限'), '以父会话权限为上限；自定义沙箱沿用父会话', [
        { name: uiText('跟随父会话权限'), selected: !selected.permissionMode, pick: () => patch({ permissionMode: undefined }) },
        ...(['request', 'approve_for_me'] as const).map(mode => ({ name: uiText(mode === 'request' ? '请求批准' : '帮我批准'), selected: selected.permissionMode === mode, pick: () => patch({ permissionMode: mode }) })),
      ]),
      select('上下文预算', 'budget', selected.inputBudgetTokens ? `${contextWindowCount(selected.inputBudgetTokens)} tokens` : uiText('跟随模型容量'), budgetDescription, [
        { name: uiText('跟随模型容量'), selected: selected.inputBudgetTokens === undefined && !customBudget, pick: () => { patch({ inputBudgetTokens: undefined }); setCustomBudget(false); setBudgetError(undefined) } },
        ...budgetPresets.map(tokens => ({ name: contextWindowCount(tokens), selected: selected.inputBudgetTokens === tokens && !customBudget, pick: () => { patch({ inputBudgetTokens: tokens }); setCustomBudget(false); setBudgetError(undefined) } })),
        { name: uiText('自定义'), selected: customBudget || selected.inputBudgetTokens !== undefined && !budgetPresets.includes(selected.inputBudgetTokens), pick: () => { setCustomBudget(true); setBudgetText(selected.inputBudgetTokens?.toString() ?? ''); setBudgetError(undefined) } },
      ]),
      ...(customBudget ? [{ label: uiText('输入预算（tokens）'), isInput: true, dval: budgetText, warn: budgetError, input: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setBudgetText(event.currentTarget.value), blur: () => {
        const tokens = Number(budgetText)
        if (budgetText.trim() && isConversationInputBudget(tokens)) { patch({ inputBudgetTokens: tokens }); setCustomBudget(false); setBudgetError(undefined) }
        else setBudgetError(uiText('请输入大于 0 的整数'))
      } }] : []),
    ] },
    { title: uiText('派遣时交接什么'), isCard: true, rows: [
      select('截断上下文', 'history', selected.contextTurns ? uiText('最近 {{count}} 个回合', { count: selected.contextTurns }) : uiText('不传'), '父会话最近几个完整回合的原文；不传正在执行的回合', [0, 1, 2, 4].map(count => ({ name: count ? uiText('最近 {{count}} 个回合', { count }) : uiText('不传'), selected: (selected.contextTurns ?? 0) === count, pick: () => patch({ contextTurns: count }) }))),
    ] })
  }
  if (saving) blocks.push({ isCaption: true, caption: uiText('正在保存…') })
  else if (dirty) blocks.push({ isCaption: true, caption: uiText('有未保存的修改；保存后用于后续新派遣。') })
  if (error) blocks.push({ isCaption: true, caption: error })
  if (error) blocks.push({ isBtns: true, btns2: [
    ...(dirty ? [{ label: uiText('重试保存'), primary: true, click: () => { void save() } }] : []),
    { label: uiText(dirty ? '放弃修改并重新加载' : '重新加载'), click: () => {
      if (pending.current) return
      void profilesRead.read(key, () => window.workbench.loadSubagentProfiles(), true).then(next => { acceptSnapshot(next); setCustomBudget(false); setPopup(null); setModelAnchor(null) }).catch(failure => setError(String(failure)))
    } },
  ] })
  return { blocks, picker: active && selected && !selected.extensionAgent && modelAnchor ? <ConfiguredModelPicker anchor={modelAnchor} selection={selected.model} onClose={closeModel} onPick={model => { patch({ model: model?.providerId ? { provider: model.providerId, model: model.modelId } : undefined }); closeModel() }} /> : null }
}
