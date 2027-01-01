// SPDX-License-Identifier: MPL-2.0
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAgentToolsText } from '@/features/agent/useAgentToolsText'
import { useI18n } from '@/i18n/I18nProvider'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { WorkbenchUiContext } from '@/components/ui/workbenchUi'
import { requestStageWorkflow } from '@/features/agent/useStageWorkflows'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import {
  expandPersonalCommand,
  personalCommandId,
  type PersonalCommandList,
  type PersonalQuery,
} from '@shared/commands/personalCommands'

const empty: PersonalCommandList = { items: [], errors: [] }
export function usePersonalInventory({ workspacePath, sessionId }: PersonalQuery) {
  const key = JSON.stringify([workspacePath, sessionId])
  const [state, set] = useState<{ key: string; data: PersonalCommandList }>()
  const [epoch, reload] = useState(0)
  const refresh = useCallback(() => reload((value) => value + 1), [])
  useEffect(() => {
    if (!window.workbench?.listPersonalCommands) return
    return window.workbench.onAgentConfigurationChanged?.((event) => {
      if (event?.target === 'command') refresh()
    })
  }, [refresh])
  useEffect(() => {
    if (!window.workbench?.listPersonalCommands) return
    let disposed = false
    void window.workbench.listPersonalCommands({ workspacePath, sessionId }).then(
      (data) => {
        if (!disposed) set({ key, data })
      },
      (error: unknown) => {
        if (!disposed)
          set({ key, data: { items: [], errors: [error instanceof Error ? error.message : '个人命令读取失败'] } })
      },
    )
    return () => {
      disposed = true
    }
  }, [key, workspacePath, sessionId, epoch])
  return { ...((state?.key === key && state.data) || empty), refresh }
}

type PersonalRunContext = { draft: string; selection: string; current(): boolean }
type PersonalResult =
  | { type: 'handled' }
  | { type: 'cancelled' }
  | { type: 'draft' | 'submit' | 'skill'; text: string }
  | { type: 'host'; id: string }
  | { type: 'extension'; packageId: string; actionId: string }

