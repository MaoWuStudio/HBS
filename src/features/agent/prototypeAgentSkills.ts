// SPDX-License-Identifier: MPL-2.0
import { useSectionDraft } from '@/features/configuration/sectionDrafts'
import { useAgentToolsText } from './useAgentToolsText'
import { createElement, useEffect, useMemo, useRef, useState } from 'react'
import { PersonalCommands } from '../commands/PersonalCommands'
import type { AssetInventoryEntry, SkillAsset } from '@shared/assets/assetContracts'
import type { AssetDocumentSource } from '@shared/assets/assetDocumentResources'
import { allowsSkillDiscovery, effectiveSkillPresentation, METHOD_ASSETS_UPDATED_EVENT, skillOwner, summarizeSkillMounts, type SkillPresentationMutation } from '@shared/assets/skillCatalog'
import { defaultCapabilityTiming } from '@shared/workspace/capabilityPolicy'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { buildSkillBodyFileContent, normalizeSkillDraftProfile, SKILL_BODY_ENTRY_FILE, skillAssetToDraftProfile, skillDraftProfileToFileAsset, type SkillDraftProfile } from '@/features/selection-ai/skillAssetContract'
import { segList, type PrototypeFormBlockInput, type PrototypeFormValues, type PrototypeSkillRowInput } from '@/features/configuration/prototypeFormModel'
import { prototypeInputValue } from './prototypeAgentResources'
import { useSkillCatalog } from './useSkillCatalog'
import { ShortcutPicker } from './components/CapabilityPickers'
import { extensionAppPath } from '@/features/extensions/ExtensionRegistry'
import { CapabilitySurfaceSettings, useCapabilitySurfaceEditor } from './components/CapabilitySurfaceSettings'
import { acknowledgeMethodSkillFocus, AGENT_WORKBENCH_STORAGE_KEY, METHOD_SKILL_FOCUS_EVENT, type MethodSkillFocusRequest } from './methodSkillFocusBridge'
import { useNavigate } from 'react-router-dom'
import { useWorkbenchStore } from '@/store'
import { openAgentTaskIndex } from './useAgentTasks'

