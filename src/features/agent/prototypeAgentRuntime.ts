// SPDX-License-Identifier: MPL-2.0
import { useSectionDraft } from '@/features/configuration/sectionDrafts'
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { CircleAlert } from 'lucide-react'
import { isStandardWebSearchProvider } from '@shared/contracts/webSearch'
import type {
  DiscoveredModalityCatalogDto,
  ModalitySettingsSnapshotDto,
  ModalitySettingsUpdatePayload,
} from '@shared/contracts/modalityRouting'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { createElement, useEffect, useRef, useState } from 'react'
import { ConfiguredModelPicker } from '@/features/chat/models/ConfiguredModelPicker'
import type { RuntimeContextDefaults } from '@shared/runtime/runtimeContextDefaults'
import { canonicalAgentHookEvent, type AgentHooksSnapshot } from '@shared/agents/agentHooks'
import { normalizeRuntimeContextPolicy, type RuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { resolveRuntimeContextWindowCapability } from '@shared/runtime/context/runtimeContextBudget'
import type { WebSearchProviderId } from '@shared/chat/workbenchProtocol'
import { SEARCH_DISCLOSURE, webSearchPreferenceRows } from './webSearchPreferenceRows'
import { GENERATIVE_UI_POLICIES, normalizeGenerativeUiPolicy, type GenerativeUiPolicy } from '@shared/chat/chatUiArtifactDelivery'
import { useWorkbenchStore } from '@/store'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import type { SearchServiceDialogValues } from '@/frontends/default/templates/SearchServiceDialogTemplate'
import { useSettingsWebSearchController } from './useSettingsWebSearchController'
import { WebSearchApiKeyField } from './WebSearchApiKeyField'
import { segList, type PrototypeFormBlockInput, type PrototypeFormValues, type PrototypeFormRowInput } from '@/features/configuration/prototypeFormModel'
import { type PrototypeAgentResources } from './prototypeAgentResources'
import type { PrototypeAgentSection } from './prototypeAgentModelNavigation'
import { useAgentConfigurationRevision } from './useAgentConfigurationRevision'
import { AuxiliaryRouting } from './AuxiliaryRouting'
import { useAuxiliaryText } from './auxiliaryRoutingText'
import { useAuxiliaryOverride } from './useAuxiliarySettings'
import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'
import { useAgentContextPreview } from './useAgentContextPreview'
import { useSkillCatalog } from './useSkillCatalog'
import { AgentContextOverviewCard, type AgentContextSceneOption, type AttributedPluginSummary, type RegisteredCapacityModelOption } from './AgentContextOverviewCard'
import { AgentContextPreviewDialog, type AgentContextPreviewDialogKind, type AgentContextPreviewDetailGroup, type AgentContextPreviewEntry } from './AgentContextPreviewDialog'
import { RuntimeInstructionsDialog } from './components/RuntimeInstructionsDialog'
import { AgentHookList } from './AgentHookList'
import { agentToolContributionName } from './agentToolContributionName'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { isCustomModalityChannelId } from '@shared/contracts/voiceRouting'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import { ModalityModelPicker, type ModalityPickerChannelOption, type ModalitySlotId } from './ModalityModelPicker'
import { publishLiveVoiceTranscriptMode } from '@/features/voice/liveVoiceTranscriptPreferences'
import { publishVoicePersonalPreferences } from '@/features/voice/voicePersonalPreferences'
import {
  buildModalityPickerChannels,
  buildModalityRoutingBlocks,
  resolveModalitySlotSelection,
} from './modalityRoutingBlocks'

const MONO = "'JetBrains Mono','Cascadia Code',Consolas,monospace"
/** 添加阶段的一句介绍；Host 报上来但这里没写的服务只显示名称。 */
const SEARCH_SERVICE_NOTES: Partial<Record<WebSearchProviderId, string>> = { deepseek: 'DeepSeek 官方搜索接口（可复用渠道密钥）', brave: '独立索引，隐私友好', tavily: '面向 LLM 的搜索与抽取', exa: '语义搜索', serper: 'Google 结果接口', bing: '微软必应' }
const GEN_UI_POLICY_LABELS: Record<GenerativeUiPolicy, string> = { auto: '主动（智能适配）', on_demand: '按需（仅显式要求）', off: '已关闭' }

const contextCache = createConfigurationReadCache<[RuntimeContextDefaults, RuntimeContextPolicy]>((bridge, invalidate) => {
  bridge.onConfigAck?.(invalidate)
})
const hooksCache = createConfigurationReadCache<AgentHooksSnapshot>((bridge, invalidate) => {
  bridge.onAgentHooksChanged?.(invalidate)
})
const modalityCache = createConfigurationReadCache<ModalitySettingsSnapshotDto>((bridge, invalidate) => {
  bridge.onConfigAck?.(ack => { if (ack.success && ack.modelCatalogInvalidated !== false) invalidate() })
})

function useRuntimeAction() {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const execute = async (callback: () => Promise<void>) => {
    if (busy) return false
    setBusy(true)
    try { await callback(); setError(null); return true }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); return false }
    finally { setBusy(false) }
  }
  const run = async (callback: () => Promise<void>) => { await execute(callback) }
  return { error, setError, busy, run, execute }
}