export function usePersonalCommands({ workspacePath, sessionId }: PersonalQuery) {
  const { items: source, refresh } = usePersonalInventory({ workspacePath, sessionId })
  const { extensions } = useInstalledExtensions()
  const ui = useContext(WorkbenchUiContext)
  const t = useAgentToolsText()
  const { t: translate } = useI18n()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const lifetime = useRef<object | null>(null)
  const view = useMemo(() => ({ workspacePath, sessionId, safeMode }), [workspacePath, sessionId, safeMode])
  useLayoutEffect(() => {
    lifetime.current = view
    return () => {
      lifetime.current = null
    }
  }, [view])
  const items = useMemo(
    () =>
      safeMode
        ? []
        : source
            .filter((entry) => entry.asset.enabled)
            .map(({ asset, revision }) => ({
              id: personalCommandId(asset),
              label: asset.name,
              aliases: asset.aliases,
              description: asset.description ?? '',
              revision,
              input: asset.input,
              output: asset.output,
              triggers: asset.triggers,
              placements: asset.placements,
              parameters: asset.parameters,
            })),
    [source, safeMode],
  )

  const run = useCallback(
    async (id: string, args: string, context: PersonalRunContext): Promise<PersonalResult> => {
      const active = () => lifetime.current === view && context.current()
      const entry = source.find(({ asset }) => asset.enabled && personalCommandId(asset) === id)
      if (safeMode || !entry || !active()) throw new Error('个人命令或目标已失效')
      const { asset, revision } = entry
      const current = async () => {
        if (!active()) return false
        const next = await window.workbench.listPersonalCommands({ workspacePath, sessionId })
        if (
          !next.items.some(
            (item) => personalCommandId(item.asset) === id && item.revision === revision && item.asset.enabled,
          )
        ) {
          refresh()
          throw new Error(t('个人命令已变更，请重选'))
        }
        return active()
      }
      // Old personal commands keep their input and confirmation behavior without a retired skill.
      const action = asset.action.kind === 'skill' && asset.action.scope === 'system' && asset.action.skillId === 'explain'
        ? { kind: 'template' as const, template: translate('composer.command.explain.prompt') + '\n' + asset.action.template }
        : asset.action
      const text = expandPersonalCommand({ ...asset, action }, args, context)
      if (action.kind === 'workflow') {
        if (!sessionId) throw new Error(t('工作流需要有效的父会话与回合'))
        const snapshot = await requestStageWorkflow({ type: 'list', sessionId })
        if (!snapshot.ok) throw new Error(snapshot.error)
        const workflow = snapshot.snapshot.workflows.find(
          (w) => w.id === action.workflowId && w.parentSessionId === sessionId && w.parentTurnId,
        )
        if (!workflow) throw new Error(t('当前会话没有该工作流或父回合已失效'))
        if (action.operation === 'rerun' && workflow.status !== 'completed')
          throw new Error(t('仅已完成的工作流能重新运行'))
        const label = t({ resume: '继续', pause: '暂停', cancel: '取消', rerun: '重新运行' }[action.operation])
        if (
          !active() ||
          !ui ||
          !(await ui.confirm({
            title: label + ' · ' + t('工作流'),
            label,
            tone: action.operation === 'cancel' ? 'danger' : 'primary',
            body: [
              workflow.definition.title,
              ...workflow.definition.nodes.map((n) => n.title + ' · ' + n.prompt),
              ...(['resume', 'rerun'].includes(action.operation)
                ? [t('将通过原生子任务执行，可能联网、写入文件并产生模型费用。')]
                : []),
            ].join('\n'),
          })) ||
          !(await current())
        )
          return { type: 'cancelled' }
        const result = await requestStageWorkflow({
          sessionId,
          workflowId: workflow.id,
          requestId: crypto.randomUUID(),
          type: action.operation,
          expectedRevision: workflow.revision,
        }).catch(() => {
          throw new Error(t('工作流操作的结果尚未确认，请先在任务面核对。'))
        })
        if (!result.ok) throw new Error(result.error)
        if (active()) ui.notify(t('工作流操作已接纳，可在任务面查看进度'), 'success')
        return { type: 'handled' }
      }
      const submit = asset.output === 'submit' && !(action.kind === 'template' && /^\s*[/／]/u.test(text))
      if (
        (submit || (asset.scope === 'workspace' && (action.kind === 'host' || action.kind === 'extension'))) &&
        (!active() ||
          !ui ||
          !(await ui.confirm({
            title: asset.name,
            label: asset.output === 'submit' ? t('确认发送') : t('执行'),
            body:
              asset.output === 'submit' ? text + '\n' + t('将发送给会话模型，可能产生费用。') : JSON.stringify(action),
          })))
      )
        return { type: 'cancelled' }
      if (!(await current())) return { type: 'cancelled' }
      if (action.kind === 'extension') {
        const sourceExtension = extensions.find((ext) => ext.enabled && ext.packageId === action.packageId)
        const result = await window.workbench.extensionsList()
        const matches = result.ok
          ? result.value.extensions.filter((ext) => ext.enabled && ext.packageId === action.packageId)
          : []
        const live = matches[0]
        if (
          !sourceExtension ||
          matches.length !== 1 ||
          live.id !== sourceExtension.id ||
          live.installedAt !== sourceExtension.installedAt ||
          live.version !== sourceExtension.version ||
          !live.contributes.actions?.some((a) => a.id === action.actionId)
        )
          throw new Error(t('插件动作不可用或已变更'))
      }
      if (action.kind === 'skill') {
        const skills = await window.workbench.listAssetManifests({ workspacePath, sessionId, kinds: ['skill'] })
        const matches = skills.assets.filter(
          (item) => item.scope === action.scope && item.asset.kind === 'skill' && item.asset.id === action.skillId,
        )
        if (matches.length !== 1 || !matches[0].asset.enabled || matches[0].availabilityError)
          throw new Error(t('指定来源的技能已停用或不可用'))
      }
      if (!active()) return { type: 'cancelled' }
      if (action.kind === 'template' || action.kind === 'skill') {
        if (submit) return { type: 'submit', text }
        return { type: action.kind === 'skill' ? 'skill' : 'draft', text }
      }
      if (action.kind === 'host') return { type: 'host', id: action.id }
      if (action.kind === 'extension')
        return { type: 'extension', packageId: action.packageId, actionId: action.actionId }
      const { runPersonalAutomation } = await import('./PersonalAutomationPanel')
      if (!active()) return { type: 'cancelled' }
      if (
        !ui ||
        !(await runPersonalAutomation(asset, asset.scope === 'global' ? null : workspacePath, text, active, ui))
      )
        return { type: 'cancelled' }
      return { type: 'handled' }
    },
    [source, extensions, ui, refresh, sessionId, workspacePath, safeMode, view, t, translate],
  )
  return { items, run }
}
