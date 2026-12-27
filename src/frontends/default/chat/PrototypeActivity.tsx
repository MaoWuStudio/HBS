// SPDX-License-Identifier: MPL-2.0
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { isFileBatchTool } from '@/features/chat/message-list/fileBatchPresentation'
import { localizeTool } from '@shared/tools/toolUserPresentation'
import { readToolCallDisplayData, readToolCallProjectMemory } from '@shared/runtime/readback/toolCallDisplay'
import { classifyToolCallDiagnosticSurface, isNonFaultToolSettlement } from '@shared/diagnostics/toolFaultClassification'
import { DiagnosticExportButton } from '@/components/common/DiagnosticExportButton'
import { providerToolCallIdentityKey } from '@shared/providers/providerToolCallReference'
import { readFileBatchResult } from '@shared/workspace/fileBatchOperations'
import { ProjectMemoryFileLink } from './ProjectMemoryActivity'
import { MessagePresentationScope, useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import { lazy, Suspense, useContext, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { useApprovalReviewLookup } from '@/features/chat/message-list/ApprovalReviewContext'
import { readCommandIsolationFailure } from '@/features/runtime/windowsCommandSandboxDiagnosticsDisplay'
import type { ContextCompactionFold, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import type { WebSource } from '@shared/runtime/readback/webSources'
import type { RuntimeTodoProgressRow } from '@shared/runtime/runtimeTodos'
import type { ThinkingDisplayMode } from '@/app/workbenchStoreTypes'
import type { ActivityTimelineItem, ChatRenderPart } from '@/features/chat/activity/chatRenderParts'
import { mcpActivityIdentity } from '@/features/chat/activity/mcpActivityIdentity'
import { activityItemIdentity, coalesceCommandPollTimelineItems, consecutiveMcpRailItems, groupActivityRenderSteps, groupCallsBySamplingStep, nextActivityPresentationKey } from '@/features/chat/activity/activityDisplayGrouping'
import { runtimeActivityKind, describeActivityRun, describeActivityStep, describeCompletedViewImages, describePendingToolTitle, type ActivityRunKind } from '@/features/chat/activity/activityRunSummary'
import { browserRecordingReceipt, describeToolProgress, isRunningToolCall, parseToolResultRecord, readMcpReissueCount } from '@/features/chat/message-list/toolCallPresentation'
import { useI18n } from '@/i18n/I18nProvider'
import { buildRuntimeTodoToolPreview, pickRuntimeTodoCurrentRow, RUNTIME_TODO_MARKS } from '@/features/chat/activity/runtimeTodoActivityPreview'
import { getRuntimeCapabilityItemState, summarizeRuntimeCapabilityShortLine } from '@/features/runtime/runtimeCapabilityShortLine'
import { TranscriptStepWindow } from './TranscriptRegionWindow'
import { ThinkingTemplate } from '../templates/ThinkingTemplate'
import { ActivityTemplate } from '../templates/ActivityTemplate'
import { ActivityStepTemplate } from '../templates/ActivityStepTemplate'
import type { ActivityTodoRow } from '../templates/ActivityTodoTemplate'
import { PrototypeMarkdown } from '../content/PrototypeMarkdown'
import { PrototypeCodeBlock } from '../content/PrototypeCodeBlock'
import { PrototypeSourceStack } from '../content/PrototypeSources'
import { PROTOTYPE_ICONS } from '../prototypePresentation'
import { useWorkbenchFileActionsOptional } from '../workbench/WorkbenchFileActions'
import { describeCompletedStepMeta, extractStepEditSnapshot, PrototypeToolStepReadback } from './PrototypeToolStepReadback'
import { PrototypeArtifactActivityPreview } from './PrototypeArtifactActivity'
import { storedDeliveryHandle } from '@/features/chat/attachments/storedMediaDelivery'
import { ArtifactTurnContext } from '../content/PrototypeArtifacts'
import { SentMediaDeliveries } from '../content/SentMediaDeliveries'
import { PrototypeViewImageStrip } from './PrototypeViewImageActivity'
import { usePrototypeText } from '@/i18n/usePrototypeText'
const ProviderIncompleteNotice = lazy(() => import('@/features/chat/components/ProviderIncompleteNotice').then(module => ({ default: module.ProviderIncompleteNotice })))
const TurnErrorNotice = lazy(() => import('@/features/chat/components/TurnErrorNotice').then(module => ({ default: module.TurnErrorNotice })))
const ActivityTodoTemplate = lazy(() => import('../templates/ActivityTodoTemplate').then(module => ({ default: module.ActivityTodoTemplate })))
const ProviderActivityDetails = lazy(() => import('@/features/chat/components/ProviderActivity').then(module => ({ default: module.ProviderActivityDetails })))
import { describeProviderActivity, providerActivityIsRunning } from '@/features/chat/activity/providerActivityPresentation'
import { useAgentTasks, openAgentTask, openStageWorkflow } from '@/features/agent/useAgentTasks'
import { useStageWorkflows } from '@/features/agent/useStageWorkflows'
import { isStageWorkflowTool, stageWorkflowForCall, isStageWorkflowWorking, isStageWorkflowActive } from '@/features/agent/stageWorkflowPresentation'
import { isAsyncTaskActivityTool, isAgentTaskTool, agentTaskForCall, agentTaskStatusKey, isAgentTaskWorking } from '@/features/agent/agentTaskPresentation'
import { UPDATE_SETTINGS_TOOL_NAME } from '@shared/settings/settingsOperations'
import { MANAGE_PLUGINS_TOOL_NAME } from '@shared/contracts/pluginManagement'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { browserControllerMatchesCall, isBrowserTool } from '@/features/browser/browserToolPresentation'
import { browserPageViews, useBrowserPageState } from '@/features/browser/browserPageState'
const DesktopActivity = lazy(() => import('./DesktopActivity').then(module => ({ default: module.DesktopActivity })))
const BrowserActivityLinks = lazy(() => import('./BrowserActivityLinks').then(module => ({ default: module.BrowserActivityLinks })))
const PrototypeSettingsChangeStep = lazy(() => import('./PrototypeSettingsChange').then((module) => ({ default: module.PrototypeSettingsChangeStep })))
const NativeWorkflowCard = lazy(() => import('../workbench/NativeWorkflowCard').then(module => ({ default: module.NativeWorkflowCard })))
const SettingsChangeActions = lazy(() => import('./PrototypeSettingsChange').then((module) => ({ default: module.SettingsChangeActions })))
const PluginManagementActions = lazy(() => import('./PrototypePluginActions').then((module) => ({ default: module.PluginManagementActions })))
const PrototypeFileBatchStep = lazy(() => import('./PrototypeFileBatch').then((module) => ({ default: module.PrototypeFileBatchStep })))
const FileBatchActions = lazy(() => import('./PrototypeFileBatch').then((module) => ({ default: module.FileBatchActions })))
const ApprovalReviewStep = lazy(() => import('@/features/chat/message-list/ApprovalReviewDetails').then(module => ({ default: module.ApprovalReviewStep })))

export function PrototypeActivityFold({ title, thinking = false, icon = 'tools', defaultOpen = false, children }: { title: ReactNode; thinking?: boolean; icon?: keyof typeof PROTOTYPE_ICONS; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useMessagePresentationState('fold', defaultOpen)
  if (thinking) return <ThinkingTemplate values={{ thinkingTitle: title, thinkOpen: open, thinkRot: open ? '90deg' : '0deg', toggleThink: () => setOpen(!open) }} slots={{ Body: children }} />
  return <ActivityTemplate values={{ runAggText: title, activityIcon1: PROTOTYPE_ICONS[icon][0], activityIcon2: PROTOTYPE_ICONS[icon][1], runAggOpen: open, runAggRot: open ? '90deg' : '0deg', toggleRunAgg: () => setOpen(!open) }} slots={{ Body: children }} />
}

/** 展开后的一条子行：跟父行同一套语义，只是降一档字色、缩在导轨里。 */
function PrototypeActivityStep({ icon, title, mono, meta, sweep = false, defaultOpen = false, onHoverEnter, onHoverLeave, children }: { icon: keyof typeof PROTOTYPE_ICONS; title: ReactNode; mono?: string; meta?: ReactNode; sweep?: boolean; defaultOpen?: boolean; onHoverEnter?: (event: ReactMouseEvent<HTMLElement>) => void; onHoverLeave?: () => void; children?: ReactNode }) {
  const uiText = usePrototypeText()
  const [open, setOpen] = useMessagePresentationState('step', defaultOpen)
  const expandable = Boolean(children)
  const node = <ActivityStepTemplate
    values={{
      stepIcon1: PROTOTYPE_ICONS[icon][0], stepIcon2: PROTOTYPE_ICONS[icon][1],
      stepText: title, stepMono: mono, stepMonoOn: Boolean(mono), stepLabelFlex: mono ? 'none' : '1 1 0',
      stepMeta: meta,
      stepSweepOn: sweep, stepExpandable: expandable,
      stepOpen: expandable && open, stepRot: open ? '90deg' : '0deg',
      stepTitle: expandable ? uiText('展开这一步的执行明细') : undefined,
      stepClick: () => { onHoverLeave?.(); setOpen((value) => !value) },
    }}
    slots={{ Body: children }}
  />
  if (!onHoverEnter && !onHoverLeave) return node
  return <div onMouseEnter={open ? undefined : onHoverEnter} onMouseLeave={onHoverLeave}>{node}</div>
}

/** 折叠行图标：有思考用大脑，否则跟第一项工具的类别。 */
const RUN_ICONS: Record<ActivityRunKind, keyof typeof PROTOTYPE_ICONS> = {
  model3d: 'model3d',
  thinking: 'context', read: 'read', image: 'image', video: 'video', media: 'video', search: 'search', edit: 'edit', delete: 'trash', voice: 'voice',
  web: 'web', browser: 'web', 'computer-use': 'window', command: 'command', plan: 'planIco', todo: 'todo',
  compaction: 'compact', delivery: 'fileVer', runtime: 'tools', workflow: 'workflow', agent: 'delegate',
  'project-memory': 'memory', skill: 'skills', clarify: 'conversation', mcp: 'mcp', goal: 'goal', schedule: 'schedule', settings: 'settings',
}
/** 展开的混合活动里，思考原文沿用思考模板的引述样式，跟工具行区分开。 */
const THINKING_QUOTE_STYLE = { margin: '2px 0', padding: '8px 12px', borderLeft: '2px solid var(--border-strong)', fontSize: '12.5px', lineHeight: 1.8, color: 'var(--text-tertiary)' } as const
/** 明细里的一行说明，不加按钮或胶囊。 */
const MCP_REISSUE_NOTE_STYLE = { margin: '2px 0 6px', fontSize: '12.5px', lineHeight: 1.6, color: 'var(--text-tertiary)' } as const

function buildTodoRows(rows: readonly RuntimeTodoProgressRow[]): ActivityTodoRow[] {
  return rows.map((row) => {
    const mark = RUNTIME_TODO_MARKS[row.status]
    // 失败与受阻在标题后补一个字，这样不靠颜色也能和「跳过」分开。
    const suffix = row.status === 'failed' || row.status === 'blocked' ? ` · ${row.label}` : ''
    return { mark: mark.mark, color: mark.color, deco: mark.struck ? 'line-through' : 'none', text: `${row.title}${suffix}` }
  })
}

/**
 * 待办子行：X/N 加上「现在做到哪一项」，展开才是当时那份快照；只读，不做复选框。
 *
 * W14.2 起清单不再铺开成伴随预览，所以这一行是收起状态下唯一还看得见清单内容的地方——
 * 只报 X/N 就等于把细节全藏进一次点击后面了。
 */
function PrototypeTodoStep({ call }: { call: ToolCall }) {
  const { t, locale } = useI18n()
  const preview = buildRuntimeTodoToolPreview(call, locale)
  const step = describeActivityStep(call, t)
  if (!preview || preview.rows.length === 0) {
    return <PrototypeActivityStep icon="todo" title={call.status === 'failed' ? step.failed : step.completed} />
  }
  const total = preview.rows.length
  const completed = preview.rows.filter((row) => row.status === 'completed').length
  const current = pickRuntimeTodoCurrentRow(preview.rows)
  const title = completed === total
    ? t('messageList.toolActivity.completedTodoAll', { completed, total })
    : current
      ? t('messageList.toolActivity.completedTodoProgressCurrent', { completed, total, current: current.title })
      : t('messageList.toolActivity.completedTodoProgress', { completed, total })
  return <PrototypeActivityStep icon="todo" title={title}>
    <Suspense fallback={null}><ActivityTodoTemplate values={{ todoRows: buildTodoRows(preview.rows) }} /></Suspense>
  </PrototypeActivityStep>
}

function hasToolFailure(call: ToolCall) {
  if (call.status !== 'failed') return false
  return !isNonFaultToolSettlement(readToolCallDisplayData(call.displayJson)?.settlement)
}

function isHostDefectToolCall(call: ToolCall, allCalls: readonly ToolCall[]) {
  return classifyToolCallDiagnosticSurface(call, allCalls).severity === 'host_defect'
}

function toolExport(call: ToolCall, sessionId?: string) {
  const ref = call.providerToolCallRef
  return <DiagnosticExportButton target={{ kind: 'tool', sessionId, tool: call.name, callId: call.id,
    transcriptKey: ref?.transcriptKey, modelTurn: ref?.turnSequence }} />
}

function withToolExport(step: ReactNode, call: ToolCall, allCalls: readonly ToolCall[], sessionId?: string) {
  return isHostDefectToolCall(call, allCalls)
    ? <div className="hbs-failed-tool-row"><div>{step}</div>{toolExport(call, sessionId)}</div>
    : step
}

function PrototypeToolStep({ call, workspaceRoot, childCalls }: { call: ToolCall; workspaceRoot?: string; childCalls?: readonly ToolCall[] }) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const fileActions = useWorkbenchFileActionsOptional()
  const step = describeActivityStep(call, t)
  const running = isRunningToolCall(call)
  const pendingPresentation = call.status === 'pending' ? describePendingToolTitle(step, t) : undefined
  const derivedScriptTitle = !running && call.status === 'completed'
    && !step.concrete
    && resolveBuiltinToolLogicalName(call.name) === 'run_code'
    && childCalls && childCalls.length > 0
    ? describeActivityRun([{ type: 'tool-group', key: call.id, toolCalls: [...childCalls] }], t).title
    : undefined
  const title = pendingPresentation
    ? pendingPresentation.title
    : call.status === 'failed'
      ? step.failed
      : running
        ? step.runningTitle ?? step.running
        : derivedScriptTitle || step.completedTitle || step.completed
  const detail = call.result ?? call.argumentsJson ?? JSON.stringify(call.arguments, null, 2)
  const reissued = readMcpReissueCount(call.result)
  const review = useApprovalReviewLookup()(call)
  const isolationFailure = readCommandIsolationFailure(call)
  const memory = readToolCallProjectMemory(call.displayJson)
  const isPluginCall = resolveBuiltinToolLogicalName(call.name) === MANAGE_PLUGINS_TOOL_NAME
  const isolationLabel = isolationFailure ? uiText('命令隔离没准备好 · 未执行') : undefined
  const completedMeta = describeCompletedStepMeta(call, t, uiText)
  const editSnapshot = step.kind === 'edit' && call.status === 'completed' ? extractStepEditSnapshot(call) : undefined
  const canHoverEditSnapshot = Boolean(fileActions && editSnapshot?.path && (editSnapshot.frozenDiff || workspaceRoot))
  if (review) return <Suspense fallback={<PrototypeActivityStep icon={RUN_ICONS[step.kind]} title={title} mono={step.mono} />}><div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}><div style={{ flex: 1, minWidth: 0 }}><ApprovalReviewStep key={review.requestId} review={review} title={isolationFailure ? uiText('运行命令') : review.state === 'allowed' ? title : step.kind === 'command' ? uiText('运行命令') : step.mcp ? step.target : localizeTool(call.name, t).label} mono={step.mono} prefix={isolationLabel} icon={RUN_ICONS[step.kind]}>{review.state === 'allowed' && detail ? <PrototypeToolStepReadback call={call} workspaceRoot={workspaceRoot} /> : null}</ApprovalReviewStep></div>{isPluginCall && <PluginManagementActions call={call} />}</div></Suspense>
  const stepNode = <PrototypeActivityStep
    icon={RUN_ICONS[step.kind]}
    title={isolationFailure ? uiText('运行命令') : title}
    meta={isolationLabel ?? describeToolProgress(call, t) ?? completedMeta}
    mono={pendingPresentation ? pendingPresentation.mono : step.mono}
    sweep={running && (call.status !== 'pending' || pendingPresentation?.hasSpecificTitle === true)}
    onHoverEnter={canHoverEditSnapshot ? (event) => {
      fileActions!.hover(
        { workspacePath: workspaceRoot ?? '', relativePath: editSnapshot!.path! },
        event,
        editSnapshot!.frozenDiff ? { frozenDiff: editSnapshot!.frozenDiff } : undefined,
      )
    } : undefined}
    onHoverLeave={canHoverEditSnapshot ? () => fileActions!.leave() : undefined}
  >{detail || memory ? <>
    {isolationFailure && <div style={MCP_REISSUE_NOTE_STYLE}>{isolationFailure}</div>}
    {reissued ? <div style={MCP_REISSUE_NOTE_STYLE}>{t('messageList.mcp.reissued', { count: reissued })}</div> : null}
    {detail && <PrototypeToolStepReadback call={call} workspaceRoot={workspaceRoot} />}
    {memory && <ProjectMemoryFileLink source={{ workspacePath: memory.workspacePath, relativePath: memory.relativePath }} />}
  </> : undefined}</PrototypeActivityStep>
  if (!isPluginCall) return stepNode
  return <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
    <div style={{ flex: 1, minWidth: 0 }}>{stepNode}</div>
    <Suspense fallback={null}><PluginManagementActions call={call} /></Suspense>
  </div>
}

function StageWorkflowActivityStep({ call, sessionId, workspaceRoot }: { call: ToolCall; sessionId?: string; workspaceRoot?: string }) {
  const { t } = useI18n()
  const state = useStageWorkflows(sessionId), workflow = stageWorkflowForCall(call, state.workflows)
  if (!workflow || call.status === 'failed') return <PrototypeToolStep call={call} workspaceRoot={workspaceRoot} />
  const icon = PROTOTYPE_ICONS.workflow
  return <ActivityStepTemplate values={{ stepIcon1: icon[0], stepIcon2: icon[1], stepText: `${workflow.definition.title} · ${t(`prototype.workflow.status.${workflow.status}`)}`,
    stepLabelFlex: '1 1 0', stepMonoOn: false, stepSweepOn: isStageWorkflowWorking(workflow), stepExpandable: true, stepOpen: false, stepRot: '0deg',
    stepTitle: t('prototype.workflow.view'), stepClick: () => openStageWorkflow(workflow.rootSessionId, workflow.id) }} />
}

function AgentTaskActivityStep({ call, sessionId, workspaceRoot }: { call: ToolCall; sessionId?: string; workspaceRoot?: string }) {
  const { t } = useI18n()
  const state = useAgentTasks(sessionId)
  const task = agentTaskForCall(call, state.tasks)
  if (!task || call.status === 'failed') return <PrototypeToolStep call={call} workspaceRoot={workspaceRoot} />
  const icon = PROTOTYPE_ICONS.delegate
  const operation = isAsyncTaskActivityTool(call.name) ? describeActivityStep(call, t) : undefined
  const title = operation ? isRunningToolCall(call) ? operation.running : operation.completed : `${task.title} · ${t(agentTaskStatusKey(task))}`
  return <ActivityStepTemplate values={{ stepIcon1: icon[0], stepIcon2: icon[1], stepText: title,
    stepLabelFlex: '1 1 0', stepMonoOn: false, stepSweepOn: operation ? isRunningToolCall(call) : isAgentTaskWorking(task), stepExpandable: true, stepOpen: false, stepRot: '0deg',
    stepTitle: t('prototype.agentTask.viewDetails'), stepClick: () => openAgentTask(task) }} />
}

/** 压缩摘要 / 保留 / 省略 / 恢复点拼成一段，默认收起，不铺开。 */
function compactionDetail(fold: ContextCompactionFold): string {
  return [fold.summary, ...(fold.retained ?? []), ...(fold.omitted ?? []), ...(fold.recoveryPoints ?? [])].filter(Boolean).join('\n\n')
}

function RecordingStep({ receipt, sessionId }: {
  receipt: NonNullable<ReturnType<typeof browserRecordingReceipt>>
  sessionId: string
}) {
  const { t } = useI18n()
  const text = usePrototypeText()
  const turn = useContext(ArtifactTurnContext)
  const [open, setOpen] = useMessagePresentationState('recording:' + receipt.attachmentId, false)
  const { name, durationMs, sha256, attachmentId } = receipt
  const label = t(receipt.hasAudio ? 'messageList.toolActivity.completedMediaVideo' : 'messageList.toolActivity.completedMediaClip')
  const summary = `${label} · ${(durationMs / 1000).toFixed(1)}s`
  if (turn?.sessionId && turn.sessionId !== sessionId) return null
  return <div data-hbs-recording={receipt.attachmentUri} style={{ minWidth: 0, maxWidth: '100%' }}>
    <button className="hbs-activity-1" type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      style={{ display: 'flex', alignItems: 'center', gap: 7, maxWidth: '100%', height: 26, fontSize: 12, borderRadius: 7,
        color: 'var(--text-tertiary)', paddingInline: 8, marginInlineStart: -8, cursor: 'pointer' }}>
      <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" style={{ flex: 'none' }}>
        {PROTOTYPE_ICONS.video.map(path => <path key={path} d={path} />)}
      </svg>
      <span style={{ overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', fontVariantNumeric: 'tabular-nums' }}>{summary}</span>
      <span style={{ flex: 'none', color: 'var(--text-secondary)' }}>{open ? text('收起') : text('预览')}</span>
    </button>
    {open && <SentMediaDeliveries deliveries={[storedDeliveryHandle(sessionId, attachmentId, 0, name, 'video', sha256)]}
      scope={turn?.scope ?? 'main'} visible={turn?.visible ?? true} readOnly={turn?.readOnly ?? false} pending={false} />}
  </div>
}

function ActivityRunItem({ item, quoted, workspaceRoot, sessionId, callKeys, allCalls }: { item: ActivityTimelineItem; quoted: boolean; workspaceRoot?: string; sessionId?: string; callKeys: ReadonlyMap<ToolCall, string>; allCalls: readonly ToolCall[] }) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const reviewFor = useApprovalReviewLookup()
  if (item.type === 'thinking') {
    const body = <PrototypeMarkdown content={item.content} workspaceRoot={workspaceRoot} sessionId={sessionId} inheritTypography />
    return quoted ? <div style={THINKING_QUOTE_STYLE}>{body}</div> : body
  }
  if (item.type === 'context-compaction') return <PrototypeActivityStep icon="compact" title={item.fold.title ?? uiText('上下文已压缩')}><PrototypeMarkdown content={compactionDetail(item.fold)} workspaceRoot={workspaceRoot} sessionId={sessionId} /></PrototypeActivityStep>
  if (item.type === 'runtime-capability-chain') return <TranscriptStepWindow name="runtime" rows={item.items} rowKey={entry => entry.id} renderRow={entry => <MessagePresentationScope key={entry.id} name={entry.id}><PrototypeActivityStep icon={RUN_ICONS[runtimeActivityKind(entry)]} sweep={getRuntimeCapabilityItemState(entry) === 'running'} title={summarizeRuntimeCapabilityShortLine([entry], t).label}><PrototypeCodeBlock text={JSON.stringify(entry.outputSummary ?? {}, null, 2)} language="json" /></PrototypeActivityStep></MessagePresentationScope>} />
  if (item.type === 'provider_activity') return <PrototypeActivityStep icon={item.activity.action === 'open_page' || item.activity.action === 'find_in_page' ? 'web' : 'search'} sweep={providerActivityIsRunning(item.activity)} title={describeProviderActivity(item.activity, t)}><Suspense fallback={null}><ProviderActivityDetails activity={item.activity} /></Suspense></PrototypeActivityStep>
  const calls = item.type === 'tool-call' ? [item.toolCall] : item.toolCalls
  const renderSingleCall = (call: ToolCall, indentParent = true) => {
    const recording = browserRecordingReceipt(call)
    const childCalls = resolveBuiltinToolLogicalName(call.name) === 'run_code'
      ? allCalls.filter(candidate => candidate.parentCallId === call.id)
      : undefined
    const step = recording && sessionId && !reviewFor(call)
      ? <RecordingStep receipt={recording} sessionId={sessionId} />
      : reviewFor(call) && !isFileBatchTool(call.name) && resolveBuiltinToolLogicalName(call.name) !== UPDATE_SETTINGS_TOOL_NAME ? <PrototypeToolStep key={call.id} call={call} workspaceRoot={workspaceRoot} childCalls={childCalls} /> : describeActivityStep(call, t).kind === 'todo'
      ? <PrototypeTodoStep key={call.id} call={call} />
      : isStageWorkflowTool(call.name) ? <StageWorkflowActivityStep key={call.id} call={call} workspaceRoot={workspaceRoot} sessionId={sessionId} />
        : isAgentTaskTool(call.name) ? <AgentTaskActivityStep key={call.id} call={call} workspaceRoot={workspaceRoot} sessionId={sessionId} />
          : isFileBatchTool(call.name) ? <PrototypeFileBatchStep key={call.id} call={call} review={reviewFor(call)} />
            : resolveBuiltinToolLogicalName(call.name) === UPDATE_SETTINGS_TOOL_NAME ? <PrototypeSettingsChangeStep key={call.id} call={call} sessionId={sessionId} review={reviewFor(call)} />
              : <PrototypeToolStep key={call.id} call={call} workspaceRoot={workspaceRoot} childCalls={childCalls} />
    const key = callKeys.get(call)!
    const row = withToolExport(step, call, allCalls, sessionId)
    return <MessagePresentationScope key={key} name={key}>{indentParent && call.parentCallId ? <div data-parent-tool-call-id={call.parentCallId} style={{ paddingInlineStart: 12 }}>{row}</div> : row}</MessagePresentationScope>
  }
  const windowCalls = (entries: readonly ToolCall[], indentParent = true) => <TranscriptStepWindow
    name="calls" rows={entries} rowKey={call => callKeys.get(call)!} renderRow={call => renderSingleCall(call, indentParent)}
  />
  const grouped = groupActivityRenderSteps(calls, (call) => {
    const review = reviewFor(call)
    return Boolean(
      hasToolFailure(call)
      || review && (review.state !== 'allowed' || review.circuit || !mcpActivityIdentity(call))
      || isStageWorkflowTool(call.name)
      || isAgentTaskTool(call.name)
      || isFileBatchTool(call.name)
      || resolveBuiltinToolLogicalName(call.name) === UPDATE_SETTINGS_TOOL_NAME
      || resolveBuiltinToolLogicalName(call.name) === MANAGE_PLUGINS_TOOL_NAME
      || describeActivityStep(call, t).kind === 'todo')
  })
  return <Suspense fallback={null}><TranscriptStepWindow name="groups" rows={grouped}
    rowKey={entry => callKeys.get(entry.kind === 'single' ? entry.call : entry.calls[0]!)!}
    renderRow={entry => {
    if (entry.kind === 'single') return renderSingleCall(entry.call)
    const key = `${entry.kind}:${callKeys.get(entry.calls[0]!)}`
    if (entry.kind === 'mcp-batch') {
      const step = describeActivityStep(entry.calls[0]!, t)
      const identity = step.mcp!
      return <MessagePresentationScope key={key} name={key}>
        <PrototypeActivityStep icon="mcp" title={t('messageList.action.mcpBatch', { server: identity.serverName, tool: identity.toolName, count: entry.calls.length })}>
          <div style={{ paddingInlineStart: 14 }}>{windowCalls(entry.calls)}</div>
        </PrototypeActivityStep>
      </MessagePresentationScope>
    }
    if (entry.kind === 'image-batch') {
      const parentCallId = entry.calls[0]?.parentCallId
      const running = entry.calls.filter(isRunningToolCall)
      const batchTitle = running.length > 1
        ? t('messageList.toolActivity.runningViewImageMany', { count: running.length })
        : running[0]
          ? describeActivityStep(running[0], t).running
          : describeCompletedViewImages(entry.calls.map(call => describeActivityStep(call, t)), t)
      const step = (
        <PrototypeActivityStep icon="image" title={batchTitle} sweep={running.length > 0} defaultOpen>
          <PrototypeViewImageStrip calls={entry.calls} workspaceRoot={workspaceRoot} sessionId={sessionId} />
        </PrototypeActivityStep>
      )
      return (
        <MessagePresentationScope key={key} name={key}>
          {parentCallId ? <div data-parent-tool-call-id={parentCallId} style={{ paddingInlineStart: 12 }}>{step}</div> : step}
        </MessagePresentationScope>
      )
    }
    if (entry.kind === 'generate-image-batch' || entry.kind === 'delivery-batch') {
      const parentCallId = entry.calls[0]?.parentCallId
      const running = entry.calls.filter(isRunningToolCall)
      const isGenerateBatch = entry.kind === 'generate-image-batch'
      const single = entry.calls.length === 1 ? entry.calls[0]! : undefined
      const singleStep = single ? describeActivityStep(single, t) : undefined
      const singlePending = single?.status === 'pending' && singleStep ? describePendingToolTitle(singleStep, t) : undefined
      const batchTitle = single && singleStep
        ? singlePending
          ? singlePending.title
          : running.length > 0
            ? singleStep.runningTitle ?? singleStep.running
            : singleStep.completedTitle ?? singleStep.completed
        : isGenerateBatch
          ? running.length > 1
            ? t('messageList.toolActivity.runningImageGenerationMany', { count: running.length })
            : running[0]
              ? (running[0].status === 'pending'
                ? describePendingToolTitle(describeActivityStep(running[0], t), t).title
                : describeActivityStep(running[0], t).running)
              : t('messageList.toolActivity.completedImageGenerationMany', { count: entry.calls.length })
          : running[0]
            ? describeActivityStep(running[0], t).running
            : t('messageList.toolActivity.completedDeliveryBatch', { count: entry.calls.length })
      const sweep = single
        ? running.length > 0 && (single.status !== 'pending' || singlePending?.hasSpecificTitle === true)
        : running.length > 0
      const step = (
        <PrototypeActivityStep
          icon={isGenerateBatch ? 'image' : RUN_ICONS.delivery}
          title={batchTitle}
          sweep={sweep}
          defaultOpen={false}
        >
          <PrototypeArtifactActivityPreview calls={entry.calls} workspaceRoot={workspaceRoot} sessionId={sessionId} />
        </PrototypeActivityStep>
      )
      return (
        <MessagePresentationScope key={key} name={key}>
          {parentCallId ? <div data-parent-tool-call-id={parentCallId} style={{ paddingInlineStart: 12 }}>{step}</div> : step}
        </MessagePresentationScope>
      )
    }
    if (entry.kind === 'browser-batch' || entry.kind === 'computer-use-batch') {
      const parentCallId = entry.calls[0]?.parentCallId
      const batchTitle = entry.kind === 'browser-batch'
        ? t('messageList.toolActivity.completedBrowserMany', { count: entry.calls.length })
        : t('messageList.toolActivity.completedComputerUseMany', { count: entry.calls.length })
      const step = (
        <PrototypeActivityStep icon={entry.kind === 'browser-batch' ? 'web' : 'window'} title={batchTitle}>
          <div style={{ paddingInlineStart: 14 }}>
            {windowCalls(entry.calls, false)}
          </div>
        </PrototypeActivityStep>
      )
      return (
        <MessagePresentationScope key={key} name={key}>
          {parentCallId ? <div data-parent-tool-call-id={parentCallId} style={{ paddingInlineStart: 12 }}>{step}</div> : step}
        </MessagePresentationScope>
      )
    }
    if (entry.kind === 'read-batch') {
      const parentCallId = entry.calls[0]?.parentCallId
      const descriptors = entry.calls.map((c) => describeActivityStep(c, t))
      const batchTitle = descriptors.every((d) => d.concrete)
        ? t('messageList.toolActivity.completedReadFiles', { count: new Set(descriptors.map((d) => d.target)).size })
        : t('messageList.toolActivity.completedReadMany', { count: entry.calls.length })
      const step = (
        <PrototypeActivityStep icon="read" title={batchTitle}>
          <div style={{ paddingInlineStart: 14 }}>
            {windowCalls(entry.calls, false)}
          </div>
        </PrototypeActivityStep>
      )
      return (
        <MessagePresentationScope key={key} name={key}>
          {parentCallId ? <div data-parent-tool-call-id={parentCallId} style={{ paddingInlineStart: 12 }}>{step}</div> : step}
        </MessagePresentationScope>
      )
    }
    const parentCallId = entry.calls[0]?.parentCallId
    const batchTitle = uiText('已列出 {{count}} 次目录', { count: entry.calls.length })
    const step = (
      <PrototypeActivityStep icon="search" title={batchTitle}>
        <div style={{ paddingInlineStart: 14 }}>
          {windowCalls(entry.calls, false)}
        </div>
      </PrototypeActivityStep>
    )
    return (
      <MessagePresentationScope key={key} name={key}>
        {parentCallId ? <div data-parent-tool-call-id={parentCallId} style={{ paddingInlineStart: 12 }}>{step}</div> : step}
      </MessagePresentationScope>
    )
  }} /></Suspense>
}

function ActivityRunDetails({ items, calls, quoted, workspaceRoot, sessionId }: {
  items: readonly ActivityTimelineItem[]; calls: readonly ToolCall[]; quoted: boolean; workspaceRoot?: string; sessionId?: string
}) {
  const occurrences = new Map<string, number>()
  const callKeys = new Map(calls.map(call => [call, nextActivityPresentationKey(providerToolCallIdentityKey(call.id, call.providerToolCallRef), occurrences)]))
  const rows = consecutiveMcpRailItems(items).map(item => ({
    item,
    key: 'toolCall' in item || 'toolCalls' in item
      ? item.key
      : nextActivityPresentationKey(activityItemIdentity(item), occurrences),
  }))
  return <TranscriptStepWindow name="rail" rows={rows} rowKey={row => row.key} renderRow={({ item, key }) => {
    const row = <ActivityRunItem key={key} item={item} quoted={quoted} workspaceRoot={workspaceRoot} sessionId={sessionId} callKeys={callKeys} allCalls={calls} />
    // Calls keep their original disclosure scope when a live message splits into persisted samples.
    if ('toolCall' in item || 'toolCalls' in item) return row
    return <MessagePresentationScope key={key} name={key}>{row}</MessagePresentationScope>
  }} />
}

/**
 * 一段连续活动（思考 + 工具调用，可跨消息）折成一行：标题聚合成「已读取 4 个文件 · 已更新待办 · 另 3 项活动」，
 * 进行中显示当前那一步；展开后在竖线导轨里按时序列出思考原文与每次调用。
 */
export function PrototypeActivityRun({ items, workspaceRoot, sessionId, thinkingDisplayMode = 'collapsed', streaming = false, sources }: { items: readonly ActivityTimelineItem[]; workspaceRoot?: string; sessionId?: string; thinkingDisplayMode?: ThinkingDisplayMode; streaming?: boolean; sources?: readonly WebSource[] }) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const rawVisible = thinkingDisplayMode === 'hidden' ? items.filter((item) => item.type !== 'thinking') : items
  const visible = coalesceCommandPollTimelineItems(rawVisible)
  const hasThinking = visible.some((item) => item.type === 'thinking')
  const reviewFor = useApprovalReviewLookup()
  const visibleCalls = visible.flatMap((item) => item.type === 'tool-call' ? [item.toolCall] : item.type === 'tool-group' || item.type === 'plan-tool-chain' ? item.toolCalls : [])
  const pureViewImageRun = visible.length > 0
    && visibleCalls.length > 0
    && visible.every((item) => item.type === 'tool-call' || item.type === 'tool-group')
    && visibleCalls.every((call) => (
      (resolveBuiltinToolLogicalName(call.name) === 'view_image' || call.name.toLowerCase() === 'view_image')
      && call.status !== 'failed'
      && !reviewFor(call)
    ))
  const [open, setOpen] = useMessagePresentationState(
    pureViewImageRun ? 'activity:view-image' : `activity:${thinkingDisplayMode}`,
    pureViewImageRun || (thinkingDisplayMode === 'expanded' && hasThinking),
  )
  const agentCalls = visible.flatMap(item => item.type === 'tool-call' ? [item.toolCall] : item.type === 'tool-group' || item.type === 'plan-tool-chain' ? item.toolCalls : []).filter(call => isAgentTaskTool(call.name))
  const workflowCalls = visible.flatMap(item => item.type === 'tool-call' ? [item.toolCall] : item.type === 'tool-group' || item.type === 'plan-tool-chain' ? item.toolCalls : []).filter(call => isStageWorkflowTool(call.name))
  const workflowState = useStageWorkflows(sessionId, workflowCalls.length > 0)
  const agentState = useAgentTasks(sessionId, agentCalls.length > 0 || workflowCalls.length > 0)
  const surfacedWorkflowCallIds = new Set<string>()
  const surfacedWorkflowNodes = new Map<string, ReactNode>()
  const workflowIcon = PROTOTYPE_ICONS.workflow
  for (const call of workflowCalls) {
    if (resolveBuiltinToolLogicalName(call.name) !== 'start_workflow' || call.status === 'failed') continue
    const workflow = stageWorkflowForCall(call, workflowState.workflows)
    if (workflow) {
      surfacedWorkflowCallIds.add(call.id)
      if (surfacedWorkflowNodes.has(workflow.id)) continue
      if (isStageWorkflowActive(workflow)) {
        surfacedWorkflowNodes.set(
          workflow.id,
          <NativeWorkflowCard key={workflow.id} workflow={workflow} tasks={agentState.tasks} density="chat" />,
        )
      } else {
        const failedCount = workflow.nodes.filter(node => node.status === 'failed').length
        const finishedSuffix = failedCount > 0
          ? ` · ${t('prototype.agentTask.statusCount', { count: failedCount, status: t('prototype.agentTask.status.failed') })}`
          : workflow.status !== 'completed'
            ? ` · ${t(`prototype.workflow.status.${workflow.status}`)}`
            : ''
        const finishedLabel = `${t('prototype.workflow.ran')} ${workflow.definition.title}${finishedSuffix}`
        surfacedWorkflowNodes.set(
          workflow.id,
          <ActivityStepTemplate
            key={workflow.id}
            values={{
              stepIcon1: workflowIcon[0],
              stepIcon2: workflowIcon[1],
              stepText: finishedLabel,
              stepLabelFlex: '1 1 0',
              stepMonoOn: false,
              stepSweepOn: false,
              stepExpandable: true,
              stepOpen: false,
              stepRot: '0deg',
              stepTitle: t('prototype.workflow.view'),
              stepClick: () => openStageWorkflow(workflow.rootSessionId, workflow.id),
            }}
          />,
        )
      }
    } else if (call.status === 'pending' || call.status === 'running') {
      surfacedWorkflowCallIds.add(call.id)
      surfacedWorkflowNodes.set(
        `starting:${call.id}`,
        <ActivityStepTemplate
          key={`starting:${call.id}`}
          values={{
            stepIcon1: workflowIcon[0],
            stepIcon2: workflowIcon[1],
            stepText: t('prototype.workflow.starting'),
            stepLabelFlex: '1 1 0',
            stepMonoOn: false,
            stepSweepOn: true,
            stepExpandable: false,
            stepOpen: false,
            stepRot: '0deg',
          }}
        />,
      )
    }
  }
  const workflowCards = surfacedWorkflowNodes.size > 0
    ? <Suspense fallback={null}>{[...surfacedWorkflowNodes.values()]}</Suspense>
    : null
  const withWorkflowCards = (content: ReactNode) => {
    const single = foldVisible.length === 1 && foldVisible[0].type === 'tool-call' ? foldVisible[0].toolCall : undefined
    const row = single ? withToolExport(content, single, allCalls, sessionId) : content
    return workflowCards ? <>{row}{workflowCards}</> : row
  }
  const foldVisible: readonly ActivityTimelineItem[] = surfacedWorkflowCallIds.size === 0
    ? visible
    : visible.flatMap<ActivityTimelineItem>((item) => {
        if (item.type === 'tool-call') return surfacedWorkflowCallIds.has(item.toolCall.id) ? [] : [item]
        if (item.type === 'tool-group' || item.type === 'plan-tool-chain') {
          const remaining = item.toolCalls.filter((call) => !surfacedWorkflowCallIds.has(call.id))
          return remaining.length === 0 ? [] : [{ ...item, toolCalls: remaining }]
        }
        return [item]
      })
  const allCalls = foldVisible.flatMap(item => item.type === 'tool-call' ? [item.toolCall] : item.type === 'tool-group' || item.type === 'plan-tool-chain' ? item.toolCalls : [])
  const scriptRunning = allCalls.some(call => resolveBuiltinToolLogicalName(call.name) === 'run_code' && isRunningToolCall(call))
  const activeRun = streaming || scriptRunning
  const browserState = useBrowserPageState(scriptRunning || allCalls.some(call => isBrowserTool(call.name, call.displayJson) || call.status === 'running' && call.name.startsWith('mcp_')))
  const browserPages = browserPageViews(browserState)
  const browserCalls = allCalls.filter(call => isBrowserTool(call.name, call.displayJson) || call.status === 'running' && browserPages.some(page => browserControllerMatchesCall(page.control?.owner, call)))
  const browserTaskSessions = agentCalls.flatMap(call => { const task = agentTaskForCall(call, agentState.tasks); return task ? [task.childSessionId] : [] })
  const desktopCalls = allCalls.filter(call => isComputerUseToolName(resolveBuiltinToolLogicalName(call.name)))
  const desktopCard = (desktopCalls.length > 0 || browserTaskSessions.length > 0 || scriptRunning) && <Suspense fallback={null}>
    <DesktopActivity calls={desktopCalls} sessionId={sessionId} childSessions={browserTaskSessions} activeRun={activeRun} scriptRunning={scriptRunning} />
  </Suspense>
  const browserCards = (browserCalls.length > 0 || browserTaskSessions.length > 0 || scriptRunning) && (
    <Suspense fallback={null}><BrowserActivityLinks calls={browserCalls} sessions={browserTaskSessions} sessionId={sessionId} expanded={open} activeRun={activeRun} scriptRunning={scriptRunning} /></Suspense>
  )
  if (visible.length === 0) return null
  if (foldVisible.length === 0) return workflowCards
  const foldLastItem = foldVisible.at(-1)
  const foldLastCall = foldLastItem?.type === 'tool-call' ? foldLastItem.toolCall : foldLastItem?.type === 'tool-group' || foldLastItem?.type === 'plan-tool-chain' ? foldLastItem.toolCalls.at(-1) : undefined
  const foldLastReview = foldLastCall ? reviewFor(foldLastCall) : undefined
  const foldAgentCalls = allCalls.filter(call => isAgentTaskTool(call.name))
  const foldWorkflowCalls = allCalls.filter(call => isStageWorkflowTool(call.name))
  const foldSettingsCalls = allCalls.filter(call => resolveBuiltinToolLogicalName(call.name) === UPDATE_SETTINGS_TOOL_NAME)
  const foldPluginCalls = allCalls.filter(call => resolveBuiltinToolLogicalName(call.name) === MANAGE_PLUGINS_TOOL_NAME)
  let summary = describeActivityRun(foldVisible, t, { streaming, expanded: open && !pureViewImageRun, agentTasks: agentState.tasks, workflows: workflowState.workflows })
  const controlledPage = browserPages.find(page => page.control?.owner.sessionId === sessionId && browserCalls.some(call => call.status === 'running' && browserControllerMatchesCall(page.control?.owner, call)))
  if (controlledPage?.control) {
    const phase = controlledPage.control.phase
    const waiting = phase === 'human' || phase === 'paused' || phase === 'pausing'
    summary = open && !waiting && (foldVisible.length > 1 || allCalls.length > 1)
      ? { ...summary, state: 'running' }
      : { ...summary, progress: undefined, kind: 'browser', state: waiting ? 'done' : 'running', title: uiText(phase === 'human' ? '等待你完成页面操作' : phase === 'paused' ? '浏览器任务已暂停' : phase === 'pausing' ? '正在交还浏览器控制' : '正在操作浏览器'), mono: controlledPage.privatePage ? undefined : controlledPage.title }
  }
  if (foldVisible.length === 1 && foldVisible[0].type === 'tool-call' && foldAgentCalls.length === 1) return withWorkflowCards(<><AgentTaskActivityStep call={foldAgentCalls[0]} sessionId={sessionId} workspaceRoot={workspaceRoot} />{browserCards}{desktopCard}</>)
  if (foldVisible.length === 1 && foldVisible[0].type === 'tool-call' && foldWorkflowCalls.length === 1) return withWorkflowCards(<StageWorkflowActivityStep call={foldWorkflowCalls[0]} sessionId={sessionId} workspaceRoot={workspaceRoot} />)
  const fileCalls = allCalls.filter((call) => isFileBatchTool(call.name))
  if (foldVisible.length === 1 && foldVisible[0].type === 'tool-call' && fileCalls.length === 1) return withWorkflowCards(<Suspense fallback={<PrototypeToolStep call={fileCalls[0]} />}><PrototypeFileBatchStep call={fileCalls[0]} review={foldLastReview} /></Suspense>)
  if (foldVisible.length === 1 && foldVisible[0].type === 'tool-call' && foldSettingsCalls.length === 1) return withWorkflowCards(<Suspense fallback={<PrototypeToolStep call={foldSettingsCalls[0]} />}><PrototypeSettingsChangeStep call={foldSettingsCalls[0]} sessionId={sessionId} review={foldLastReview} /></Suspense>)
  if (foldVisible.length === 1 && foldVisible[0].type === 'tool-call' && (foldLastReview || readCommandIsolationFailure(foldVisible[0].toolCall))) return withWorkflowCards(<PrototypeToolStep call={foldVisible[0].toolCall} workspaceRoot={workspaceRoot} />)
  const toggle = () => setOpen((value) => !value)
  const rotation = open ? '90deg' : '0deg'
  const thinkingOnly = foldVisible.every((item) => item.type === 'thinking')
  const body = !open ? null : pureViewImageRun
    ? <TranscriptStepWindow name="images" rows={groupCallsBySamplingStep(allCalls)}
        rowKey={calls => providerToolCallIdentityKey(calls[0]!.id, calls[0]!.providerToolCallRef)}
        renderRow={calls => <PrototypeViewImageStrip key={providerToolCallIdentityKey(calls[0]!.id, calls[0]!.providerToolCallRef)} calls={calls} workspaceRoot={workspaceRoot} sessionId={sessionId} />}
      />
    : foldVisible.length === 1 && foldVisible[0].type === 'provider_activity'
      ? <Suspense fallback={null}><ProviderActivityDetails activity={foldVisible[0].activity} /></Suspense>
      : <ActivityRunDetails items={foldVisible} calls={allCalls} quoted={!thinkingOnly} workspaceRoot={workspaceRoot} sessionId={sessionId} />
  if (thinkingOnly && !streaming) return withWorkflowCards(<ThinkingTemplate values={{ thinkingTitle: summary.title, thinkOpen: open, thinkRot: rotation, toggleThink: toggle }} slots={{ Body: body }} />)
  const icon = PROTOTYPE_ICONS[RUN_ICONS[summary.kind]]
  const undoableFileCalls = fileCalls.filter((call) => Boolean(readFileBatchResult(parseToolResultRecord(call))?.changeId))
  const undoableSettingsCalls = foldSettingsCalls.filter((call) => call.status === 'completed')
  const totalCollapsedUndoCandidates = undoableFileCalls.length + undoableSettingsCalls.length
  const collapsedSingleFileCall = !open && totalCollapsedUndoCandidates === 1 && undoableFileCalls.length === 1
    ? undoableFileCalls[0]
    : undefined
  const collapsedSingleSettingsCall = !open && totalCollapsedUndoCandidates === 1 && undoableSettingsCalls.length === 1
    ? undoableSettingsCalls[0]
    : undefined
  const generationOnly = (summary.kind === 'video' || summary.kind === 'model3d' || summary.kind === 'media')
    && allCalls.length > 0
    && foldVisible.every(item => item.type === 'tool-call' || item.type === 'tool-group' || item.type === 'plan-tool-chain')
    && allCalls.every(call => {
      const name = resolveBuiltinToolLogicalName(call.name)
      return name === 'generate_audio' || name === 'generate_video' || name === 'generate_3d'
    })
  const failedCall = !open && !generationOnly ? allCalls.filter(call => isHostDefectToolCall(call, allCalls)).at(-1) : undefined
  const hasCollapsedActionNodes = !open && Boolean(
    failedCall || collapsedSingleFileCall || collapsedSingleSettingsCall || foldPluginCalls.length > 0,
  )
  const trailingNode = hasCollapsedActionNodes || Boolean(sources?.length)
    ? (
      <span
        data-hbs-activity-trailing=""
        style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginLeft: 6, flexShrink: 0 }}
      >
        {failedCall && toolExport(failedCall, sessionId)}
        <Suspense fallback={null}>
          {collapsedSingleFileCall && <FileBatchActions key={collapsedSingleFileCall.id} call={collapsedSingleFileCall} />}
          {collapsedSingleSettingsCall && <SettingsChangeActions key={collapsedSingleSettingsCall.id} call={collapsedSingleSettingsCall} sessionId={sessionId} />}
          {!open && foldPluginCalls.map((call) => <PluginManagementActions key={call.id} call={call} />)}
          {sources?.length ? <PrototypeSourceStack sources={sources} sessionId={sessionId} /> : null}
        </Suspense>
      </span>
    )
    : undefined
  if (pureViewImageRun) {
    return <>
      <div style={{ margin: '2px 0 12px' }} data-hbs-view-image-run="">
        <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, flexWrap: 'nowrap' }}>
          <button
            type="button"
            onClick={toggle}
            aria-expanded={open}
            data-hbs-tooltip={open ? uiText('收起这一段的工具记录') : uiText('展开这一段的工具记录')}
            className="hbs-activity-1"
            style={{
              display: 'flex',
              flex: '0 1 auto',
              minWidth: 0,
              alignItems: 'center',
              gap: 7,
              maxWidth: '100%',
              height: 26,
              padding: '0 8px',
              margin: '2px 0 0 -8px',
              borderRadius: 7,
              cursor: 'pointer',
              color: 'var(--text-tertiary)',
              fontSize: 12,
            }}
          >
            <svg className={summary.state === 'running' ? 'hbs-activity-icon-breathe' : undefined} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flex: 'none' }}>
              <path d={icon[0]} />
              <path d={icon[1]} />
            </svg>
            {summary.state === 'running' ? (
              <span className="hbs-activity-sweep" style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 7, overflow: 'hidden', ['--sweep-rest' as string]: 'var(--text-tertiary)', ['--sweep-peak' as string]: 'var(--text-secondary)' }}>
                <span style={{ flex: summary.mono ? 'none' : '1 1 0', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{summary.title}</span>
                {Boolean(summary.mono) && <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: "'JetBrains Mono','Cascadia Code',Consolas,monospace", fontSize: '11.5px' }}>{summary.mono}</span>}
              </span>
            ) : (
              <span style={{ flex: '1 1 0', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' }}>{summary.title}</span>
            )}
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flex: 'none', transform: `rotate(${rotation})`, transition: 'transform 150ms ease' }}>
              <path d="m9 18 6-6-6-6" />
            </svg>
          </button>
          {trailingNode}
        </div>
        {open && (
          <div style={{ marginTop: 4 }}>
            {body}
          </div>
        )}
      </div>
      {workflowCards}
    </>
  }
  // 这一段活动自己的来源叠在短行尾部，点开是「全部来源」；不再沉到回复底部。
  return <><ActivityTemplate
    values={{
      runAggText: summary.title, runAggMono: summary.mono, runAggMeta: open ? undefined : summary.progress, runSweepOn: summary.state === 'running',
      activityIcon1: icon[0], activityIcon2: icon[1],
      hideChevron: generationOnly,
      runAggOpen: open, runAggRot: rotation, toggleRunAgg: toggle,
      runAggTitle: open ? uiText('收起这一段的工具记录') : uiText('展开这一段的工具记录'),
    }}
    slots={{
      Body: body,
      Trailing: trailingNode,
    }}
  />{browserCards}{desktopCard}{workflowCards}</>
}

