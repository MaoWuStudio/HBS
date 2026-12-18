// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, Pause, Play, Square } from 'lucide-react'
import type { StageWorkflow } from '@shared/workflows/stageWorkflows'
import type { AgentTask, AgentTaskExecution } from '@shared/agents/agentTasks'
import { buildStageWorkflowView } from '@/features/agent/stageWorkflowView'
import { formatShortTaskModel, formatTaskProviderModel } from '@/features/agent/agentTaskPresentation'
import { openAgentTask, openStageWorkflow } from '@/features/agent/useAgentTasks'
import { requestStageWorkflow } from '@/features/agent/useStageWorkflows'
import { useNativeWorkflowCardText } from './nativeWorkflowCardText'
import '../templates/ActivityTemplate.css'
import './NativeWorkflowCard.css'

type WorkflowMember = ReturnType<typeof buildStageWorkflowView>['members'][number]
export interface NativeWorkflowViewState {
  readonly open: boolean
  readonly phases: Readonly<Record<string, boolean>>
  readonly openedWhileActive?: boolean
}

const MAX_DOT_RAIL = 24

function durationLabel(milliseconds: number | undefined): string {
  if (milliseconds === undefined) return '—'
  const seconds = Math.floor(milliseconds / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function formatTokenCount(tokens: number): string {
  return tokens >= 10_000 ? `${(tokens / 1000).toFixed(1)}k` : tokens.toLocaleString()
}

function formatMemberTokens(execution: AgentTaskExecution | undefined): string {
  const total = execution?.usage?.totalTokens
  if (total === undefined) return '—'
  return `${formatTokenCount(total)}${execution?.usageIncomplete ? ' *' : ''}`
}

export function NativeWorkflowCard({
  workflow,
  tasks,
  density = 'panel',
  defaultOpen = false,
  visible = true,
  viewState,
  onViewStateChange,
}: {
  workflow: StageWorkflow
  tasks: readonly AgentTask[]
  density?: 'chat' | 'panel' | 'row'
  defaultOpen?: boolean
  visible?: boolean
  viewState?: NativeWorkflowViewState
  onViewStateChange?: (state: NativeWorkflowViewState) => void
}) {
  const t = useNativeWorkflowCardText()
  const [localView, setLocalView] = useState<NativeWorkflowViewState>(() => ({ open: defaultOpen, phases: {} }))
  const ui = viewState ?? localView
  const [now, setNow] = useState(Date.now)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const acting = useRef(false)
  const view = useMemo(() => buildStageWorkflowView(workflow, tasks, now), [workflow, tasks, now])
  const chat = density === 'chat'
  const expanded = !chat && ui.open && !(density === 'row' && !view.active && ui.openedWhileActive !== false)

  const changeView = (next: NativeWorkflowViewState) => {
    const state = { ...next, openedWhileActive: view.active }
    if (onViewStateChange) onViewStateChange(state)
    else setLocalView(state)
  }

  useEffect(() => {
    if (!visible || !view.active) return
    let timer: ReturnType<typeof setInterval> | undefined
    const update = () => setNow(Date.now())
    const visibility = () => {
      if (timer) clearInterval(timer)
      if (!document.hidden) {
        update()
        timer = setInterval(update, 1000)
      }
    }
    visibility()
    document.addEventListener('visibilitychange', visibility)
    return () => {
      if (timer) clearInterval(timer)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [visible, view.active])

  const action = async (type: 'pause' | 'resume' | 'cancel') => {
    if (acting.current) return
    acting.current = true
    setPending(true)
    try {
      const response = await requestStageWorkflow({
        type,
        sessionId: workflow.rootSessionId,
        workflowId: workflow.id,
        requestId: crypto.randomUUID(),
      })
      if (!response.ok) throw new Error(response.error)
      setError('')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      acting.current = false
      setPending(false)
    }
  }

  const status = view.preparing
    ? t('prototype.workflow.preparing')
    : workflow.status === 'running' && view.waitingForUser > 0 && !view.working
      ? t('prototype.agentTask.waitingTasks', { count: view.waitingForUser })
      : t(`prototype.workflow.status.${workflow.status}`)
  const progress = t('prototype.workflow.progress', { completed: view.completed, total: view.members.length })
  const openMember = (member: WorkflowMember) => {
    if (member.ref) openAgentTask({ id: member.ref.taskId, rootSessionId: workflow.rootSessionId }, workflow.id)
  }
  const renderDotsOrBar = (members: readonly WorkflowMember[], completedCount: number, className: string) => {
    if (members.length === 0) return null
    if (members.length > MAX_DOT_RAIL) {
      const pct = Math.min(100, Math.max(0, Math.round((completedCount / members.length) * 100)))
      return (
        <span className={`${className} hbs-workflow-progress-track`} aria-hidden="true">
          <b style={{ width: `${pct}%` }} />
        </span>
      )
    }
    return (
      <span className={className}>
        {members.map(member => {
          const label = `${member.definition.title} · ${t(member.statusKey)}`
          return <i key={member.node.id} data-status={member.node.status} title={label} aria-label={label} />
        })}
      </span>
    )
  }

  if (chat && !view.active) return null

  if (chat) {
    const showChatTailStatus = workflow.status === 'paused'
      || view.preparing
      || (workflow.status === 'running' && view.waitingForUser > 0 && !view.working)
    return (
      <article
        className="hbs-workflow-card"
        data-density="chat"
        data-open="false"
        data-workflow-id={workflow.id}
        aria-label={workflow.definition.title}
      >
        <button
          type="button"
          className="hbs-workflow-chat-btn"
          aria-label={`${workflow.definition.title} · ${progress}`}
          onClick={() => openStageWorkflow(workflow.rootSessionId, workflow.id)}
        >
          <span className="hbs-workflow-title-line">
            <span className={view.working ? 'hbs-workflow-name hbs-activity-sweep' : 'hbs-workflow-name'}>
              {workflow.definition.title}
            </span>
            {view.failed > 0 && (
              <span className="hbs-workflow-failed">
                · {t('prototype.agentTask.statusCount', { count: view.failed, status: t('prototype.agentTask.status.failed') })}
              </span>
            )}
            <ChevronRight size={12} className="hbs-workflow-chevron" aria-hidden="true" />
          </span>
          <span className="hbs-workflow-meta">
            {t('prototype.workflow.shortKind')} · {t('prototype.workflow.members', { count: view.members.length })} · {durationLabel(view.duration)}
            {showChatTailStatus ? ` · ${status}` : ''}
          </span>
          {renderDotsOrBar(view.members, view.completed, 'hbs-workflow-node-rail')}
        </button>
        <progress className="hbs-workflow-accessible-progress" value={view.completed} max={view.members.length} aria-label={progress} />
      </article>
    )
  }

  return (
    <article
      className="hbs-workflow-card"
      data-density={density}
      data-open={expanded}
      data-workflow-id={workflow.id}
      aria-label={workflow.definition.title}
      onClick={event => {
        if (event.target === event.currentTarget) changeView({ ...ui, open: !expanded })
      }}
    >
      <div className="hbs-workflow-heading">
        <button
          type="button"
          className="hbs-workflow-summary"
          aria-expanded={expanded}
          aria-label={`${t(expanded ? 'prototype.workflow.collapse' : 'prototype.workflow.expand')} · ${workflow.definition.title}`}
          onClick={() => changeView({ ...ui, open: !expanded })}
        >
          <span className="hbs-workflow-title-line">
            <ChevronRight
              size={12}
              className="hbs-workflow-chevron"
              style={{ transform: expanded ? 'rotate(90deg)' : undefined }}
              aria-hidden="true"
            />
            <span className={view.working ? 'hbs-workflow-name hbs-activity-sweep' : 'hbs-workflow-name'}>
              {workflow.definition.title}
            </span>
            {view.failed > 0 && (
              <span className="hbs-workflow-failed" data-tone="danger">
                · {t('prototype.agentTask.statusCount', { count: view.failed, status: t('prototype.agentTask.status.failed') })}
              </span>
            )}
          </span>
          <span className="hbs-workflow-meta">
            {t('prototype.workflow.shortKind')} · {t('prototype.workflow.members', { count: view.members.length })} · {durationLabel(view.duration)} · {status}
          </span>
          {!expanded && density !== 'row' && renderDotsOrBar(view.members, view.completed, 'hbs-workflow-node-rail')}
        </button>
        {workflow.status !== 'completed' && (
          <div className="hbs-workflow-actions">
            <button
              type="button"
              disabled={pending}
              data-hbs-tooltip={t(workflow.status === 'running' ? 'prototype.workflow.pause' : 'prototype.workflow.resume')}
              aria-label={t(workflow.status === 'running' ? 'prototype.workflow.pause' : 'prototype.workflow.resume')}
              onClick={() => { void action(workflow.status === 'running' ? 'pause' : 'resume') }}
            >
              {workflow.status === 'running' ? <Pause size={12} /> : <Play size={12} />}
            </button>
            {view.active && (
              <button
                type="button"
                disabled={pending}
                data-hbs-tooltip={t('prototype.workflow.cancel')}
                aria-label={t('prototype.workflow.cancel')}
                onClick={() => { void action('cancel') }}
              >
                <Square size={11} />
              </button>
            )}
          </div>
        )}
      </div>
      <progress className="hbs-workflow-accessible-progress" value={view.completed} max={view.members.length} aria-label={progress} />
      {expanded && (
        <div className="hbs-workflow-expanded" onClick={event => event.stopPropagation()}>
          <div className="hbs-workflow-totals">
            <span>{progress}</span>
            <span title={view.usageIncomplete ? t('prototype.agentTask.usageIncomplete') : undefined}>
              {t('prototype.workflow.nodeUsage')}{' '}
              {view.tokens === undefined ? '—' : `${formatTokenCount(view.tokens)} tokens${view.usageIncomplete ? ' *' : ''}`}
            </span>
          </div>
          {workflow.status === 'paused' && <p className="hbs-workflow-hint">{t('prototype.workflow.pausedHint')}</p>}
          {workflow.status === 'interrupted' && <p className="hbs-workflow-hint">{t('prototype.workflow.interruptedHint')}</p>}
          <div className="hbs-workflow-phases-head">{t('prototype.workflow.phasesLabel')}</div>
          {view.phases.map(phase => {
            const phaseOpen = ui.phases[phase.id] ?? (phase.active || phase.attention || (view.preparing && phase.index === 0))
            return (
              <section key={phase.id} className="hbs-workflow-phase">
                <button
                  type="button"
                  className="hbs-workflow-phase-toggle"
                  aria-expanded={phaseOpen}
                  onClick={() => changeView({ ...ui, phases: { ...ui.phases, [phase.id]: !phaseOpen } })}
                >
                  <span className="hbs-workflow-phase-title">
                    {phase.title ?? t('prototype.workflow.stage', { count: phase.index + 1 })}
                  </span>
                  <span className="hbs-workflow-phase-count">{phase.completed}/{phase.members.length}</span>
                  <ChevronRight
                    size={12}
                    className="hbs-workflow-chevron"
                    style={{ transform: phaseOpen ? 'rotate(90deg)' : undefined }}
                    aria-hidden="true"
                  />
                </button>
                {renderDotsOrBar(phase.members, phase.completed, 'hbs-workflow-phase-dots')}
                {phaseOpen && (
                  <div className="hbs-workflow-table" role="list">
                    <div className="hbs-workflow-table-head" aria-hidden="true">
                      <span className="hbs-wf-col-tick" />
                      <span className="hbs-wf-col-agent">{t('prototype.workflow.colAgent')}</span>
                      <span className="hbs-wf-col-model">{t('prototype.workflow.colModel')}</span>
                      <span className="hbs-wf-col-tokens">{t('prototype.workflow.colTokens')}</span>
                      <span className="hbs-wf-col-time">{t('prototype.workflow.colTime')}</span>
                    </div>
                    {phase.members.map(member => {
                      const nodeStatus = member.node.status
                      const isWaitingApproval = nodeStatus === 'waiting'
                        && (member.execution?.waitReason === 'approval' || member.execution?.waitReason === 'question')
                      const showExplicitStatus = nodeStatus === 'failed'
                        || nodeStatus === 'pending'
                        || nodeStatus === 'blocked'
                        || nodeStatus === 'cancelled'
                        || nodeStatus === 'interrupted'
                        || isWaitingApproval
                      const shortModel = member.task ? formatShortTaskModel(member.task.model, member.task.provider) : '—'
                      const fullModel = member.task ? formatTaskProviderModel(member.task.provider, member.task.model) : undefined
                      const rowTooltip = [
                        member.definition.title,
                        fullModel,
                        t(member.statusKey),
                        member.node.attempts.length > 1 ? t('prototype.workflow.attempts', { count: member.node.attempts.length }) : undefined,
                      ].filter(Boolean).join(' · ')
                      return (
                        <div key={member.node.id} className="hbs-workflow-member" data-node-status={nodeStatus} role="listitem">
                          <button
                            type="button"
                            className="hbs-workflow-member-row"
                            disabled={!member.ref}
                            onClick={() => openMember(member)}
                            title={rowTooltip}
                            aria-label={`${member.definition.title} · ${t(member.statusKey)}`}
                          >
                            <span className="hbs-wf-col-tick" aria-hidden="true">
                              {nodeStatus === 'completed' ? '✓' : nodeStatus === 'failed' ? '!' : ''}
                            </span>
                            <span className={nodeStatus === 'running' ? 'hbs-wf-col-agent hbs-activity-sweep' : 'hbs-wf-col-agent'}>
                              {member.definition.title}
                              {!phase.title && member.definition.stage && (
                                <em className="hbs-wf-member-stage"> · {member.definition.stage}</em>
                              )}
                            </span>
                            <span className="hbs-wf-col-model">{shortModel}</span>
                            {showExplicitStatus ? (
                              <span className="hbs-wf-col-status" data-tone={nodeStatus === 'failed' ? 'danger' : undefined}>
                                {t(member.statusKey)}
                              </span>
                            ) : (
                              <>
                                <span
                                  className="hbs-wf-col-tokens"
                                  title={member.execution?.usageIncomplete ? t('prototype.agentTask.usageIncomplete') : undefined}
                                >
                                  {formatMemberTokens(member.execution)}
                                </span>
                                <span className="hbs-wf-col-time">{durationLabel(member.elapsed)}</span>
                              </>
                            )}
                          </button>
                          {member.dependencies.length > 0 && (nodeStatus === 'pending' || nodeStatus === 'blocked') && (
                            <p className="hbs-workflow-dependencies">
                              {t('prototype.workflow.dependsOn')} {member.dependencies.join(' · ')}
                            </p>
                          )}
                          {member.node.error && (
                            <details className="hbs-workflow-diagnostics">
                              <summary>{t('prototype.agentTask.diagnostics')}</summary>
                              <code>{member.node.error}</code>
                            </details>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )}
      {(error || workflow.error) && (
        <details className="hbs-workflow-diagnostics">
          <summary>{t('prototype.agentTask.diagnostics')}</summary>
          <code>{error || workflow.error}</code>
        </details>
      )}
    </article>
  )
}
