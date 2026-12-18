// SPDX-License-Identifier: MPL-2.0
import { useSectionDraft } from '@/features/configuration/sectionDrafts'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { createElement, useEffect, useRef, useState, type ReactNode } from 'react'
import { compileAgentPrompt } from '@shared/agents/agentPromptCompiler'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import type { AssetInventoryEntry, PromptModuleAsset } from '@shared/assets/assetContracts'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { filterVisiblePromptModuleLibraryEntries } from '@shared/assets/promptModulePresentation'
import { personaImportIds } from '@shared/assets/personaImport'
import type { AssetDocumentSource } from '@shared/assets/assetDocumentResources'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { createUserProfilePromptModule } from '@shared/agents/userProfile'
import { createPersonaPresetPackage, parsePersonaPresetImport, type PersonaPresetImportDraft } from '@/lib/personaPresetPackage'
import { buildImportedPromptPackRecord, buildPromptPackageRecords } from '@/features/agent/views/promptPackageViewModel'
import type { PrototypeFormBlockInput, PrototypeFormValues } from '@/features/configuration/prototypeFormModel'
import type { ConfigurationMarkdownDocumentProps } from '@/features/configuration/ConfigurationMarkdownDocument'
import {
  buildCompiledSegmentViews,
  PersonaRuntimeInspectorPanel,
  PersonaSamplingPanel,
  summarizePersonaSampling,
  type CompiledSegmentView,
} from './components/PersonaBottomPanels'
import { PromptModuleLibraryDialog, type PromptModuleSourceFilter } from './components/PromptModuleLibraryDialog'
import { PromptModuleConfigPanel, summarizePromptModuleConditions } from './components/PromptModuleConfigPanel'
import { downloadAgentJson, prototypeInputValue, type PrototypeAgentResources } from './prototypeAgentResources'
import { readFullPromptModuleSource } from './readPromptModuleSource'
import { usePromptModulePresentation } from './usePromptModulePresentation'

interface ModuleDraft { entry: AssetInventoryEntry<PromptModuleAsset> | null; asset: PromptModuleAsset; mount: boolean; replaceId?: string; readOnly: boolean; source?: AssetDocumentSource }
const sourceNames = { official: '内置', local: '用户', community: '社区', imported: '导入' } as const
const action = (label: string, click: () => void, primary = false) => ({ label, click, w: primary ? 500 : 400, fg: primary ? 'var(--accent-contrast)' : 'var(--text-secondary)', bg: primary ? 'var(--accent)' : 'transparent', bd: primary ? 'none' : '1px solid var(--border-strong)' })

