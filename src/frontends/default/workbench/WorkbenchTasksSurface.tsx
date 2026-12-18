// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, ListChecks, Square, Trash2 } from 'lucide-react'
import { isRuntimeTaskPanelActive, type RuntimeTaskCenterModel } from '@/features/runtime/runtimeTaskCenterPresentation'
import type { RuntimeTaskCenterTask } from '@/features/runtime/runtimeTaskCenterProjection'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { BackgroundTasks } from '@/features/extensions/BackgroundTaskPanel'
import { WorkbenchTaskCard } from './WorkbenchTaskCard'
import './WorkbenchTasksSurface.css'
import { isAgentExecutionActive, type AgentTask } from '@shared/agents/agentTasks'
import { useWorkbenchStore } from '@/store'
import {
  useAgentTasks,
  useAgentTaskSelection,
  useAgentTaskSelectionRevision,
  closeAgentTask,
  openAgentTask,
  requestAgentTask,
} from '@/features/agent/useAgentTasks'
import { useStageWorkflows } from '@/features/agent/useStageWorkflows'
import {
  agentTaskElapsed,
  agentTaskStatusKey,
  currentAgentTaskExecution,
  formatShortTaskModel,
  isAgentTaskWorking,
} from '@/features/agent/agentTaskPresentation'
import { isStageWorkflowActive } from '@/features/agent/stageWorkflowPresentation'
import { useI18n } from '@/i18n/I18nProvider'
import '../templates/ActivityTemplate.css'
import './AgentTaskDetails.css'
import type { NativeWorkflowViewState } from './NativeWorkflowCard'

const AgentTaskDetails = lazy(() => import('./AgentTaskDetails').then(module => ({ default: module.AgentTaskDetails })))
const NativeWorkflowCard = lazy(() => import('./NativeWorkflowCard').then(module => ({ default: module.NativeWorkflowCard })))

function formatCompactTokens(tokens: number): string {
  return tokens >= 10_000 ? `${(tokens / 1000).toFixed(1)}k` : tokens.toLocaleString()
}

function AgentTaskSummaryRow({ task, now }: { task: AgentTask; now: number }) {
  const { t } = useI18n()
  const [stopping, setStopping] = useState(false)
  const execution = currentAgentTaskExecution(task)
  const working = isAgentTaskWorking(task)
  const canStop = Boolean(!task.queuePaused && execution && isAgentExecutionActive(execution.status))
  const elapsed = agentTaskElapsed(task, now)
  const shortModel = formatShortTaskModel(task.model, task.provider)
  const totalTokens = execution?.usage?.totalTokens
  const metaParts = [
    t('prototype.agentTask.kind'),
    elapsed ?? '—',
    shortModel !== '—' ? shortModel : undefined,
    totalTokens !== undefined ? `${formatCompactTokens(totalTokens)} tokens${execution?.usageIncomplete ? ' *' : ''}` : undefined,
    t(agentTaskStatusKey(task)),
  ].filter(Boolean)

  const stop = async () => {
    if (!execution || stopping) return
    setStopping(true)
    try {
      await requestAgentTask({
        type: 'interrupt',
        sessionId: task.rootSessionId,
        taskId: task.id,
        executionId: execution.id,
      })
    } finally {
      setStopping(false)
    }
  }

  return (
    <article
      className="hbs-task-card hbs-agent-card"
      data-agent-task-id={task.id}
      onClick={event => {
        if (event.target === event.currentTarget) openAgentTask(task)
      }}
    >
      <div className="hbs-task-card-head">
        <button
          type="button"
          className="hbs-task-summary hbs-agent-summary"
          onClick={() => openAgentTask(task)}
          title={task.title}
        >
          <span className="hbs-task-summary-text">
            <span className="hbs-agent-summary-head">
              <span className={working ? 'hbs-task-name hbs-activity-sweep' : 'hbs-task-name'}>
                {task.title}
              </span>
              {!canStop && <ChevronRight size={12} className="hbs-task-chevron" aria-hidden="true" />}
            </span>
            <span className="hbs-task-meta">{metaParts.join(' · ')}</span>
          </span>
        </button>
        {canStop && (
          <button
            type="button"
            className="hbs-task-icon"
            disabled={stopping}
            data-hbs-tooltip={`${t('prototype.agentTask.stop')} · ${task.title}`}
            aria-label={`${t('prototype.agentTask.stop')} · ${task.title}`}
            onClick={() => { void stop() }}
          >
            <Square size={11} aria-hidden="true" />
          </button>
        )}
      </div>
    </article>
  )
}

