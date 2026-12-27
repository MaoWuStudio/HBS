// SPDX-License-Identifier: MPL-2.0
import { useSecretarySettings } from './useSecretarySettings'
import { ConversationModelSettings } from './ConversationModelSettings'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { createElement, useEffect, useState } from 'react'
import type { ComputerUseStatusSnapshot } from '@shared/computer-use/computerUseState'
import type { ModelOption } from '@/store'
import { type PrototypeFormBlockInput, type PrototypeFormRowInput } from '@/features/configuration/prototypeFormModel'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import type { InstalledExtension, ExtensionSettingValue } from '@shared/extensions/extensionContracts'
import { useSettingsDraft } from './settingsSectionDrafts'
import type { SettingsSectionForm, SettingsSectionModel } from './settingsSectionForm'

export function useSecretarySettingsSection(form: SettingsSectionForm, { extension }: { extension?: InstalledExtension }): SettingsSectionModel {
  const { uiText, busy, run, toggle, dropdown } = form
  const [advancedVoice, setAdvancedVoice] = useSettingsDraft('secretary.advancedVoice', false)
  const [extensionDrafts, setExtensionDrafts] = useState<Record<string, string>>({})
  const secretary = useSecretarySettings()
  const data = secretary.data
  const follow = uiText('跟随应用默认对话模型')
  const devices = [
    ['browser', uiText('浏览器控制'), data?.browser], ['desktop', uiText('桌面控制'), data?.desktop],
    ['diagnostics', uiText('本机命令诊断'), data?.profile.diagnosticsEnabled], ['tray', uiText('关闭窗口时最小化到托盘'), data?.tray],
    ['autostart', uiText('开机自动启动'), data?.autostart],
  ] as const
  const builtinWorkspace = data?.workspaces?.find((item) => item.isBuiltinDefault)
  const extraWorkspaces = (data?.workspaces ?? []).filter((item) => !item.isBuiltinDefault)
  const savedWorkspacePath = data?.profile.defaultWorkspacePath?.trim() || ''
  const isSavedBuiltin = !savedWorkspacePath || (builtinWorkspace ? savedWorkspacePath === builtinWorkspace.path : false)
  const matchedWorkspace = extraWorkspaces.find((item) => item.path === savedWorkspacePath)
  const workspaceChoices = [
    { id: '', label: builtinWorkspace ? `${uiText('内置默认工作区')}（${builtinWorkspace.name}）` : uiText('内置默认工作区') },
    ...extraWorkspaces.map((item) => ({ id: item.path, label: `${item.name} · ${item.path}` })),
    ...(!isSavedBuiltin && !matchedWorkspace ? [{ id: savedWorkspacePath, label: savedWorkspacePath }] : []),
  ]
  const currentWorkspaceLabel = isSavedBuiltin
    ? workspaceChoices[0]!.label
    : matchedWorkspace
      ? `${matchedWorkspace.name} · ${matchedWorkspace.path}`
      : savedWorkspacePath
  const blocks: PrototypeFormBlockInput[] = data ? [{ title: uiText('模型与音色'), isCard: true, rows: [
    { label: uiText('秘书默认模型'), isSelect: true, value: data.profile.defaultModel ? data.models.find(item => item.id === data.profile.defaultModel)?.name ?? data.profile.defaultModel : follow,
      click: event => secretary.setAnchor(event.currentTarget as HTMLElement) },
    dropdown(uiText('默认推理档位'), data.profile.defaultThinkingTier ?? 'off', ['off','low','mid','high','xhigh'].map(id => ({ id, label: id })), tier => {
      if (tier === 'off' || tier === 'low' || tier === 'mid' || tier === 'high' || tier === 'xhigh') void run(() => secretary.save({ method: 'updateProfile', input: { defaultThinkingTier: tier } }))
    }, '', false),
    dropdown(uiText('默认通话音色'), data.voices.find(item => item.id === data.profile.voice)?.name ?? (data.profile.voice || uiText('系统/渠道默认')), [{ id: '', label: uiText('系统/渠道默认') }, ...data.voices.map(item => ({ id: item.id, label: item.name }))],
      voice => { void run(() => secretary.save({ method: 'updateProfile', input: { voice } })) }, '', false),
    { label: createElement('button', {
        type: 'button', 'aria-expanded': advancedVoice, onClick: () => setAdvancedVoice(open => !open),
        style: { display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text-secondary)', font: 'inherit' },
      }, createElement(advancedVoice ? ChevronDown : ChevronRight, { size: 14, 'aria-hidden': true }), uiText('高级声线设置')) },
    ...(advancedVoice ? [dropdown(uiText('语音消息与朗读声线'),
      data.voices.find(item => item.id === data.profile.ttsVoice)?.name || data.profile.ttsVoice || uiText('跟随角色主声线'),
      [{ id: '', label: uiText('跟随角色主声线') }, ...data.voices.map(item => ({ id: item.id, label: item.name }))],
      ttsVoice => { void run(() => secretary.save({ method: 'updateProfile', input: { ttsVoice } })) }, '', false)] : []),
  ] }, { content: createElement(ConversationModelSettings, {
    scopeKey: 'secretary',
  }) }, {title:uiText('通话音效与铃声'),isCard:true,rows:(['ringback','ringtone'] as const).map(slot=>{
    const outbound=slot==='ringback',choices=[{id:'classic',label:uiText('经典')},
      outbound?{id:'gentle',label:uiText('轻柔')}: {id:'chime',label:uiText('和弦')},{id:'mute',label:uiText('静音')},{id:'custom',label:uiText('自定义音频')}]
    const value=data.profile[slot] ?? (outbound?'classic':'chime')
    return {...dropdown(uiText(outbound?'呼出拨号音':'来电铃声'),choices.find(item=>item.id===value)!.label,choices,id=>{
      if(id==='custom' && !data.tones?.[slot]?.hasUpload)void run(()=>secretary.upload(slot))
      else void run(()=>secretary.save({method:'updateProfile',input:{[slot]:id}}))
    },'',false),acts:[{label:uiText('试听'),click:()=>secretary.preview(slot)},{label:uiText('上传音频'),click:()=>void run(()=>secretary.upload(slot))}]}
  }) }, { title: uiText('消息发送'), isCard: true, rows: [
    dropdown(uiText('消息发送习惯'), uiText(({assistant:'简洁助手',lively:'自然活人感',custom:'自定义'})[data.profile.replyHabit ?? 'assistant']),
      [{id:'assistant',label:uiText('简洁助手')},{id:'lively',label:uiText('自然活人感')},{id:'custom',label:uiText('自定义')}], id => {
        if (id === 'assistant' || id === 'lively' || id === 'custom') void run(() => secretary.save({method:'updateProfile',input:{replyHabit:id}}))
      },'',false),
    ...(data.profile.replyHabit === 'custom' ? [{label:uiText('自定义发送习惯'),isTextarea:true, dval:extensionDrafts.secretaryHabit ?? data.profile.customReplyHabitPrompt ?? '',
      input:event=>{ const value=event.currentTarget.value; setExtensionDrafts(prior=>({...prior,secretaryHabit:value})) },
      blur:(event) => { const value = event.currentTarget.value; void run(async () => { await secretary.save({method:'updateProfile',input:{customReplyHabitPrompt:value}}); setExtensionDrafts(prior=>{const next={...prior};if(next.secretaryHabit===value) delete next.secretaryHabit;return next}) }) }
    } satisfies PrototypeFormRowInput] : []),
    dropdown(uiText('通话中任务风格'),uiText(data.profile.voiceTaskHabit === 'focused' ? '专注处理' : '一心多用'),
      [{id:'multitask',label:uiText('一心多用')},{id:'focused',label:uiText('专注处理')}],id => {
        if (id === 'multitask' || id === 'focused') void run(() => secretary.save({method:'updateProfile',input:{voiceTaskHabit:id}}))
      },'',false),
    dropdown(uiText('语音回复'),uiText(({off:'仅文字',smart:'智能穿插语音',always:'优先语音'})[data.profile.voiceReplyMode ?? 'off']),
      [{id:'off',label:uiText('仅文字')},{id:'smart',label:uiText('智能穿插语音')},{id:'always',label:uiText('优先语音')}],id => {
        if (id === 'off' || id === 'smart' || id === 'always') void run(() => secretary.save({method:'updateProfile',input:{voiceReplyMode:id}}))
      },'',false),
  ] }, { title: uiText('本机能力与常驻'), isCard: true, rows: [
    dropdown(
      uiText('操作审批策略'),
      uiText(
        data.profile.approvalMode === 'strict'
          ? '严格（每次操作询问）'
          : data.profile.approvalMode === 'approve_for_me'
            ? '替我批准（独立审查会话自动把关）'
            : '标准高自主（仅高危询问）',
      ),
      [
        { id: 'autonomous', label: uiText('标准高自主（仅高危询问）') },
        { id: 'approve_for_me', label: uiText('替我批准（独立审查会话自动把关）') },
        { id: 'strict', label: uiText('严格（每次操作询问）') },
      ],
      (nextMode) => {
        if (nextMode === 'autonomous' || nextMode === 'approve_for_me' || nextMode === 'strict') {
          void run(() => secretary.save({ method: 'updateProfile', input: { approvalMode: nextMode } }))
        }
      },
      uiText('标准高自主下常规网页、桌面与命令操作免逐次确认；替我批准由独立防注入审查会话把关，本体窗口永不免审。'),
      false,
    ),
    ...(() => {
      const idle = data.profile.activityIdleMinutes
      const choices = [{ id: 'auto', label: uiText('跟随渠道') },
        ...[...new Set([5, 30, 60, ...(idle ? [idle] : [])])].map(n => ({ id: String(n), label: uiText(`${n} 分钟`) })),
        { id: 'custom', label: uiText('自定义时长') }]
      const custom = extensionDrafts.customIdle === '1'
      const fields = [
        ...(custom ? [['activityIdleMinutes', '自定义活跃时长（分钟）'] as const] : []),
        ...(idle === null && !custom ? [['activityDefaultMinutes', '未知渠道活跃时长（分钟）'] as const] : []),
        ['recentActivityCount', '冷启动活动索引数'], ['recentMessageCount', '冷启动消息数'], ['historyTokenBudget', '历史 Token 预算'],
      ] as const
      return [
        dropdown(uiText('主聊活跃时长'), choices.find(c => c.id === (custom ? 'custom' : String(idle ?? 'auto')))!.label,
          choices, id => {
            setExtensionDrafts(prev => ({ ...prev, customIdle: id === 'custom' ? '1' : '0' }))
            if (id !== 'custom') void run(() => secretary.save({ method: 'updateProfile', input: { activityIdleMinutes: id === 'auto' ? null : Number(id) } }))
          }, uiText('从主聊结束计时。冷却后再聊时恢复近期对话，历史原文仍可回查。'), false),
        ...fields.map(([key, label]): PrototypeFormRowInput => ({
          label: uiText(label), isInput: true, inputW: '120px',
          dval: extensionDrafts[key] ?? String(data.profile[key] ?? data.profile.activityDefaultMinutes),
          input: event => {
            const value = event.currentTarget.value
            setExtensionDrafts(prev => ({ ...prev, [key]: value }))
          },
          blur: event => {
            const text = event.currentTarget.value.trim()
            const n = Number(text)
            setExtensionDrafts(prev => { const next = { ...prev }; delete next[key]; return next })
            if (!text || !Number.isSafeInteger(n) || n < (key.startsWith('activity') ? 1 : 0) || n === data.profile[key]) return
            void run(() => secretary.save({ method: 'updateProfile', input: { [key]: n } }))
          },
        })),
      ]
    })(),
    dropdown(uiText('默认指向工作区'), currentWorkspaceLabel, workspaceChoices, (nextId) => {
      void run(() => secretary.save({ method: 'updateProfile', input: { defaultWorkspacePath: nextId || null } }))
    }, '', false),
    ...devices.map(([device, label, on]) => toggle(label, !!on, () => { void run(() => secretary.save({ method: 'setDevice', input: { device, enabled: !on } })) })),
    toggle(uiText('自动整理记忆'), data.profile.autoDreamEnabled, () => { void run(() => secretary.save({ method: 'updateProfile', input: { autoDreamEnabled: !data.profile.autoDreamEnabled } })) }),
    (() => {
      const defaultPrompt = data.defaultDreamPrompt ?? ''
      const effectivePrompt = data.profile.dreamPrompt?.trim() || data.dreamPrompt || defaultPrompt
      const currentDraft = extensionDrafts.secretaryDreamPrompt ?? effectivePrompt
      return {
        label: uiText('记忆提炼准则'),
        desc: uiText('决定 Dream 自动整理时保留哪些长期事实、过滤哪些临时噪音；清空或点击恢复默认可回到内置准则。'),
        isTextarea: true,
        taMinH: '110px',
        dval: currentDraft,
        acts: [
          {
            label: uiText('复制准则'),
            click: () => {
              void navigator.clipboard?.writeText(currentDraft).catch(() => {})
            },
          },
          {
            label: uiText('恢复默认准则'),
            click: () => {
              void run(async () => {
                await secretary.save({ method: 'updateProfile', input: { dreamPrompt: '' } })
                setExtensionDrafts((prior) => {
                  const next = { ...prior }
                  delete next.secretaryDreamPrompt
                  return next
                })
              })
            },
          },
        ],
        input: (event) => {
          const value = event.currentTarget.value
          setExtensionDrafts((prior) => ({ ...prior, secretaryDreamPrompt: value }))
        },
        blur: (event) => {
          const value = event.currentTarget.value
          const nextValue = value.trim() === defaultPrompt.trim() ? '' : value
          void run(async () => {
            await secretary.save({ method: 'updateProfile', input: { dreamPrompt: nextValue } })
            setExtensionDrafts((prior) => {
              const next = { ...prior }
              if (next.secretaryDreamPrompt === value) delete next.secretaryDreamPrompt
              return next
            })
          })
        },
      } satisfies PrototypeFormRowInput
    })(),
  ] }] : [{ isNote: true, note: secretary.error ?? uiText('正在读取…') }]
  return {
    title: extension?.name,
    blocks,
    reset: async () => {
      secretary.setAnchor(null)
      setExtensionDrafts({})
      await secretary.save({
        method: 'updateProfile',
        input: {
          defaultModel: '',
          defaultThinkingTier: 'off',
          voice: '',
          ttsVoice: '',
          ringback: 'classic',
          ringtone: 'chime',
          replyHabit: 'assistant',
          voiceTaskHabit: 'multitask',
          voiceReplyMode: 'off',
          approvalMode: 'autonomous',
          activityIdleMinutes: null, activityDefaultMinutes: 30, recentActivityCount: 6, recentMessageCount: 12, historyTokenBudget: 4096,
          defaultWorkspacePath: null,
          autoDreamEnabled: true,
        },
      })
    },
    predictionModelPicker: secretary.anchor && secretary.data ? {
      anchor: secretary.anchor, inheritLabel: uiText('跟随应用默认对话模型'),
      selection: (() => { const selected = secretary.data.models.find(item => item.id === secretary.data?.profile.defaultModel); return selected && { provider: selected.provider, model: selected.modelId } })(),
      onClose: () => secretary.setAnchor(null),
      onPick: (model: ModelOption | undefined) => { secretary.setAnchor(null); void run(() => secretary.save({ method: 'updateProfile', input: { defaultModel: model?.id ?? '' } })) },
    } : null,
  }
}