export function usePrototypeAgentContext(
  owner: PrototypeAgentResources,
  onSectionChange: (section: PrototypeAgentSection) => void,
  onOpenWorkspaceSettings: (() => void) | undefined,
  routingOptions: { requestedContextDialog: string | null; onOpenPermissionSettings: () => void },
) {
  const configurationRevision = useAgentConfigurationRevision()
  const uiText = usePrototypeText()
  const activeProfileId = useRef(owner.profile?.id); activeProfileId.current = owner.profile?.id
  const modelCatalog = useWorkbenchStore((state) => state.modelCatalog)
  const availableModels = useWorkbenchStore((state) => state.availableModels)
  const selectedModel = useWorkbenchStore((state) => state.selectedModel)
  const [summaryAnchor, setSummaryAnchor] = useState<HTMLElement | null>(null)
  const summaryOverride = useAuxiliaryOverride('compaction')
  const { extensions: installedExtensions } = useInstalledExtensions()
  const [selectedSceneId, setSelectedSceneId] = useState('default')
  const sceneOptions: AgentContextSceneOption[] = [
    { id: 'default', label: uiText('通用主对话') },
    ...installedExtensions.flatMap((ext) => {
      if (!ext.enabled) return []
      const profileOptions: AgentContextSceneOption[] = (ext.contributes.sessionProfiles ?? []).map((item) => ({
        id: `profile:${ext.id}:${item.id}`,
        label: `${ext.name} · ${item.name}`,
        extensionId: ext.id,
        sessionProfileId: item.id,
      }))
      if (profileOptions.length > 0) return profileOptions
      return (ext.contributes.workspaceSlots ?? [])
        .filter((slot) => Boolean(slot.sessionProfile))
        .map((slot) => ({
          id: `slot:${ext.id}:${slot.id}`,
          label: slot.name,
          extensionId: ext.id,
          slotId: slot.id,
        }))
    }),
  ]
  const activeSceneOption = sceneOptions.find((option) => option.id === selectedSceneId) ?? sceneOptions[0]!
  const contextPreview = useAgentContextPreview(
    owner,
    true,
    configurationRevision,
    activeSceneOption.id === 'default'
      ? null
      : {
          extensionId: activeSceneOption.extensionId,
          slotId: activeSceneOption.slotId,
          sessionProfileId: activeSceneOption.sessionProfileId,
        },
  )
  const [previewKind, setPreviewKind] = useState<AgentContextPreviewDialogKind | null>(null)
  const [workspaceEntryId, setWorkspaceEntryId] = useState<string | undefined>(undefined)
  const appliedContextDialog = useRef<string | null>(null)
  useEffect(() => {
    const requested = routingOptions?.requestedContextDialog
    if (!requested) {
      appliedContextDialog.current = null
      return
    }
    if (requested === 'runtime' && appliedContextDialog.current !== requested) {
      appliedContextDialog.current = requested
      setPreviewKind('runtime')
    }
  }, [routingOptions?.requestedContextDialog])
  const skillCatalogForPreview = useSkillCatalog({
    workspacePath: owner.workspacePath,
    enabled: previewKind === 'skills',
  })
  const [summaryEditor, setSummaryEditor] = useSectionDraft('summaryEditor', false)
  const [summaryTab, setSummaryTab] = useSectionDraft('summaryTab', '正文')
  const [summaryMarkdown, setSummaryMarkdown] = useSectionDraft('summaryMarkdown', '')
  const [contextDefaults, setContextDefaults] = useState(() => contextCache.peek('context')?.[0] ?? null)
  const [hostContextPolicy, setHostContextPolicy] = useState(() => contextCache.peek('context')?.[1] ?? null)
  const { error, setError, run } = useRuntimeAction()
  const policy = normalizeRuntimeContextPolicy({ ...hostContextPolicy, ...owner.profile?.runtimeContextPolicy })
  useEffect(() => {
    let active = true
    void contextCache.read('context', () => Promise.all([window.workbench.getRuntimeContextDefaults(), window.workbench.getRuntimeContextPolicy()])).then(([defaults, currentPolicy]) => { if (active) { setContextDefaults(defaults); setHostContextPolicy(currentPolicy) } }).catch((failure) => { if (active) setError(failure instanceof Error ? failure.message : String(failure)) })
    return () => { active = false }
  }, [configurationRevision])
  const savePolicy = (patch: Partial<typeof policy>) => { void owner.updateProfile((profile) => ({ ...profile, runtimeContextPolicy: { ...policy, ...patch, updatedAt: new Date().toISOString() } })) }
  const compaction = policy.compaction
  const updateCompaction = (patch: Partial<NonNullable<typeof compaction>>) => savePolicy({ compaction: { enabled: true, ...compaction, ...patch } })
  const openSummary = () => { const profileId = owner.profile?.id; void run(async () => {
    const defaults = contextDefaults ?? await window.workbench.getRuntimeContextDefaults()
    if (activeProfileId.current !== profileId) return
    setContextDefaults(defaults); setSummaryTab('正文'); setSummaryMarkdown(compaction?.summaryPrompt ?? defaults.summaryPrompt); setSummaryEditor(true)
  }) }
  useEffect(() => { setPreviewKind(null) }, [owner.profile?.id])
  const context: PrototypeFormBlockInput[] = []
  if (owner.profile) {
    const preview = contextPreview.preview
    const currentSummary = compaction?.summaryModel
    const allKnownModels = modelCatalog.length ? modelCatalog : availableModels
    const activeModel = preview ? allKnownModels.find(model =>
      (model.id === preview.model.id || model.modelId === preview.model.id)
      && model.backendType === preview.model.backendType
      && (!preview.model.provider || model.providerId === preview.model.provider)) : undefined
    const capability = activeModel ? resolveRuntimeContextWindowCapability(activeModel) : null
    const capacity = capability?.status === 'known' ? capability.tokens : null
    const registeredModels: RegisteredCapacityModelOption[] = []
    const seenModels = new Set<string>()
    for (const model of availableModels) {
      if (!model.available) continue
      const cap = resolveRuntimeContextWindowCapability(model)
      if (cap.status !== 'known' || cap.tokens <= 0) continue
      const key = `${model.providerId ?? model.provider}::${model.modelId}`
      if (seenModels.has(key)) continue
      seenModels.add(key)
      const channelPrefix = model.channelName || model.provider
      registeredModels.push({
        id: key,
        label: channelPrefix ? `${channelPrefix} · ${model.name || model.modelId}` : (model.name || model.modelId),
        tokens: cap.tokens,
      })
    }
    const toolTokensByName = new Map((preview?.tools ?? []).map(tool => [tool.name, tool.estimatedTokens]))
    const pluginMap = new Map<string, AttributedPluginSummary>()
    for (const plugin of preview?.sources.plugins ?? []) {
      pluginMap.set(plugin.id, {
        id: plugin.id,
        name: plugin.name,
        uiOnly: false,
        estimatedTokens: plugin.estimatedTokens ?? 0,
      })
    }
    for (const ext of installedExtensions) {
      if (!ext.enabled) continue
      const contributedToolTokens = (ext.contributes.tools ?? []).reduce((sum, contribution) => {
        const toolName = agentToolContributionName(contribution)
        return sum + (toolTokensByName.get(toolName) ?? 0)
      }, 0)
      const existing = pluginMap.get(ext.id)
      if (existing) {
        pluginMap.set(ext.id, {
          ...existing,
          uiOnly: false,
          estimatedTokens: existing.estimatedTokens + contributedToolTokens,
        })
      } else {
        const hasAgentContributions = Boolean(
          ext.contributes.tools?.length
          || ext.contributes.skills?.length
          || ext.bundledCapabilities?.skills
          || ext.bundledCapabilities?.mcp,
        )
        pluginMap.set(ext.id, {
          id: ext.id,
          name: ext.name,
          uiOnly: !hasAgentContributions,
          estimatedTokens: contributedToolTokens,
        })
      }
    }
    const attributedPlugins = [...pluginMap.values()]
    context.push({
      content: createElement(AgentContextOverviewCard, {
        preview: preview ?? null,
        loading: contextPreview.loading,
        error: contextPreview.error,
        onRetry: contextPreview.error ? contextPreview.refresh : undefined,
        profileName: owner.profile.name,
        activeModelCapacity: capacity,
        registeredModels,
        attributedPlugins,
        sceneOptions,
        selectedSceneId: activeSceneOption.id,
        onSelectScene: setSelectedSceneId,
        onOpenPreview: kind => { setWorkspaceEntryId(undefined); setPreviewKind(kind) },
        onOpenWorkspaceEntry: entryId => { setWorkspaceEntryId(entryId); setPreviewKind('workspace') },
        onEditPersona: () => onSectionChange('persona'),
      }),
    })
    if (contextPreview.error) context.push({ isCaption: true, caption: contextPreview.error })
    const auxCompaction = preview?.auxiliary?.compaction
    const compactionModeLabel = auxCompaction?.mode === 'sliding_window'
      ? uiText('滑动窗口')
      : auxCompaction?.mode === 'plugin_managed'
        ? uiText('插件托管')
        : uiText('自动摘要')
    const compactionPromptSummary = auxCompaction
      ? `${uiText(auxCompaction.sourceLabel)} · ~${auxCompaction.estimatedTokens.toLocaleString()} tok`
      : compaction?.summaryPrompt
        ? uiText('自定义')
        : uiText('内置提示词')
    context.push({ title: uiText("自动压缩"), isCard: true, rows: [
      { label: uiText("压缩设置"), desc: `${uiText('模式')}：${compactionModeLabel} · ${uiText("压缩是一次额外调用；摘要任务可以选用不同模型。")}`, isSelect: true, value: currentSummary?.model ?? uiText('跟随会话模型'), click: event => setSummaryAnchor(event.currentTarget) },
      ...(auxCompaction?.mode === 'host_summary' && auxCompaction.enabled ? summaryOverride : []),
      {
        label: uiText("摘要提示词"),
        isRO: true,
        roValue: compactionPromptSummary,
        acts: [
          ...(auxCompaction ? [{ label: uiText("查看原文"), click: () => setPreviewKind('compaction') }] : []),
          { label: uiText("编辑"), click: openSummary },
          { label: uiText("恢复默认"), c: 'var(--text-secondary)', click: () => updateCompaction({ summaryPrompt: undefined }) },
        ],
      },
    ] })
    const auxApproval = preview?.auxiliary?.approvalReviewer
    if (auxApproval) {
      const permModeLabel = auxApproval.permissionMode === 'approve_for_me'
        ? uiText('帮我批准')
        : auxApproval.permissionMode === 'full_access'
          ? uiText('完全访问')
          : uiText('请求批准')
      context.push({
        title: uiText('自动审批（批准代理）'),
        isCard: true,
        rows: [
          {
            label: uiText('默认权限与审查模型'),
            desc: uiText('「帮我批准」模式下由只读隔离审查代理根据宿主安全政策判断风险；此处仅作只读透明检视。'),
            isRO: true,
            roValue: `${permModeLabel} · ${uiText(auxApproval.reviewerModelLabel)}`,
            acts: routingOptions?.onOpenPermissionSettings
              ? [{ label: uiText('权限设置 ›'), click: routingOptions.onOpenPermissionSettings }]
              : [],
          },
          {
            label: uiText('审查政策与只读工具'),
            isRO: true,
            roValue: uiText('政策 ~{{promptTok}} tok · {{count}} 个只读工具 ~{{toolTok}} tok', {
              promptTok: auxApproval.estimatedPromptTokens.toLocaleString(),
              count: auxApproval.tools.length,
              toolTok: auxApproval.estimatedToolTokens.toLocaleString(),
            }),
            acts: [{ label: uiText('查看提示词与工具 ›'), click: () => setPreviewKind('approval') }],
          },
        ],
      })
    }
    context.push({ isNote: true, note: uiText("ⓘ 压缩后的上下文使用摘要；原始会话记录保留，关键代码与权限状态不会只留在摘要里。") })
  }
  if (error) context.push({ isCaption: true, caption: error })
  const saveSummary = () => { const body = summaryMarkdown; void owner.updateProfile((profile) => ({ ...profile, runtimeContextPolicy: { ...policy, compaction: { enabled: true, ...compaction, summaryPrompt: body.trim() && body !== contextDefaults?.summaryPrompt ? body : undefined } } })).then((saved) => { if (saved) setSummaryEditor(false) }) }
  const values: PrototypeFormValues = { edShow: summaryEditor, edClose: () => setSummaryEditor(false), edCrumb: uiText("上下文 / 压缩摘要提示词"), edTag: uiText("内置提示词 · 可编辑"), edShowMeta: summaryTab === '配置', edHasFoot: false,
    edHasTabs: summaryEditor, edTabs: ['正文', '配置'].map((name) => ({ name: uiText(name), on: summaryTab === name, click: () => setSummaryTab(name), bg: summaryTab === name ? 'var(--selected)' : 'transparent', fg: summaryTab === name ? 'var(--text-primary)' : 'var(--text-tertiary)', weight: summaryTab === name ? 500 : 400 })), edShowDoc: summaryEditor && summaryTab === '正文',
    edMetas: [{ label: uiText("角色"), isRO: true, text: 'user' }, { label: uiText("插入位置"), isRO: true, text: uiText("摘要请求的最后一条消息") }],
    edHeadActs: summaryEditor ? [{ label: uiText("取消"), click: () => setSummaryEditor(false), bg: 'transparent', fg: 'var(--text-secondary)', bd: '1px solid var(--border-strong)' }, { label: uiText("保存"), click: saveSummary, bg: 'var(--accent)', fg: 'var(--accent-contrast)', bd: 'none' }] : [],
    edActs: [],
  }
  const summaryPicker = summaryAnchor ? createElement(ConfiguredModelPicker, { anchor: summaryAnchor, selection: compaction?.summaryModel ? { provider: compaction.summaryModel.apiProvider ?? '', model: compaction.summaryModel.model } : undefined,
    compaction: { reasoning: compaction?.summaryReasoning, sessionModel: availableModels.find(model => model.id === selectedModel), busy: owner.saving, error: owner.error, onReasoning: summaryReasoning => updateCompaction({ summaryReasoning }) },
    onClose: () => setSummaryAnchor(null), onPick: model => { updateCompaction({ summaryModel: model ? { backendType: model.backendType, apiProvider: model.providerId, model: model.modelId } : undefined }) } }) : null
  const preview = contextPreview.preview
  const previewDialog = (() => {
    if (!previewKind || !preview) return null
    if (previewKind === 'runtime') {
      return createElement(RuntimeInstructionsDialog, {
        instructions: preview.instructions,
        onChanged: contextPreview.refresh,
        onClose: () => setPreviewKind(null),
      })
    }
    let entries: AgentContextPreviewEntry[] = []
    if (previewKind === 'compaction') {
      const aux = preview.auxiliary?.compaction
      if (aux) {
        entries = [{
          id: 'compaction-instruction',
          title: uiText(aux.sourceLabel),
          content: aux.instruction,
          markdownContent: aux.instruction,
          estimatedTokens: aux.estimatedTokens,
        }]
      }
    } else if (previewKind === 'approval') {
      const aux = preview.auxiliary?.approvalReviewer
      if (aux) {
        entries = [
          {
            id: 'approval-system-prompt',
            title: uiText('审查系统政策提示词'),
            content: aux.systemPrompt,
            markdownContent: aux.systemPrompt,
            estimatedTokens: aux.estimatedPromptTokens,
          },
          ...(aux.hostOverlayPrompt
            ? [{
                id: 'approval-host-overlay',
                title: uiText('宿主环境授权边界'),
                content: aux.hostOverlayPrompt,
                markdownContent: aux.hostOverlayPrompt,
              }]
            : []),
          ...aux.tools.map((tool) => ({
            id: `approval-tool:${tool.name}`,
            title: `${uiText('只读工具')} · ${tool.name}`,
            content: tool.content,
            estimatedTokens: tool.estimatedTokens,
          })),
        ]
      }
    } else if (previewKind === 'skills') {
      if (preview.skills.content) {
        const perSkill = preview.skills.entries ?? []
        entries = [
          {
            id: 'skills-original',
            title: perSkill.length ? uiText('完整目录原文') : uiText('技能目录'),
            content: preview.skills.content,
            estimatedTokens: preview.skills.estimatedTokens,
          },
          ...perSkill.map(item => {
            const matchedAsset = skillCatalogForPreview.effective.find(
              candidate => candidate.asset.id === item.id && candidate.scope === item.scope,
            ) ?? skillCatalogForPreview.effective.find(candidate => candidate.asset.id === item.id)
            const body = typeof matchedAsset?.asset.metadata?.body === 'string'
              ? matchedAsset.asset.metadata.body.trim()
              : ''
            const markdownContent = body
              ? [
                  `> **${item.name}**（\`${item.scope}\` · 初始目录索引 ~${item.estimatedTokens.toLocaleString()} tok，正文在调用 \`skills_read\` 时按需加载）`,
                  item.description ? `\n${item.description}` : '',
                  '\n---\n',
                  body,
                ].filter(Boolean).join('\n')
              : undefined
            return {
              id: `skill:${item.id}`,
              title: item.name,
              content: item.content,
              ...(markdownContent ? { markdownContent } : {}),
              estimatedTokens: item.estimatedTokens,
            }
          }),
        ]
      }
    } else if (previewKind === 'subagents') {
      entries = (preview.sources.subagents?.entries ?? []).map(sub => ({
        id: sub.id,
        title: sub.name,
        attributedBadge: `~${sub.estimatedTokens.toLocaleString()} tok`,
        statusBadge: {
          label: sub.modelLabel === '跟随父会话模型' ? uiText('跟随父会话模型') : sub.modelLabel,
          tone: 'ready' as const,
        },
        summary: sub.role,
        groups: [{
          title: 'dispatch_agent_task · profile_id',
          items: [{
            label: sub.id,
            meta: `~${sub.estimatedTokens.toLocaleString()} tok`,
            sub: sub.content,
          }],
        }],
      }))
    } else if (previewKind === 'mcp') {
      entries = preview.sources.mcp.map(server => {
        const statusLabel = uiText(
          server.status === 'unavailable'
            ? '工具声明尚不可用'
            : server.status === 'disabled'
              ? '未启用'
              : server.status === 'external'
                ? '由外部运行时管理'
                : '已就绪',
        )
        const serverTokens = server.estimatedTokens ?? 0
        const groups: AgentContextPreviewDetailGroup[] = []
        if (server.tools.length > 0) {
          groups.push({
            title: uiText('工具定义'),
            items: server.tools.map(tool => ({
              label: `${tool.name} · ${uiText(tool.exposure === 'direct' ? '直接声明' : '按需读取定义')}`,
              meta: tool.exposure === 'direct' && tool.estimatedTokens !== undefined
                ? `~${tool.estimatedTokens.toLocaleString()} tok`
                : '0 tok',
            })),
          })
        } else if (server.status === 'unavailable') {
          groups.push({ note: uiText('当前服务尚未连接或未缓存工具声明；首次会话挂载或连接后自动计入预览。') })
        }
        return {
          id: server.id,
          title: server.name,
          attributedBadge: server.status === 'unavailable'
            ? uiText('待读取声明')
            : serverTokens > 0
              ? `~${serverTokens.toLocaleString()} tok`
              : '0 tok',
          statusBadge: {
            label: statusLabel,
            tone: server.status === 'ready' ? 'ready' : server.status === 'unavailable' ? 'warning' : 'muted',
          },
          groups,
        }
      })
    } else if (previewKind === 'plugins') {
      const toolMap = new Map(preview.tools.map(tool => [tool.name, tool]))
      const pluginRecords = new Map(preview.sources.plugins.map(plugin => [plugin.id, plugin]))
      const orderedIds = [
        ...preview.sources.plugins.map(plugin => plugin.id),
        ...installedExtensions.filter(ext => ext.enabled && !pluginRecords.has(ext.id)).map(ext => ext.id),
      ]
      entries = orderedIds.map(id => {
        const plugin = pluginRecords.get(id)
        const ext = installedExtensions.find(item => item.id === id)
        const contributedTools = (ext?.enabled ? ext.contributes.tools ?? [] : []).flatMap(contribution => {
          const toolName = agentToolContributionName(contribution)
          const matched = toolMap.get(toolName)
          return matched ? [{ name: matched.name, estimatedTokens: matched.estimatedTokens }] : []
        })
        const skillRows = plugin?.skillItems?.length
          ? plugin.skillItems.map(item => ({ label: item.name, meta: `~${item.estimatedTokens.toLocaleString()} tok` }))
          : (plugin?.skills ?? []).map(name => ({ label: name }))
        const mcpRows = plugin?.mcpItems?.length
          ? plugin.mcpItems.map(item => ({
              label: item.name,
              meta: item.status === 'unavailable'
                ? uiText('待读取声明')
                : item.estimatedTokens > 0
                  ? `~${item.estimatedTokens.toLocaleString()} tok`
                  : `${uiText('{{direct}} 直接 · {{deferred}} 按需', { direct: item.directCount, deferred: item.deferredCount })}`,
            }))
          : (plugin?.mcpServerIds ?? []).map(mcpId => ({
              label: preview.sources.mcp.find(server => server.id === mcpId)?.name ?? mcpId,
            }))
        const groups: AgentContextPreviewDetailGroup[] = []
        if (contributedTools.length) {
          groups.push({
            title: uiText('内置工具'),
            items: contributedTools.map(item => ({ label: item.name, meta: `~${item.estimatedTokens.toLocaleString()} tok` })),
          })
        }
        if (skillRows.length) groups.push({ title: uiText('技能目录'), items: skillRows })
        if (mcpRows.length) groups.push({ title: 'MCP', items: mcpRows })
        const totalTokens = (plugin?.estimatedTokens ?? 0) + contributedTools.reduce((sum, item) => sum + item.estimatedTokens, 0)
        const uiOnly = groups.length === 0
        if (uiOnly) groups.push({ note: uiText('仅提供工作面界面，不占用模型初始上下文。') })
        return {
          id,
          title: plugin?.name ?? ext?.name ?? id,
          attributedBadge: uiOnly
            ? uiText('仅界面 · 0 tok')
            : totalTokens > 0
              ? `~${totalTokens.toLocaleString()} tok`
              : undefined,
          groups,
        }
      })
    } else if (previewKind === 'workspace') {
      const stripContextEnvelope = (raw: string): string => {
        const stripped = raw
          .replace(/^<[a-z0-9_-]+(?:\s+[^>\r\n]*)?>\r?\n?/iu, '')
          .replace(/\r?\n?<\/[a-z0-9_-]+>\s*$/iu, '')
          .trim()
        return stripped || raw
      }
      entries = (preview.workspace?.entries ?? []).map(entry => ({
        id: entry.id,
        title: uiText(entry.title),
        estimatedTokens: entry.estimatedTokens,
        ...(entry.content
          ? {
              content: entry.content,
              markdownContent: stripContextEnvelope(entry.content),
            }
          : {
              statusBadge: { label: uiText(entry.tag), tone: 'muted' as const },
              groups: [{ note: uiText('暂无内容') }],
            }),
      }))
    } else {
      entries = preview.tools.map(tool => ({ id: tool.name, title: tool.name, content: tool.content, estimatedTokens: tool.estimatedTokens }))
    }

    const headerAction = previewKind === 'tools' || previewKind === 'mcp' || previewKind === 'plugins'
      ? { label: uiText('管理工具'), onClick: () => { setPreviewKind(null); onSectionChange('tools') } }
      : previewKind === 'skills'
        ? { label: uiText('管理技能'), onClick: () => { setPreviewKind(null); onSectionChange('method') } }
        : previewKind === 'subagents'
          ? { label: uiText('管理子智能体'), onClick: () => { setPreviewKind(null); onSectionChange('sub') } }
          : previewKind === 'approval' && routingOptions?.onOpenPermissionSettings
            ? { label: uiText('权限设置'), onClick: () => { setPreviewKind(null); routingOptions.onOpenPermissionSettings?.() } }
            : previewKind === 'compaction'
              ? { label: uiText('编辑摘要提示词'), onClick: () => { setPreviewKind(null); openSummary() } }
              : previewKind === 'workspace' && onOpenWorkspaceSettings
                ? { label: uiText('工作区设置'), onClick: () => { setPreviewKind(null); onOpenWorkspaceSettings() } }
                : undefined

    return createElement(AgentContextPreviewDialog, {
      kind: previewKind,
      entries,
      initialSelectedId: previewKind === 'workspace' ? workspaceEntryId : undefined,
      omissions: (previewKind === 'mcp' || previewKind === 'plugins' || previewKind === 'subagents'
        ? ['MCP 与插件是内容来源：目录和直接声明已计入上方，按需读取的正文与完整工具定义不计入初始上下文。仅提供界面的插件不占用模型上下文。', ...preview.omissions]
        : preview.omissions).map(reason => uiText(reason)),
      onClose: () => setPreviewKind(null),
      headerAction,
    })
  })()
  const markdownDocument = summaryEditor ? { markdown: summaryMarkdown, readOnly: false, documentKey: `summary:${owner.profile?.id ?? ''}`, onMarkdownChange: setSummaryMarkdown } : undefined
  return { blocks: context, values, summaryPicker, previewDialog, markdownDocument }
}

