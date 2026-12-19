// SPDX-License-Identifier: MPL-2.0
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { defaultUrlTransform } from 'react-markdown'
import { resolveSafeMarkdownImageSource } from '@/features/chat/attachments/markdownImageSource'
import {
  ArrowLeft,
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderOpen,
  GitBranch,
  History,
  Layers,
  MessageSquare,
  PanelRight,
  X,
} from 'lucide-react'
import type { AgentTask } from '@shared/agents/agentTasks'
import type { ChatMessage, SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { registerLocaleSourceOverrides } from '@shared/i18n/sourceText'
import { resolveRuntimeContextWindowCapability } from '@shared/runtime/context/runtimeContextBudget'
import type {
  DraftPromptContextPreview,
  EffectivePromptSegment,
  PromptSegmentCategory,
  RuntimeContextLedger,
  RuntimeLedgerCompactionCheckpoint,
} from '@shared/runtime/runtimeContextLedger'
import type { PromptModuleSourceScope } from '@shared/assets/promptModuleSource'
import type { RuntimeContextOriginalRequest } from '@shared/runtime/runtimeContextOriginal'
import { localizeTool } from '@shared/tools/toolUserPresentation'
import type {
  WorkspaceContextSummarySnapshot,
  WorkspaceFolderContextSummary,
} from '@shared/workspace/workspaceContextSummary'
import type { BackendType, ModelOption } from '@/app/workbenchStoreTypes'
import { agentTaskStatusKey } from '@/features/agent/agentTaskPresentation'
import { readFullPromptModuleSource } from '@/features/agent/readPromptModuleSource'
import { requestAgentTask, useAgentTasks } from '@/features/agent/useAgentTasks'
import { describeManualContextCompactionResult, runManualContextCompaction } from '@/features/chat/context/manualContextCompaction'
import { readFullRuntimeContextOriginal } from '@/features/chat/context/readRuntimeContextOriginal'
import { readSessionContextDrawerRuntimeLedger } from '@/features/chat/context/runtimeContextLedgerRead'
import { usePredictionLedger } from './PredictionLedger'
import type { ContextLineageModalProps } from './ContextLineageHost'
import { isUnfinalizedProvisionalDraftSession } from '@/features/chat/history/chatSessionLifecycle'
import {
  isStrictProjectSession,
  openStudioSurface,
  resolveActiveStudioSessionId,
  selectStudioProjectSession,
  useStudioProjectState,
} from '@/features/extensions/studioProjectSessionState'
import { loadRendererMessagePageCoalesced } from '@/features/sessions/sessionMessagePageRequests'
import {
  getSessionWorkspacePath,
  isUserFacingSession,
  normalizeWorkspacePath,
} from '@/features/sessions/sessionVisibility'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { resolveSelectedModelOption, useWorkbenchStore, type Workspace } from '@/store'
import { PrototypeMessageStream } from '../chat/PrototypeMessageStream'
import { PrototypeCodeBlock } from '../content/PrototypeCodeBlock'
import {
  useWorkspaceCollectionsOptional,
  type ResolvedWorkspaceCollection,
} from '../shell/WorkspaceCollections'
import {
  computeAuthoritativeLedgerBreakdown,
  formatLedgerTokens,
  type AuthoritativeLedgerBreakdown,
  type ReconciledLedgerSegment,
} from './contextLedgerAccounting'
import './ContextLineageModal.css'
import { openHandoffDialog } from '@/features/chat/context/handoffDialog'

registerLocaleSourceOverrides('en-US', {
  '项目工作区': 'Project workspace',
  '主对话': 'Main chat',
  '未绑定工作区': 'No workspace bound',
  '当前草稿': 'Current draft',
  '项目草稿': 'Project draft',
  '新对话草稿': 'Draft',
  '未发送': 'Unsent',
  '项目已有会话': 'Project sessions',
  '同工作区会话': 'Workspace sessions',
  '项目其他会话': 'Other project sessions',
  '同工作区其他会话': 'Other workspace sessions',
  '工作区会话': 'Workspace session',
  '当前处于「{{name}}」的新对话草稿（尚未发送消息）。以下为发送首条消息时将自动接入此工作区的上下文构成。':
    'Inspecting an unsent new-chat draft in "{{name}}". Below is the workspace context that will attach when you send the first message.',
  '当前处于新对话草稿（尚未绑定工作区或发送消息）。':
    'Inspecting an unsent new-chat draft with no workspace bound yet.',
  '当前为新对话草稿，尚未发送消息，暂无历史对话与压缩检查点。':
    'This is an unsent draft with no message history or compaction checkpoints yet.',
  '记忆文件已存在': 'Memory file ready',
  '尚未创建记忆文件': 'Memory file not created yet',
  '已停用': 'Disabled',
  '查看内容': 'View content',
  '记忆文件原文': 'Memory file content',
  '发送首条消息前按工作区配置预载': 'Preloaded from workspace configuration before first message',
  '在项目对话中定位': 'Locate in project chat',
  '当前工作区尚未绑定目录或固定资料。': 'No folders or pinned documents bound to this workspace.',
  '宿主规则': 'Host policy',
  '模型调优': 'Model tuning',
  '场景契约': 'Scene contract',
  '角色预设': 'Persona preset',
  '提示模块': 'Prompt module',
  '用户画像': 'User profile',
  '能力与技能': 'Capabilities & skills',
  '插件 Hook': 'Plugin hook',
  '插件上下文': 'Plugin context',
  '角色指令': 'Role instructions',
  '去配置': 'Configure',
  '查看压缩提示词': 'View compaction prompt',
  '生效压缩提示词': 'Active compaction prompt',
  '自动摘要': 'Auto summary',
  '滑动窗口': 'Sliding window',
  '插件托管': 'Plugin managed',
  '草稿实时预载 · {{count}} 项': 'Draft live preview · {{count}} items',
  '实测采样 · {{count}} 项': 'Sampled · {{count}} items',
  '当前配置 · {{count}} 项': 'Current config · {{count}} items',
  '正在预载当前模型与场景的提示词构成…': 'Preloading prompt layers for the selected model and scene...',
  '部分动态块（如本轮权限）将在发送时按工作区授权生成。': 'Dynamic turn blocks (such as turn permissions) are generated when sending.',
  '家族适配 · {{family}}': 'Family · {{family}}',
  '已命中 {{count}} 条规则': '{{count}} rule(s) matched',
})

const PROMPT_CATEGORY_LABELS: Partial<Record<PromptSegmentCategory, string>> = {
  'host-policy': '宿主规则',
  'model-tuning': '模型调优',
  'scene-contract': '场景契约',
  'persona-preset': '角色预设',
  'prompt-module': '提示模块',
  'user-profile': '用户画像',
  'capability-surface': '能力与技能',
  'plugin-hook': '插件 Hook',
  'plugin-context': '插件上下文',
  'extension-role': '角色指令',
}

const MODEL_FAMILY_DISPLAY_NAMES: Record<string, string> = {
  deepseek: 'DeepSeek',
  claude: 'Claude',
  gpt: 'GPT',
  gemini: 'Gemini',
}

const LazyMarkdownContent = lazy(() =>
  import('@/components/content/MarkdownContent').then((module) => ({
    default: module.MarkdownContent,
  })),
)

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_COLLECTIONS: readonly ResolvedWorkspaceCollection[] = []
const EMPTY_ROOTS: readonly Workspace[] = []
const DRAFT_NODE_ID = '__draft__'
const RANGE_PAGE_SIZE = 50

interface LineageNode {
  readonly id: string
  readonly kind: 'draft' | 'ancestor' | 'primary' | 'branch' | 'side' | 'subagent' | 'workspace_session'
  readonly depth: number
  readonly title: string
  readonly messageCount?: number
  readonly badge: string
  readonly statusLabel?: string
  readonly task?: AgentTask
  readonly session?: SessionInfo
}

type ModalSubview =
  | { kind: 'text'; title: string; text: string; language?: string; markdown?: boolean; loading?: boolean; error?: string }
  | {
      kind: 'range'
      title: string
      startSequence: number
      endSequence: number
      firstMessageId: string | null
      lastMessageId: string | null
      messages: readonly ChatMessage[]
      loading: boolean
      error: string | null
      hasOlderInRange: boolean
      hasNewerInRange: boolean
    }

function getSessionParentId(session: SessionInfo | undefined): string | null {
  if (!session) return null
  if (typeof session.parentSessionId === 'string' && session.parentSessionId.trim()) {
    return session.parentSessionId.trim()
  }
  const metaParent = session.metadata?.parentSessionId
  return typeof metaParent === 'string' && metaParent.trim() ? metaParent.trim() : null
}

function getSessionExplicitCollectionId(session: SessionInfo | undefined): string | null {
  if (!session) return null
  if (typeof session.workspaceCollectionId === 'string' && session.workspaceCollectionId.trim()) {
    return session.workspaceCollectionId.trim()
  }
  const metaCollectionId = session.metadata?.preferredWorkspaceCollectionId
  return typeof metaCollectionId === 'string' && metaCollectionId.trim() ? metaCollectionId.trim() : null
}

function sessionMatchesScopeWorkspace(
  session: SessionInfo,
  scopeCollection: ResolvedWorkspaceCollection | null,
  scopeRoots: readonly Workspace[],
): boolean {
  if (scopeCollection) {
    return isStrictProjectSession(session, scopeCollection)
  }
  if (scopeRoots.length === 0) return false
  if (getSessionExplicitCollectionId(session)) return false
  const sessionPath = normalizeWorkspacePath(getSessionWorkspacePath(session))
  if (!sessionPath) return false
  return scopeRoots.some((root) => normalizeWorkspacePath(root.path) === sessionPath)
}

function sideSessionBelongsToChatScope(
  sideSession: SessionInfo,
  effectivePrimaryId: string | null,
  scopeCollection: ResolvedWorkspaceCollection | null,
  scopeRoots: readonly Workspace[],
): boolean {
  if (effectivePrimaryId && getSessionParentId(sideSession) === effectivePrimaryId) {
    return true
  }
  const hasExplicitCollection = Boolean(getSessionExplicitCollectionId(sideSession))
  const hasWorkspacePath = Boolean(normalizeWorkspacePath(getSessionWorkspacePath(sideSession)))
  if (scopeCollection || scopeRoots.length > 0) {
    if (sessionMatchesScopeWorkspace(sideSession, scopeCollection, scopeRoots)) return true
    return !hasExplicitCollection && !hasWorkspacePath
  }
  return true
}

function computeDraftWorkspaceBreakdown(
  summary: WorkspaceContextSummarySnapshot | null,
  draftPromptPreview: DraftPromptContextPreview | null,
  model: ModelOption | undefined,
): AuthoritativeLedgerBreakdown {
  const validFolders = (summary?.folders ?? []).filter((folder) => !folder.error)
  const memoryTokens = validFolders.reduce((sum, folder) => {
    if (!folder.memory.enabled || folder.memory.status === 'unavailable') return sum
    return sum + (folder.memory.storedTokens || folder.memory.estimatedTokens)
  }, 0)
  const workspaceInstructionsTokens = validFolders.reduce(
    (sum, folder) => sum + (folder.instructions.present ? folder.instructions.estimatedTokens : 0),
    0,
  )
  const promptPreviewTokens = draftPromptPreview?.estimatedSystemPromptTokens ?? 0
  const systemPromptTokens = promptPreviewTokens + workspaceInstructionsTokens
  const documentTokens = validFolders.reduce(
    (sum, folder) => sum + folder.pinnedDocuments.estimatedTokens,
    0,
  )
  const displayTotalTokens = memoryTokens + systemPromptTokens + documentTokens
  const capability = model ? resolveRuntimeContextWindowCapability(model) : null
  const capacity = capability?.status === 'known' && capability.tokens > 0 ? capability.tokens : null
  const triggerRatio = capability?.status === 'known' && capability.tokens > 0 && capability.autoCompactTriggerTokens
    ? capability.autoCompactTriggerTokens / capability.tokens
    : undefined
  const totalBarPct = capacity && capacity > 0
    ? Math.min(100, Math.max(0, (displayTotalTokens / capacity) * 100))
    : 0

  const rawSegments: Array<{
    id: ReconciledLedgerSegment['id']
    labelKey: string
    value: number
    color: string
  }> = [
    ...(memoryTokens > 0
      ? [{ id: 'memory' as const, labelKey: '记忆', value: memoryTokens, color: 'var(--text-secondary)' }]
      : []),
    { id: 'system', labelKey: '系统提示', value: systemPromptTokens, color: 'var(--text-tertiary)' },
    { id: 'tools', labelKey: '工具定义', value: 0, color: 'var(--warning)' },
    { id: 'conversation', labelKey: '会话正文', value: 0, color: 'var(--accent)' },
    { id: 'results', labelKey: '工具结果', value: 0, color: 'var(--success)' },
    { id: 'summary', labelKey: '压缩摘要', value: 0, color: 'var(--accent-secondary, #7c3aed)' },
    ...(documentTokens > 0
      ? [{ id: 'documents' as const, labelKey: '工作区资料', value: documentTokens, color: '#0ea5e9' }]
      : []),
  ]

  const segments: ReconciledLedgerSegment[] = rawSegments.map((item) => ({
    ...item,
    widthPct: capacity && capacity > 0 && displayTotalTokens > 0
      ? (item.value / displayTotalTokens) * totalBarPct
      : 0,
  }))

  return {
    displayTotalTokens,
    capacity,
    usagePct: capacity && capacity > 0 ? Math.round((displayTotalTokens / capacity) * 100) : null,
    triggerRatio,
    memoryTokens,
    systemPromptTokens,
    toolsTokens: 0,
    conversationTokens: 0,
    toolResultTokens: 0,
    summaryTokens: 0,
    documentTokens,
    workspaceInstructionsTokens,
    segments,
    activeSummaryText: null,
    activeSummaryProjection: null,
    activeSummaryCheckpoint: null,
  }
}

function buildLineageFamilyNodes(input: Readonly<{
  sessions: readonly SessionInfo[]
  isStudioScope: boolean
  scopeCollection: ResolvedWorkspaceCollection | null
  scopeRoots: readonly Workspace[]
  primaryId: string | null
  sideId: string | null
  subagentTasks: readonly AgentTask[]
  primaryKindLabel: string
  uiText: ReturnType<typeof usePrototypeText>
  t: ReturnType<typeof useI18n>['t']
}>): {
  draftNodes: LineageNode[]
  lineageNodes: LineageNode[]
  sideNodes: LineageNode[]
  subagentNodes: LineageNode[]
  workspaceSessionNodes: LineageNode[]
} {
  const {
    sessions,
    isStudioScope,
    scopeCollection,
    scopeRoots,
    primaryId,
    sideId,
    subagentTasks,
    primaryKindLabel,
    uiText,
    t,
  } = input
  const byId = new Map(sessions.map((entry) => [entry.id, entry]))
  const draftNodes: LineageNode[] = []
  const lineageNodes: LineageNode[] = []
  const sideNodes: LineageNode[] = []
  const subagentNodes: LineageNode[] = []
  const workspaceSessionNodes: LineageNode[] = []
  const seenLineage = new Set<string>()
  const draftLabel = isStudioScope ? uiText('项目草稿') : uiText('新对话草稿')

  if (!primaryId) {
    draftNodes.push({
      id: DRAFT_NODE_ID,
      kind: 'draft',
      depth: 0,
      title: uiText('新对话'),
      badge: draftLabel,
      statusLabel: uiText('未发送'),
    })
  } else {
    // Walk ancestors upward (cycle-safe) to find the root of this fork chain.
    const chain: string[] = []
    let cursor: string | null = primaryId
    const visited = new Set<string>()
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      chain.unshift(cursor)
      const parent = getSessionParentId(byId.get(cursor))
      if (!parent || !byId.has(parent)) break
      cursor = parent
    }

    const chainSet = new Set(chain)
    const childrenByParent = new Map<string, SessionInfo[]>()
    for (const entry of sessions) {
      if (entry.sessionKind === 'agent_task' || entry.archivedAt) continue
      const parent = getSessionParentId(entry)
      if (!parent || entry.id === sideId) continue
      if (
        isStudioScope
        && scopeCollection
        && !chainSet.has(entry.id)
        && !isStrictProjectSession(entry, scopeCollection)
      ) {
        continue
      }
      const list = childrenByParent.get(parent) ?? []
      list.push(entry)
      childrenByParent.set(parent, list)
    }
    for (const list of childrenByParent.values()) {
      list.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    }

    const rootId = chain[0]!
    const visitTree = (id: string, branchDepth: number) => {
      if (seenLineage.has(id)) return
      seenLineage.add(id)
      const session = byId.get(id)
      const onChain = chainSet.has(id)
      const kind: LineageNode['kind'] = id === primaryId
        ? 'primary'
        : onChain
          ? 'ancestor'
          : 'branch'
      const isPrimaryProvisionalEmpty = kind === 'primary'
        && Boolean(session)
        && isUnfinalizedProvisionalDraftSession(session!, uiText('新对话'))
        && (session!.messageCount ?? 0) === 0
      lineageNodes.push({
        id,
        kind,
        depth: onChain ? 0 : Math.min(branchDepth, 3),
        title: session?.title || uiText('新对话'),
        messageCount: session?.messageCount,
        badge: kind === 'primary'
          ? (isPrimaryProvisionalEmpty ? draftLabel : primaryKindLabel)
          : kind === 'ancestor'
            ? uiText('上级来源')
            : uiText('分叉'),
        session,
      })
      const kids = childrenByParent.get(id) ?? []
      // Keep direct chain path ordered first so ancestor -> primary stays contiguous.
      const orderedKids = [...kids].sort((left, right) => {
        const leftOnChain = chainSet.has(left.id) ? 0 : 1
        const rightOnChain = chainSet.has(right.id) ? 0 : 1
        return leftOnChain - rightOnChain || (left.createdAt ?? 0) - (right.createdAt ?? 0)
      })
      for (const child of orderedKids) {
        if (child.id === sideId) continue
        const childOnChain = chainSet.has(child.id)
        const nextBranchDepth = childOnChain ? 0 : (onChain ? 1 : branchDepth + 1)
        visitTree(child.id, nextBranchDepth)
      }
    }
    visitTree(rootId, 0)
  }

  if (sideId && sideId !== primaryId && !seenLineage.has(sideId)) {
    const sideSession = byId.get(sideId)
    seenLineage.add(sideId)
    sideNodes.push({
      id: sideId,
      kind: 'side',
      depth: 0,
      title: sideSession?.title || uiText('新对话'),
      messageCount: sideSession?.messageCount,
      badge: uiText('侧边会话'),
      session: sideSession,
    })
  }

  for (const task of subagentTasks) {
    subagentNodes.push({
      id: task.childSessionId,
      kind: 'subagent',
      depth: 0,
      title: task.title || uiText('子智能体'),
      badge: uiText('子智能体'),
      statusLabel: t(agentTaskStatusKey(task)),
      task,
    })
  }

  if (scopeCollection || scopeRoots.length > 0) {
    const siblings = sessions
      .filter((entry) => (
        !seenLineage.has(entry.id)
        && isUserFacingSession(entry)
        && !entry.archivedAt
        && !isUnfinalizedProvisionalDraftSession(entry, uiText('新对话'))
        && sessionMatchesScopeWorkspace(entry, scopeCollection, scopeRoots)
      ))
      .sort((a, b) => {
        const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
        if (pinDiff !== 0) return pinDiff
        return (b.lastMessageAt ?? b.updatedAt ?? 0) - (a.lastMessageAt ?? a.updatedAt ?? 0)
      })
    for (const entry of siblings) {
      workspaceSessionNodes.push({
        id: entry.id,
        kind: 'workspace_session',
        depth: 0,
        title: entry.title || uiText('新对话'),
        messageCount: entry.messageCount,
        badge: isStudioScope ? uiText('项目会话') : uiText('工作区会话'),
        session: entry,
      })
    }
  }

  return { draftNodes, lineageNodes, sideNodes, subagentNodes, workspaceSessionNodes }
}

