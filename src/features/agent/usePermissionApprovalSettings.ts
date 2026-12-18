// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { useWorkbenchStore } from '@/store'
import { usePermissionUiText } from '@/i18n/usePermissionUiText'
import type { PermissionApprovalSettingsPatch, PermissionApprovalSettingsResult } from '@shared/permissions/permissionApprovalSettings'
import type { PrototypeFormBlockInput, PrototypeFormRowInput } from '@/features/configuration/prototypeFormModel'

export function usePermissionApprovalSettings(active: boolean, workspaceId?: string) {
  const text = usePermissionUiText()
  const models = useWorkbenchStore(state => state.availableModels)
  const [read, setRead] = useState<{ scope?: string; result: PermissionApprovalSettingsResult } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [menu, setMenu] = useState<string | null>(null)
  const generation = useRef(0), currentScope = useRef(workspaceId), saving = useRef(false)
  const scopeEpoch = useRef(0)
  if (currentScope.current !== workspaceId) ++scopeEpoch.current
  currentScope.current = workspaceId
  const result = read?.scope === workspaceId ? read?.result ?? null : null
  const value = result?.ok ? result : null
  const settings = value?.settings
  const formatReasonError = (
    failure: Extract<PermissionApprovalSettingsResult, { ok: false }>,
    mode: 'read' | 'save',
  ): string => {
    const extraMessage = 'message' in failure && typeof failure.message === 'string' && failure.message.trim()
      ? failure.message.trim()
      : undefined
    if (extraMessage) return extraMessage
    if (failure.reason === 'changed') {
      return text('审批设置已在别处更改，已重新读取，请再试一次。')
    }
    if (failure.reason === 'invalid_scope') {
      return `${text(mode === 'read' ? '审批配置无法读取，请检查配置文件。' : '审批设置未保存，请检查配置后重试。')} (${failure.reason})`
    }
    if (failure.reason === 'invalid_settings' || failure.reason === 'save_failed') {
      return `${text(mode === 'read' ? '审批配置无法读取，请检查配置文件。' : '审批设置未保存，请检查配置后重试。')} (${failure.reason})`
    }
    return text(mode === 'read' ? '审批配置无法读取，请检查配置文件。' : '审批设置未保存，请检查配置后重试。')
  }
  const formatCaughtError = (caught: unknown, fallback: string): string => {
    const detail = caught instanceof Error ? caught.message.trim() : String(caught ?? '').trim()
    return detail ? `${fallback} (${detail})` : fallback
  }
  useEffect(() => {
    if (!active) return
    let live = true
    const reload = async () => {
      const revision = ++generation.current
      try {
        const next = await window.workbench.readPermissionApprovalSettings({ workspaceId })
        if (live && revision === generation.current) setRead({ scope: workspaceId, result: next })
      } catch (caught) {
        if (live && revision === generation.current) setError(formatCaughtError(caught, text('无法读取审批设置。')))
      }
    }
    setMenu(null)
    setError(null)
    void reload()
    const off = window.workbench?.onHbsDefaultPermissionProfileChanged?.(scope => { if (!scope.workspaceId || scope.workspaceId === workspaceId) void reload() })
    window.addEventListener('focus', reload)
    return () => { live = false; ++generation.current; off?.(); window.removeEventListener('focus', reload) }
  }, [active, workspaceId, text])
  const save = async (patch: PermissionApprovalSettingsPatch | null) => {
    if (!value || saving.current) return
    const epoch = scopeEpoch.current
    saving.current = true; setBusy(true); setMenu(null)
    try {
      const next = await window.workbench.updatePermissionApprovalSettings({ workspaceId, expectedRevision: value.revision,
        ...(value.workspacePath ? { expectedWorkspacePath: value.workspacePath } : {}), patch })
      if (currentScope.current !== workspaceId || epoch !== scopeEpoch.current) return
      ++generation.current
      if (next.ok) { setRead({ scope: workspaceId, result: next }); setError(null) }
      else {
        setError(formatReasonError(next, 'save'))
        const refreshed = await window.workbench.readPermissionApprovalSettings({ workspaceId })
        if (currentScope.current === workspaceId && epoch === scopeEpoch.current) setRead({ scope: workspaceId, result: refreshed })
      }
    } catch (caught) {
      if (currentScope.current === workspaceId && epoch === scopeEpoch.current) {
        setError(formatCaughtError(caught, text('审批设置未保存，请检查配置后重试。')))
      }
    }
    finally { saving.current = false; setBusy(false) }
  }
  const dropdown = (label: string, selected: string, options: readonly { label: string; select: () => void; active: boolean }[], desc: string): PrototypeFormRowInput => ({
    label: text(label), desc: text(desc), value: selected, isSelect: true, locked: busy || !value,
    click: () => { if (!busy && value) setMenu(menu === label ? null : label) }, ddClose: () => setMenu(null), ddOpen: menu === label,
    ddOptions: options.map(option => ({ name: option.label, active: option.active, click: option.select })),
  })
  const selection = settings?.reviewerModel
  const selectedModel = models.find(model => model.providerId === selection?.providerId && model.modelId === selection?.modelId)
  const modelRow = dropdown('批准判断模型', selection ? `${selectedModel?.name ?? selection.modelId} · ${selectedModel?.provider ?? selection.providerId}` : text('跟随当前会话'), [
    { label: text('跟随当前会话'), active: !selection, select: () => { void save({ reviewerModel: null }) } },
    ...models.filter(model => model.channelType === 'api' && model.available && model.providerId).map(model => ({
      label: `${model.name} · ${model.provider}`, active: model.providerId === selection?.providerId && model.modelId === selection?.modelId,
      select: () => { void save({ reviewerModel: { providerId: model.providerId!, modelId: model.modelId } }) },
    })),
  ], '由这个模型代你判断需要批准的操作；更改后从下一轮生效。')
  const commands = { default: '跟随现有策略', ask: '每次询问', allowlist: '白名单内自动', auto: '全部自动' } as const
  const blocks: PrototypeFormBlockInput[] = [{ title: text('审批策略'), isCard: true, cfgOut: true, cfgClick: () => { void window.workbench.openAppConfiguration() },
    ...(workspaceId ? { inhText: text(value?.overridden ? '本工作区覆盖' : '继承自全局'), inhOvr: value?.overridden,
      titleAct: text(value?.overridden ? '恢复继承' : '覆盖'), titleActClick: () => { void save(value?.overridden ? null : {}) } } : {}),
    rows: [
      { label: text('自动批准只读操作'), desc: text('读取文件、搜索、查看目录结构不再逐条请求批准。'), isToggle: true, on: settings?.autoApproveReads ?? true, locked: busy || !value, click: () => { void save({ autoApproveReads: !settings?.autoApproveReads }) } },
      { label: text('自动批准工作区内的写入'), desc: text('控制文件写入和编辑；删除、移动及工作区外访问仍按各自规则审批。'), isToggle: true, on: settings?.autoApproveWorkspaceWrites ?? true, locked: busy || !value, click: () => { void save({ autoApproveWorkspaceWrites: !settings?.autoApproveWorkspaceWrites }) } },
      dropdown('命令执行', text(commands[settings?.commandExecution ?? 'default']), Object.entries(commands).map(([key, label]) => ({ label: text(label), active: key === settings?.commandExecution, select: () => { void save({ commandExecution: key as keyof typeof commands }) } })), '只控制命令的批准流程；不会扩大权限范围，危险命令仍按安全规则处理。'),
    ],
  }, { isNote: true, note: text('审批设置从下一轮生效；正在执行的回合保持原设置。需要批准时，由当前会话的审批方处理。') }]
  const message = error ?? (result && !result.ok ? formatReasonError(result, 'read') : null)
  if (message) blocks.push({ isCaption: true, caption: message })
  return { modelRow, blocks }
}