export function usePrototypeAgentHooks(onOpenRegexSettings: () => void) {
  const configurationRevision = useAgentConfigurationRevision()
  const uiText = usePrototypeText()
  const { extensions: installedExtensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const [hooks, setHooks] = useState(() => hooksCache.peek('hooks') ?? null)
  const acceptHooks = (snapshot: AgentHooksSnapshot) => {
    hooksCache.write('hooks', snapshot)
    setHooks(snapshot)
  }
  const { error, setError, busy, run } = useRuntimeAction()
  useEffect(() => {
    let active = true
    void hooksCache.read('hooks', () => window.workbench.readAgentHooks()).then((snapshot) => { if (active) setHooks(hooksCache.peek('hooks') ?? snapshot) }).catch((failure) => { if (active) setError(failure instanceof Error ? failure.message : String(failure)) })
    const unsubscribe = window.workbench.onAgentHooksChanged(snapshot => { if (active) acceptHooks(snapshot) })
    return () => { active = false; unsubscribe() }
  }, [configurationRevision])
  const openConfig = () => { void run(() => window.workbench.openAppConfiguration()) }
  const hookEvents: Array<readonly [string, string]> = [
    ['SessionStart', uiText('会话开始')], ['UserPromptSubmit', uiText('消息提交前')],
    ['PreToolUse', uiText('工具调用前')], ['PostToolUse', uiText('工具调用后')], ['PermissionRequest', uiText('权限请求')],
    ['PreModelRequest', uiText('模型请求前')], ['PostModelRequest', uiText('模型请求后')],
    ['PreCompact', uiText('压缩前')], ['PostCompact', uiText('压缩后')],
    ['SubagentStart', uiText('子智能体开始')], ['SubagentStop', uiText('子智能体停止前')],
    ['Stop', uiText('停止前检查')], ['TurnEnd', uiText('回合结束')], ['Interrupt', uiText('中断')],
    ['SessionEnd', uiText('会话结束')], ['BeforeCommit', uiText('提交前')],
  ]
  for (const hook of hooks?.hooks ?? []) {
    const event = canonicalAgentHookEvent(hook.event)
    if (!hookEvents.some(([id]) => id === event)) hookEvents.push([event, event])
  }
  const extensionHooks = !safeMode ? installedExtensions.filter(extension => extension.enabled)
    .flatMap(extension => (extension.contributes.hooks ?? []).map(hook => ({ extension, hook }))) : []
  const hookBlocks: PrototypeFormBlockInput[] = [{ title: uiText(hooks?.hooks.length === 0 && !extensionHooks.length ? '尚未配置钩子' : '钩子'), titleAct: uiText("⟳ 重新扫描"), titleActClick: () => { void run(async () => acceptHooks(await window.workbench.readAgentHooks())) }, cfgOut: true, cfgClick: openConfig }, ...hookEvents.flatMap(([id, label]): PrototypeFormBlockInput[] => {
    const entries = hooks?.hooks.filter((hook) => canonicalAgentHookEvent(hook.event) === id) ?? []
    const pluginHooks = extensionHooks.filter(entry => entry.hook.event === id)
    if (!entries.length && !pluginHooks.length) return []
    return [{ content: createElement(AgentHookList, { label, hooks: entries, pluginHooks, configPath: hooks?.configPath ?? '', busy, onToggle: hook => { void run(async () => acceptHooks(await window.workbench.setAgentHookEnabled({ id: hook.id, enabled: !hook.enabled }))) } }) }]
  }), {
    title: uiText('内容正则与脱敏触发'),
    isCard: true,
    rows: [{
      label: uiText('正则规则与钩子联动'),
      desc: uiText('免外部脚本进程的声明式正则替换、双向脱敏保管箱、安全阻断与关键词上下文注入。'),
      isRO: true,
      roValue: uiText('设置 · 正则规则'),
      roLink: uiText('管理规则 ›'),
      roClick: onOpenRegexSettings,
    }],
  }]
  if (error) hookBlocks.push({ isCaption: true, caption: error })
  return { blocks: hookBlocks }
}

export type RoutingShortcut = string | { channelId: string; modelId: string; kind?: 'model3d' | undefined }

export function usePrototypeAgentRouting(
  owner: PrototypeAgentResources,
  onSectionChange: (section: PrototypeAgentSection) => void,
  shortcut: RoutingShortcut | null,
  onOpenVoiceSettings: () => void,
) {
  const configurationRevision = useAgentConfigurationRevision()
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const session = useWorkbenchStore((state) => selectSessionById(state, state.currentSessionId) ?? null)
  const requestedRouteTab = typeof shortcut === 'object' && shortcut ? shortcut.kind ?? 'video' : shortcut
  const [generationTarget, setGenerationTarget] = useState(shortcut && typeof shortcut === 'object' ? shortcut : undefined)
  const [route, setRoute] = useSectionDraft('route', () =>
    requestedRouteTab === 'model3d' ? '3D' : requestedRouteTab === 'video' ? '视频' :
    requestedRouteTab === 'image' ? '生图' : requestedRouteTab === 'plugins' ? '插件' :
    requestedRouteTab === 'auxiliary' ? '辅助模型' : requestedRouteTab === 'voice' || requestedRouteTab === '语音'
      ? '语音'
      : '联网搜索',
  )
  const auxiliaryText = useAuxiliaryText()
  useEffect(() => {
    if (requestedRouteTab === 'model3d' || requestedRouteTab === '3d') {
      setRoute('3D')
    } else if (requestedRouteTab === 'video' || requestedRouteTab === '视频') {
      setRoute('视频')
    } else if (requestedRouteTab === 'image' || requestedRouteTab === '生图') {
      setRoute('生图')
    } else if (requestedRouteTab === 'plugins') {
      setRoute('插件')
    } else if (requestedRouteTab === 'auxiliary') {
      setRoute('辅助模型')
    } else if (requestedRouteTab === 'voice' || requestedRouteTab === '语音') {
      setRoute('语音')
    } else if (requestedRouteTab === 'search') {
      setRoute('联网搜索')
    }
  }, [requestedRouteTab])
  const [modalitySettings, setModalitySettings] = useState(() => modalityCache.peek('modality') ?? null)
  const [catalogRevision, setCatalogRevision] = useState(0)
  useEffect(() => modalityCache.subscribeChanges(() => setCatalogRevision(v => v + 1)), [])
  const [discoveredModalityCatalog, setDiscoveredModalityCatalog] = useState<DiscoveredModalityCatalogDto | null>(null)
  const [discoveringModality, setDiscoveringModality] = useState(false)
  const [modalityPicker, setModalityPicker] = useState<{ slot: ModalitySlotId; anchor: HTMLElement } | null>(null)
  const [searchDialog, setSearchDialog] = useSectionDraft<'edit' | 'add' | null>('searchDialog', null)
  const [popup, setPopup] = useState<string | null>(null)
  const { error, setError, busy, run, execute } = useRuntimeAction()
  const ui = useWorkbenchUi()
  const webSearch = useSettingsWebSearchController()
  const applySearchSettings = webSearch.applySettings
  const receiveSearchSettings = webSearch.receiveSettings
  const searchProviders = webSearch.settings?.providers.filter((provider) => isStandardWebSearchProvider(provider.providerId)) ?? []
  const activeSearchId = webSearch.settings?.activeProviderId
  const selectedSearch = searchProviders.find((provider) => provider.providerId === webSearch.providerId)
  const searchDedicatedKey = (provider: typeof selectedSearch) => provider
    ? (provider.hasDedicatedApiKey ?? (provider.reusesChannelApiKey ? false : provider.hasApiKey))
    : false
  const searchChannelReuseTip = (provider: typeof selectedSearch) => provider?.reusesChannelApiKey
    ? uiText('默认复用「模型与渠道 › DeepSeek」密钥，无需重复填写；也可点入单独配置搜索专用密钥。')
    : undefined
  const searchStatus = (provider: typeof selectedSearch) => provider?.configurationIssue ? t('settings.webSearchConfigurationUnavailable')
    : provider?.hasApiKey === null ? t('apiConfig.credentialStatusUnavailable') : uiText(provider?.runtimeAvailable === false ? '尚未接入' : (provider?.status !== 'enabled' && !provider?.reusesChannelApiKey) ? '已停用' : !provider?.hasApiKey ? '待配置密钥'
    : provider.providerId !== webSearch.providerId ? '' : webSearch.providerDirty ? '配置未保存' : webSearch.testing ? '测试中'
      : webSearch.testError || webSearch.testResult && webSearch.testResult.category !== 'ok' ? '测试失败' : webSearch.testResult?.category === 'ok' ? '测试成功' : '')
  const openSearch = (providerId: WebSearchProviderId) => { webSearch.selectProvider(providerId); setSearchDialog('edit') }
  useEffect(() => {
    let active = true
    if (typeof window.workbench.getWebSearchSettings === 'function') {
      void window.workbench.getWebSearchSettings().then((settings) => { if (active) receiveSearchSettings(settings) }).catch((failure) => { if (active) setError(failure instanceof Error ? failure.message : String(failure)) })
    }
    return () => { active = false }
  }, [receiveSearchSettings, configurationRevision])
  useEffect(() => {
    let active = true
    if (typeof window.workbench.getModalitySettings === 'function') {
      void modalityCache.read('modality', () => window.workbench.getModalitySettings()).then((settings) => {
        publishLiveVoiceTranscriptMode(settings?.voice?.live?.transcriptMode)
        publishVoicePersonalPreferences(settings?.voice)
        if (active) setModalitySettings(settings)
      }).catch((failure) => { if (active) setError(failure instanceof Error ? failure.message : String(failure)) })
    }
    if (typeof window.workbench.discoverModalityCatalog === 'function') {
      setDiscoveringModality(true)
      void window.workbench.discoverModalityCatalog()
        .then((catalog) => { if (active) setDiscoveredModalityCatalog(catalog) })
        .catch(() => { /* per-channel discovery is advisory; curated baseline still renders */ })
        .finally(() => { if (active) setDiscoveringModality(false) })
    }
    return () => { active = false }
  }, [configurationRevision, catalogRevision])
  const refreshModalityCatalog = typeof window.workbench.discoverModalityCatalog === 'function'
    ? () => {
        if (discoveringModality) return
        setDiscoveringModality(true)
        void window.workbench.discoverModalityCatalog({ force: true })
          .then(async catalog => {
            setDiscoveredModalityCatalog(catalog)
            if ((route === '视频' || route === '3D') && window.workbench.getModalitySettings) {
              setModalitySettings(await modalityCache.read('modality', () => window.workbench.getModalitySettings(), true))
            }
          })
          .catch((failure) => setError(failure instanceof Error ? failure.message : String(failure)))
          .finally(() => setDiscoveringModality(false))
      }
    : undefined
  const updateModalitySettings = (patch: ModalitySettingsUpdatePayload) => {
    return execute(async () => {
      const updated = await window.workbench.setModalitySettings(patch)
      if (patch.videoGeneration || patch.model3dGeneration) setGenerationTarget(undefined)
      modalityCache.write('modality', updated)
      publishLiveVoiceTranscriptMode(updated?.voice?.live?.transcriptMode)
      publishVoicePersonalPreferences(updated?.voice)
      setModalitySettings(updated)
    })
  }
  useEffect(() => { setModalityPicker(null) }, [owner.profile?.id])
  const routing: PrototypeFormBlockInput[] = [{ isSeg: true, segs: segList(['联网搜索', '语音', '生图', '交互界面', '视频', '3D', '插件', '辅助模型'], route, (next) => { setPopup(null); setModalityPicker(null); setRoute(next) }, auxiliaryText) }]
  if (route === '辅助模型' || route === '插件') {
    const channelLabels = new Map(discoveredModalityCatalog?.channels.map(channel =>
      [channel.channelId, { label: channel.displayName, models: new Map(channel.models.map(model => [model.id, model.label])) }]))
    for (const { channelId, provider } of discoveredModalityCatalog?.modalityProviders ?? []) {
      channelLabels.set(channelId, { label: provider.label, models: new Map(provider.models?.map(model => [model.id, model.label])) })
    }
    routing.push({ content: createElement(AuxiliaryRouting, {
      plugins: route === '插件',
      mediaLabel: ({ provider, modelId }) => {
        const channel = channelLabels.get(provider)
        return (channel?.label || provider) + ' · ' + (channel?.models.get(modelId) || modelId)
      },
      onOpenSource: tab => setRoute(({ image: '生图', video: '视频', model3d: '3D', voice: '语音', auxiliary: '辅助模型' } as const)[tab]),
    }) })
  } else if (route === '联网搜索') {
    const preferenceRows: PrototypeFormRowInput[] = webSearchPreferenceRows(owner, session, webSearch.settings, applySearchSettings, run, uiText)
      .map(row => ({
        label: row.label, desc: row.description, isSeg: true,
        segs: row.options.map(option => ({ ...option, weight: option.on ? 500 : 400, dis: busy || owner.saving || !webSearch.settings,
          color: option.on ? 'var(--text-primary)' : 'var(--text-tertiary)', bg: option.on ? 'var(--selected)' : 'transparent' })),
      }))
    if (webSearch.settings && webSearch.settings.activeProviderId !== 'disabled' && !isStandardWebSearchProvider(webSearch.settings.activeProviderId)) routing.push({ isNote: true, note: uiText('当前保存的搜索服务已退出普通列表且不可执行；配置和密钥已保留，请选择可用服务。') })
    const searchDisclosure = uiText(SEARCH_DISCLOSURE)
    routing.push({
      title: uiText('搜索执行方式'),
      titleMeta: createElement(
        'button',
        {
          type: 'button',
          'aria-label': uiText('关于搜索执行方式'),
          'aria-description': searchDisclosure,
          'data-hbs-tooltip': searchDisclosure,
          style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, color: 'var(--text-tertiary)', cursor: 'help' },
        },
        createElement(CircleAlert, { size: 13, 'aria-hidden': true }),
      ),
      isCard: true,
      rows: preferenceRows,
    })
    // 与「模型与渠道 › Chat API」同一种长相、同一种交互：点行就是唯一入口，行尾不再挂按钮。
    routing.push({ isExec: true, cols: '1fr', sections: [{ title: uiText("外部搜索服务"), hasAct: true, act: uiText('＋ 添加服务'), actClick: () => setSearchDialog('add'), isEmpty: searchProviders.length === 0, empty: uiText('没有可用的搜索服务'), rows: searchProviders.map((provider) => {
      const on = searchDialog === 'edit' && provider.providerId === webSearch.providerId
      const reuseTip = searchChannelReuseTip(provider)
      const labelNode = reuseTip
        ? createElement('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, provider.displayName, createElement(CircleAlert, { size: 13, 'aria-hidden': true, style: { color: 'var(--text-tertiary)', flex: 'none' } }))
        : provider.displayName
      return { on, click: () => openSearch(provider.providerId), noIco: true, hasIco: false, mark: provider.displayName.slice(0, 1), mbg: 'var(--surface-2)', mfg: 'var(--text-secondary)', name: labelNode, meta: searchStatus(provider), ...(reuseTip ? { tooltip: reuseTip } : {}), font: MONO, dim: provider.hasApiKey ? 1 : 0.62, bg: on ? 'var(--selected)' : 'transparent', tags: activeSearchId === provider.providerId ? [{ t: uiText('当前使用'), c: 'var(--success)' }] : [] }
    }) }] })
    routing.push({ title: uiText("联网搜索"), isCard: true, rows: [{ label: uiText("通道不提供原生搜索时，使用"), isSelect: true, value: webSearch.settings?.activeProviderId === 'disabled' ? uiText('不使用外部搜索') : webSearch.settings?.providers.find((provider) => provider.providerId === webSearch.settings?.activeProviderId)?.displayName ?? uiText('不使用外部搜索'), ddClose: () => setPopup(null), ddOpen: popup === 'search-provider', click: () => setPopup(popup === 'search-provider' ? null : 'search-provider'), ddOptions: webSearch.settings?.providers.filter(provider => provider.providerId === 'disabled' || isStandardWebSearchProvider(provider.providerId) && provider.runtimeAvailable !== false && provider.hasApiKey).map((provider) => ({ name: provider.providerId === 'disabled' ? uiText('不使用外部搜索') : provider.displayName + (provider.status === 'enabled' || provider.reusesChannelApiKey ? '' : uiText('（已停用，选择后启用）')), active: webSearch.settings?.activeProviderId === provider.providerId, click: () => { setPopup(null); void run(async () => { const settings = await window.workbench.setWebSearchSettings({ activeProviderId: provider.providerId, ...(provider.providerId === 'disabled' ? {} : { providers: [{ providerId: provider.providerId, status: 'enabled', maxResults: provider.maxResults }] }) }); applySearchSettings(settings) }) } })) }] })
  } else if (route === '语音' || route === '生图' || route === '视频' || route === '3D') {
    routing.push(...buildModalityRoutingBlocks({
      route,
      modalitySettings,
      discoveredCatalog: discoveredModalityCatalog,
      videoTarget: generationTarget?.kind ? undefined : generationTarget,
      model3dTarget: generationTarget?.kind === 'model3d' ? generationTarget : undefined,
      profile: owner.profile,
      sessionProfile: resolveSessionAgentProfile(session?.metadata, owner.profiles),
      session,
      busy: busy || owner.saving,
      onRefreshCatalog: refreshModalityCatalog,
      refreshing: discoveringModality,
      popup,
      setPopup,
      onOpenModalityPicker: (slot, anchor) => setModalityPicker({ slot, anchor }),
      uiText: route === '3D' ? auxiliaryText : uiText,
      onSectionChange,
      onOpenVoiceSettings: onOpenVoiceSettings,
      onUpdateSettings: updateModalitySettings,
      onUpdateProfile: owner.updateProfile,
      onPatchSession: (patch) => {
        if (!session) return Promise.resolve(false)
        return execute(async () => {
          const result = await window.workbench.patchSessionState({ sessionId: session.id, patch: { set: patch } })
          useWorkbenchStore.setState((state) => ({ sessions: state.sessions.map((item) => item.id === result.sessionId ? { ...item, metadata: result.metadata, updatedAt: result.updatedAt } : item) }))
        })
      },
    }))
  } else if (route === '交互界面') {
    const genUiRow = (label: string, value: unknown, change: (policy: GenerativeUiPolicy) => void): PrototypeFormRowInput => {
      const selected = normalizeGenerativeUiPolicy(value) ?? 'auto'
      return {
        label: uiText(label),
        desc: value !== undefined && !normalizeGenerativeUiPolicy(value)
          ? uiText('当前版本无法识别已保存的选择；暂按主动策略处理，原值保留。')
          : '',
        isSeg: true,
        segs: segList(GENERATIVE_UI_POLICIES, selected, (next) => change(next as GenerativeUiPolicy), (next) => uiText(GEN_UI_POLICY_LABELS[next as GenerativeUiPolicy])).map((segment) => ({ ...segment, dis: busy })),
      }
    }
    const genUiRows: PrototypeFormRowInput[] = []
    if (owner.profile) {
      genUiRows.push(genUiRow('Agent 默认', owner.profile.generativeUiPolicy, (generativeUiPolicy) => {
        void owner.updateProfile((profile) => ({ ...profile, generativeUiPolicy }))
      }))
    }
    if (session) {
      genUiRows.push(genUiRow('当前会话', session.metadata?.generativeUiPolicy ?? owner.profile?.generativeUiPolicy, (generativeUiPolicy) => {
        void run(async () => {
          const result = await window.workbench.patchSessionState({ sessionId: session.id, patch: { set: { generativeUiPolicy } } })
          useWorkbenchStore.setState((state) => ({ sessions: state.sessions.map((item) => item.id === result.sessionId ? { ...item, metadata: result.metadata, updatedAt: result.updatedAt } : item) }))
        })
      }))
    }
    routing.push({ title: uiText('交互视图（画板 / 可视化 / 看板）'), isCard: true, rows: genUiRows })
  }
  if (error) routing.push({ isCaption: true, caption: error })
  const searchDialogValues: SearchServiceDialogValues = {
    open: searchDialog !== null, close: () => setSearchDialog(null), stage: searchDialog ?? 'edit',
    services: searchProviders.map((provider) => {
      const reuseTip = searchChannelReuseTip(provider)
      return { name: provider.displayName, on: searchDialog === 'edit' && provider.providerId === webSearch.providerId, configured: provider.providerId === webSearch.providerId && webSearch.testResult?.category === 'ok' && !webSearch.providerDirty, statusText: searchStatus(provider), ...(reuseTip ? { tooltip: reuseTip } : {}), click: () => openSearch(provider.providerId) }
    }),
    addService: () => setSearchDialog('add'),
    candidates: searchProviders.filter((provider) => provider.hasApiKey === false).map((provider) => ({ name: provider.displayName, mark: provider.displayName.slice(0, 1), desc: provider.runtimeAvailable === false ? uiText('当前版本尚未接入，配置可保留') : uiText(SEARCH_SERVICE_NOTES[provider.providerId] ?? ''), click: () => openSearch(provider.providerId) })),
    name: selectedSearch?.displayName ?? '', endpoint: selectedSearch?.endpoint ?? '—',
    canRemove: Boolean(searchDedicatedKey(selectedSearch)),
    remove: () => { const name = selectedSearch?.displayName ?? ''; void ui.confirm({ title: uiText('移除搜索服务'), body: uiText('移除后「通道不提供原生搜索时，使用」里将不能再选到 {{name}}；密钥一并删除。', { name }), label: uiText('移除') }).then((ok) => ok && webSearch.removeProvider()).then((done) => { if (done) setSearchDialog(null) }) },
    savedKey: selectedSearch?.hasApiKey === null ? 'unavailable' : searchDedicatedKey(selectedSearch) ? (webSearch.clearApiKey ? 'clearing' : 'kept') : selectedSearch?.reusesChannelApiKey ? 'channel' : 'none',
    clearSavedKey: () => webSearch.setClearApiKey(true), keepSavedKey: () => webSearch.setClearApiKey(false),
    keyField: createElement(WebSearchApiKeyField, { key: `${webSearch.providerId}:${webSearch.settingsRevision}`, providerId: webSearch.providerId, configured: webSearch.clearApiKey || !selectedSearch ? false : searchDedicatedKey(selectedSearch), value: webSearch.apiKeyDraft, disabled: webSearch.saving, onChange: webSearch.changeApiKey }),
    count: webSearch.maxResults, countChange: (event) => webSearch.changeMaxResults(Number(event.currentTarget.value)),
    configured: webSearch.testResult?.category === 'ok' && !webSearch.providerDirty, statusText: searchStatus(selectedSearch), busy: webSearch.saving || webSearch.testing,
    canTest: Boolean(selectedSearch) && selectedSearch?.runtimeAvailable !== false && (selectedSearch?.status === 'enabled' || Boolean(selectedSearch?.reusesChannelApiKey)) && selectedSearch?.hasApiKey !== false && !webSearch.providerDirty && !webSearch.testing && !webSearch.saving,
    testHint: selectedSearch?.runtimeAvailable === false ? uiText('当前版本尚未接入此搜索服务；已保存的配置继续保留。') : webSearch.testError ?? webSearch.testResult?.safeSummary ?? (webSearch.providerDirty ? uiText('先保存再测试') : ''),
    test: () => { void webSearch.testConnection() },
    save: () => { void webSearch.saveProvider().then((ok) => { if (ok) setSearchDialog(null) }) },
  }
  const applyModalitySlotSelection = (
    slot: ModalitySlotId,
    choice:
      | { readonly kind: 'auto' }
      | { readonly kind: 'off' }
      | { readonly kind: 'model'; readonly providerFamily: ModalityPickerChannelOption['providerFamily']; readonly channelId: string; readonly modelId: string },
  ) => {
    if (slot === 'stt') {
      updateModalitySettings({
        voice: {
          speechToText: choice.kind === 'auto'
            ? { execution: 'auto', channelId: null }
            : choice.kind === 'off'
              ? { execution: 'off', channelId: null }
              : isCustomModalityChannelId(choice.channelId)
                ? { execution: choice.channelId, channelId: choice.channelId, openaiModel: choice.modelId }
                : {
                    execution: choice.providerFamily === 'google' || choice.providerFamily === 'deepseek' ? choice.providerFamily : 'openai',
                    channelId: choice.channelId,
                    ...(choice.providerFamily === 'google'
                      ? { googleModel: choice.modelId }
                      : choice.providerFamily === 'openai'
                        ? { openaiModel: choice.modelId }
                        : {}),
                  },
        },
      })
      return
    }
    if (slot === 'tts') {
      updateModalitySettings({
        voice: {
          textToSpeech: choice.kind === 'auto'
            ? { execution: 'auto', channelId: null }
            : choice.kind === 'off'
              ? { execution: 'off', channelId: null }
              : isCustomModalityChannelId(choice.channelId)
                ? { execution: choice.channelId, channelId: choice.channelId, openaiModel: choice.modelId }
                : {
                    execution: choice.providerFamily === 'google' || choice.providerFamily === 'deepseek' ? choice.providerFamily : 'openai',
                    channelId: choice.channelId,
                    ...(choice.providerFamily === 'google'
                      ? { googleModel: choice.modelId }
                      : choice.providerFamily === 'openai'
                        ? { openaiModel: choice.modelId }
                        : {}),
                  },
        },
      })
      return
    }
    if (slot === 'live') {
      updateModalitySettings({
        voice: {
          live: choice.kind === 'auto'
            ? { execution: 'auto', channelId: null }
            : choice.kind === 'off'
              ? { execution: 'off', channelId: null }
              : {
                  execution: choice.providerFamily === 'openai' ? 'openai' : 'google',
                  channelId: choice.channelId,
                  ...(choice.providerFamily === 'openai'
                    ? { openaiModel: choice.modelId }
                    : { googleModel: choice.modelId }),
                },
        },
      })
    }
  }
  const modalityPickerElement = (() => {
    if (!modalityPicker) return null
    const pickerChannels = buildModalityPickerChannels(
      modalityPicker.slot,
      modalitySettings,
      discoveredModalityCatalog,
      uiText,
    )
    const pickerResolved = resolveModalitySlotSelection(modalityPicker.slot, modalitySettings, pickerChannels, session)
    const pickerTitle = modalityPicker.slot === 'stt'
      ? uiText('识别模型')
      : modalityPicker.slot === 'tts'
        ? uiText('朗读模型')
        : modalityPicker.slot === 'live'
          ? uiText('通话模型')
          : modalityPicker.slot === 'model3d' ? auxiliaryText('默认 3D 模型')
            : modalityPicker.slot === 'video' ? uiText('默认生视频模型') : uiText('默认生图模型')
    return createElement(ModalityModelPicker, {
      anchor: modalityPicker.anchor,
      title: pickerTitle,
      video: modalityPicker.slot === 'video',
      model3d: modalityPicker.slot === 'model3d',
      execution: pickerResolved.execution,
      selectedChannelId: pickerResolved.selectedChannelId,
      selectedModelId: pickerResolved.selectedModelId,
      channels: pickerChannels,
      busy,
      refreshing: discoveringModality,
      onSelectAuto: () => applyModalitySlotSelection(modalityPicker.slot, { kind: 'auto' }),
      onSelectOff: () => applyModalitySlotSelection(modalityPicker.slot, { kind: 'off' }),
      onSelectModel: (selection) => applyModalitySlotSelection(modalityPicker.slot, { kind: 'model', ...selection }),
      onRefreshCatalog: refreshModalityCatalog,
      onManageChannels: () => onSectionChange('exec'),
      onClose: () => setModalityPicker(null),
    })
  })()
  return { blocks: routing, searchDialog: searchDialogValues, modalityPicker: modalityPickerElement }
}