export function usePrototypeAgentPersona(owner: PrototypeAgentResources, options?: { libraryTarget?: string | null; installedExtensions?: readonly InstalledExtension[]; onEditUserProfile?: () => void }): { blocks: PrototypeFormBlockInput[]; values: PrototypeFormValues; markdownDocument?: ConfigurationMarkdownDocumentProps; editorSlot?: () => ReactNode; libraryDialog?: ReactNode; importDroppedFile: (file: File) => void } {
  const uiText = usePrototypeText()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [renaming, setRenaming] = useSectionDraft('renaming', false)
  const [name, setName] = useSectionDraft('name', '')
  const [libraryOpen, setLibraryOpen] = useSectionDraft('libraryOpen', false)
  const [libraryQuery, setLibraryQuery] = useSectionDraft('libraryQuery', '')
  const [librarySourceFilter, setLibrarySourceFilter] = useSectionDraft<PromptModuleSourceFilter>('librarySourceFilter', 'all')
  const [libraryTagFilter, setLibraryTagFilter] = useSectionDraft<string | null>('libraryTagFilter', null)
  const presentation = usePromptModulePresentation(libraryOpen)
  const [assemblyOpen, setAssemblyOpen] = useState(false)
  const [assemblyText, setAssemblyText] = useState('')
  const [assemblySegments, setAssemblySegments] = useState<CompiledSegmentView[]>([])
  const [openAsmSectionIds, setOpenAsmSectionIds] = useState<Record<string, boolean>>({ __full__: true })
  const assemblyCopy = useCopyFeedback(assemblyText)
  const inlineCopy = useCopyFeedback('persona-inline-compiled')
  const [assemblyCount, setAssemblyCount] = useState(0)
  const [openingSource, setOpeningSource] = useState(false)
  const [referencesOpen, setReferencesOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useSectionDraft('advancedOpen', false)
  const [samplingOpen, setSamplingOpen] = useSectionDraft('samplingOpen', false)
  const [moduleDraft, setModuleDraft] = useSectionDraft<ModuleDraft | null>('moduleDraft', null)
  const [editorTab, setEditorTab] = useSectionDraft('editorTab', '正文')
  const [importDraft, setImportDraft] = useSectionDraft<{ name: string; rawText: string; draft: PersonaPresetImportDraft } | null>('importDraft', null)
  const importing = useRef(false)
  const dragId = useRef<string | null>(null)
  const sourceReadEpoch = useRef(0)
  useEffect(() => {
    sourceReadEpoch.current += 1; setAssemblyOpen(false); setOpeningSource(false)
    return () => { sourceReadEpoch.current += 1 }
  }, [owner.profile?.id, owner.workspacePath])
  useEffect(() => {
    if (options?.libraryTarget) {
      setLibraryOpen(true)
      setLibrarySourceFilter('all')
      setLibraryTagFilter(null)
      setLibraryQuery(options.libraryTarget === 'user-profile' ? 'hbs:user-profile' : options.libraryTarget)
    }
  }, [options?.libraryTarget])
  const profile = owner.profile
  const moduleMap = new Map(owner.modules.map((entry) => [entry.asset.id, entry]))
  const createLocalModuleId = () => {
    for (;;) {
      const candidate = `prompt-${crypto.randomUUID().slice(0, 8)}`
      if (!moduleMap.has(candidate)) return candidate
    }
  }
  const userModule = createUserProfilePromptModule(owner.userProfile, { includeEmpty: true })
  const libraryEntries = filterVisiblePromptModuleLibraryEntries(
    [...owner.modules, ...(userModule ? [userModule] : [])],
    owner.profiles,
  )
  const isUserModule = (entry: AssetInventoryEntry<PromptModuleAsset> | null | undefined) => entry?.manifestPath === 'config://user-profile'
  const isPluginEntry = (entry: AssetInventoryEntry<PromptModuleAsset> | null | undefined) =>
    Boolean(entry?.manifestPath.startsWith('plugin-prompt://') || typeof entry?.asset.metadata?.extensionName === 'string')
  const isOfficialEntry = (entry: AssetInventoryEntry<PromptModuleAsset> | null | undefined) =>
    entry?.scope === 'system' || entry?.asset.source === 'official' || Boolean(entry?.manifestPath.startsWith('builtin://')) || isPluginEntry(entry)
  const isReadOnlyEntry = (entry: AssetInventoryEntry<PromptModuleAsset> | null | undefined) =>
    isUserModule(entry) || isOfficialEntry(entry) || (Boolean(entry?.asset.contentRef) && entry?.asset.inlineContent === undefined)
  const refs = profile?.promptModuleRefs?.filter((ref) => ref.kind === 'prompt-module') ?? []
  const disabled = new Set(profile?.disabledPromptModuleRefs?.filter((ref) => ref.kind === 'prompt-module').map((ref) => ref.id) ?? [])
  const compiled = profile ? compileAgentPrompt(profile, owner.inventory, { userProfile: owner.userProfile }) : null
  const save = (update: (profile: AgentProfile) => AgentProfile) => { void owner.updateProfile(update) }
  const rename = () => { if (!name.trim()) { owner.setError(uiText("预设名称不能为空。")); return }; void owner.updateProfile((current) => ({ ...current, name: name.trim() })).then((saved) => { if (saved) setRenaming(false) }) }
  const mount = (id: string) => save((current) => ({ ...current, promptModuleRefs: current.promptModuleRefs?.some((ref) => ref.kind === 'prompt-module' && ref.id === id) ? current.promptModuleRefs : [...(current.promptModuleRefs ?? []), { kind: 'prompt-module', id }] }))
  const unmount = (id: string) => save((current) => ({ ...current, promptModuleRefs: current.promptModuleRefs?.filter((ref) => ref.kind !== 'prompt-module' || ref.id !== id), disabledPromptModuleRefs: current.disabledPromptModuleRefs?.filter((ref) => ref.kind !== 'prompt-module' || ref.id !== id) }))
  const readModule = async (entry: AssetInventoryEntry<PromptModuleAsset>) => {
    if (entry.asset.inlineContent !== undefined || !entry.asset.contentRef) return { ...entry.asset }
    const source = await readFullPromptModuleSource({ id: entry.asset.id, scope: entry.scope, workspacePath: owner.workspacePath })
    return { ...entry.asset, inlineContent: source.content }
  }
  const edit = (entry: AssetInventoryEntry<PromptModuleAsset>) => {
    const epoch = ++sourceReadEpoch.current; setOpeningSource(true)
    void owner.run(async () => {
      try {
        const asset = await readModule(entry)
        if (epoch !== sourceReadEpoch.current) return
        const source: AssetDocumentSource | undefined = isUserModule(entry) ? undefined : { kind: 'prompt-module', id: entry.asset.id, scope: entry.scope, workspacePath: entry.scope === 'workspace' ? owner.workspacePath : null, ...(typeof entry.asset.metadata?.extensionId === 'string' ? { installationId: entry.asset.metadata.extensionId } : {}) }
        setEditorTab('正文'); setModuleDraft({ entry, asset, source, mount: false, readOnly: isReadOnlyEntry(entry) })
      } finally { if (epoch === sourceReadEpoch.current) setOpeningSource(false) }
    })
  }
  const readReferencedModules = async () => Promise.all(refs.flatMap((ref) => { const entry = moduleMap.get(ref.id); return entry ? [readModule(entry)] : [] }))
  const exportProfile = () => { if (!profile) return; void owner.run(async () => {
    const modules = await readReferencedModules()
    downloadAgentJson(`${profile.name}.json`, createPersonaPresetPackage({ profile, promptModules: modules.map(({ contentRef: _contentRef, ...module }) => module) }))
  }) }
  const openAssembly = () => { if (!profile || !owner.inventory) return; const epoch = ++sourceReadEpoch.current; setOpeningSource(true); void owner.run(async () => {
    try {
      const modules = await readReferencedModules()
      if (epoch !== sourceReadEpoch.current) return
      const hydrated = new Map(modules.map((module) => [module.id, module]))
      const snapshot = compileAgentPrompt(profile, { ...owner.inventory!, assets: owner.inventory!.assets.map((entry) => entry.kind === 'prompt-module' && hydrated.has(entry.asset.id) ? { ...entry, asset: hydrated.get(entry.asset.id)! } : entry) }, { userProfile: owner.userProfile })
      const segs = buildCompiledSegmentViews({ profile, modules: snapshot.modules, isUserModule, uiText })
      setAssemblyText(snapshot.systemPromptAppend)
      setAssemblySegments(segs)
      setOpenAsmSectionIds({ __full__: true })
      setAssemblyCount(snapshot.modules.length)
      setAssemblyOpen(true)
    } finally { if (epoch === sourceReadEpoch.current) setOpeningSource(false) }
  }) }
  const copyCompiledPrompt = () => { if (!profile || !owner.inventory) return; void owner.run(async () => {
    const modules = await readReferencedModules()
    const hydrated = new Map(modules.map((module) => [module.id, module]))
    const snapshot = compileAgentPrompt(profile, { ...owner.inventory!, assets: owner.inventory!.assets.map((entry) => entry.kind === 'prompt-module' && hydrated.has(entry.asset.id) ? { ...entry, asset: hydrated.get(entry.asset.id)! } : entry) }, { userProfile: owner.userProfile })
    await inlineCopy.copy(() => navigator.clipboard.writeText(snapshot.systemPromptAppend))
  }) }
  const newModule = () => { setEditorTab('配置'); setModuleDraft({ entry: null, mount: true, readOnly: false, asset: { id: createLocalModuleId(), kind: 'prompt-module', schemaVersion: 1, version: '1.0.0', name: '新模块', source: 'local', scope: 'global', enabled: true, inlineContent: '' } }) }
  const saveModule = async () => {
    if (!moduleDraft || moduleDraft.readOnly || !moduleDraft.asset.name.trim()) return
    await owner.run(async () => {
      const { entry, asset, mount: shouldMount, replaceId } = moduleDraft
      const metadata = !entry && moduleDraft.source ? { ...asset.metadata, documentResourceSource: { kind: moduleDraft.source.kind, id: moduleDraft.source.id, scope: moduleDraft.source.scope, workspacePath: moduleDraft.source.workspacePath, ...(moduleDraft.source.installationId ? { installationId: moduleDraft.source.installationId } : {}) } } : asset.metadata
      await window.workbench.writeAssetManifest({ scope: entry?.scope ?? 'profile', workspacePath: owner.workspacePath, asset: { ...asset, ...(metadata !== undefined ? { metadata } : {}), updatedAt: new Date().toISOString() } })
      if (replaceId) {
        await owner.updateProfile((current) => ({
          ...current,
          promptModuleRefs: (current.promptModuleRefs ?? []).map((ref) => ref.kind === 'prompt-module' && ref.id === replaceId ? { kind: 'prompt-module', id: asset.id } : ref),
          disabledPromptModuleRefs: current.disabledPromptModuleRefs?.filter((ref) => ref.kind !== 'prompt-module' || ref.id !== replaceId),
        }))
      } else if (shouldMount) {
        await owner.updateProfile((current) => ({
          ...current,
          promptModuleRefs: current.promptModuleRefs?.some((ref) => ref.kind === 'prompt-module' && ref.id === asset.id)
            ? current.promptModuleRefs
            : [...(current.promptModuleRefs ?? []), { kind: 'prompt-module', id: asset.id }],
        }))
      }
      await owner.refresh(); setModuleDraft(null)
    })
  }
  const copyProfile = async (empty: boolean) => {
    if (!profile) return
    const id = `persona-${crypto.randomUUID()}`
    const next: AgentProfile = { ...profile, id, name: empty ? '新预设' : `${profile.name} 副本`, defaultForChat: false, ...(empty ? { systemPrompt: '', promptModuleRefs: [], disabledPromptModuleRefs: [], webSearchExecution: undefined, samplingParameters: undefined } : {}) }
    if (await owner.saveProfiles([...owner.profiles, next])) { owner.setSelectedId(id); setPickerOpen(false) }
  }
  const importDroppedFile = (file: File) => {
    void owner.run(async () => {
      const rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer())
      setImportDraft({ name: file.name, rawText, draft: parsePersonaPresetImport(JSON.parse(rawText.replace(/^\uFEFF/u, '')) as unknown, file.name) })
    })
  }
  const importFile = () => {
    const input = document.createElement('input'); input.type = 'file'; input.accept = '.json,application/json'
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) return
      importDroppedFile(file)
    }
    input.click()
  }
  const confirmImport = () => {
    if (!importDraft || importing.current) return
    importing.current = true
    void owner.run(async () => {
      try {
        const imported = importDraft.draft
        const digestBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(importDraft.rawText))
        const ids = personaImportIds(Array.from(new Uint8Array(digestBytes), byte => byte.toString(16).padStart(2, '0')).join(''))
        const idMap = new Map(imported.promptModules.map((module, index) => [module.id, ids.module(index)]))
        if (idMap.size !== imported.promptModules.length) throw new Error(uiText('导入文件存在重复的模块标识。'))
        const mapRef = (ref: NonNullable<PromptModuleAsset['extends']>[number]) => ref.kind === 'prompt-module' ? { ...ref, id: idMap.get(ref.id) ?? ref.id } : ref
        const modules = imported.promptModules.map((module, index) => ({ ...module, id: ids.module(index), originPackage: ids.pack, extends: module.extends?.map(mapRef) }))
        const profile: AgentProfile = { ...imported.agentProfile, id: ids.profile, defaultForChat: false, promptModuleRefs: imported.agentProfile.promptModuleRefs?.map(mapRef), disabledPromptModuleRefs: imported.agentProfile.disabledPromptModuleRefs?.map(mapRef) }
        const pack = buildImportedPromptPackRecord({ draft: imported, target: 'new-preset', selectedOriginalIds: new Set(idMap.keys()), moduleIdMap: idMap, importedProfileId: ids.profile, importedModuleIds: [...idMap.values()] })
        const result = await window.workbench.importPersonaPreset({ source: importDraft.rawText, modules, profile, pack: { ...pack, id: ids.pack,
          metadata: { ...pack.metadata, originalFileName: importDraft.name, externalSettings: imported.externalSettings, textTransforms: imported.textTransforms } } })
        owner.acceptProfiles(result.profiles)
        owner.setSelectedId(result.profileId)
        setImportDraft(current => current === importDraft ? null : current)
        void owner.refresh()
      } finally { importing.current = false }
    })
  }
  const removeModule = (entry: AssetInventoryEntry<PromptModuleAsset>) => {
    if (isUserModule(entry) || isOfficialEntry(entry)) return
    const used = owner.profiles.filter((item) => item.promptModuleRefs?.some((ref) => ref.kind === 'prompt-module' && ref.id === entry.asset.id))
    if (used.length) { owner.setError(uiText("「{{p0}}」仍被 {{p1}} 引用，请先移除引用。", { p0: String(entry.asset.name), p1: String(used.map((item) => item.name).join('、')) })); return }
    void owner.run(async () => { await window.workbench.deleteAssetManifest({ scope: entry.scope, workspacePath: owner.workspacePath, kind: 'prompt-module', id: entry.asset.id }); await owner.refresh() })
  }
  const packages = buildPromptPackageRecords(owner.inventory)
  const linkedPack = profile
    ? packages.find((pack) => pack.assetLinks.some((link) => link.item.kind === 'agent-profile' && link.item.id === profile.id))
      ?? packages.find((pack) => refs.some((ref) => moduleMap.get(ref.id)?.asset.originPackage === pack.id))
      ?? null
    : null
  const compiledSegments = profile
    ? buildCompiledSegmentViews({ profile, modules: compiled?.modules ?? [], isUserModule, uiText })
    : []
  const unresolvedCount = compiled?.snapshot.unresolvedPromptModuleIds.length ?? 0
  const compiledTotalTokens = estimateTextTokens(compiled?.systemPromptAppend ?? '')
  const samplingSummary = summarizePersonaSampling(profile?.samplingParameters)

  const skippedIds = new Set(compiled?.snapshot.skippedPromptModuleIds ?? [])
  const formatEntrySourceLabel = (_entry: AssetInventoryEntry<PromptModuleAsset> | null | undefined, asset: PromptModuleAsset): string => {
    const extName = typeof asset.metadata?.extensionName === 'string' && asset.metadata.extensionName.trim()
      ? asset.metadata.extensionName.trim()
      : null
    if (extName) return `${uiText('插件')} · ${extName}`
    return `${uiText(sourceNames[asset.source])} v${asset.version.replace(/^v/, '')}`
  }

  const blocks: PrototypeFormBlockInput[] = profile ? [{
    isPersona: true, psetStatic: !renaming, psetRenaming: renaming, psetName: renaming ? name : profile.name, psetNameChange: (event) => setName(prototypeInputValue(event)), psetRenameDone: rename,
    psetIsDefault: profile.defaultForChat, psetOpen: pickerOpen, psetClose: () => setPickerOpen(false), psetToggle: () => setPickerOpen(!pickerOpen),
    psetOptions: owner.profiles.map((item) => ({ name: item.name, role: item.role, on: item.id === profile.id, click: () => { owner.setSelectedId(item.id); setPickerOpen(false); setRenaming(false) } })),
    psetSources: [{ label: uiText("新建空白预设"), click: () => { void copyProfile(true) } }, { label: uiText("从文件导入…"), click: importFile }],
    psetActs: [
      { label: uiText("重命名"), color: 'var(--text-secondary)', click: () => { setName(profile.name); setRenaming(true) } },
      { label: uiText("另存副本"), color: 'var(--text-secondary)', click: () => { void copyProfile(false) } },
      { label: uiText("导出"), color: 'var(--text-secondary)', click: exportProfile },
      ...(!profile.defaultForChat ? [{ label: uiText("设为默认"), color: 'var(--accent)', click: () => { void owner.saveProfiles(owner.profiles.map((item) => ({ ...item, defaultForChat: item.id === profile.id }))) } }] : []),
      ...(owner.profiles.length > 1 ? [{ label: uiText("删除"), color: 'var(--danger)', click: () => { const remaining = owner.profiles.filter((item) => item.id !== profile.id); void owner.saveProfiles(remaining.map((item, index) => ({ ...item, defaultForChat: profile.defaultForChat ? index === 0 : item.defaultForChat }))) } }] : []),
    ],
    compile: [{ t: uiText('模块 {{enabled}}/{{count}}', { enabled: compiled?.modules.filter((entry) => !isUserModule(entry)).length ?? 0, count: refs.length }), c: 'var(--text-secondary)' }, { t: uiText('缺失 {{count}}', { count: owner.inventoryReady ? refs.filter((ref) => !moduleMap.has(ref.id)).length : 0 }), c: 'var(--text-secondary)', sep: true }, { t: uiText('合计 {{tokens}} tok', { tokens: compiledTotalTokens.toLocaleString() }), c: 'var(--text-secondary)', sep: true }, ...(userModule?.asset.enabled ? [{ t: uiText('含用户资料'), c: 'var(--text-faint)', sep: true }] : [])],
    refHas: true, refLabel: uiText("查看预设引用"), refClick: () => setReferencesOpen(!referencesOpen), refOpen: referencesOpen,
    refRows: [{ name: profile.defaultForChat ? uiText('新建会话默认人格') : uiText('按会话选择'), kind: uiText('会话') }],
    chainNote: uiText("模块按从上到下顺序依次拼入人格系统提示词；预设仅保存引用链。"),
    chainActs: [
      { label: uiText("模块库"), click: () => { setLibrarySourceFilter('all'); setLibraryTagFilter(null); setLibraryQuery(''); setLibraryOpen(true) } },
      { label: uiText("导入预检"), click: importFile },
      { label: uiText("＋ 新建模块并引用"), click: newModule },
      { label: uiText("＋ 添加模块"), click: () => { setLibrarySourceFilter('unmounted'); setLibraryTagFilter(null); setLibraryQuery(''); setLibraryOpen(true) } },
    ],
    chain: refs.map((ref, index) => {
      const entry = moduleMap.get(ref.id); const asset = entry?.asset; const on = !disabled.has(ref.id) && asset?.enabled !== false
      const conditionBadge = asset ? summarizePromptModuleConditions(asset, uiText) : null
      const skipped = Boolean(asset && on && skippedIds.has(ref.id))
      const pendingLoad = !asset && !owner.inventoryReady
      return { no: String(index + 1), name: asset?.name ?? ref.id, slug: asset ? (asset.description?.trim() ?? '') : pendingLoad ? '' : ref.id, slugMono: !asset && !pendingLoad, nameColor: asset ? 'var(--text-primary)' : pendingLoad ? 'var(--text-secondary)' : 'var(--danger)', kind: !asset ? (pendingLoad ? uiText('正在读取…') : uiText('未找到')) : conditionBadge ?? undefined, kindBg: !asset ? (pendingLoad ? 'var(--surface-2)' : 'var(--code-bg)') : 'var(--accent-soft)', kindColor: !asset ? (pendingLoad ? 'var(--text-tertiary)' : 'var(--text-secondary)') : 'var(--accent)', srcStatic: true, src: asset ? formatEntrySourceLabel(entry, asset) : pendingLoad ? '' : uiText('引用保留'), tok: !asset ? '—' : skipped ? uiText('待命中') : asset.inlineContent !== undefined ? `~${estimateTextTokens(asset.inlineContent)}` : '—', on, tBg: on ? 'var(--accent)' : 'var(--disabled)', tJust: on ? 'flex-end' : 'flex-start', opacity: skipped ? 0.72 : 1, dropBd: 'transparent', drag: 'true',
        edit: entry ? () => edit(entry) : undefined, del: () => unmount(ref.id), toggle: () => save((current) => ({ ...current, disabledPromptModuleRefs: disabled.has(ref.id) ? current.disabledPromptModuleRefs?.filter((item) => item.kind !== 'prompt-module' || item.id !== ref.id) : [...(current.disabledPromptModuleRefs ?? []), { kind: 'prompt-module', id: ref.id }] })),
        dragStart: () => { dragId.current = ref.id }, dragOver: (event) => event.preventDefault(), dragEnd: () => { dragId.current = null }, drop: (event) => { event.preventDefault(); const moving = dragId.current; dragId.current = null; if (!moving || moving === ref.id) return; save((current) => { const chain = [...(current.promptModuleRefs ?? [])]; const from = chain.findIndex((item) => item.id === moving); const to = chain.findIndex((item) => item.id === ref.id); if (from < 0 || to < 0) return current; const [row] = chain.splice(from, 1); chain.splice(to, 0, row); return { ...current, promptModuleRefs: chain } }) },
      }
    }),
    advOpen: advancedOpen,
    advLabel: uiText("Runtime 编译预览与导入包检视"),
    advSummary: `${uiText('{{count}} 段 · ~{{tokens}} tok', { count: compiledSegments.length, tokens: compiledTotalTokens.toLocaleString() })}${linkedPack ? ` · ${uiText('导入自 {{name}}', { name: linkedPack.name })}` : ''}`,
    advToggle: () => setAdvancedOpen(!advancedOpen),
    advPanel: createElement(PersonaRuntimeInspectorPanel, {
      profile,
      segments: compiledSegments,
      unresolvedCount,
      linkedPack,
      copied: inlineCopy.copied,
      onCopyFullPrompt: copyCompiledPrompt,
      onOpenAssemblyModal: openAssembly,
    }),
    sampOpen: samplingOpen,
    sampLabel: uiText("采样参数"),
    sampSummary: samplingSummary.count > 0
      ? `${uiText('已覆盖 {{count}} 项', { count: samplingSummary.count })} · ${samplingSummary.detail}`
      : uiText("默认继承渠道设置"),
    sampSummaryActive: samplingSummary.count > 0,
    sampToggle: () => setSamplingOpen(!samplingOpen),
    sampPanel: createElement(PersonaSamplingPanel, {
      profileId: profile.id,
      samplingParameters: profile.samplingParameters,
      onChange: (nextSampling) => save((current) => ({ ...current, samplingParameters: nextSampling })),
    }),
  }] : [{ isCaption: true, caption: owner.loading ? uiText("正在读取人格预设…") : owner.error ?? uiText("没有人格预设。") }]
  if (openingSource) blocks.push({ isCaption: true, caption: uiText("正在读取模块原文…") })
  const setDraft = (patch: Partial<PromptModuleAsset>) => setModuleDraft((current) => current ? { ...current, asset: { ...current.asset, ...patch } } : current)
  const buildCopiedDraftAsset = (sourceAsset: PromptModuleAsset): PromptModuleAsset => {
    const { contentRef: _contentRef, originPackage: _originPackage, ...asset } = sourceAsset
    const cleanMetadata = asset.metadata
      ? Object.fromEntries(Object.entries(asset.metadata).filter(([key]) => !['builtinDefaultModuleId', 'agentDefaultsVersion', 'personaImportDigest'].includes(key)))
      : undefined
    return {
      ...asset,
      id: createLocalModuleId(),
      name: `${asset.name} 副本`,
      source: 'local',
      scope: 'global',
      metadata: cleanMetadata && Object.keys(cleanMetadata).length > 0 ? cleanMetadata : undefined,
    }
  }
  const copyModule = () => {
    if (!moduleDraft) return
    const originalId = moduleDraft.asset.id
    const inCurrentChain = refs.some((ref) => ref.id === originalId)
    setModuleDraft({
      ...moduleDraft,
      entry: null,
      readOnly: false,
      mount: !inCurrentChain,
      replaceId: inCurrentChain ? originalId : undefined,
      asset: buildCopiedDraftAsset(moduleDraft.asset),
    })
  }
  const copyEntry = (entry: AssetInventoryEntry<PromptModuleAsset>) => {
    if (isUserModule(entry)) return
    const epoch = ++sourceReadEpoch.current; setOpeningSource(true)
    void owner.run(async () => {
      try {
        const asset = await readModule(entry)
        if (epoch !== sourceReadEpoch.current) return
        const source: AssetDocumentSource = {
          kind: 'prompt-module',
          id: entry.asset.id,
          scope: entry.scope,
          workspacePath: entry.scope === 'workspace' ? owner.workspacePath : null,
          ...(typeof entry.asset.metadata?.extensionId === 'string' ? { installationId: entry.asset.metadata.extensionId } : {}),
        }
        const inCurrentChain = refs.some((ref) => ref.id === entry.asset.id)
        setEditorTab('正文')
        setModuleDraft({
          entry: null,
          source,
          readOnly: false,
          mount: !inCurrentChain,
          replaceId: inCurrentChain ? entry.asset.id : undefined,
          asset: buildCopiedDraftAsset(asset),
        })
      } finally {
        if (epoch === sourceReadEpoch.current) setOpeningSource(false)
      }
    })
  }
  const resourceDependency = Boolean(moduleDraft?.source && (!moduleDraft.entry || moduleDraft.entry.asset.metadata?.documentResourceSource))
  const moduleSourceLabel = moduleDraft
    ? isUserModule(moduleDraft.entry)
      ? uiText("设置 · 对话偏好")
      : typeof moduleDraft.asset.metadata?.extensionName === 'string' && moduleDraft.asset.metadata.extensionName.trim()
        ? `${uiText('插件')} · ${moduleDraft.asset.metadata.extensionName.trim()}`
        : `${uiText(sourceNames[moduleDraft.asset.source])}${moduleDraft.entry?.scope === 'workspace' ? ` · ${uiText('工作区')}` : ''}`
    : ''
  const toggleAsmSection = (id: string) => {
    setOpenAsmSectionIds((prev) => ({ ...prev, [id]: !prev[id] }))
  }
  const importSamplingSummary = importDraft ? summarizePersonaSampling(importDraft.draft.agentProfile.samplingParameters) : { count: 0, detail: '' }
  const values: PrototypeFormValues = {
    asmOpen: assemblyOpen, asmClose: () => setAssemblyOpen(false), asmCount: assemblyCount, asmTotalText: uiText("{{p0}} tokens（估算）", { p0: String(estimateTextTokens(assemblyText)) }), asmCopied: assemblyCopy.copied, asmCopy: () => { void owner.run(() => assemblyCopy.copy(() => navigator.clipboard.writeText(assemblyText))) },
    asmSections: [
      {
        label: uiText("完整装配文本"),
        open: Boolean(openAsmSectionIds.__full__),
        rot: openAsmSectionIds.__full__ ? '90deg' : '0deg',
        toggle: () => toggleAsmSection('__full__'),
        body: assemblyText,
      },
      ...assemblySegments.map((seg, idx) => ({
        label: `#${idx + 1} ${seg.name} · ${seg.sourceLabel} · ~${seg.tokens} tok`,
        open: Boolean(openAsmSectionIds[seg.id]),
        rot: openAsmSectionIds[seg.id] ? '90deg' : '0deg',
        toggle: () => toggleAsmSection(seg.id),
        body: seg.content,
      })),
    ],
    libOpen: false, libClose: () => setLibraryOpen(false), libCount: libraryEntries.length, libNew: newModule, libQ: libraryQuery, libInput: setLibraryQuery,
    edShow: Boolean(moduleDraft || importDraft), edClose: () => { sourceReadEpoch.current += 1; setOpeningSource(false); setModuleDraft(null); setImportDraft(null) }, edCrumb: importDraft ? uiText("导入 · {{p0}}", { p0: String(importDraft.name) }) : uiText("人格预设 / {{p0}}", { p0: String(moduleDraft?.asset.name ?? '') }), edTag: importDraft ? uiText("导入预检") : 'Prompt Module', edShowMeta: Boolean(importDraft) || editorTab === '配置', edShowDoc: Boolean(moduleDraft), edHasFoot: false,
    edHasTabs: Boolean(moduleDraft), edTabs: ['正文', '配置'].map((name) => ({ name: name === '正文' ? uiText('正文 · ~{{tokens}} tok', { tokens: estimateTextTokens(moduleDraft?.asset.inlineContent ?? '') }) : uiText(name), on: editorTab === name, click: () => setEditorTab(name), bg: editorTab === name ? 'var(--selected)' : 'transparent', fg: editorTab === name ? 'var(--text-primary)' : 'var(--text-tertiary)', weight: editorTab === name ? 500 : 400 })),
    edMetas: importDraft ? [
      { label: uiText("人格预设"), isRO: true, text: importDraft.draft.agentProfile.name },
      { label: uiText("模块"), isRO: true, text: importDraft.draft.promptModules.map((item) => item.name).join('、') || uiText("无") },
      ...(importSamplingSummary.count > 0 ? [{ label: uiText("采样参数"), isRO: true, text: importSamplingSummary.detail }] : []),
      { label: uiText("说明"), isRO: true, text: [uiText('再次导入同一原文件会继续上次导入。'), ...importDraft.draft.warnings].join('\n') },
    ] : moduleDraft ? [
      { label: uiText("名称"), isLine: !moduleDraft.readOnly, isRO: moduleDraft.readOnly, text: moduleDraft.asset.name, change: (event) => setDraft({ name: prototypeInputValue(event) }) },
      { label: uiText("描述"), isLine: !moduleDraft.readOnly, isRO: moduleDraft.readOnly, text: moduleDraft.asset.description ?? '', ph: uiText("简述模块用途（仅作列表说明，不进入提示词）"), change: (event) => setDraft({ description: prototypeInputValue(event) }) },
      { label: uiText("来源"), isRO: true, text: moduleSourceLabel },
      { label: uiText("标识"), isRO: true, text: moduleDraft.asset.id },
    ] : [],
    edHasNote: Boolean(owner.error || moduleDraft?.readOnly || resourceDependency), edNote: owner.error ?? (isUserModule(moduleDraft?.entry) ? uiText("用户资料自动用于每个人格预设，请在设置中编辑。") : moduleDraft?.readOnly ? uiText("内置或文件引用模块保留原来源，可另存副本后编辑。") : resourceDependency ? uiText('图片和文件链接继续引用原资产的资源。') : ''), edNoteBg: 'var(--accent-soft)',
    edHeadActs: importDraft ? [action(uiText("取消"), () => setImportDraft(null)), action(uiText("导入为新预设"), confirmImport, true)] : moduleDraft ? [action(uiText("取消"), () => setModuleDraft(null)), ...(isUserModule(moduleDraft.entry) ? options?.onEditUserProfile ? [action(uiText("在设置中编辑"), options.onEditUserProfile, true)] : [] : [moduleDraft.readOnly ? action(uiText("另存副本"), copyModule, true) : action(uiText("保存"), () => { void saveModule() }, true)])] : [],
  }
  const markdownDocument = moduleDraft && editorTab === '正文' ? { markdown: moduleDraft.asset.inlineContent ?? '', readOnly: moduleDraft.readOnly, documentKey: `prompt-module:${moduleDraft.asset.id}`, source: moduleDraft.source, resourceDependency, onMarkdownChange: (inlineContent: string) => { if (!moduleDraft.readOnly) setDraft({ inlineContent }) } } : undefined
  const editorSlot = moduleDraft && editorTab === '配置'
    ? () => createElement(PromptModuleConfigPanel, {
        asset: moduleDraft.asset,
        readOnly: moduleDraft.readOnly,
        installedExtensions: options?.installedExtensions ?? [],
        onChange: setDraft,
      })
    : undefined
  const libraryDialog = libraryOpen && !moduleDraft && !importDraft
    ? createElement(PromptModuleLibraryDialog, {
        entries: libraryEntries,
        profiles: owner.profiles,
        activeProfile: profile ?? null,
        query: libraryQuery,
        onQueryChange: setLibraryQuery,
        sourceFilter: librarySourceFilter,
        onSourceFilterChange: setLibrarySourceFilter,
        tagFilter: libraryTagFilter,
        onTagFilterChange: setLibraryTagFilter,
        presentation: presentation.state,
        savingPresentation: presentation.saving,
        onMutatePresentation: presentation.mutate,
        onNewModule: newModule,
        onMount: mount,
        onUnmount: unmount,
        onEdit: edit,
        onCopyModule: copyEntry,
        onDelete: removeModule,
        onEditUserProfile: options?.onEditUserProfile,
        onClose: () => setLibraryOpen(false),
      })
    : undefined
  return { blocks, values, markdownDocument, editorSlot, libraryDialog, importDroppedFile }
}