const SECTIONS = [
  { key: 'active', title: '活动中' }, { key: 'history', title: '历史记录' },
] as const

// UI history includes unknown outcomes; it does not grant terminal execution authority.
function panelSection(task: RuntimeTaskCenterTask) {
  return isRuntimeTaskPanelActive(task) ? 'active' : 'history'
}

// A paused follow-up queue after an execution failure is awaiting manual continuation, not actively running.
function isAgentTaskActivelyRunning(task: AgentTask): boolean {
  return !task.queuePaused && task.executions.some(execution => isAgentExecutionActive(execution.status))
}

/** One persistent surface for docked, floating and expanded placements. */
export function WorkbenchTasksSurface({ model, visible, expanded = false }: {
  model: RuntimeTaskCenterModel
  visible: boolean
  expanded?: boolean
}) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const currentSessionId = useWorkbenchStore(state => state.currentSessionId)
  const selection = useAgentTaskSelection()
  const selectionRevision = useAgentTaskSelectionRevision()
  const agents = useAgentTasks(selection?.sessionId ?? currentSessionId, visible)
  const workflows = useStageWorkflows(selection?.sessionId ?? currentSessionId, visible)
  const workflowTaskIds = new Set(workflows.workflows.flatMap(workflow => workflow.nodes.flatMap(node => node.attempts.map(attempt => attempt.taskId))))
  const selectedWorkflow = selection?.workflowId ? workflows.workflows.find(workflow => workflow.id === selection.workflowId)
    : selection?.taskId ? workflows.workflows.find(workflow => workflow.nodes.some(node => node.attempts.some(attempt => attempt.taskId === selection.taskId))) : undefined
  const selectedTask = selection?.taskId ? agents.tasks.find(task => task.id === selection.taskId) : undefined
  const [finishedOpen, setFinishedOpen] = useState(false)
  const [expandedTasks, setExpandedTasks] = useState<ReadonlySet<string>>(() => new Set())
  const [workflowViews, setWorkflowViews] = useState<Readonly<Record<string, NativeWorkflowViewState>>>({})
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState('')
  const [now, setNow] = useState(Date.now)
  const lastFocusedWorkflowRef = useRef<string | null>(null)
  const previousSections = useRef(new Map(model.tasks.map((task) => [task.key, panelSection(task)])))
  const active = model.tasks.some((task) => task.section === 'active') || agents.tasks.some(isAgentTaskActivelyRunning)
  const previousAgentStates = useRef(new Map<string, boolean>())
  const previousWorkflowStates = useRef(new Map<string, boolean>())

  useEffect(() => {
    if (!selection?.workflowId || selection.taskId) return
    const target = workflows.workflows.find(workflow => workflow.id === selection.workflowId)
    if (!target) return
    const focusKey = `${selectionRevision}:${target.id}`
    if (lastFocusedWorkflowRef.current === focusKey) return
    lastFocusedWorkflowRef.current = focusKey
    const activeWorkflow = isStageWorkflowActive(target)
    if (!activeWorkflow) setFinishedOpen(true)
    setWorkflowViews(current => ({
      ...current,
      [target.id]: {
        open: true,
        phases: current[target.id]?.phases ?? {},
        openedWhileActive: activeWorkflow,
      },
    }))
    requestAnimationFrame(() => {
      const card = [...(surfaceRef.current?.querySelectorAll<HTMLElement>('[data-workflow-id]') ?? [])]
        .find(element => element.dataset.workflowId === target.id)
      card?.scrollIntoView?.({ block: 'nearest' })
    })
  }, [selection?.workflowId, selection?.taskId, selectionRevision, workflows.workflows])

  useEffect(() => {
    if (!visible || workflows.loading || !workflows.available) return
    if (workflows.workflows.some(workflow => previousWorkflowStates.current.get(workflow.id) === true && !isStageWorkflowActive(workflow))) setFinishedOpen(true)
    previousWorkflowStates.current = new Map(workflows.workflows.map(workflow => [workflow.id, isStageWorkflowActive(workflow)]))
  }, [visible, workflows.loading, workflows.available, workflows.workflows])

  useEffect(() => {
    if (agents.tasks.some(task => previousAgentStates.current.get(task.id) === true && !isAgentTaskActivelyRunning(task))) setFinishedOpen(true)
    previousAgentStates.current = new Map(agents.tasks.map(task => [task.id, isAgentTaskActivelyRunning(task)]))
  }, [agents.tasks])

  useEffect(() => {
    // Initial history stays folded. An observed task finishing opens the section once,
    // including while this persistent surface is parked behind another tab.
    const ended = model.tasks.filter((task) => panelSection(task) === 'history' && previousSections.current.get(task.key) === 'active')
    if (ended.length) setFinishedOpen(true)
    if (ended.some((task) => task.status === 'cancelled')) setExpandedTasks((current) => new Set([...current, ...ended.filter((task) => task.status === 'cancelled').map((task) => task.key)]))
    previousSections.current = new Map(model.tasks.map((task) => [task.key, panelSection(task)]))
  }, [model.tasks])

  useEffect(() => {
    if (!visible || !active) return
    const tick = () => { if (!document.hidden) setNow(Date.now()) }
    tick()
    const timer = setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick) }
  }, [active, visible])

  const clearHistory = async () => {
    if (clearing || model.busy || !model.onClear) return
    setClearing(true)
    setClearError('')
    const selected = model.tasks.filter((task) => panelSection(task) === 'history' && task.canRemoveHistory)
    try {
      if (!model.confirmClear || await model.confirmClear()) await model.onClear(selected)
    } catch (error) { setClearError(error instanceof Error ? error.message : String(error)) }
    finally { setClearing(false) }
  }

  if (selection?.taskId) {
    return (
      <div
        ref={surfaceRef}
        className="hbs-agent-surface"
        data-expanded={expanded}
      >
        <Suspense
          fallback={
            <div className="hbs-agent-scroll" data-screen-label="子任务记录">
              <div className="hbs-agent-column">
                <p className="hbs-agent-empty">{t('prototype.agentTask.loading')}</p>
              </div>
            </div>
          }
        >
          {selectedTask ? (
            <AgentTaskDetails
              key={selectedTask.id}
              task={selectedTask}
              visible={visible}
              workflowNode={Boolean(selectedWorkflow)}
              onBack={closeAgentTask}
            />
          ) : (
            <section className="hbs-agent-detail hbs-conversation-column" aria-label={t('prototype.agentTask.title')}>
              <header className="hbs-agent-topbar">
                <button
                  type="button"
                  className="hbs-agent-back"
                  onClick={closeAgentTask}
                  aria-label={t('prototype.agentTask.back')}
                >
                  <ChevronLeft size={15} strokeWidth={1.8} aria-hidden="true" />
                  <span className="hbs-agent-topbar-title">{t('prototype.agentTask.back')}</span>
                </button>
              </header>
              <div className="hbs-agent-scroll" data-screen-label="子任务记录">
                <div className="hbs-agent-column">
                  <p className="hbs-agent-empty">{t(agents.loading ? 'prototype.agentTask.loading' : 'prototype.agentTask.unavailable')}</p>
                </div>
              </div>
            </section>
          )}
        </Suspense>
      </div>
    )
  }

  return (
    <div
      ref={surfaceRef}
      className="hbs-tasks-surface"
      data-screen-label="任务面"
      data-workbench-scroll
      data-expanded={expanded}
      aria-label={uiText('任务')}
    >
      <div className="hbs-tasks-content">
        <BackgroundTasks visible={visible}>
        {model.tasks.length === 0 && agents.tasks.length === 0 && workflows.workflows.length === 0 && !agents.loading && !workflows.loading && (
          <div className="hbs-tasks-empty">
            <ListChecks size={24} strokeWidth={1.4} aria-hidden="true" />
            <div>{uiText('没有正在运行的任务')}</div>
            <p>{t('prototype.agentTask.noActivity')}</p>
          </div>
        )}
        {SECTIONS.map((section) => {
          const tasks = model.tasks.filter((task) => panelSection(task) === section.key)
          const agentRows = agents.tasks.filter(task => !workflowTaskIds.has(task.id) && (isAgentTaskActivelyRunning(task) ? 'active' : 'history') === section.key)
          const workflowRows = workflows.workflows.filter(workflow => (isStageWorkflowActive(workflow) ? 'active' : 'history') === section.key)
          if (!tasks.length && !agentRows.length && !workflowRows.length) return null
          const count = tasks.length + agentRows.length + workflowRows.length
          const finished = section.key === 'history'
          const canClear = tasks.some((task) => task.canRemoveHistory)
          return (
            <section key={section.key} className="hbs-task-section" data-task-section={section.key} aria-label={uiText(section.title)}>
              <div className="hbs-task-section-head">
                {finished ? (
                  <>
                    <button type="button" className="hbs-task-section-toggle" aria-expanded={finishedOpen} onClick={() => setFinishedOpen(!finishedOpen)}>
                      {uiText(section.title)} {count}
                      <ChevronRight size={12} className="hbs-task-chevron" style={{ transform: finishedOpen ? 'rotate(90deg)' : undefined }} aria-hidden="true" />
                    </button>
                    {model.onClear && canClear && (
                      <button
                        type="button"
                        className="hbs-task-icon"
                        data-hbs-tooltip={agentRows.length || workflowRows.length ? t('prototype.agentTask.commandHistoryOnly') : uiText('移除这些历史记录，保留日志，不会终止进程。')}
                        aria-label={agentRows.length || workflowRows.length ? t('prototype.agentTask.commandHistoryOnly') : uiText('移除历史记录')}
                        disabled={clearing || model.busy}
                        onClick={() => { void clearHistory() }}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    )}
                  </>
                ) : (
                  <h2>{uiText(section.title)} {count}</h2>
                )}
              </div>
              {(!finished || finishedOpen) && tasks.map((task) => (
                <WorkbenchTaskCard
                  key={task.key}
                  task={task}
                  model={model}
                  now={now}
                  visible={visible}
                  open={expandedTasks.has(task.key)}
                  onToggleDetails={() => setExpandedTasks((current) => {
                    const next = new Set(current)
                    if (next.has(task.key)) next.delete(task.key)
                    else next.add(task.key)
                    return next
                  })}
                />
              ))}
              {(!finished || finishedOpen) && agentRows.map(task => <AgentTaskSummaryRow key={task.id} task={task} now={now} />)}
              {(!finished || finishedOpen) && workflowRows.map(workflow => (
                <Suspense key={workflow.id} fallback={<p className="hbs-agent-empty">{workflow.definition.title}</p>}>
                  <NativeWorkflowCard
                    workflow={workflow}
                    tasks={agents.tasks}
                    visible={visible}
                    density={finished ? 'row' : 'panel'}
                    viewState={workflowViews[workflow.id]}
                    onViewStateChange={next => setWorkflowViews(current => ({ ...current, [workflow.id]: next }))}
                  />
                </Suspense>
              ))}
            </section>
          )
        })}
        {clearError && <p role="alert" className="hbs-task-failure">{clearError}</p>}
        {agents.loading && <p className="hbs-agent-empty">{t('prototype.agentTask.loading')}</p>}
        {agents.error && (
          <p className="hbs-agent-error">
            {t('prototype.agentTask.unavailable')}{' '}
            <button type="button" onClick={() => { void agents.refresh() }}>{t('prototype.agentTask.retryRead')}</button>
          </p>
        )}
        {workflows.error && (
          <p className="hbs-agent-error">
            {t('prototype.workflow.unavailable')}{' '}
            <button type="button" onClick={() => { void workflows.refresh() }}>{t('prototype.agentTask.retryRead')}</button>
          </p>
        )}
        </BackgroundTasks>
      </div>
    </div>
  )
}
