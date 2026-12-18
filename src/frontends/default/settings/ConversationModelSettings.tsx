// SPDX-License-Identifier: MPL-2.0
import { ChevronLeft, ChevronRight, MessageSquare, X } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { auxiliaryIssueLabel, auxiliaryTaskNames, useAuxiliaryText } from '@/features/agent/auxiliaryRoutingText'
import { useAgentConfigurationRevision } from '@/features/agent/useAgentConfigurationRevision'
import { AuxiliaryModelRow, findModel, locateAuxiliaryRow, ModelOptions, targetId, toTarget } from '@/features/agent/AuxiliaryModelRow'
import '@/features/agent/AuxiliaryRouting.css'
import { conversationChoice, saveConversationChoice } from '@/features/chat/composer/conversationRouting'
import { getPathLeaf, getWorkspaceDisplayName } from '@/features/workspace/workspaceDisplayNames'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import { predictionWorkspaceKey } from '@shared/agents/predictionPolicy'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import {
  auxiliaryTargetIssue, type AuxiliaryChoice, type AuxiliarySnapshot, type ConversationTask,
} from '@shared/providers/auxiliaryRouting'
import { readPreferredSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import './ConversationModelSettings.css'

type Props = {
  scopeKey: string
  parentKey?: string
  workspacePath?: string
  sessionId?: string
  showCompaction?: boolean
  disabled?: boolean
  beforeSave?: () => Promise<unknown>
  onSaved?: () => void
  renderPreview?: (snapshot: AuxiliarySnapshot) => ReactNode
}
type Metadata = SessionInfo['metadata']
type Label = (zh: string, en: string) => string
type Target = Pick<SessionInfo, 'id' | 'title' | 'workspacePath'>
const sessionKeys = (session: Target) => [predictionWorkspaceKey(session.workspacePath), 'session:' + session.id].filter(Boolean)
const GlobalRouting = lazy(() => import('@/features/agent/AuxiliaryRouting').then(module => ({ default: module.AuxiliaryRouting })))

function useLabels() {
  const { locale, runtimeLocale } = useI18n()
  const zh = (runtimeLocale ?? locale).startsWith('zh')
  return useCallback<Label>((a, b) => zh ? a : b, [zh])
}

function describe(snapshot: AuxiliarySnapshot, task: ConversationTask, keys: string[], metadata: Metadata, t: Label) {
  const { source, choice, target, followsSession } = conversationChoice(snapshot.settings, task, keys, metadata)
  const direct = followsSession && readPreferredSessionExecutionRoute(metadata)
  const resolved = direct && direct.apiProvider ? { provider: direct.apiProvider, modelId: direct.model } : target
  const model = resolved && findModel(snapshot.models, resolved)
  const label = model?.name || resolved?.modelId || (followsSession ? t('跟随会话模型', 'Use conversation model') : t('未配置', 'Not configured'))
  const channel = model?.channel || resolved?.provider
  const issue = resolved ? auxiliaryTargetIssue(model, resolved, !!choice.localOnly) : undefined
  return { source, choice, label, issue, channel, detail: [channel, label].filter(Boolean).join(' · ') }
}

function editorTarget(session: Target): Props {
  return { scopeKey: 'session:' + session.id, workspacePath: session.workspacePath, sessionId: session.id }
}

function RouteDialog({ title, close, focus, ...props }: Props & { title: string; close: () => void; focus?: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  useNativeDialog(ref, { onDismiss: close })
  const t = useLabels()
  useEffect(() => {
    const dialog = ref.current
    if (!dialog || !focus) return
    const locate = () => {
      if (!dialog.querySelector('[data-aux-id="' + focus + '"]')) return
      observer.disconnect()
      locateAuxiliaryRow(dialog, focus)
    }
    const observer = new MutationObserver(locate)
    observer.observe(dialog, { childList: true, subtree: true })
    locate()
    return () => observer.disconnect()
  }, [focus])
  return <dialog className="hbs-route-dialog" ref={ref} aria-label={title}>
    <header><strong>{title}</strong>
      <button type="button" aria-label={t('关闭', 'Close')} onClick={close}><X size={16} /></button>
    </header>
    {props.scopeKey ? <ConversationModelSettings {...props} /> : <Suspense><GlobalRouting inline /></Suspense>}
  </dialog>
}

/** Read only the visible page. Index projections need not retain private metadata. */
function PreviewRow({ session, snapshot, task, open }: {
  session: SessionInfo; snapshot: AuxiliarySnapshot; task: ConversationTask; open(): void
}) {
  const t = useLabels()
  const text = useAuxiliaryText()
  const [metadata, setMetadata] = useState<Metadata>(session.metadata)
  useEffect(() => {
    let active = true
    setMetadata(session.metadata)
    void window.workbench.getSessionMetadata?.(session.id).then(value => {
      if (active) setMetadata(value)
    }).catch(() => {})
    return () => { active = false }
  }, [session.id, session.metadata])
  const result = describe(snapshot, task, sessionKeys(session), metadata, t)
  const workspace = getWorkspaceDisplayName(session.workspacePath) || getPathLeaf(session.workspacePath)
  const origin = result.issue ? text(auxiliaryIssueLabel(result.issue))
    : result.source.startsWith('session:') ? t('本会话', 'Conversation')
      : result.source.startsWith('workspace:') ? t('工作区', 'Workspace')
        : result.choice.mode === 'inherit' ? text('默认辅助模型')
          : result.choice.mode === 'model' ? t('全局指定', 'Global selection') : t('会话模型', 'Conversation model')
  const label = [workspace, session.title || t('新对话', 'New chat')].filter(Boolean).join(' · ')
  return <button type="button" className="hbs-route-preview-row" onClick={open}
    data-hbs-tooltip={[label, result.detail].join(' · ')}>
    <span><MessageSquare size={14} /><span>{label}</span></span>
    <span className={result.issue ? 'route-warning' : ''}>{origin}</span>
    <span>{result.label}</span><ChevronRight size={15} />
  </button>
}

export function ConversationRoutePreview({ snapshot, workspacePath }: { snapshot: AuxiliarySnapshot; workspacePath?: string }) {
  const t = useLabels()
  const text = useAuxiliaryText()
  const [task, select] = useState<ConversationTask>('prediction')
  const [page, setPage] = useState(0)
  const [target, show] = useState<Target>()
  const sessions = useWorkbenchStore(state => state.sessions)
  const current = useWorkbenchStore(state => state.currentSessionId)
  const rows = useMemo(() => {
    const workspace = predictionWorkspaceKey(workspacePath)
    const eligible = sessions.filter(session => !session.archivedAt && !session.provisionalDraft && !session.extensionAssistantApp
      && (!session.sessionKind || session.sessionKind === 'conversation')
      && (!workspace || predictionWorkspaceKey(session.workspacePath) === workspace))
    const active = eligible.find(s => s.id === current)
    return active ? [active, ...eligible.filter(s => s !== active)] : eligible
  }, [sessions, workspacePath, current])
  if (!rows.length) return null
  const pages = Math.ceil(rows.length / 4)
  const index = Math.min(page, pages - 1)
  const tasks = ['prediction', 'compaction'] as const
  return <div className="hbs-route-preview">
    <div className="hbs-route-preview-head">
      <strong>{t('生效预览', 'Effective models')}</strong>
      <ThemedSelect aria-label={t('预览用途', 'Preview task')} value={task}
        onChange={event => select(event.currentTarget.value as ConversationTask)}>
        {tasks.map(key => <option value={key} key={key}>{text(auxiliaryTaskNames[key])}</option>)}
      </ThemedSelect>
      {pages > 1 && <>
        <button type="button" aria-label={t('上一页', 'Previous page')} disabled={!index}
          onClick={() => setPage(index - 1)}><ChevronLeft size={15} /></button>
        <span>{index + 1} / {pages}</span>
        <button type="button" aria-label={t('下一页', 'Next page')} disabled={index + 1 >= pages}
          onClick={() => setPage(index + 1)}><ChevronRight size={15} /></button>
      </>}
    </div>
    {rows.slice(index * 4, (index + 1) * 4).map(session =>
      <PreviewRow key={session.id} {...{ session, snapshot, task }} open={() => show(session)} />)}
    {target && rows.some(item => item.id === target.id && item.workspacePath === target.workspacePath) &&
      <RouteDialog {...editorTarget(target)} title={target.title || t('当前会话', 'Current conversation')} close={() => show(undefined)} />}
  </div>
}

export function ConversationModelSettings(props: Props) {
  const { scopeKey, sessionId, workspacePath, disabled, showCompaction = true } = props
  const session = scopeKey.startsWith('session:') ? sessionId : undefined
  const parent = props.parentKey ?? (session ? predictionWorkspaceKey(workspacePath) : '')
  const keys = [parent, scopeKey].filter(Boolean)
  const t = useLabels()
  const text = useAuxiliaryText()
  const revision = useAgentConfigurationRevision()
  const [origin, setOrigin] = useState<{ scope: string; focus: string }>()
  const [snapshot, setSnapshot] = useState<AuxiliarySnapshot>()
  const [metadata, setMetadata] = useState<Metadata>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [refresh, reload] = useState(0)
  const generation = useRef(0)
  const saving = useRef(false)
  const identity = useRef(scopeKey)
  identity.current = scopeKey
  useEffect(() => {
    const run = ++generation.current
    if (!window.workbench?.getAuxiliaryRouting) return
    void Promise.all([window.workbench.getAuxiliaryRouting(), session ? window.workbench.getSessionMetadata(session) : null])
      .then(([next, meta]) => {
        if (run !== generation.current) return
        setMetadata(meta)
        setSnapshot(next)
      }).catch(() => {
        if (run === generation.current) setError(text('无法读取辅助模型配置'))
      })
    return () => { generation.current++ }
  }, [revision, session, scopeKey, refresh, text])
  if (!snapshot && !error) return null
  const save = async (task: ConversationTask, choice?: AuxiliaryChoice) => {
    if (!snapshot || disabled || saving.current) return
    saving.current = true
    setBusy(true)
    setError('')
    const run = ++generation.current
    try {
      await props.beforeSave?.()
      const saved = await saveConversationChoice(snapshot.settings, task, scopeKey, choice, metadata,
        () => identity.current === scopeKey && generation.current === run)
      if (identity.current === scopeKey) {
        setSnapshot(saved)
        props.onSaved?.()
      }
    } catch (reason) {
      if (identity.current === scopeKey) setError(reason instanceof Error && /changed|conflict/.test(reason.message)
        ? t('配置已更新，请重新选择。', 'Settings changed. Choose again.') : text('保存失败，请检查配置后重试'))
    } finally {
      saving.current = false
      setBusy(false)
      reload(n => n + 1)
    }
  }
  const parentLabel = parent ? t('工作区', 'Workspace') : t('全局设置', 'Global settings')
  const followLabel = parent ? t('跟随工作区', 'Use workspace') : t('跟随全局设置', 'Use global settings')
  const row = (task: ConversationTask) => {
    if (!snapshot) return null
    const { settings, models } = snapshot
    const resolved = describe(snapshot, task, keys, metadata, t)
    const { choice, issue } = resolved
    const inherited = resolved.source !== scopeKey
    const selected = inherited ? 'parent' : choice.target ? targetId(choice.target) : choice.mode
    const from = inherited ? parentLabel : choice.mode === 'inherit' ? text('默认辅助模型')
      : choice.mode === 'session' ? session ? t('会话模型', 'Conversation model') : undefined : resolved.channel
    const label = text(auxiliaryTaskNames[task])
    const restore = parent ? t('恢复跟随工作区', 'Restore workspace setting') : t('恢复跟随全局', 'Restore global setting')
    const change = (id: string) => {
      const item = models.find(model => !model.hidden && targetId(model) === id)
      if (item) void save(task, { mode: 'model', target: toTarget(item) })
      else if (id === 'parent') void save(task)
      else if (id === 'inherit' || id === 'session') void save(task, { mode: id })
    }
    return <AuxiliaryModelRow key={task} task={task} rowId={task} label={label} value={selected} onChange={change}
      source={from} summary={resolved.detail} applied={resolved.label} localOnly={choice.localOnly}
      locate={inherited ? () => setOrigin({ scope: parent, focus: task })
        : choice.mode === 'inherit' ? () => setOrigin({ scope: '', focus: 'default' }) : undefined}
      warning={issue && text(auxiliaryIssueLabel(issue))} resetLabel={restore} reset={inherited ? undefined : () => void save(task)}>
      <option value="parent">{followLabel}</option>
      <option value="session">{text('跟随会话模型')}</option>
      <option value="inherit">{text('跟随默认辅助模型')}</option>
      {!inherited && selected !== 'session' && selected !== 'inherit' && !models.some(m => !m.hidden && targetId(m) === selected) &&
        <option disabled value={selected}>{resolved.label}</option>}
      <optgroup label={text('直连模型')}><ModelOptions models={models} localOnly={choice.localOnly} /></optgroup>
    </AuxiliaryModelRow>
  }
  return <>
    <div className="hbs-aux hbs-route-local" aria-busy={busy}>
      <fieldset disabled={disabled || busy}>{row('prediction')}{showCompaction && row('compaction')}</fieldset>
      {error && <div role="alert">{error}<button type="button" onClick={() => { setError(''); reload(n => n + 1) }}>{text('重新读取')}</button></div>}
    </div>
    {snapshot && props.renderPreview?.(snapshot)}
    {origin && <RouteDialog title={origin.scope
      ? getWorkspaceDisplayName(workspacePath) || getPathLeaf(workspacePath) || parentLabel
      : t('全局 · 辅助模型', 'Global · Auxiliary models')}
      scopeKey={origin.scope} focus={origin.focus} workspacePath={workspacePath} close={() => { setOrigin(undefined); reload(n => n + 1) }} />}
  </>
}