/** 上下文压缩自己占一行：/compact 的图标 + 摘要可展开，不像 Claude 桌面端那样把细节藏掉。 */
export function PrototypeCompactionFold({ fold, workspaceRoot, sessionId }: { fold: ContextCompactionFold; workspaceRoot?: string; sessionId?: string }) {
  const uiText = usePrototypeText()
  return <PrototypeActivityFold title={fold.title ?? uiText('上下文已压缩')} icon="compact"><PrototypeMarkdown content={[fold.summary, ...(fold.retained ?? []), ...(fold.omitted ?? []), ...(fold.recoveryPoints ?? [])].filter(Boolean).join('\n\n')} workspaceRoot={workspaceRoot} sessionId={sessionId} /></PrototypeActivityFold>
}

export function PrototypeActivityPart({ part, workspaceRoot, sessionId, thinkingDisplayMode = 'collapsed', streaming = false, sources, canRetry = false }: { part: Exclude<ChatRenderPart, { type: 'text' }>; workspaceRoot?: string; sessionId?: string; thinkingDisplayMode?: ThinkingDisplayMode; streaming?: boolean; sources?: readonly WebSource[]; canRetry?: boolean }) {
  const uiText = usePrototypeText()
  if (part.type === 'activity-timeline' || part.type === 'thinking' || part.type === 'tool-call' || part.type === 'tool-group' || part.type === 'plan-tool-chain' || part.type === 'runtime-capability-chain' || part.type === 'provider_activity' || part.type === 'context-compaction') {
    const items = part.type === 'activity-timeline' ? part.items : [part]
    // 思考显示偏好切换时重建折叠状态；流式追加新项时 key 不变，展开状态得以保留。
    return <PrototypeActivityRun key={items.some((item) => item.type === 'thinking') ? thinkingDisplayMode : 'run'} items={items} workspaceRoot={workspaceRoot} sessionId={sessionId} thinkingDisplayMode={thinkingDisplayMode} streaming={streaming} sources={sources} />
  }
  if (part.type === 'reasoning-summary-fold' && thinkingDisplayMode === 'hidden') return null
  if (part.type === 'turn-error' || part.type === 'provider-incomplete') {
    // Keep protocol errors out of the live region while the localized notice loads.
    return <Suspense fallback={<div className="provider-incomplete" aria-busy="true" />}>
      {part.type === 'turn-error' ? <TurnErrorNotice error={part.error} sessionId={sessionId} canRetry={canRetry} />
        : <ProviderIncompleteNotice incomplete={part.incomplete} sessionId={sessionId} canRetry={canRetry} />}
    </Suspense>
  }
  if (part.type === 'reasoning-summary-fold') return <PrototypeActivityFold key={thinkingDisplayMode} thinking defaultOpen={thinkingDisplayMode === 'expanded'} title={part.fold.title ?? uiText('思考摘要')}><PrototypeMarkdown content={[part.fold.summary, ...(part.fold.decisionBasis ?? []), ...(part.fold.assumptions ?? []), ...(part.fold.risks ?? []), ...(part.fold.nextSteps ?? [])].filter(Boolean).join('\n\n')} workspaceRoot={workspaceRoot} sessionId={sessionId} inheritTypography /></PrototypeActivityFold>
  if (part.type === 'context-compaction-fold') return <PrototypeCompactionFold fold={part.fold} workspaceRoot={workspaceRoot} sessionId={sessionId} />
  if (part.type === 'tool-result-optimization-fold') return <PrototypeActivityFold title={uiText('工具结果已整理')} icon="context"><PrototypeCodeBlock text={JSON.stringify(part.optimization, null, 2)} language="json" /></PrototypeActivityFold>
  return <PrototypeActivityFold title={uiText('工作状态 · {{count}} 项', { count: part.items.length })}><PrototypeCodeBlock text={JSON.stringify(part.items, null, 2)} language="json" /></PrototypeActivityFold>
}