export function useExtensionSettings(form: SettingsSectionForm, { extension }: { extension?: InstalledExtension }): SettingsSectionModel {
  const { uiText, busy, run, toggle, dropdown } = form
  const { refresh: refreshExtensions } = useInstalledExtensions()
  const [extensionDrafts, setExtensionDrafts] = useState<Record<string, string>>({})
  const [cuSnapshot, setCuSnapshot] = useState<ComputerUseStatusSnapshot | null>(null)
  const isComputerUseExtension = extension?.packageId === 'hbs.computer-use' || extension?.id === 'hbs.computer-use'
  useEffect(() => {
    if (!isComputerUseExtension || typeof window.workbench?.computerUseGetState !== 'function') {
      setCuSnapshot(null)
      return
    }
    let alive = true
    void window.workbench.computerUseGetState()
      .then((snapshot) => { if (alive) setCuSnapshot(snapshot) })
      .catch(() => {})
    const unsubscribe = window.workbench.onComputerUseStateChanged?.((snapshot) => {
      if (alive) setCuSnapshot(snapshot)
    })
    return () => {
      alive = false
      unsubscribe?.()
    }
  }, [isComputerUseExtension])
  if (!extension) return { blocks: [] }
  const save = (settingId: string, value: ExtensionSettingValue) => run(async () => {
    const result = await window.workbench.extensionsUpdateSetting({ extensionId: extension.id, settingId, value })
    if (!result.ok) throw new Error(result.error.message)
    await refreshExtensions()
    setExtensionDrafts((current) => { const next = { ...current }; delete next[settingId]; return next })
  })
  const blocks: PrototypeFormBlockInput[] = [{
    title: extension.name,
    isCard: true,
    rows: extension.contributes.settings
      .map((setting): PrototypeFormRowInput => {
        const value = extension.settings[setting.id] ?? setting.default
        if (setting.type === 'boolean') return { ...toggle(setting.label, value === true, () => { void save(setting.id, value !== true) }, setting.description), settingKey: setting.id }
        if (setting.type === 'choice') return { ...dropdown(setting.label, setting.options.find((option) => option.value === value)?.label ?? String(value), setting.options.map((option) => ({ id: option.value, label: option.label })), (selected) => { void save(setting.id, selected) }, setting.description, false), settingKey: setting.id }
        return { settingKey: setting.id, label: setting.label, desc: setting.description, isInput: true, dval: extensionDrafts[setting.id] ?? String(value), locked: busy,
          input: (event) => { const value = event.currentTarget.value; setExtensionDrafts((current) => ({ ...current, [setting.id]: value })) },
          blur: (event) => { const next = setting.type === 'number' ? Number(event.currentTarget.value) : event.currentTarget.value; if (next !== value) void save(setting.id, next) },
        }
      }),
  }]
  const isWindowsClient = typeof navigator !== 'undefined' && /Win/iu.test(navigator.platform || navigator.userAgent)
  if (isComputerUseExtension && cuSnapshot && (cuSnapshot.elevationSupported ?? (cuSnapshot.supported && isWindowsClient))) {
    const persistent = cuSnapshot.elevationPersistent === true
    const needsRefresh = !persistent && cuSnapshot.elevationInstalled === true
    const temporary = !persistent && cuSnapshot.elevated === true
    const grantAction = {
      label: needsRefresh ? uiText('更新授权') : uiText('开启长期授权'),
      click: () => {
        void run(async () => {
          const res = await window.workbench.computerUseControl({ action: 'request-elevation' })
          setCuSnapshot(res.snapshot)
        })
      },
    }
    const revokeAction = {
      label: uiText('撤销授权'),
      click: () => {
        void run(async () => {
          const res = await window.workbench.computerUseControl({ action: 'revoke-elevation' })
          setCuSnapshot(res.snapshot)
        })
      },
    }
    blocks.push({
      title: uiText('管理员窗口控制'),
      isCard: true,
      rows: [persistent ? {
        label: uiText('已长期授权'),
        desc: uiText('重启后仍有效。撤销授权不影响普通窗口。'),
        acts: [revokeAction],
      } : needsRefresh ? {
        label: uiText('长期授权待更新'),
        desc: uiText('更新时需要 Windows 确认。普通窗口不受影响。'),
        acts: [grantAction, revokeAction],
      } : temporary ? {
        label: uiText('临时授权中'),
        desc: uiText('临时授权不会在重启后保留。'),
        acts: [revokeAction],
      } : {
        label: uiText('按需授权'),
        desc: uiText('普通窗口无需管理员权限。控制管理员窗口时，Windows 会请求确认。'),
        acts: [grantAction],
      }],
    })
  }
  return {
    title: extension.name,
    blocks,
    reset: extension.contributes.settings.length ? async () => {
      for (const setting of extension.contributes.settings) {
        const result = await window.workbench.extensionsUpdateSetting({
          extensionId: extension.id,
          settingId: setting.id,
          value: setting.default,
        })
        if (!result.ok) throw new Error(result.error.message)
      }
      await refreshExtensions()
      setExtensionDrafts({})
    } : undefined,
  }
}