function formatCheckpointTime(iso: string): string {
  if (!iso) return ''
  const parsed = Date.parse(iso)
  if (!Number.isFinite(parsed)) return iso
  const date = new Date(parsed)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function ContextLineageModal({
  draftAssistantApp = null,
  onJumpToSession,
  onJumpToMessage,
  tab, setTab, opened, setOpened, busy, setBusy, activeLedger,
}: ContextLineageModalProps) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const collections = useWorkspaceCollectionsOptional()
  const openMemory = collections?.openMemory
  const collectionEntries = collections?.entries ?? EMPTY_COLLECTIONS
  const studioState = useStudioProjectState()

  const ledgerDialog = useWorkbenchStore((state) => state.ledgerDialog)
  const closeLedgerDialog = useWorkbenchStore((state) => state.closeLedgerDialog)
  const setLedgerDialogSession = useWorkbenchStore((state) => state.setLedgerDialogSession)
  const currentSessionId = useWorkbenchStore((state) => state.currentSessionId)
  const workbenchSideSessionId = useWorkbenchStore((state) => (
    state.workbenchPanel.open && state.workbenchPanel.tabs.includes('session')
      ? state.workbenchPanel.sessionId
      : null
  ))
  const sessions = useWorkbenchStore((state) => state.sessions)
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const currentWorkspace = useWorkbenchStore((state) => state.currentWorkspace)
  const preferredWorkspaceCollectionId = useWorkbenchStore((state) => state.preferredWorkspaceCollectionId)
  const selectedModel = useWorkbenchStore((state) => state.selectedModel)
  const backend = useWorkbenchStore((state) => state.selectedBackendType)
  const models = useWorkbenchStore((state) => state.availableModels)
  const thinkingTier = useWorkbenchStore((state) => state.thinkingTier)
  const chatPlanPanelOpen = useWorkbenchStore((state) => state.chatPlanPanelOpen)

  const open = ledgerDialog.open
  useNativeSurfaceOverlay(open)

  const isStudioScope = ledgerDialog.scope === 'studio'
  const requestedId = ledgerDialog.sessionId

  const studioCollection = useMemo<ResolvedWorkspaceCollection | null>(() => {
    if (!isStudioScope || !ledgerDialog.collectionId) return null
    return collectionEntries.find((entry) => entry.id === ledgerDialog.collectionId) ?? null
  }, [collectionEntries, isStudioScope, ledgerDialog.collectionId])

  const effectivePrimaryId = useMemo<string | null>(() => {
    if (isStudioScope) {
      if (studioCollection) {
        return resolveActiveStudioSessionId(sessions, studioCollection, studioState)
      }
      return ledgerDialog.primarySessionId ?? null
    }
    return ledgerDialog.primarySessionId ?? currentSessionId
  }, [currentSessionId, isStudioScope, ledgerDialog.primarySessionId, sessions, studioCollection, studioState])

  const primarySession = useMemo(
    () => (effectivePrimaryId ? sessions.find((entry) => entry.id === effectivePrimaryId) : undefined),
    [effectivePrimaryId, sessions],
  )

  const scopeCollection = useMemo<ResolvedWorkspaceCollection | null>(() => {
    if (isStudioScope) return studioCollection
    if (primarySession) {
      const explicitId = getSessionExplicitCollectionId(primarySession)
      if (explicitId) {
        const matched = collectionEntries.find((entry) => entry.id === explicitId)
        if (matched) return matched
      }
      const primaryPath = normalizeWorkspacePath(getSessionWorkspacePath(primarySession))
      if (primaryPath) {
        const matched = collectionEntries.find((entry) =>
          entry.roots.some((root) => normalizeWorkspacePath(root.path) === primaryPath),
        )
        if (matched) return matched
      }
      return null
    }
    if (preferredWorkspaceCollectionId) {
      const matched = collectionEntries.find((entry) => entry.id === preferredWorkspaceCollectionId)
      if (matched) return matched
    }
    if (currentWorkspace?.path) {
      const curPath = normalizeWorkspacePath(currentWorkspace.path)
      const matched = collectionEntries.find((entry) =>
        entry.roots.some((root) => normalizeWorkspacePath(root.path) === curPath),
      )
      if (matched) return matched
    }
    return null
  }, [collectionEntries, currentWorkspace?.path, isStudioScope, preferredWorkspaceCollectionId, primarySession, studioCollection])

  const scopeRoots = useMemo<readonly Workspace[]>(() => {
    if (scopeCollection) return scopeCollection.roots
    if (isStudioScope) return EMPTY_ROOTS
    if (primarySession) {
      const primaryPath = normalizeWorkspacePath(getSessionWorkspacePath(primarySession))
      if (primaryPath) {
        const matched = workspaces.find((ws) => normalizeWorkspacePath(ws.path) === primaryPath)
        if (matched) return [matched]
      }
      return EMPTY_ROOTS
    }
    return currentWorkspace ? [currentWorkspace] : EMPTY_ROOTS
  }, [currentWorkspace, isStudioScope, primarySession, scopeCollection, workspaces])

  const scopeDisplayName = scopeCollection?.name ?? scopeRoots[0]?.name ?? (isStudioScope ? uiText('项目工作区') : uiText('未绑定工作区'))
  const scopeTag = isStudioScope ? uiText('项目工作区') : uiText('主对话')
  const scopeActiveSessionId = isStudioScope ? effectivePrimaryId : currentSessionId

  const distinctSideId = useMemo<string | null>(() => {
    if (isStudioScope) return null
    const rawSideId = ledgerDialog.sideSessionId ?? workbenchSideSessionId
    if (!rawSideId || rawSideId === effectivePrimaryId) return null
    if (requestedId === rawSideId) return rawSideId
    const sideSession = sessions.find((entry) => entry.id === rawSideId)
    if (!sideSession) return ledgerDialog.sideSessionId === rawSideId ? rawSideId : null
    if (sideSession.archivedAt) return null
    return sideSessionBelongsToChatScope(sideSession, effectivePrimaryId, scopeCollection, scopeRoots)
      ? rawSideId
      : null
  }, [effectivePrimaryId, isStudioScope, ledgerDialog.sideSessionId, requestedId, scopeCollection, scopeRoots, sessions, workbenchSideSessionId])

  const extraTaskSessionId = useMemo<string | null>(() => {
    if (!requestedId || requestedId === DRAFT_NODE_ID || requestedId === effectivePrimaryId || requestedId === distinctSideId) {
      return null
    }
    const candidate = sessions.find((entry) => entry.id === requestedId)
    if (!candidate || candidate.sessionKind === 'agent_task') return null
    if (isStudioScope && scopeCollection && !isStrictProjectSession(candidate, scopeCollection)) return null
    return requestedId
  }, [distinctSideId, effectivePrimaryId, isStudioScope, requestedId, scopeCollection, sessions])

  const primaryTasksView = useAgentTasks(effectivePrimaryId, open && Boolean(effectivePrimaryId))
  const sideTasksView = useAgentTasks(distinctSideId, open && Boolean(distinctSideId))
  const extraTasksView = useAgentTasks(extraTaskSessionId, open && Boolean(extraTaskSessionId))

  const subagentTasks = useMemo(() => {
    const seen = new Set<string>()
    const list: AgentTask[] = []
    for (const task of [...primaryTasksView.tasks, ...sideTasksView.tasks, ...extraTasksView.tasks]) {
      if (!task.childSessionId || seen.has(task.childSessionId)) continue
      seen.add(task.childSessionId)
      list.push(task)
    }
    return list
  }, [extraTasksView.tasks, primaryTasksView.tasks, sideTasksView.tasks])

  const family = useMemo(() => buildLineageFamilyNodes({
    sessions,
    isStudioScope,
    scopeCollection,
    scopeRoots,
    primaryId: effectivePrimaryId,
    sideId: distinctSideId,
    subagentTasks,
    primaryKindLabel: ledgerDialog.primaryKindLabel ?? (isStudioScope ? uiText('项目会话') : uiText('主会话')),
    uiText,
    t,
  }), [distinctSideId, effectivePrimaryId, isStudioScope, ledgerDialog.primaryKindLabel, scopeCollection, scopeRoots, sessions, subagentTasks, t, uiText])

  const allNodes = useMemo(
    () => [
      ...family.draftNodes,
      ...family.lineageNodes,
      ...family.sideNodes,
      ...family.subagentNodes,
      ...family.workspaceSessionNodes,
    ],
    [family.draftNodes, family.lineageNodes, family.sideNodes, family.subagentNodes, family.workspaceSessionNodes],
  )

  const activeNode = useMemo<LineageNode | null>(() => {
    if (requestedId === DRAFT_NODE_ID) {
      return family.draftNodes[0] ?? allNodes[0] ?? null
    }
    if (requestedId) {
      const exact = allNodes.find((item) => item.id === requestedId)
      if (exact) return exact
      const sessionFallback = sessions.find((entry) => entry.id === requestedId)
      if (sessionFallback) {
        if (!isStudioScope || !scopeCollection || isStrictProjectSession(sessionFallback, scopeCollection)) {
          return {
            id: requestedId,
            kind: 'branch',
            depth: 0,
            title: sessionFallback.title || uiText('新对话'),
            messageCount: sessionFallback.messageCount,
            badge: isStudioScope ? uiText('项目会话') : uiText('会话'),
            session: sessionFallback,
          }
        }
      } else if (!isStudioScope) {
        return {
          id: requestedId,
          kind: 'subagent',
          depth: 0,
          title: uiText('子智能体'),
          badge: uiText('子智能体'),
        }
      }
    }
    return allNodes.find((item) => item.id === effectivePrimaryId) ?? family.draftNodes[0] ?? allNodes[0] ?? null
  }, [allNodes, effectivePrimaryId, family.draftNodes, isStudioScope, requestedId, scopeCollection, sessions, uiText])

  const isDraftNode = activeNode?.kind === 'draft'
  const sessionId = isDraftNode ? null : (activeNode?.id ?? effectivePrimaryId ?? null)
  const session = useMemo(
    () => (sessionId ? sessions.find((entry) => entry.id === sessionId) : undefined),
    [sessionId, sessions],
  )
  const storeMessages = useWorkbenchStore((state) => (
    sessionId
      ? sessionId === state.currentSessionId
        ? state.messages
        : state.messagesBySession[sessionId] ?? EMPTY_MESSAGES
      : EMPTY_MESSAGES
  ))
  const history = useWorkbenchStore((state) => (sessionId ? state.messageHistoryBySession[sessionId] : undefined))

  const requests = usePredictionLedger(open && !isStudioScope && activeNode?.kind !== 'subagent' ? sessionId : null,
    activeNode?.kind === 'side', ledgerDialog.predictionRequestId)
  const inspectingRequest = !!requests.selected && tab === 'breakdown'
  const [ledger, setLedger] = useState<RuntimeContextLedger | null>(null)
  const [draftSummary, setDraftSummary] = useState<WorkspaceContextSummarySnapshot | null>(null)
  const [draftLoading, setDraftLoading] = useState(false)
  const [draftPromptPreview, setDraftPromptPreview] = useState<DraftPromptContextPreview | null>(null)
  const [draftPromptLoading, setDraftPromptLoading] = useState(false)
  const [configRevision, setConfigRevision] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [workspaceOthersExpanded, setWorkspaceOthersExpanded] = useState(false)
  const [subview, setSubview] = useState<ModalSubview | null>(null)
  const [subviewMode, setSubviewMode] = useState<'render' | 'source'>('render')
  const [hydratedSubagentMessages, setHydratedSubagentMessages] = useState<{ sessionId: string; messages: readonly ChatMessage[] } | null>(null)

  const epoch = useRef(0)
  const subviewRequest = useRef(0)
  const ownerRef = useRef(sessionId)
  ownerRef.current = sessionId
  const activeNavItemRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open) return
    setWorkspaceOthersExpanded(false)
  }, [open, isStudioScope, ledgerDialog.collectionId, effectivePrimaryId])

  useEffect(() => {
    if (!open) return
    activeNavItemRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [open, sessionId, isDraftNode])

  const scopeRootIdsKey = useMemo(
    () => scopeRoots.map((root) => root.id).filter(Boolean).join('|'),
    [scopeRoots],
  )

  useEffect(() => {
    if (!open || !isDraftNode) {
      setDraftSummary(null)
      setDraftLoading(false)
      return
    }
    const reader = window.workbench?.readWorkspaceContextSummary
    const targets = scopeRoots
      .filter((root) => Boolean(root.id))
      .map((root) => ({ workspaceId: root.id }))
    if (!reader || targets.length === 0) {
      setDraftSummary(null)
      setDraftLoading(false)
      return
    }
    let cancelled = false
    setDraftLoading(true)
    setError(null)
    void reader({ targets })
      .then((snapshot) => {
        if (!cancelled) setDraftSummary(snapshot)
      })
      .catch((failure) => {
        if (!cancelled) setError(String(failure))
      })
      .finally(() => {
        if (!cancelled) setDraftLoading(false)
      })
    return () => { cancelled = true }
  }, [isDraftNode, open, scopeRootIdsKey, scopeRoots])

  const refresh = useCallback(async () => {
    if (!sessionId || !window.workbench?.getRuntimeContextLedger) {
      setLedger(null)
      return
    }
    const req = ++epoch.current
    setLoading(true)
    setError(null)
    try {
      const next = await readSessionContextDrawerRuntimeLedger({
        sessionId,
        detailLevel: 'full',
        readLedger: window.workbench.getRuntimeContextLedger,
      })
      if (req === epoch.current && ownerRef.current === sessionId) setLedger(next)
    } catch (failure) {
      if (req === epoch.current && ownerRef.current === sessionId) setError(String(failure))
    } finally {
      if (req === epoch.current) setLoading(false)
    }
  }, [sessionId])

  useLayoutEffect(() => {
    activeLedger.current = { sessionId, refresh, setError }
    return () => { activeLedger.current = null }
  }, [activeLedger, sessionId, refresh])

  useEffect(() => {
    if (!open) return
    setLedger(null)
    setSubview(null)
    setHydratedSubagentMessages(null)
    if (!isDraftNode && sessionId) {
      void refresh()
    }
    return () => { epoch.current += 1 }
  }, [isDraftNode, open, sessionId, refresh])

  const activeTaskId = activeNode?.task?.id
  const activeTaskRootId = activeNode?.task?.rootSessionId
  useEffect(() => {
    if (!open || !sessionId || !activeTaskId || !activeTaskRootId || storeMessages.length > 0) return
    let cancelled = false
    void requestAgentTask({ type: 'detail', sessionId: activeTaskRootId, taskId: activeTaskId })
      .then((response) => {
        if (cancelled || !response.ok || !response.detail) return
        setHydratedSubagentMessages({ sessionId, messages: response.detail.messages })
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [activeTaskId, activeTaskRootId, open, sessionId, storeMessages.length])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return
      event.preventDefault()
      if (subview) setSubview(null)
      else closeLedgerDialog()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [closeLedgerDialog, open, subview])

  const messages = storeMessages.length > 0
    ? storeMessages
    : hydratedSubagentMessages?.sessionId === sessionId
      ? hydratedSubagentMessages.messages
      : EMPTY_MESSAGES
  const visibleHistoryComplete = storeMessages.length > 0 ? history?.hasMore === false : false

  const preferredModel = activeNode?.task?.model
    || (typeof session?.metadata?.preferredModelId === 'string' ? session.metadata.preferredModelId : undefined)
    || session?.model
    || ledger?.route.model
    || selectedModel
  const effectiveBackend = (session?.backendType ?? (ledger?.route.backendType as BackendType | null | undefined) ?? backend) as BackendType
  const model = resolveSelectedModelOption(models, preferredModel, effectiveBackend)
  const effectivePlanMode = typeof session?.metadata?.planMode === 'boolean'
    ? session.metadata.planMode
    : (sessionId === currentSessionId ? chatPlanPanelOpen : false)

  const activeStudioExtensionId = isStudioScope && studioState.activeProject?.collectionId === ledgerDialog.collectionId
    ? studioState.activeProject.extensionId
    : undefined
  const activeStudioSlotId = isStudioScope && studioState.activeProject?.collectionId === ledgerDialog.collectionId
    ? studioState.activeProject.slotId
    : undefined
  const activeDraftAssistantExtensionId = !isStudioScope ? draftAssistantApp?.extensionId : undefined
  const activeDraftAssistantAppId = !isStudioScope ? draftAssistantApp?.appId : undefined
  const draftPrimaryWorkspacePath = scopeRoots[0]?.path ?? null
  const draftProviderId = model?.providerId ?? null
  const draftModelId = model?.modelId ?? preferredModel ?? null

  useEffect(() => {
    if (!open) return
    const subscribe = window.workbench?.onAgentConfigurationChanged
    if (!subscribe) return
    return subscribe(() => {
      setConfigRevision((value) => value + 1)
    })
  }, [open])

  useEffect(() => {
    if (!open || isDraftNode || !sessionId || configRevision === 0) return
    void refresh()
  }, [configRevision, isDraftNode, open, refresh, sessionId])

  useEffect(() => {
    if (!open || !isDraftNode) {
      setDraftPromptPreview(null)
      setDraftPromptLoading(false)
      return
    }
    const previewReader = window.workbench?.previewDraftPromptContext
    if (!previewReader) {
      setDraftPromptPreview(null)
      setDraftPromptLoading(false)
      return
    }
    let cancelled = false
    setDraftPromptLoading(true)
    void previewReader({
      workspacePath: draftPrimaryWorkspacePath,
      backendType: effectiveBackend,
      apiProvider: draftProviderId,
      model: draftModelId,
      ...(activeStudioExtensionId && activeStudioSlotId
        ? { extensionId: activeStudioExtensionId, slotId: activeStudioSlotId }
        : activeDraftAssistantExtensionId && activeDraftAssistantAppId
          ? { extensionId: activeDraftAssistantExtensionId, appId: activeDraftAssistantAppId }
          : {}),
    })
      .then((preview) => {
        if (!cancelled) setDraftPromptPreview(preview)
      })
      .catch(() => {
        if (!cancelled) setDraftPromptPreview(null)
      })
      .finally(() => {
        if (!cancelled) setDraftPromptLoading(false)
      })
    return () => { cancelled = true }
  }, [
    activeDraftAssistantAppId,
    activeDraftAssistantExtensionId,
    activeStudioExtensionId,
    activeStudioSlotId,
    configRevision,
    draftModelId,
    draftPrimaryWorkspacePath,
    draftProviderId,
    effectiveBackend,
    isDraftNode,
    open,
  ])

  const breakdown = useMemo(() => {
    if (isDraftNode) {
      return computeDraftWorkspaceBreakdown(draftSummary, draftPromptPreview, model)
    }
    return computeAuthoritativeLedgerBreakdown({
      messages,
      visibleHistoryComplete,
      ledger,
      session,
      model,
      preferredModel,
      effectiveBackend,
      thinkingTier,
      planMode: effectivePlanMode,
      label: uiText('上下文占用'),
    })
  }, [draftPromptPreview, draftSummary, effectiveBackend, effectivePlanMode, isDraftNode, ledger, messages, model, preferredModel, session, thinkingTier, uiText, visibleHistoryComplete])

  const openTextSubview = (title: string, text: string, options?: { language?: string; markdown?: boolean }) => {
    setSubviewMode('render')
    setSubview({
      kind: 'text',
      title,
      text,
      language: options?.language,
      markdown: options?.markdown,
    })
  }

  const readPromptModule = async (block: NonNullable<typeof ledger>['prompt']['blocks'][number]) => {
    const req = ++subviewRequest.current
    setSubviewMode('render')
    setSubview({ kind: 'text', title: block.title, text: '', markdown: true, loading: true })
    try {
      const source = await readFullPromptModuleSource({
        id: block.id,
        scope: ['builtin', 'system', 'profile', 'workspace'].includes(block.scope) ? block.scope as PromptModuleSourceScope : undefined,
        workspacePath: ledger?.workspace.path,
        sessionId,
      })
      if (req === subviewRequest.current && ownerRef.current === sessionId) {
        setSubview({ kind: 'text', title: source.name, text: source.content, markdown: true })
      }
    } catch (failure) {
      if (req === subviewRequest.current && ownerRef.current === sessionId) {
        setSubview({ kind: 'text', title: block.title, text: '', error: String(failure) })
      }
    }
  }

  const readRuntimeOriginal = async (input: RuntimeContextOriginalRequest, title: string) => {
    const req = ++subviewRequest.current
    setSubviewMode('render')
    setSubview({ kind: 'text', title, text: '', loading: true })
    try {
      const source = await readFullRuntimeContextOriginal(input)
      if (req === subviewRequest.current && ownerRef.current === sessionId) {
        setSubview({
          kind: 'text',
          title: source.title || title,
          text: source.content,
          language: source.format,
          markdown: source.sourceKind === 'retained-project-memory',
        })
      }
    } catch (failure) {
      if (req === subviewRequest.current && ownerRef.current === sessionId) {
        setSubview({ kind: 'text', title, text: '', error: String(failure) })
      }
    }
  }

  const loadRangePage = async (params: {
    title: string
    startSequence: number
    endSequence: number
    firstMessageId: string | null
    lastMessageId: string | null
    cursor?: { aroundMessageId?: string; beforeMessageId?: string; afterMessageId?: string }
  }) => {
    if (!sessionId || typeof window.workbench?.loadMessagePage !== 'function') return
    const req = ++subviewRequest.current
    setSubview({
      kind: 'range',
      title: params.title,
      startSequence: params.startSequence,
      endSequence: params.endSequence,
      firstMessageId: params.firstMessageId,
      lastMessageId: params.lastMessageId,
      messages: [],
      loading: true,
      error: null,
      hasOlderInRange: false,
      hasNewerInRange: false,
    })
    try {
      const page = await loadRendererMessagePageCoalesced(window.workbench, {
        sessionId,
        limit: RANGE_PAGE_SIZE,
        ...(params.cursor ?? (params.firstMessageId ? { aroundMessageId: params.firstMessageId } : {})),
      })
      if (req !== subviewRequest.current || ownerRef.current !== sessionId) return
      const bounded = page.messages.filter((msg) => {
        const seq = msg.historySequence
        if (typeof seq !== 'number') return true
        return seq >= params.startSequence && seq <= params.endSequence
      })
      const firstLoadedSeq = bounded[0]?.historySequence
      const lastLoadedSeq = bounded.at(-1)?.historySequence
      setSubview({
        kind: 'range',
        title: params.title,
        startSequence: params.startSequence,
        endSequence: params.endSequence,
        firstMessageId: params.firstMessageId,
        lastMessageId: params.lastMessageId,
        messages: bounded,
        loading: false,
        error: null,
        hasOlderInRange: typeof firstLoadedSeq === 'number' && firstLoadedSeq > params.startSequence && Boolean(page.hasMore),
        hasNewerInRange: typeof lastLoadedSeq === 'number' && lastLoadedSeq < params.endSequence && Boolean(page.hasNewer),
      })
    } catch (failure) {
      if (req === subviewRequest.current && ownerRef.current === sessionId) {
        setSubview({
          kind: 'range',
          title: params.title,
          startSequence: params.startSequence,
          endSequence: params.endSequence,
          firstMessageId: params.firstMessageId,
          lastMessageId: params.lastMessageId,
          messages: [],
          loading: false,
          error: String(failure),
          hasOlderInRange: false,
          hasNewerInRange: false,
        })
      }
    }
  }

  const handleCompact = async () => {
    if (!sessionId || busy || activeNode?.kind === 'subagent') return
    setBusy(true)
    setError(null)
    try {
      const result = await runManualContextCompaction(sessionId)
      const notice = describeManualContextCompactionResult(result)
      if (notice.type !== 'success') {
        useWorkbenchStore.getState().addToast({
          type: notice.type,
          message: `${t(notice.messageKey, notice.values)}${notice.detail ? ` ${notice.detail}` : ''}`,
        })
      }
      if (activeLedger.current?.sessionId === sessionId) await activeLedger.current.refresh()
    } catch (failure) {
      if (activeLedger.current?.sessionId === sessionId) activeLedger.current.setError(String(failure))
    } finally {
      setBusy(false)
    }
  }

  if (!open) return null

  const checkpoints = ledger?.compaction?.checkpoints ?? []
  const activeWindow = ledger?.compaction?.activeWindow ?? null
  const draftFolders: readonly WorkspaceFolderContextSummary[] = (draftSummary?.folders ?? []).filter((folder) => !folder.error)
  const draftMemoryFolders = draftFolders.filter((folder) => folder.memory.enabled || folder.memory.status === 'ready')
  const folders: ReadonlyArray<{
    readonly path: string
    readonly name: string
    readonly instructions: {
      readonly present: boolean
      readonly fileName?: string
      readonly estimatedTokens: number
      readonly budgetTokens: number
      readonly content?: string
    }
  }> = isDraftNode
    ? (draftFolders.length > 0
        ? draftFolders.map((folder) => ({
            path: folder.workspacePath,
            name: folder.folderName,
            instructions: folder.instructions,
          }))
        : scopeRoots.map((root) => ({
            path: root.path,
            name: root.name,
            instructions: { present: false, estimatedTokens: 0, budgetTokens: 10_000 },
          })))
    : (ledger?.workspace.folders ?? [])
  const pinnedDocs = isDraftNode
    ? draftFolders.flatMap((folder) => folder.pinnedDocuments.entries.map((entry) => ({
        path: entry.path,
        missing: Boolean(entry.missing),
        workspacePath: folder.workspacePath,
      })))
    : (ledger?.documents.pinned ?? []).map((doc) => ({
        path: doc.path,
        missing: Boolean(doc.missing),
        workspacePath: ledger?.workspace.path ?? null,
      }))
  const memory = isDraftNode ? null : (ledger?.projectMemory ?? null)
  const activeToolCalls = (() => {
    if (isDraftNode) return []
    if (activeWindow && activeWindow.activeToolCalls.length > 0) {
      return activeWindow.activeToolCalls
    }
    return messages.flatMap((msg) => (
      msg.toolCalls?.map((call) => ({
        messageId: msg.id,
        callId: call.id,
        name: call.name,
        hasResult: Boolean(call.result),
      })) ?? []
    ))
  })()

  const canCompact = Boolean(
    sessionId
    && !isDraftNode
    && activeNode?.kind !== 'subagent'
    && (ledger?.session.messageCount ?? session?.messageCount ?? messages.length) > 0,
  )
  const canSwitchSession = Boolean(
    sessionId
    && sessionId !== scopeActiveSessionId
    && !isDraftNode
    && activeNode?.kind !== 'subagent'
    && ((isStudioScope && ledgerDialog.collectionId) || onJumpToSession),
  )

  const handleSwitchSession = () => {
    if (!sessionId) return
    const target = sessionId
    if (isStudioScope && ledgerDialog.collectionId) {
      selectStudioProjectSession(ledgerDialog.collectionId, target)
      openStudioSurface(ledgerDialog.collectionId, 'session')
      closeLedgerDialog()
      return
    }
    closeLedgerDialog()
    onJumpToSession?.(target)
  }

  const openPinnedDocument = (docPath: string, docWorkspacePath: string | null) => {
    if (!docWorkspacePath) return
    closeLedgerDialog()
    if (isStudioScope && ledgerDialog.collectionId) {
      openStudioSurface(ledgerDialog.collectionId, 'files', {
        path: docPath,
        workspacePath: docWorkspacePath,
      })
      return
    }
    useWorkbenchStore.getState().openWorkbenchSurface('files', {
      path: docPath,
      workspacePath: docWorkspacePath,
    })
  }

  const toggleGroup = (key: string) => setOpened((prev) => ({ ...prev, [key]: !prev[key] }))

  const renderNavItem = (node: LineageNode) => {
    const selected = node.id === activeNode?.id
    const Icon = node.kind === 'draft'
      ? FileText
      : node.kind === 'subagent'
        ? Bot
        : node.kind === 'side'
          ? PanelRight
          : node.kind === 'branch' || node.kind === 'ancestor'
            ? GitBranch
            : MessageSquare
    return (
      <button
        key={`${node.kind}:${node.id}`}
        ref={selected ? activeNavItemRef : undefined}
        type="button"
        role="option"
        aria-selected={selected}
        data-indented={node.depth > 0 ? '1' : undefined}
        title={node.title}
        className="hbs-ctx-nav-item"
        style={node.depth > 0 ? { paddingLeft: 8 + node.depth * 12 } : undefined}
        onClick={() => {
          setSubview(null)
          if (node.kind === 'draft') {
            setLedgerDialogSession(null)
            return
          }
          setLedgerDialogSession(node.id === effectivePrimaryId ? null : node.id)
        }}
      >
        <Icon size={14} className="hbs-ctx-nav-item-icon" />
        <span className="hbs-ctx-nav-item-text">
          <span className="hbs-ctx-nav-item-title">{node.title}</span>
          <span className="hbs-ctx-nav-item-meta">
            <span className={`hbs-ctx-badge${node.kind === 'primary' || node.kind === 'draft' ? ' is-accent' : ''}`}>{node.badge}</span>
            {node.statusLabel ? <span>{node.statusLabel}</span> : null}
            {typeof node.messageCount === 'number' && node.messageCount > 0
              ? <span>{uiText('{{count}} 条', { count: node.messageCount })}</span>
              : null}
          </span>
        </span>
      </button>
    )
  }

  const renderCheckpointCard = (cp: RuntimeLedgerCompactionCheckpoint) => (
    <div key={cp.id} className="hbs-ctx-checkpoint-card" data-checkpoint-ordinal={cp.ordinal}>
      <div className="hbs-ctx-checkpoint-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 13 }}>
            {uiText('第 {{index}} 次压缩', { index: cp.ordinal + 1 })}
          </strong>
          <span className="hbs-ctx-badge">
            {cp.trigger === 'manual' ? uiText('手动压缩') : uiText('自动压缩')}
          </span>
          {cp.sourceProjection === 'tool_results' && (
            <span className="hbs-ctx-badge">{uiText('工具结果摘要')}</span>
          )}
          {cp.inherited && (
            <span className="hbs-ctx-badge is-accent">{uiText('继承自分叉前')}</span>
          )}
        </div>
        <span style={{ fontSize: 11.5, color: 'var(--text-faint)' }}>
          {formatCheckpointTime(cp.createdAt)}
        </span>
      </div>

      <div className="hbs-ctx-checkpoint-meta">
        <span>
          {uiText('覆盖序号 #{{start}} ~ #{{end}}（共 {{count}} 条可见记录）', {
            start: cp.startSequence,
            end: cp.endSequence,
            count: cp.visibleMessageCount,
          })}
        </span>
        {cp.estimatedTokensBefore !== null && cp.estimatedTokensAfter !== null && (
          <span>
            {uiText('压缩效果：{{before}} → {{after}}', {
              before: formatLedgerTokens(cp.estimatedTokensBefore),
              after: formatLedgerTokens(cp.estimatedTokensAfter),
            })}
          </span>
        )}
        <span>{uiText('摘要约 {{tokens}}', { tokens: formatLedgerTokens(cp.summaryTokens) })}</span>
      </div>

      {cp.summary && (
        <div className="hbs-ctx-checkpoint-preview">{cp.summary}</div>
      )}

      <div className="hbs-ctx-checkpoint-actions">
        <button
          type="button"
          className="hbs-ctx-btn"
          onClick={() => openTextSubview(
            uiText('第 {{index}} 次压缩摘要原文', { index: cp.ordinal + 1 }),
            cp.summary,
            { markdown: true },
          )}
        >
          {uiText('查看完整摘要')}
        </button>
        {cp.firstVisibleMessageId && (
          <button
            type="button"
            className="hbs-ctx-btn"
            onClick={() => {
              void loadRangePage({
                title: uiText('第 {{index}} 次压缩区间（#{{start}} ~ #{{end}}）', {
                  index: cp.ordinal + 1,
                  start: cp.startSequence,
                  end: cp.endSequence,
                }),
                startSequence: cp.startSequence,
                endSequence: cp.endSequence,
                firstMessageId: cp.firstVisibleMessageId,
                lastMessageId: cp.lastVisibleMessageId,
              })
            }}
          >
            {uiText('翻阅此区间对话')}
          </button>
        )}
        {isStudioScope && ledgerDialog.collectionId && sessionId && cp.lastVisibleMessageId ? (
          <button
            type="button"
            className="hbs-ctx-link-btn"
            onClick={() => {
              const targetSessionId = sessionId
              const targetMessageId = cp.lastVisibleMessageId!
              const targetCollectionId = ledgerDialog.collectionId!
              selectStudioProjectSession(targetCollectionId, targetSessionId)
              openStudioSurface(targetCollectionId, 'session')
              closeLedgerDialog()
              void useWorkbenchStore.getState().loadMessagesThroughTargetForSession(targetSessionId, targetMessageId).then(() => {
                window.setTimeout(() => {
                  document
                    .querySelector<HTMLElement>(`[data-studio-project-dock="1"] [data-message-id="${CSS.escape(targetMessageId)}"]`)
                    ?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
                }, 60)
              })
            }}
          >
            {uiText('在项目对话中定位')}
          </button>
        ) : !isStudioScope && sessionId && sessionId === currentSessionId && cp.lastVisibleMessageId && onJumpToMessage ? (
          <button
            type="button"
            className="hbs-ctx-link-btn"
            onClick={() => {
              const targetSessionId = sessionId
              const targetMessageId = cp.lastVisibleMessageId!
              closeLedgerDialog()
              onJumpToMessage(targetSessionId, targetMessageId)
            }}
          >
            {uiText('在主对话中定位')}
          </button>
        ) : null}
      </div>
    </div>
  )

  const showWorkspaceOthersExpanded = effectivePrimaryId === null
    || workspaceOthersExpanded
    || family.workspaceSessionNodes.some((node) => node.id === activeNode?.id)
  const headerTitle = isDraftNode
    ? (scopeRoots.length > 0 || scopeCollection
        ? `${uiText('新对话')} · ${scopeDisplayName}`
        : uiText('新对话'))
    : (activeNode?.title || session?.title || ledger?.session.title || uiText('上下文账本'))

  return createPortal(
    <div
      className="hbs-ctx-modal-backdrop"
      data-context-lineage-modal="true"
      data-ledger-scope={ledgerDialog.scope}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeLedgerDialog()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={uiText('上下文与会话脉络')}
        className="hbs-ctx-modal"
      >
        <aside className="hbs-ctx-modal-nav" aria-label={uiText('会话脉络')}>
          <div className="hbs-ctx-modal-nav-head">
            <div className="hbs-ctx-modal-nav-head-row">
              <span className="hbs-ctx-modal-nav-title">{uiText('会话脉络')}</span>
              <span className="hbs-ctx-modal-nav-count">{allNodes.length}</span>
            </div>
            <div className="hbs-ctx-modal-scope-chip" data-ledger-scope-chip="true" title={scopeDisplayName}>
              <FolderOpen size={12} style={{ flex: 'none', color: 'var(--text-tertiary)' }} />
              <span className="hbs-ctx-modal-scope-name">{scopeDisplayName}</span>
              <span className="hbs-ctx-modal-scope-tag">{scopeTag}</span>
            </div>
          </div>
          <div className="hbs-ctx-modal-nav-body" role="listbox" aria-label={uiText('会话脉络列表')}>
            {family.draftNodes.length > 0 && (
              <div>
                <div className="hbs-ctx-nav-section-title">{uiText('当前草稿')}</div>
                <div className="hbs-ctx-nav-list">
                  {family.draftNodes.map(renderNavItem)}
                </div>
              </div>
            )}
            {family.lineageNodes.length > 0 && (
              <div>
                <div className="hbs-ctx-nav-section-title">{uiText('主干与分叉')}</div>
                <div className="hbs-ctx-nav-list">
                  {family.lineageNodes.map(renderNavItem)}
                </div>
              </div>
            )}
            {family.sideNodes.length > 0 && (
              <div>
                <div className="hbs-ctx-nav-section-title">{uiText('侧边协作')}</div>
                <div className="hbs-ctx-nav-list">
                  {family.sideNodes.map(renderNavItem)}
                </div>
              </div>
            )}
            {family.subagentNodes.length > 0 && (
              <div>
                <div className="hbs-ctx-nav-section-title">{uiText('派生子智能体')}</div>
                <div className="hbs-ctx-nav-list">
                  {family.subagentNodes.map(renderNavItem)}
                </div>
              </div>
            )}
            {family.workspaceSessionNodes.length > 0 && (
              <div>
                {effectivePrimaryId === null ? (
                  <>
                    <div className="hbs-ctx-nav-section-title">
                      {isStudioScope ? uiText('项目已有会话') : uiText('同工作区会话')}
                    </div>
                    <div className="hbs-ctx-nav-list">
                      {family.workspaceSessionNodes.map(renderNavItem)}
                    </div>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="hbs-ctx-nav-section-toggle"
                      aria-expanded={showWorkspaceOthersExpanded}
                      onClick={() => setWorkspaceOthersExpanded((prev) => !prev)}
                    >
                      <span className="hbs-ctx-nav-section-toggle-left">
                        {showWorkspaceOthersExpanded ? <ChevronDown size={12} style={{ flex: 'none' }} /> : <ChevronRight size={12} style={{ flex: 'none' }} />}
                        <span className="hbs-ctx-nav-section-toggle-label">
                          {isStudioScope ? uiText('项目其他会话') : uiText('同工作区其他会话')}
                        </span>
                      </span>
                      <span className="hbs-ctx-modal-nav-count">{family.workspaceSessionNodes.length}</span>
                    </button>
                    {showWorkspaceOthersExpanded && (
                      <div className="hbs-ctx-nav-list">
                        {family.workspaceSessionNodes.map(renderNavItem)}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
            {allNodes.length === 0 && (
              <div style={{ padding: '12px 8px', fontSize: 12, color: 'var(--text-faint)' }}>
                {uiText('暂无可检查的会话。')}
              </div>
            )}
          </div>
        </aside>

        <section className="hbs-ctx-modal-main">
          <header className="hbs-ctx-modal-header">
            <div className="hbs-ctx-modal-title-wrap">
              <span className={`hbs-ctx-badge${activeNode?.kind === 'primary' || activeNode?.kind === 'draft' ? ' is-accent' : ''}`}>
                {activeNode?.badge ?? (isStudioScope ? uiText('项目会话') : uiText('主会话'))}
              </span>
              <h2 className="hbs-ctx-modal-title">{headerTitle}</h2>
            </div>
            <div className="hbs-ctx-modal-actions">
              {canSwitchSession && (
                <button
                  type="button"
                  className="hbs-ctx-btn"
                  onClick={handleSwitchSession}
                >
                  {uiText('切换到此会话')}
                </button>
              )}
              {canCompact && !isStudioScope && sessionId && (
                <button type="button" className="hbs-ctx-btn" onClick={() => openHandoffDialog(sessionId)}>
                  {uiText('交接与压缩')}
                </button>
              )}
              {canCompact && (
                <button
                  type="button"
                  className="hbs-ctx-btn is-primary"
                  disabled={busy}
                  onClick={() => { void handleCompact() }}
                >
                  {busy ? uiText('正在整理…') : uiText('整理上下文')}
                </button>
              )}
              <button
                type="button"
                className="hbs-ctx-btn is-icon"
                aria-label={uiText('关闭')}
                onClick={closeLedgerDialog}
              >
                <X size={16} />
              </button>
            </div>
          </header>

          {inspectingRequest ? requests.summary : <div className="hbs-ctx-summary-band" data-ledger-summary-band="true">
            <div className="hbs-ctx-summary-top">
              <span className="hbs-ctx-summary-label">{uiText('上下文占用')}</span>
              <span className="hbs-ctx-summary-readout">
                {uiText('约 {{used}} / {{capacity}}', {
                  used: formatLedgerTokens(breakdown.displayTotalTokens),
                  capacity: breakdown.capacity ? formatLedgerTokens(breakdown.capacity) : uiText('未知'),
                })}
                {breakdown.usagePct !== null ? ` (${breakdown.usagePct}%)` : ''}
              </span>
            </div>
            <div className="hbs-ctx-bar-wrap">
              <div className="hbs-ctx-bar-track" data-ledger-bar-track="true">
                {breakdown.segments.map((seg) => (
                  <div
                    key={seg.id}
                    className="hbs-ctx-bar-segment"
                    data-segment-id={seg.id}
                    style={{ width: `${seg.widthPct}%`, background: seg.color }}
                    title={`${uiText(seg.labelKey)}: ${formatLedgerTokens(seg.value)}`}
                  />
                ))}
              </div>
              {breakdown.triggerRatio !== undefined && (
                <div
                  className="hbs-ctx-bar-tick"
                  style={{ left: `${Math.min(100, breakdown.triggerRatio * 100)}%` }}
                  title={uiText('自动压缩触发线')}
                />
              )}
            </div>
            <div className="hbs-ctx-legend">
              {breakdown.segments.map((seg) => (
                <span key={seg.id} className="hbs-ctx-legend-item">
                  <span className="hbs-ctx-legend-dot" style={{ background: seg.color }} />
                  <span>{uiText(seg.labelKey)}</span>
                  <span className="hbs-ctx-legend-val">{formatLedgerTokens(seg.value)}</span>
                </span>
              ))}
            </div>
          </div>}

          <div className="hbs-ctx-tabs" role="tablist" aria-label={uiText('上下文视图切换')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'breakdown'}
              className="hbs-ctx-tab"
              onClick={() => { setTab('breakdown'); setSubview(null) }}
            >
              <Layers size={14} />
              <span>{uiText('上下文构成')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'timeline'}
              className="hbs-ctx-tab"
              onClick={() => { setTab('timeline'); setSubview(null) }}
            >
              <History size={14} />
              <span>
                {uiText('压缩脉络与历史回溯')}
                {checkpoints.length > 0 ? ` (${checkpoints.length})` : ''}
              </span>
            </button>
            {tab === 'breakdown' && requests.picker}
          </div>

          {inspectingRequest && <div className="hbs-ctx-body" key={requests.selected}>{requests.body}</div>}
          <div className="hbs-ctx-body" style={inspectingRequest ? { display: 'none' } : undefined}>
            {error && (
              <div role="alert" style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--surface-1)', color: 'var(--danger)', fontSize: 12.5 }}>
                {error}
              </div>
            )}
            {((!isDraftNode && loading && !ledger) || (isDraftNode && draftLoading && !draftSummary)) && (
              <div role="status" style={{ padding: '16px 4px', color: 'var(--text-faint)', fontSize: 12.5 }}>
                {uiText('正在读取上下文与脉络…')}
              </div>
            )}

            {subview ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: 1 }}>
                <div className="hbs-ctx-subview-bar">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <button
                      type="button"
                      className="hbs-ctx-btn"
                      onClick={() => setSubview(null)}
                    >
                      <ArrowLeft size={13} />
                      <span>{uiText('返回')}</span>
                    </button>
                    <strong style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {subview.title}
                    </strong>
                  </div>
                  {subview.kind === 'text' && subview.markdown && !subview.loading && !subview.error && (
                    <div role="group" aria-label={uiText('渲染')} style={{ display: 'inline-flex', gap: 2, padding: 2, border: '1px solid var(--border-subtle)', borderRadius: 7 }}>
                      <button
                        type="button"
                        aria-pressed={subviewMode === 'render'}
                        onClick={() => setSubviewMode('render')}
                        style={{ height: 22, padding: '0 8px', border: 0, borderRadius: 5, fontSize: 11.5, cursor: 'pointer', background: subviewMode === 'render' ? 'var(--selected)' : 'transparent', color: subviewMode === 'render' ? 'var(--text-primary)' : 'var(--text-tertiary)' }}
                      >
                        {uiText('渲染')}
                      </button>
                      <button
                        type="button"
                        aria-pressed={subviewMode === 'source'}
                        onClick={() => setSubviewMode('source')}
                        style={{ height: 22, padding: '0 8px', border: 0, borderRadius: 5, fontSize: 11.5, cursor: 'pointer', background: subviewMode === 'source' ? 'var(--selected)' : 'transparent', color: subviewMode === 'source' ? 'var(--text-primary)' : 'var(--text-tertiary)' }}
                      >
                        {uiText('原文')}
                      </button>
                    </div>
                  )}
                </div>

                {subview.kind === 'text' ? (
                  subview.loading ? (
                    <div role="status" style={{ fontSize: 12.5, color: 'var(--text-faint)' }}>{uiText('正在读取完整原文…')}</div>
                  ) : subview.error ? (
                    <div role="alert" style={{ color: 'var(--danger)', fontSize: 12.5 }}>{subview.error}</div>
                  ) : subview.markdown && subviewMode === 'render' ? (
                    <div style={{ fontSize: 13, lineHeight: 1.7 }}>
                      <Suspense fallback={<PrototypeCodeBlock text={subview.text} language="markdown" />}>
                        <LazyMarkdownContent
                          text={subview.text}
                          filePreview
                          urlTransform={(url, key) => (key === 'src' ? resolveSafeMarkdownImageSource(url) ?? '' : defaultUrlTransform(url))}
                        />
                      </Suspense>
                    </div>
                  ) : (
                    <PrototypeCodeBlock text={subview.text} language={subview.language ?? (subview.markdown ? 'markdown' : 'text')} />
                  )
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: 1 }}>
                    {subview.loading ? (
                      <div role="status" style={{ fontSize: 12.5, color: 'var(--text-faint)' }}>{uiText('正在按需加载该区间对话…')}</div>
                    ) : subview.error ? (
                      <div role="alert" style={{ color: 'var(--danger)', fontSize: 12.5 }}>{subview.error}</div>
                    ) : subview.messages.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: 'var(--text-faint)' }}>{uiText('该区间内没有可显示的对话消息。')}</div>
                    ) : (
                      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
                        <PrototypeMessageStream
                          sessionId={sessionId}
                          messages={subview.messages}
                          visible
                          readOnly
                        />
                      </div>
                    )}
                    <div className="hbs-ctx-range-pager">
                      <span>
                        {uiText('当前显示 #{{from}} ~ #{{to}}（区间范围 #{{start}} ~ #{{end}}）', {
                          from: subview.messages[0]?.historySequence ?? subview.startSequence,
                          to: subview.messages.at(-1)?.historySequence ?? subview.endSequence,
                          start: subview.startSequence,
                          end: subview.endSequence,
                        })}
                      </span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="hbs-ctx-btn"
                          disabled={subview.loading || !subview.hasOlderInRange || !subview.messages[0]?.id}
                          onClick={() => {
                            const firstId = subview.messages[0]?.id
                            if (!firstId) return
                            void loadRangePage({
                              title: subview.title,
                              startSequence: subview.startSequence,
                              endSequence: subview.endSequence,
                              firstMessageId: subview.firstMessageId,
                              lastMessageId: subview.lastMessageId,
                              cursor: { beforeMessageId: firstId },
                            })
                          }}
                        >
                          {uiText('更早一页')}
                        </button>
                        <button
                          type="button"
                          className="hbs-ctx-btn"
                          disabled={subview.loading || !subview.hasNewerInRange || !subview.messages.at(-1)?.id}
                          onClick={() => {
                            const lastId = subview.messages.at(-1)?.id
                            if (!lastId) return
                            void loadRangePage({
                              title: subview.title,
                              startSequence: subview.startSequence,
                              endSequence: subview.endSequence,
                              firstMessageId: subview.firstMessageId,
                              lastMessageId: subview.lastMessageId,
                              cursor: { afterMessageId: lastId },
                            })
                          }}
                        >
                          {uiText('更晚一页')}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : tab === 'breakdown' ? (
              <>
                {isDraftNode && (
                  <div className="hbs-ctx-draft-banner" data-ledger-draft-banner="true">
                    {scopeRoots.length > 0 || scopeCollection
                      ? uiText('当前处于「{{name}}」的新对话草稿（尚未发送消息）。以下为发送首条消息时将自动接入此工作区的上下文构成。', { name: scopeDisplayName })
                      : uiText('当前处于新对话草稿（尚未绑定工作区或发送消息）。')}
                  </div>
                )}

                {!isDraftNode && (
                  <div className="hbs-ctx-group">
                    <button type="button" className="hbs-ctx-group-head" onClick={() => toggleGroup('summary')}>
                      <span className="hbs-ctx-group-left">
                        {opened.summary ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span className="hbs-ctx-group-name">{uiText('当前生效摘要')}</span>
                        <span className="hbs-ctx-group-sub">
                          {checkpoints.length > 0
                            ? uiText('已压缩 {{count}} 次', { count: checkpoints.length })
                            : uiText('尚未压缩')}
                        </span>
                      </span>
                      <span className="hbs-ctx-group-right">{formatLedgerTokens(breakdown.summaryTokens)}</span>
                    </button>
                    {opened.summary && (
                      <div className="hbs-ctx-group-items">
                        {breakdown.activeSummaryText ? (
                          <div className="hbs-ctx-row">
                            <span className="hbs-ctx-row-main">
                              <span className="hbs-ctx-row-name">
                                {breakdown.activeSummaryProjection === 'tool_results'
                                  ? uiText('当前工具结果摘要')
                                  : uiText('当前上下文摘要')}
                              </span>
                              {breakdown.activeSummaryCheckpoint && (
                                <span className="hbs-ctx-row-sub">
                                  {uiText('覆盖至 #{{end}}', { end: breakdown.activeSummaryCheckpoint.endSequence })}
                                </span>
                              )}
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <button
                                type="button"
                                className="hbs-ctx-link-btn"
                                onClick={() => openTextSubview(uiText('当前压缩摘要原文'), breakdown.activeSummaryText!, { markdown: true })}
                              >
                                {uiText('查看原文')}
                              </button>
                              {checkpoints.length > 0 && (
                                <button
                                  type="button"
                                  className="hbs-ctx-link-btn"
                                  onClick={() => setTab('timeline')}
                                >
                                  {uiText('全部压缩记录')}
                                </button>
                              )}
                            </div>
                          </div>
                        ) : (
                          <div style={{ padding: '4px 6px', fontSize: 12, color: 'var(--text-faint)' }}>
                            {uiText('当前会话尚无压缩摘要；达到阈值或点击「整理上下文」后将在此保留历次摘要与区间索引。')}
                          </div>
                        )}
                        {ledger?.contextPolicy.compactionPrompt && (
                          <div className="hbs-ctx-row" data-ledger-compaction-prompt-row="true">
                            <span className="hbs-ctx-row-main">
                              <span className="hbs-ctx-badge">
                                {ledger.contextPolicy.compactionPrompt.mode === 'sliding_window'
                                  ? uiText('滑动窗口')
                                  : ledger.contextPolicy.compactionPrompt.mode === 'plugin_managed'
                                    ? uiText('插件托管')
                                    : uiText('自动摘要')}
                              </span>
                              <span className="hbs-ctx-row-name">{uiText('生效压缩提示词')}</span>
                              <span className="hbs-ctx-row-sub">{ledger.contextPolicy.compactionPrompt.title}</span>
                            </span>
                            <button
                              type="button"
                              className="hbs-ctx-link-btn"
                              onClick={() => openTextSubview(
                                ledger.contextPolicy.compactionPrompt!.title,
                                ledger.contextPolicy.compactionPrompt!.instruction,
                                { markdown: true },
                              )}
                            >
                              {uiText('查看压缩提示词')}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {memory && (
                  <div className="hbs-ctx-group">
                    <button type="button" className="hbs-ctx-group-head" onClick={() => toggleGroup('memory')}>
                      <span className="hbs-ctx-group-left">
                        {opened.memory ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span className="hbs-ctx-group-name">{t('projectMemory.title')}</span>
                        <span className="hbs-ctx-group-sub">
                          {`${t(memory.requestKind === 'compaction' ? 'projectMemory.compactionRequest' : 'projectMemory.answerRequest')} · ${t(`projectMemory.${memory.status}`)}`}
                        </span>
                      </span>
                      <span className="hbs-ctx-group-right">{formatLedgerTokens(breakdown.memoryTokens)}</span>
                    </button>
                    {opened.memory && (
                      <div className="hbs-ctx-group-items">
                        <div className="hbs-ctx-row">
                          <span className="hbs-ctx-row-main">
                            <span className="hbs-ctx-row-name">{memory.relativePath}</span>
                            <span className="hbs-ctx-row-sub">{memory.workspacePath}</span>
                          </span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            {memory.originalAvailable && sessionId && (
                              <button
                                type="button"
                                className="hbs-ctx-link-btn"
                                onClick={() => {
                                  void readRuntimeOriginal(
                                    { kind: 'project-memory', sessionId, turnId: memory.turnId },
                                    t('projectMemory.requestSnapshot'),
                                  )
                                }}
                              >
                                {t('projectMemory.requestSnapshot')}
                              </button>
                            )}
                            {openMemory && (
                              <button
                                type="button"
                                className="hbs-ctx-link-btn"
                                onClick={() => {
                                  void openMemory({ workspacePath: memory.workspacePath, relativePath: memory.relativePath }).catch((failure) => setError(String(failure)))
                                }}
                              >
                                {t('projectMemory.currentFile')}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {isDraftNode && draftMemoryFolders.length > 0 && (
                  <div className="hbs-ctx-group">
                    <button type="button" className="hbs-ctx-group-head" onClick={() => toggleGroup('memory')}>
                      <span className="hbs-ctx-group-left">
                        {opened.memory ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        <span className="hbs-ctx-group-name">{t('projectMemory.title')}</span>
                        <span className="hbs-ctx-group-sub">
                          {uiText('发送首条消息前按工作区配置预载')}
                        </span>
                      </span>
                      <span className="hbs-ctx-group-right">{formatLedgerTokens(breakdown.memoryTokens)}</span>
                    </button>
                    {opened.memory && (
                      <div className="hbs-ctx-group-items">
                        {draftMemoryFolders.map((folder) => {
                          const memoryContent = folder.memory.content ?? folder.memory.rawBody
                          const statusBadge = folder.memory.status === 'ready'
                            ? uiText('记忆文件已存在')
                            : folder.memory.enabled
                              ? uiText('尚未创建记忆文件')
                              : uiText('已停用')
                          return (
                            <div key={folder.key} className="hbs-ctx-row">
                              <span className="hbs-ctx-row-main">
                                <span className="hbs-ctx-row-name">.hongbaoshu/memory/MEMORY.md</span>
                                <span className="hbs-ctx-row-sub">{folder.workspacePath}</span>
                                <span className="hbs-ctx-badge">{statusBadge}</span>
                              </span>
                              <div style={{ display: 'flex', gap: 6 }}>
                                {memoryContent && (
                                  <button
                                    type="button"
                                    className="hbs-ctx-link-btn"
                                    onClick={() => openTextSubview(
                                      `${folder.folderName} · ${uiText('记忆文件原文')}`,
                                      memoryContent,
                                      { markdown: true },
                                    )}
                                  >
                                    {uiText('查看内容')}
                                  </button>
                                )}
                                {openMemory && (
                                  <button
                                    type="button"
                                    className="hbs-ctx-link-btn"
                                    onClick={() => {
                                      void openMemory({
                                        workspacePath: folder.workspacePath,
                                        relativePath: '.hongbaoshu/memory/MEMORY.md',
                                      }).catch((failure) => setError(String(failure)))
                                    }}
                                  >
                                    {t('projectMemory.currentFile')}
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}

                <div className="hbs-ctx-group">
                  <button type="button" className="hbs-ctx-group-head" onClick={() => toggleGroup('workspace')}>
                    <span className="hbs-ctx-group-left">
                      {opened.workspace ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <FolderOpen size={14} />
                      <span className="hbs-ctx-group-name">{uiText('工作区上下文与资料')}</span>
                      <span className="hbs-ctx-group-sub">
                        {uiText('{{folders}} 个目录 · {{docs}} 项固定资料', {
                          folders: folders.length,
                          docs: pinnedDocs.length,
                        })}
                      </span>
                    </span>
                    <span className="hbs-ctx-group-right">
                      {formatLedgerTokens(breakdown.workspaceInstructionsTokens + breakdown.documentTokens)}
                    </span>
                  </button>
                  {opened.workspace && (
                    <div className="hbs-ctx-group-items">
                      {folders.map((folder) => (
                        <div key={folder.path} className="hbs-ctx-row">
                          <span className="hbs-ctx-row-main">
                            <span className="hbs-ctx-row-name">{folder.name}</span>
                            <span className="hbs-ctx-row-sub">{folder.path}</span>
                            <span className="hbs-ctx-badge">
                              {folder.instructions.present
                                ? uiText('工程约定 · {{file}} ({{tokens}})', {
                                    file: folder.instructions.fileName ?? 'AGENTS.md',
                                    tokens: formatLedgerTokens(folder.instructions.estimatedTokens),
                                  })
                                : uiText('未配置 AGENTS.md')}
                            </span>
                          </span>
                          {folder.instructions.present && folder.instructions.content && (
                            <button
                              type="button"
                              className="hbs-ctx-link-btn"
                              onClick={() => openTextSubview(
                                `${folder.name} · ${folder.instructions.fileName ?? 'AGENTS.md'}`,
                                folder.instructions.content!,
                                { markdown: true },
                              )}
                            >
                              {uiText('查看约定')}
                            </button>
                          )}
                        </div>
                      ))}
                      {pinnedDocs.map((doc) => (
                        <div key={`${doc.workspacePath ?? ''}:${doc.path}`} className="hbs-ctx-row">
                          <span className="hbs-ctx-row-main">
                            <span className="hbs-ctx-row-name">{doc.path}</span>
                            <span className="hbs-ctx-badge">{doc.missing ? uiText('不可用') : uiText('固定资料')}</span>
                          </span>
                          {doc.workspacePath && !doc.missing && (
                            <button
                              type="button"
                              className="hbs-ctx-link-btn"
                              onClick={() => openPinnedDocument(doc.path, doc.workspacePath)}
                            >
                              {uiText('打开文件')}
                            </button>
                          )}
                        </div>
                      ))}
                      {folders.length === 0 && pinnedDocs.length === 0 && (
                        <div style={{ padding: '4px 6px', fontSize: 12, color: 'var(--text-faint)' }}>
                          {isDraftNode
                            ? uiText('当前工作区尚未绑定目录或固定资料。')
                            : uiText('当前会话未绑定工作区目录或固定资料。')}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {(() => {
                  const effectiveSegments: readonly EffectivePromptSegment[] | null = isDraftNode
                    ? (draftPromptPreview?.effectivePromptSegments ?? null)
                    : (ledger?.prompt.effectivePromptSegments ?? null)
                  const legacyBlocks = !isDraftNode && effectiveSegments === null ? (ledger?.prompt.blocks ?? []) : []
                  const segmentCount = effectiveSegments ? effectiveSegments.length : legacyBlocks.length
                  const promptGroupTokens = isDraftNode
                    ? (draftPromptPreview?.estimatedSystemPromptTokens ?? 0)
                    : breakdown.systemPromptTokens
                  const promptGroupSubtitle = isDraftNode
                    ? uiText('草稿实时预载 · {{count}} 项', { count: segmentCount })
                    : ledger?.prompt.segmentBasis === 'sampled'
                      ? uiText('实测采样 · {{count}} 项', { count: segmentCount })
                      : ledger?.prompt.segmentBasis === 'configuration'
                        ? uiText('当前配置 · {{count}} 项', { count: segmentCount })
                        : uiText('{{count}} 项', { count: segmentCount })

                  const formatSegmentMeta = (segment: EffectivePromptSegment): string => {
                    const parts: string[] = []
                    if (segment.category === 'model-tuning') {
                      if (segment.family) {
                        parts.push(uiText('家族适配 · {{family}}', {
                          family: MODEL_FAMILY_DISPLAY_NAMES[segment.family.toLowerCase()] ?? segment.family,
                        }))
                      }
                      if (segment.matchedRules && segment.matchedRules.length > 0) {
                        parts.push(uiText('已命中 {{count}} 条规则', { count: segment.matchedRules.length }))
                      }
                    } else if ((segment.category === 'scene-contract' || segment.category === 'plugin-context') && segment.scene) {
                      const target = segment.scene.sessionProfileId ?? segment.scene.slotId
                      parts.push(target ? `${segment.scene.extensionName} · ${target}` : segment.scene.extensionName)
                    }
                    parts.push(uiText('约 {{tokens}}', { tokens: formatLedgerTokens(segment.estimatedTokens) }))
                    return parts.join(' · ')
                  }

                  const configHrefForSegment = (segment: EffectivePromptSegment): string | null => {
                    if (segment.category === 'host-policy' || segment.category === 'model-tuning') {
                      return '#/agent?section=context&dialog=runtime'
                    }
                    if (segment.category === 'persona-preset' || segment.category === 'prompt-module') {
                      return '#/agent?section=persona'
                    }
                    return null
                  }

                  return (
                    <div className="hbs-ctx-group" data-ledger-prompt-group="true">
                      <button type="button" className="hbs-ctx-group-head" onClick={() => toggleGroup('prompt')}>
                        <span className="hbs-ctx-group-left">
                          {opened.prompt ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          <span className="hbs-ctx-group-name">{uiText('系统提示与模块')}</span>
                          <span className="hbs-ctx-group-sub">{promptGroupSubtitle}</span>
                        </span>
                        <span className="hbs-ctx-group-right">{formatLedgerTokens(promptGroupTokens)}</span>
                      </button>
                      {opened.prompt && (
                        <div className="hbs-ctx-group-items">
                          {isDraftNode && draftPromptLoading && !draftPromptPreview && (
                            <div style={{ padding: '4px 6px', fontSize: 12, color: 'var(--text-faint)' }}>
                              {uiText('正在预载当前模型与场景的提示词构成…')}
                            </div>
                          )}
                          {effectiveSegments && effectiveSegments.map((segment, index) => (
                            <div
                              key={`${segment.category}:${segment.id}:${index}`}
                              className="hbs-ctx-row"
                              data-prompt-segment-id={segment.id}
                              data-prompt-segment-category={segment.category}
                            >
                              <span className="hbs-ctx-row-main">
                                <span className={`hbs-ctx-prompt-badge is-${segment.category}`}>
                                  {uiText(PROMPT_CATEGORY_LABELS[segment.category] ?? segment.category)}
                                </span>
                                <span className="hbs-ctx-row-name">{segment.title}</span>
                                <span className="hbs-ctx-row-sub">{formatSegmentMeta(segment)}</span>
                              </span>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                                {(() => {
                                  const href = configHrefForSegment(segment)
                                  return href ? (
                                    <a
                                      href={href}
                                      className="hbs-ctx-link-btn"
                                      style={{ textDecoration: 'none' }}
                                      onClick={closeLedgerDialog}
                                    >
                                      {uiText('去配置')}
                                    </a>
                                  ) : null
                                })()}
                                <button
                                  type="button"
                                  className="hbs-ctx-link-btn"
                                  onClick={() => openTextSubview(segment.title, segment.content, { markdown: true })}
                                >
                                  {uiText('查看原文')}
                                </button>
                              </div>
                            </div>
                          ))}
                          {!effectiveSegments && legacyBlocks.map((block) => (
                            <div key={block.id} className="hbs-ctx-row">
                              <span className="hbs-ctx-row-main">
                                <span className="hbs-ctx-row-name">{block.title}</span>
                                <span className="hbs-ctx-row-sub">{uiText('约 {{tokens}}', { tokens: formatLedgerTokens(block.estimatedTokens) })}</span>
                              </span>
                              <button type="button" className="hbs-ctx-link-btn" onClick={() => { void readPromptModule(block) }}>
                                {uiText('查看原文')}
                              </button>
                            </div>
                          ))}
                          {isDraftNode && (draftPromptPreview?.pendingPromptBlockIds.length ?? 0) > 0 && (
                            <div style={{ padding: '4px 6px', fontSize: 11.5, color: 'var(--text-faint)' }}>
                              {uiText('部分动态块（如本轮权限）将在发送时按工作区授权生成。')}
                            </div>
                          )}
                          {isDraftNode && (draftPromptPreview?.diagnostics ?? []).map((issue, idx) => (
                            <div key={`${issue.source}:${idx}`} style={{ padding: '4px 6px', fontSize: 11.5, color: 'var(--warning)' }}>
                              {`${issue.source}: ${issue.message}`}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })()}

                {!isDraftNode && (
                  <>
                    <div className="hbs-ctx-group">
                      <button type="button" className="hbs-ctx-group-head" onClick={() => toggleGroup('tools')}>
                        <span className="hbs-ctx-group-left">
                          {opened.tools ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          <span className="hbs-ctx-group-name">{uiText('工具定义')}</span>
                          <span className="hbs-ctx-group-sub">
                            {ledger?.tools.requestSnapshot
                              ? uiText('最近一次模型请求 · {{count}} 项', { count: ledger.tools.requestSnapshot.tools.length })
                              : uiText('尚无保留的模型请求')}
                          </span>
                        </span>
                        <span className="hbs-ctx-group-right">{formatLedgerTokens(breakdown.toolsTokens)}</span>
                      </button>
                      {opened.tools && (
                        <div className="hbs-ctx-group-items">
                          {(ledger?.tools.requestSnapshot?.tools ?? []).map(({ name, revision }) => (
                            <div key={name} className="hbs-ctx-row">
                              <span className="hbs-ctx-row-main">
                                <span className="hbs-ctx-row-name">{`${localizeTool(name, t).label} · ${name}`}</span>
                              </span>
                              {sessionId && (
                                <button
                                  type="button"
                                  className="hbs-ctx-link-btn"
                                  onClick={() => {
                                    void readRuntimeOriginal(
                                      { kind: 'tool-definition', sessionId, name, expectedRevision: revision },
                                      name,
                                    )
                                  }}
                                >
                                  {uiText('查看原文')}
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="hbs-ctx-group">
                      <button type="button" className="hbs-ctx-group-head" onClick={() => toggleGroup('results')}>
                        <span className="hbs-ctx-group-left">
                          {opened.results ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          <span className="hbs-ctx-group-name">{uiText('活跃对话与工具结果')}</span>
                          <span className="hbs-ctx-group-sub">
                            {uiText('活跃 {{active}} 条 / 累计 {{total}} 条', {
                              active: activeWindow?.visibleMessageCount ?? messages.length,
                              total: ledger?.session.messageCount ?? messages.length,
                            })}
                          </span>
                        </span>
                        <span className="hbs-ctx-group-right">
                          {formatLedgerTokens(breakdown.conversationTokens + breakdown.toolResultTokens)}
                        </span>
                      </button>
                      {opened.results && (
                        <div className="hbs-ctx-group-items">
                          {activeWindow && activeWindow.firstVisibleMessageId && (
                            <div className="hbs-ctx-row">
                              <span className="hbs-ctx-row-main">
                                <span className="hbs-ctx-row-name">{uiText('当前未压缩活跃正文')}</span>
                                <span className="hbs-ctx-row-sub">
                                  {uiText('序号 #{{start}} 起 · 约 {{tokens}}', {
                                    start: activeWindow.afterSequence + 1,
                                    tokens: formatLedgerTokens(breakdown.conversationTokens),
                                  })}
                                </span>
                              </span>
                              <button
                                type="button"
                                className="hbs-ctx-link-btn"
                                onClick={() => {
                                  void loadRangePage({
                                    title: uiText('当前活跃区间（#{{start}} 起）', { start: activeWindow.afterSequence + 1 }),
                                    startSequence: activeWindow.afterSequence + 1,
                                    endSequence: Number.MAX_SAFE_INTEGER,
                                    firstMessageId: activeWindow.firstVisibleMessageId,
                                    lastMessageId: activeWindow.lastVisibleMessageId,
                                  })
                                }}
                              >
                                {uiText('翻阅活跃对话')}
                              </button>
                            </div>
                          )}
                          {activeToolCalls.map((call) => (
                            <div key={`${call.messageId}:${call.callId}`} className="hbs-ctx-row">
                              <span className="hbs-ctx-row-main">
                                <span className="hbs-ctx-row-name">{`${localizeTool(call.name, t).label} · ${call.name}`}</span>
                              </span>
                              {call.hasResult && sessionId && (
                                <button
                                  type="button"
                                  className="hbs-ctx-link-btn"
                                  onClick={() => {
                                    void readRuntimeOriginal(
                                      { kind: 'tool-result', sessionId, messageId: call.messageId, toolCallId: call.callId },
                                      call.name,
                                    )
                                  }}
                                >
                                  {uiText('查看原文')}
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </>
            ) : isDraftNode ? (
              <div className="hbs-ctx-timeline" data-compaction-timeline="true">
                <div style={{ fontSize: 12.5, color: 'var(--text-faint)', padding: '8px 4px' }}>
                  {uiText('当前为新对话草稿，尚未发送消息，暂无历史对话与压缩检查点。')}
                </div>
              </div>
            ) : (
              <div className="hbs-ctx-timeline" data-compaction-timeline="true">
                {ledger?.contextPolicy.compactionPrompt && (
                  <div className="hbs-ctx-checkpoint-card">
                    <div className="hbs-ctx-checkpoint-head">
                      <span className="hbs-ctx-checkpoint-meta">
                        <span className="hbs-ctx-badge">
                          {ledger.contextPolicy.compactionPrompt.mode === 'sliding_window'
                            ? uiText('滑动窗口')
                            : ledger.contextPolicy.compactionPrompt.mode === 'plugin_managed'
                              ? uiText('插件托管')
                              : uiText('自动摘要')}
                        </span>
                        <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
                          {uiText('生效压缩提示词')} · {ledger.contextPolicy.compactionPrompt.title}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="hbs-ctx-link-btn"
                        onClick={() => openTextSubview(
                          ledger.contextPolicy.compactionPrompt!.title,
                          ledger.contextPolicy.compactionPrompt!.instruction,
                          { markdown: true },
                        )}
                      >
                        {uiText('查看压缩提示词')}
                      </button>
                    </div>
                  </div>
                )}
                {ledger?.lineage?.parentSessionId && (
                  <div className="hbs-ctx-checkpoint-card">
                    <div className="hbs-ctx-checkpoint-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <GitBranch size={14} />
                        <strong style={{ fontSize: 13 }}>{uiText('分叉来源')}</strong>
                        {ledger.lineage.branchBoundarySequence !== null && (
                          <span className="hbs-ctx-badge is-accent">
                            {uiText('分叉点 #{{seq}}', { seq: ledger.lineage.branchBoundarySequence })}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="hbs-ctx-link-btn"
                        onClick={() => setLedgerDialogSession(ledger.lineage!.parentSessionId)}
                      >
                        {uiText('查看父会话账本')}
                      </button>
                    </div>
                  </div>
                )}

                {checkpoints.map(renderCheckpointCard)}

                <div className="hbs-ctx-checkpoint-card is-active-tail">
                  <div className="hbs-ctx-checkpoint-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <strong style={{ fontSize: 13 }}>{uiText('当前未压缩活跃区间')}</strong>
                      <span className="hbs-ctx-badge is-accent">{uiText('实时送入模型')}</span>
                    </div>
                    <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      {uiText('正文 {{conv}} · 工具结果 {{tool}}', {
                        conv: formatLedgerTokens(breakdown.conversationTokens),
                        tool: formatLedgerTokens(breakdown.toolResultTokens),
                      })}
                    </span>
                  </div>
                  <div className="hbs-ctx-checkpoint-meta">
                    <span>
                      {uiText('序号 #{{start}} 起 · 共 {{count}} 条活跃记录（会话总计 {{total}} 条）', {
                        start: (activeWindow?.afterSequence ?? 0) + 1,
                        count: activeWindow?.visibleMessageCount ?? messages.length,
                        total: ledger?.session.messageCount ?? messages.length,
                      })}
                    </span>
                  </div>
                  {activeWindow?.firstVisibleMessageId && (
                    <div className="hbs-ctx-checkpoint-actions">
                      <button
                        type="button"
                        className="hbs-ctx-btn"
                        onClick={() => {
                          void loadRangePage({
                            title: uiText('当前活跃区间（#{{start}} 起）', { start: activeWindow.afterSequence + 1 }),
                            startSequence: activeWindow.afterSequence + 1,
                            endSequence: Number.MAX_SAFE_INTEGER,
                            firstMessageId: activeWindow.firstVisibleMessageId,
                            lastMessageId: activeWindow.lastVisibleMessageId,
                          })
                        }}
                      >
                        {uiText('按需翻阅活跃区间')}
                      </button>
                    </div>
                  )}
                </div>

                {checkpoints.length === 0 && (
                  <div style={{ fontSize: 12, color: 'var(--text-faint)', padding: '2px 4px' }}>
                    {uiText('此会话尚未产生历史压缩检查点，全部对话均位于当前活跃区间内。')}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>,
    document.body,
  )
}