export function usePrototypeAgentSkills(workspacePath: string | null, enabled: boolean, {
  collectionId, directoryIds, onFinish,
}: { collectionId?: string; directoryIds?: string[]; onFinish?: () => void } = {}) {
  const uiText = useAgentToolsText()
  const navigate = useNavigate()
  const currentSessionId = useWorkbenchStore(state => state.currentSessionId)
  const catalog = useSkillCatalog({ workspacePath, enabled })
  const [tab, setTab] = useSectionDraft('tab', '技能')
  const [query, setQuery] = useSectionDraft('query', '')
  const [slotFilter, setSlotFilter] = useSectionDraft<string[]>('slotFilter', [])
  const handledFocus = useRef<string | null>(null)
  const [tagFilter, setTagFilter] = useSectionDraft<string | null>('tagFilter', null)
  const [popup, setPopup] = useState<string | null>(null)
  const [tagName, setTagName] = useSectionDraft('tagName', '')
  const [tagManager, setTagManager] = useSectionDraft('tagManager', false)
  const [draft, setDraft] = useSectionDraft<{ skill: SkillDraftProfile; entry: AssetInventoryEntry<SkillAsset> | null; readonly: boolean; source?: AssetDocumentSource } | null>('draft', null)
  const [editorTab, setEditorTab] = useSectionDraft('editorTab', '正文')
  const [error, setError] = useSectionDraft<string | null>('error', null)
  const [saving, setSaving] = useSectionDraft('saving', false)
  const liveEntry = draft?.entry
    ? catalog.effective.find(item => item.asset.id === draft.entry!.asset.id) ?? draft.entry
    : undefined
  const display = liveEntry && effectiveSkillPresentation(liveEntry)
  const surfaces = useCapabilitySurfaceEditor('skill', draft ? [draft.skill.id] : [], {
    initialCollectionId: draft && !draft.entry ? collectionId : undefined,
    active: enabled, explicitOnly: display?.exposureMode === 'explicit-only', manualOnly: !!liveEntry && !allowsSkillDiscovery(liveEntry),
  })
  const chatRules = useMemo(() => new Map(surfaces.settings?.rules
    .filter(rule => rule.kind === 'skill' && rule.surface === 'chat')
    .map(rule => [rule.id, rule])), [surfaces.settings])
  const [slotDraft, setSlotDraft] = useSectionDraft<string[] | 'reset' | null>('shortcut-slots', null)
  const slotsChanged = slotDraft !== null
  const preferencesChanged = surfaces.dirty || slotsChanged
  const close = () => { surfaces.reset(); setSlotDraft(null); setDraft(null); setTagManager(false); setError(null); onFinish?.() }
  const requestClose = () => { if (!saving) void surfaces.requestClose(close, slotsChanged) }
  useEffect(() => {
    if (!enabled) return
    const applyFocus = (value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return
      const request = value as MethodSkillFocusRequest
      if (request.mode !== 'manage' || typeof request.requestId !== 'string' || handledFocus.current === request.requestId) return
      const slotIds = Array.isArray(request.slotIds) ? request.slotIds.filter((id): id is string => typeof id === 'string' && Boolean(id)) : typeof request.slotId === 'string' ? [request.slotId] : []
      if (!slotIds.length) return
      handledFocus.current = request.requestId
      setTab('技能'); setSlotFilter([...new Set(slotIds)]); setQuery(''); setTagFilter(null); setPopup(null)
      acknowledgeMethodSkillFocus(request.requestId)
    }
    const receive = (event: Event) => applyFocus((event as CustomEvent<unknown>).detail)
    window.addEventListener(METHOD_SKILL_FOCUS_EVENT, receive)
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(AGENT_WORKBENCH_STORAGE_KEY) ?? '{}')
      if (stored && typeof stored === 'object' && !Array.isArray(stored) && 'methodSkillFocus' in stored) applyFocus(stored.methodSkillFocus)
    } catch { /* No pending focus when storage is unavailable or malformed. */ }
    return () => window.removeEventListener(METHOD_SKILL_FOCUS_EVENT, receive)
  }, [enabled])
  const run = async (callback: () => Promise<unknown>) => { try { await callback(); setError(null) } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) } }
  const update = (mutation: SkillPresentationMutation) => { void run(() => catalog.update(mutation)) }
  const togglePopup = (id: string) => { setPopup(popup === id ? null : id) }
  const edit = (entry: AssetInventoryEntry<SkillAsset>, copy = false, configure = false, personal = false) => {
    const skill = skillAssetToDraftProfile(entry.asset)
    setEditorTab(configure ? '配置' : '正文')
    setSlotDraft(null)
    setError(null)
    const source: AssetDocumentSource = { kind: 'skill', id: entry.asset.id, scope: entry.scope, workspacePath: entry.scope === 'workspace' ? workspacePath : null, ...(typeof entry.asset.metadata?.extensionId === 'string' ? { installationId: entry.asset.metadata.extensionId } : {}) }
    setDraft({ entry: copy ? null : entry, source, readonly: !copy && entry.scope === 'system', skill: copy ? {
      ...skill, id: `skill-${crypto.randomUUID()}`, name: `${skill.name} 副本`, sourceKind: 'local',
      storeScope: !personal && workspacePath ? 'workspace' : 'profile', forkedFrom: { kind: 'skill', id: skill.id },
    } : { ...skill, storeScope: entry.scope === 'workspace' ? 'workspace' : 'profile' } })
  }
  const newSkill = () => { setEditorTab('配置'); setDraft({ entry: null, readonly: false, skill: { id: `skill-${crypto.randomUUID()}`, name: '新技能', description: '', body: '', source: '用户', sourceKind: 'local', scene: '', input: '', output: '', tools: [], enabled: true, storeScope: workspacePath ? 'workspace' : 'profile', slots: [], tags: [] } }) }
  const parseMarkdownSkillDraft = (raw: string, fileName: string): SkillDraftProfile => {
    const normalized = raw.replace(/\r\n/gu, '\n')
    let frontmatterName = ''
    let frontmatterDesc = ''
    let body = normalized
    const fmMatch = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/u.exec(normalized)
    if (fmMatch) {
      const header = fmMatch[1]
      body = fmMatch[2]
      for (const line of header.split('\n')) {
        const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/u.exec(line.trim())
        if (!kv) continue
        const key = kv[1].toLowerCase()
        const unquoted = kv[2].trim().replace(/^(['"])([\s\S]*)\1$/u, '$2').trim()
        if (key === 'name' && unquoted) frontmatterName = unquoted
        else if (key === 'description' && unquoted) frontmatterDesc = unquoted
      }
    }
    const headingMatch = /^#\s+(.+)$/mu.exec(body)
    const stem = fileName.replace(/\.(md|markdown)$/iu, '').trim()
    const inferredName = frontmatterName
      || headingMatch?.[1]?.trim()
      || (stem && stem.toLowerCase() !== 'skill' ? stem : uiText('导入技能'))
    return {
      id: `skill-${crypto.randomUUID()}`,
      name: inferredName,
      description: frontmatterDesc,
      body,
      source: '导入',
      sourceKind: 'imported',
      scene: '',
      input: '',
      output: '',
      tools: [],
      enabled: true,
      storeScope: workspacePath ? 'workspace' : 'profile',
      slots: [],
      tags: [],
    }
  }
  const importDroppedFile = (file: File) => {
    const lower = file.name.toLowerCase()
    if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
      void run(async () => {
        const text = await file.text()
        const imported = parseMarkdownSkillDraft(text, file.name)
        setTagManager(false)
        setEditorTab('正文')
        setDraft({ entry: null, readonly: false, skill: imported })
      })
      return
    }
    if (lower.endsWith('.json')) {
      void run(async () => {
        let parsed: unknown
        try {
          parsed = JSON.parse(await file.text())
        } catch {
          throw new Error(uiText('技能 JSON 文件格式无效。'))
        }
        const profile = normalizeSkillDraftProfile(parsed)
        if (!profile) {
          throw new Error(uiText('未在 JSON 中识别到有效的技能字段（需包含 name）。'))
        }
        setTagManager(false)
        setEditorTab(profile.body ? '正文' : '配置')
        setDraft({
          entry: null,
          readonly: false,
          skill: {
            ...profile,
            id: `skill-${crypto.randomUUID()}`,
            sourceKind: 'imported',
            enabled: true,
            storeScope: workspacePath ? 'workspace' : 'profile',
          },
        })
      })
      return
    }
    if (window.workbench.extensionsInstallFromDroppedFile) {
      void run(async () => {
        const result = await window.workbench.extensionsInstallFromDroppedFile!(file)
        if (!result.ok) throw new Error(result.error.message)
        await catalog.refresh()
        window.dispatchEvent(new CustomEvent(METHOD_ASSETS_UPDATED_EVENT, { detail: { workspacePath } }))
      })
      return
    }
    setError(uiText('请导入 SKILL.md、技能 .json 文件或技能包目录 / .zip 压缩包。'))
  }
  const pickImportSkillFile = () => {
    const picker = document.createElement('input')
    picker.type = 'file'
    picker.accept = '.md,.markdown,.json,.zip'
    picker.onchange = () => {
      const selected = picker.files?.[0]
      if (selected) importDroppedFile(selected)
    }
    picker.click()
  }
  const storeScope = draft && !draft.entry && collectionId &&
    (surfaces.scope?.length !== 1 || surfaces.scope[0] !== collectionId) ? 'profile' : draft?.skill.storeScope ?? 'profile'
  const save = async () => {
    if (!draft || saving || (draft.readonly && !preferencesChanged)) return
    if (!draft.skill.name.trim()) { setError(uiText("技能名称不能为空。")); setEditorTab('配置'); return }
    const saved: string[] = []
    setSaving(true)
    setError(null)
    try {
      if (!await surfaces.save()) { setEditorTab('配置'); return }
      if (surfaces.dirty) saved.push(uiText('适用工作面'))
      if (slotDraft && draft.entry) {
        await catalog.update(slotDraft === 'reset' ? { action: 'reset-slots', skillId: draft.skill.id }
          : { action: 'set-skill', skillId: draft.skill.id, slots: slotDraft })
        saved.push(uiText('快捷入口'))
        setSlotDraft(null)
      }
      // A scope-only change must not rewrite a local SKILL.md or fork a bundled asset.
      const original = draft.entry && skillAssetToDraftProfile(draft.entry.asset)
      const contentChanged = !original || original.name !== draft.skill.name || original.description !== draft.skill.description
        || original.scene !== draft.skill.scene || original.body !== draft.skill.body
      if (!draft.readonly && contentChanged) {
        const scope = storeScope
        const generated = skillDraftProfileToFileAsset({ ...draft.skill, storeScope, entry: SKILL_BODY_ENTRY_FILE }, scope)
        const asset = draft.entry ? { ...draft.entry.asset, ...generated, metadata: { ...draft.entry.asset.metadata, ...generated.metadata } } : generated
        if (!draft.entry && draft.source) asset.metadata = { ...asset.metadata, documentResourceSource: { kind: draft.source.kind, id: draft.source.id, scope: draft.source.scope, workspacePath: draft.source.workspacePath, ...(draft.source.installationId ? { installationId: draft.source.installationId } : {}) } }
        if (asset.metadata) delete asset.metadata.body
        await window.workbench.writeAssetManifest({ scope, workspacePath: scope === 'workspace' ? workspacePath : null, asset, files: { [SKILL_BODY_ENTRY_FILE]: buildSkillBodyFileContent(draft.skill) } })
        await catalog.refresh()
        window.dispatchEvent(new CustomEvent(METHOD_ASSETS_UPDATED_EVENT, { detail: { workspacePath: scope === 'workspace' ? workspacePath : null } }))
      }
      close()
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure)
      setError(saved.length ? [uiText('已保存'), ...saved, message].join(' · ') : message)
      setEditorTab('配置')
    }
    finally { setSaving(false) }
  }
  if (!enabled) return { blocks: [], values: {}, catalog, markdownDocument: undefined, importDroppedFile, newSkill, error }
  const slots = (catalog.presentation?.slots ?? []).map((slot) => !slot.extensionId && slot.ownerId.startsWith('builtin.') ? { ...slot, name: uiText(slot.name), ownerName: uiText(slot.ownerName), ...(slot.description ? { description: uiText(slot.description) } : {}) } : slot)
  const tags = catalog.presentation?.state.tags.filter((tag) => !tag.deleted) ?? []
  const slotById = new Map<string, (typeof slots)[number]>()
  for (const slot of slots) if (!slotById.has(slot.id)) slotById.set(slot.id, slot)
  const policies = new Map(surfaces.settings?.managed?.filter(r => r.kind === 'skill').map(r => [r.id, r]))
  const effectiveSlots = (skillId: string) => {
    const saved = surfaces.settings?.surfaceScopes?.find(s => s.kind === 'skill' && s.id === skillId)
    const policy = policies.get(skillId)
    return surfaces.settings?.surfaces.filter(s => (!saved || saved.surfaceIds.includes(s.id))
      && (policy?.availability !== 'plugin' || policy.packageId === s.packageId)
      && (!s.mountedSkillIds || s.mountedSkillIds.includes(skillId))
      && !surfaces.settings?.rules.some(r => r.kind === 'skill' && r.id === skillId && r.surface === s.id && r.enabled === false)).map(s => s.id)
  }
  const allByOwner = new Map<string, AssetInventoryEntry<SkillAsset>[]>()
  const visibleByOwner = new Map<string, { owner: ReturnType<typeof skillOwner>; entries: AssetInventoryEntry<SkillAsset>[] }>()
  const needle = query.toLowerCase()
  let visibleSkills = 0
  const restricted = new Map(surfaces.settings?.scopes?.filter(item => item.kind === 'skill').map(item => [item.id, item.collectionIds]))
  const applicable = catalog.effective.filter(entry => !(entry.scope === 'system' && entry.asset.metadata?.pluginManagedOnly === true) && policies.get(entry.asset.id)?.presentation !== 'plugin'
    && (!collectionId || !restricted.has(entry.asset.id) || restricted.get(entry.asset.id)?.includes(collectionId)))
  if (tab === '技能') for (const entry of applicable) {
    const owner = skillOwner(entry)
    const all = allByOwner.get(owner.id)
    if (all) all.push(entry)
    else allByOwner.set(owner.id, [entry])
    const display = effectiveSkillPresentation(entry)
    if (!`${entry.asset.name} ${entry.asset.description ?? ''} ${entry.asset.id}`.toLowerCase().includes(needle)
        || slotFilter.length && !slotFilter.some(id => display.slots.includes(id))
        || tagFilter && !display.tagIds.includes(tagFilter)) continue
    visibleSkills++
    const declaredName = entry.asset.metadata?.skillOwner !== undefined || typeof entry.asset.metadata?.extensionName === 'string'
    const namedOwner = declaredName ? owner : { ...owner, name: uiText(owner.name) }
    const group = visibleByOwner.get(owner.id)
    if (group) { group.owner = namedOwner; group.entries.push(entry) }
    else visibleByOwner.set(owner.id, { owner: namedOwner, entries: [entry] })
  }
  const chatTiming = (entry: AssetInventoryEntry<SkillAsset>) => {
    const rule = chatRules.get(entry.asset.id)
    if (rule?.enabled === false || effectiveSlots(entry.asset.id)?.includes('chat') === false) return 'off'
    if (!allowsSkillDiscovery(entry)) return 'manual'
    return rule?.timing ?? defaultCapabilityTiming('skill', entry.asset.id, effectiveSkillPresentation(entry).exposureMode === 'explicit-only')
  }
  const skillBlocks: PrototypeFormBlockInput[] = [...visibleByOwner.values()].map(({ owner, entries }) => {
    const all = allByOwner.get(owner.id)!
    const editable = all.filter(entry => {
      const policy = policies.get(entry.asset.id)
      return policy?.management !== 'plugin' && policy?.presentation !== 'summary'
    })
    const defaults = editable[0]?.skillPresentation?.defaultSlots ?? []
    const uniform = editable.every(entry => {
      const value = entry.skillPresentation?.defaultSlots ?? []
      return value.length === defaults.length && value.every((id, index) => id === defaults[index])
    })
    const groupOverride = catalog.presentation?.state.groupOverrides[owner.id]
    const groupSlots = groupOverride?.slots ?? (uniform ? defaults : [])
    return { title: owner.name, titleMeta: uiText("{{p0}} / {{p1}} 已启用", { p0: String(all.filter((entry) => effectiveSkillPresentation(entry).enabled).length), p1: String(all.length) }), isSkillList: true, skills: [...(editable.length ? [{ isHead: true, name: uiText('默认快捷入口'), src: owner.name, nameColor: 'var(--text-tertiary)', hasToggle: false,
      shortcutPicker: createElement(ShortcutPicker, {
        name: uiText('默认快捷入口'), slots, selected: groupSlots, mixed: !groupOverride && !uniform,
        settings: surfaces.settings,
        surfaces: surfaces.settings && [...new Set(editable.flatMap(entry => effectiveSlots(entry.asset.id) ?? []))],
        change: next => update({ action: 'set-group', ownerId: owner.id, slots: next }),
        reset: () => update({ action: 'reset-group', ownerId: owner.id }),
      }) }] : []), ...entries.map((entry): PrototypeSkillRowInput => {
      const display = effectiveSkillPresentation(entry)
      const policy = policies.get(entry.asset.id)
      if (policy && (policy.management === 'plugin' || policy.presentation === 'summary')) {
        const app = policy.settingsApp
        return { name: entry.asset.name, src: owner.name, desc: entry.asset.description ?? '',
          hasToggle: policy.management !== 'plugin', on: display.enabled,
          toggle: () => update({ action: 'set-enabled', skillId: entry.asset.id, enabled: !display.enabled }),
          acts: app ? [{ label: uiText('在插件中管理'), click: () => navigate(extensionAppPath(policy.extensionId, app)) }] : [] }
      }
      const timing = chatTiming(entry)
      const timingLabel = timing === 'off' ? uiText('主对话未启用') : uiText('主对话') + ' · '
        + (timing === 'lookup' ? uiText('模型查找时提供简介') : timing === 'manual' ? uiText('仅手动选用') : uiText('会话开始时提供简介'))
      const descTokens = estimateTextTokens(entry.asset.description ?? '')
      const bodyTokens = typeof entry.asset.metadata?.body === 'string' ? estimateTextTokens(entry.asset.metadata.body) : 0
      return { name: entry.asset.name, src: owner.name, desc: entry.asset.description ?? '', click: () => edit(entry), nameColor: display.enabled ? 'var(--text-primary)' : 'var(--text-tertiary)', changed: display.overridden,
        tok: `~${descTokens.toLocaleString()} tok`,
        tokTitle: `${timingLabel} · ${uiText('描述约 {{desc}} tokens · 正文约 {{body}} tokens', { desc: descTokens.toLocaleString(), body: bodyTokens.toLocaleString() })}`,
        on: display.enabled, toggle: () => update({ action: 'set-enabled', skillId: entry.asset.id, enabled: !display.enabled }),
        catName: display.tags.join(' · ') || uiText('未分类'), popTag: `tag:${entry.asset.id}`, catClose: () => setPopup(null), catOpen: popup === `tag:${entry.asset.id}`, catClick: () => togglePopup(`tag:${entry.asset.id}`),
        catOptions: popup === `tag:${entry.asset.id}` ? [...tags.map((tag) => ({ name: tag.name, active: display.tagIds.includes(tag.id), click: () => update({ action: 'set-skill', skillId: entry.asset.id, tags: display.tagIds.includes(tag.id) ? display.tagIds.filter((id) => id !== tag.id) : [...display.tagIds, tag.id] }) })), { isMgr: true, name: uiText('管理标签…'), click: () => { setPopup(null); setTagManager(true) } }] : [],
        shortcutPicker: createElement(ShortcutPicker, {
          slots, name: entry.asset.name + ' · ' + uiText('快捷入口'), selected: display.slots, settings: surfaces.settings,
          surfaces: effectiveSlots(entry.asset.id), skillId: entry.asset.id,
          change: next => update({ action: 'set-skill', skillId: entry.asset.id, slots: next }),
          reset: () => update({ action: 'reset-slots', skillId: entry.asset.id }),
        }),
        acts: [
          { label: entry.scope === 'system' ? uiText("查看") : uiText("编辑"), click: () => edit(entry) },
          { label: uiText('适用工作面'), click: () => edit(entry, false, true) },
          { label: uiText("另存副本"), click: () => edit(entry, true) },
          ...(entry.scope === 'workspace' ? [{ label: uiText('另存为个人技能'), click: () => edit(entry, true, true, true) }] : []),
          ...(display.overridden ? [{ label: uiText("恢复默认"), click: () => update({ action: 'reset-skill', skillId: entry.asset.id }) }] : []),
          ...(entry.scope !== 'system' ? [{ label: uiText("删除"), color: 'var(--danger)', click: () => { void run(async () => { await window.workbench.deleteAssetManifest({ scope: entry.scope, workspacePath, kind: 'skill', id: entry.asset.id }); await catalog.refresh() }) } }] : []),
        ],
      }
    })] }
  })
  const activeSkills = applicable.filter((entry) => effectiveSkillPresentation(entry).enabled)
  const implicitActiveSkills = activeSkills.filter(entry => chatTiming(entry) === 'start')
  const skillDescriptionTokens = implicitActiveSkills.reduce((sum, entry) => sum + estimateTextTokens(entry.asset.description ?? ''), 0)
  const mounts = summarizeSkillMounts(applicable, slots)
  const mountSummary = [
    ...mounts.slots.map(({ slot, count }) => uiText('{{name}} {{count}} 条', { name: `${slot.ownerName} · ${slot.name}`, count })),
    uiText('未设置快捷入口 {{count}} 条', { count: mounts.unmounted }),
    ...(mounts.unavailable ? [uiText('含不可用入口 {{count}} 条', { count: mounts.unavailable })] : []),
  ].join(' · ')
  const blocks: PrototypeFormBlockInput[] = [{ isSegBar: true, segs: segList(['技能', '流程', '个人命令'], tab, setTab, uiText), readout: tab === '个人命令' ? '' : uiText('已启用 {{count}} 条 · 描述约 {{tokens}} tokens', { count: activeSkills.length, tokens: skillDescriptionTokens }) + (tab === '技能' ? ` · ${catalog.presentation ? mountSummary : uiText('标签与快捷入口尚未读取')}` : '') }]
  if (tab === '技能') blocks.push(
    { isSkillFilter: true, filtQ: query, filtQInput: setQuery, slotLabel: slotFilter.length > 1 ? uiText('{{count}} 个入口', { count: slotFilter.length }) : slotFilter.length ? slotById.get(slotFilter[0])?.name ?? slotFilter[0] : uiText('全部入口'), slotClose: () => setPopup(null), slotOpen: popup === 'filter-slot', slotClick: () => togglePopup('filter-slot'), slotOptions: [{ name: uiText('全部入口'), active: !slotFilter.length, click: () => { setSlotFilter([]); setPopup(null) } }, ...slots.map((slot) => ({ name: `${slot.ownerName} · ${slot.name}`, active: slotFilter.includes(slot.id), click: () => { setSlotFilter([slot.id]); setPopup(null) } }))], catLabel: tags.find((tag) => tag.id === tagFilter)?.name ?? uiText('全部标签'), catClose: () => setPopup(null), catOpen: popup === 'filter-tag', catClick: () => togglePopup('filter-tag'), catOptions: [{ name: uiText('全部标签'), active: !tagFilter, click: () => { setTagFilter(null); setPopup(null) } }, ...tags.map((tag) => ({ name: tag.name, active: tagFilter === tag.id, click: () => { setTagFilter(tag.id); setPopup(null) } })), { isMgr: true, name: uiText('管理标签…'), click: () => setTagManager(true) }], filterMeta: uiText('{{count}} 个技能', { count: visibleSkills }) },
    ...skillBlocks,
    { isBtns: true, btns2: [{ label: uiText("新建技能"), primary: true, click: newSkill }, { label: uiText("导入技能"), click: pickImportSkillFile }] },
  )
  else if (tab === '个人命令') blocks.push({
    content: createElement(PersonalCommands, { key: workspacePath, workspacePath, sessionId: currentSessionId, skills: applicable }),
  })
  else {
    blocks.push({ isPlaceholder: true, p1: 'M9 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4', p2: 'M9 3h6v4H9z', line1: uiText('流程模板尚未开放'), line2: uiText('这里用于管理可复用流程模板。会话中已启动的子任务与协作工作流可在任务面查看。') })
    if (currentSessionId) blocks.push({ isBtns: true, btns2: [{ label: uiText('查看当前会话任务'), click: () => { openAgentTaskIndex(currentSessionId); navigate('/') } }] })
  }
  if (tab !== '个人命令' && (error || catalog.error)) blocks.push({ isCaption: true, caption: error ?? catalog.error })
  const patch = (next: Partial<SkillDraftProfile>) => {
    if (!saving) setDraft((current) => current ? { ...current, skill: { ...current.skill, ...next } } : current)
  }
  const resourceDependency = Boolean(draft?.source && (!draft.entry || draft.entry.asset.metadata?.documentResourceSource))
  const draftDescTokens = draft ? estimateTextTokens(draft.skill.description ?? '') : 0
  const draftBodyTokens = draft ? estimateTextTokens(draft.skill.body ?? '') : 0
  const draftTokenSummary = draft
    ? uiText('描述 ~{{desc}} tok · 正文 ~{{body}} tok', { desc: draftDescTokens.toLocaleString(), body: draftBodyTokens.toLocaleString() })
    : ''
  const shortcutDefaults = display?.slots ?? draft?.skill.slots ?? []
  const inherited = liveEntry && (catalog.presentation?.state.groupOverrides[skillOwner(liveEntry).id]?.slots ?? liveEntry.skillPresentation?.defaultSlots)
  const editorSettings = draft && !tagManager && editorTab === '配置' && createElement(CapabilitySurfaceSettings, {
    editor: surfaces, disabled: saving, externalSave: true,
    directoryIds: draft.entry?.scope === 'workspace' ? directoryIds : undefined,
    storage: draft.entry?.scope === 'workspace' ? 'directory' : !draft.entry && collectionId ? storeScope === 'profile' ? 'personal' : 'directory' : undefined,
    shortcuts: {
      slots, skillId: draft.skill.id,
      selected: slotDraft === 'reset' ? inherited ?? [] : slotDraft ?? shortcutDefaults,
      reset: draft.entry ? () => setSlotDraft('reset') : undefined,
      change: (next: string[]) => {
        if (!draft.entry) patch({ slots: next })
        else setSlotDraft(next.length === shortcutDefaults.length && next.every(item => shortcutDefaults.includes(item)) ? null : next)
      },
    },
  })
  const values: PrototypeFormValues = {
    edShow: Boolean(draft || tagManager), edClose: requestClose, edBusy: saving, edMetadataContent: editorSettings,
    edCrumb: tagManager ? uiText("标签管理") : uiText("方法与流程 / {{p0}}", { p0: String(draft?.skill.name ?? '') }),
    edTag: tagManager ? uiText("技能") : `SKILL.md · ${draftTokenSummary}`,
    edPlainFields: Boolean(draft && !tagManager),
    edShowMeta: tagManager || editorTab === '配置', edHasFoot: false,
    edHasTabs: Boolean(draft), edTabs: ['正文', '配置'].map((name) => ({ name: uiText(name), on: editorTab === name, click: () => setEditorTab(name), bg: editorTab === name ? 'var(--selected)' : 'transparent', fg: editorTab === name ? 'var(--text-primary)' : 'var(--text-tertiary)', weight: editorTab === name ? 500 : 400 })), edShowDoc: Boolean(draft) && editorTab === '正文',
    edMetas: tagManager ? [...tags.map((tag) => ({ label: uiText("标签"), isLine: true, text: tag.name, change: (event: React.SyntheticEvent<HTMLElement>) => update({ action: 'rename-tag', tagId: tag.id, name: prototypeInputValue(event) }), hasChips: true, chips: [{ name: uiText('删除'), click: () => update({ action: 'delete-tag', tagId: tag.id }), bg: 'transparent', color: 'var(--danger)', border: '1px solid var(--border-subtle)' }] })), { label: uiText("新标签"), isLine: true, text: tagName, change: (event) => setTagName(prototypeInputValue(event)) }] : draft ? [
      { label: uiText("名称"), isLine: !draft.readonly, isRO: draft.readonly, text: draft.skill.name, change: (event) => patch({ name: prototypeInputValue(event) }) },
      { label: uiText("标识"), isRO: true, text: draft.skill.id },
      { label: uiText("描述"), isArea: !draft.readonly, isRO: draft.readonly, text: draft.skill.description, change: (event) => patch({ description: prototypeInputValue(event) }) },
      { label: uiText("适用条件"), isArea: !draft.readonly, isRO: draft.readonly, text: draft.skill.scene, change: (event) => patch({ scene: prototypeInputValue(event) }) },
    ] : [],
    edHasNote: Boolean(error || resourceDependency), edNote: error ?? (resourceDependency ? uiText('图片和文件链接继续引用原资产的资源。') : ''), edNoteBg: 'var(--accent-soft)',
    edHeadActs: tagManager ? [{ label: uiText("新增标签"), click: () => { if (tagName.trim()) { update({ action: 'create-tag', name: tagName.trim() }); setTagName('') } }, fg: 'var(--accent)', bg: 'transparent', bd: '1px solid var(--border-strong)' }] : draft ? [
      { label: uiText("取消"), click: close, disabled: saving, bg: 'transparent', fg: 'var(--text-secondary)', bd: '1px solid var(--border-strong)' },
      draft.readonly && draft.entry && !preferencesChanged
        ? { label: uiText("另存副本"), disabled: saving, click: () => edit(draft.entry!, true), bg: 'var(--accent)', fg: 'var(--accent-contrast)', bd: 'none', w: 500 }
        : { label: saving ? uiText("保存中…") : uiText("保存"), disabled: saving, click: () => { void save() }, bg: 'var(--accent)', fg: 'var(--accent-contrast)', bd: 'none', w: 500 },
    ] : [],
  }
  const markdownDocument = draft ? { markdown: draft.skill.body ?? '', readOnly: draft.readonly, documentKey: `skill:${draft.skill.id}`, source: draft.source, resourceDependency, onMarkdownChange: (body: string) => { if (!draft.readonly) patch({ body }) } } : undefined
  return { blocks, values, catalog, markdownDocument, importDroppedFile, newSkill, error }
}
