// SPDX-License-Identifier: MPL-2.0
import { useConfigManagedSettings } from './useConfigManagedSettings'
import { createElement, useEffect, useState } from 'react'
import { VoiceSettingsSection } from './VoiceSettingsSection'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import { isWorkbenchCommandAvailable, KEY_DEFAULTS, useWorkbenchCommands, type WorkbenchCommandId } from '@/features/commands/workbenchCommands'
import { type PrototypeFormBlockInput, type PrototypeFormRowInput } from '@/features/configuration/prototypeFormModel'
import { DEFAULT_WORKBENCH_NOTIFICATION_PREFERENCES, type WorkbenchNotificationPreferencesPatch } from '@shared/contracts/workbenchNotifications'
import { publishVoicePersonalPreferences } from '@/features/voice/voicePersonalPreferences'
import { createUserProfilePromptModule, type UserProfilePatch } from '@shared/agents/userProfile'
import { useNavigate } from 'react-router-dom'
import { extensionAppPath, useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { downloadPercent, shutdownWaitCopy, updateTransferNote, useAppUpdates } from '@/features/configuration/useAppUpdates'
import { formatAppVersionDisplay } from '@shared/app/appBuildInfo'
import { BUILTIN_SETTINGS, windowClosePreferences } from '@shared/settings/settingsRegistry'
import { useSettingsDraft, useSettingsDraftRef } from './settingsSectionDrafts'
import type { SettingsSectionForm, SettingsSectionModel } from './settingsSectionForm'
import { bootstrapRead, notificationsRead, profileRead, terminalShellsRead, useSettingsRead, versionRead } from './settingsReads'

export function useLanguageSettings(form: SettingsSectionForm): SettingsSectionModel {
  const { uiText, settingDropdown } = form
  const { extensions } = useInstalledExtensions()
  const { localePreference, setLocalePreference } = useI18n()
  const extensionLanguageChoices = extensions
    .filter((extension) => extension.enabled)
    .flatMap((extension) =>
      (extension.contributes.languagePacks ?? []).map((pack) => ({
        id: `ext:${extension.id}:${pack.id}`,
        label: pack.label,
      })),
    )
  const blocks: PrototypeFormBlockInput[] = [{
    title: uiText("区域"),
    isCard: true,
    rows: [
      settingDropdown(
        'localePreference',
        localePreference,
        (id) => { void setLocalePreference(id as typeof localePreference) },
        extensionLanguageChoices,
        uiText('跟随系统'),
      ),
    ],
  }]
  return { blocks, reset: () => setLocalePreference('system') }
}

export function useVoiceSettings(): SettingsSectionModel {
  const commands = useWorkbenchCommands()
  const [voiceResetEpoch, setVoiceResetEpoch] = useState(0)
  return {
    blocks: [{ content: createElement(VoiceSettingsSection, { key: voiceResetEpoch }) }],
    reset: async () => {
      for (const id of ['voice.live-call', 'composer.dictate-hold', 'composer.dictate-toggle'] as const) {
        commands.setBinding(id, KEY_DEFAULTS[id].key)
      }
      if (typeof window.workbench?.setModalitySettings === 'function') {
        const updated = await window.workbench.setModalitySettings({
          voice: {
            microphoneDeviceId: null,
            speechToText: {
              recognitionLanguage: 'auto',
              dictationBufferEnabled: true,
            },
          },
        })
        if (updated?.voice) publishVoicePersonalPreferences(updated.voice)
      }
      setVoiceResetEpoch((epoch) => epoch + 1)
    },
  }
}

export function useHotkeysSettings(form: SettingsSectionForm): SettingsSectionModel {
  const { uiText } = form
  const ui = usePrototypeUi()
  const commands = useWorkbenchCommands()
  const builtinModules = useWorkbenchStore((state) => state.builtinModules)
  const [keyCapture, setKeyCapture] = useState<WorkbenchCommandId | null>(null)
  useEffect(() => {
    if (!keyCapture) return
    const capture = (event: KeyboardEvent) => {
      if (event.key === 'Tab') return
      event.preventDefault(); event.stopImmediatePropagation()
      if (event.key === 'Escape') { setKeyCapture(null); return }
      if (['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) return
      const binding = event.key === 'Backspace' ? '' : [event.ctrlKey || event.metaKey ? 'Ctrl' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', event.key === '+' ? 'Plus' : event.key.length === 1 ? event.key.toUpperCase() : event.key].filter(Boolean).join('+')
      try { commands.setBinding(keyCapture, binding); setKeyCapture(null) } catch (failure) { ui.notify(String(failure), 'error') }
    }
    document.addEventListener('keydown', capture, true)
    return () => document.removeEventListener('keydown', capture, true)
  }, [commands, keyCapture, ui])
  const entries = (Object.entries(KEY_DEFAULTS) as [WorkbenchCommandId, (typeof KEY_DEFAULTS)[WorkbenchCommandId]][]).filter(([id]) => isWorkbenchCommandAvailable(id, builtinModules))
  const isVoiceShortcut = (id: WorkbenchCommandId) => id.startsWith('voice.') || id === 'composer.dictate-hold' || id === 'composer.dictate-toggle'
  const blocks: PrototypeFormBlockInput[] = (['外壳', '输入器', '语音', '工作面'] as const).map((group) => ({ title: uiText(group), isList: true, items: entries.filter(([id]) => group === '语音' ? isVoiceShortcut(id) : group === '输入器' ? id.startsWith('composer.') && !isVoiceShortcut(id) : group === '工作面' ? id.startsWith('surface.') : !id.startsWith('composer.') && !id.startsWith('surface.') && !isVoiceShortcut(id)).map(([id, item]) => ({ title: uiText(item.label), hasKeyEdit: true, keyLabel: keyCapture === id ? uiText('按下新组合…') : commands.binding(id) || uiText('未设置'), keyClick: () => setKeyCapture(keyCapture === id ? null : id), keyColor: keyCapture === id ? 'var(--accent)' : 'var(--text-primary)', keyBorder: keyCapture === id ? 'var(--accent)' : 'var(--border-subtle)', keyFont: 'Consolas, monospace', btns: commands.binding(id) !== item.key ? [{ label: uiText("恢复默认"), click: () => commands.setBinding(id, item.key) }] : [] })), ...(group === '工作面' ? { hasFooter: true, footerPlus: false, footerLabel: uiText("全部恢复默认"), footerClick: commands.resetBindings } : {}) }))
  return { blocks, reset: () => { setKeyCapture(null); commands.resetBindings() } }
}

export function useNotificationSettings(form: SettingsSectionForm): SettingsSectionModel {
  const { uiText, setError, run, settingRow, settingToggle, settingSegments } = form
  const { value: notifications, save: saveNotifications } = useSettingsRead(notificationsRead, setError)
  const notify = (patch: WorkbenchNotificationPreferencesPatch) => run(() => saveNotifications(host => host.updateNotificationSettings(patch)))
  let blocks: PrototypeFormBlockInput[] = []
  if (notifications) {
    const preferences = notifications.preferences
    blocks = [{ title: uiText("什么时候提醒我"), isCard: true, rows: [
      { ...settingRow('workbenchNotifications.completed'), isSeg: true, segs: settingSegments(BUILTIN_SETTINGS['workbenchNotifications.completed'].options, preferences.completed, (completed) => { void notify({ completed }) }) },
      settingToggle('workbenchNotifications.approval', preferences.approval, () => { void notify({ approval: !preferences.approval }) }),
      settingToggle('workbenchNotifications.question', preferences.question, () => { void notify({ question: !preferences.question }) }),
      settingToggle('workbenchNotifications.subagentCompleted', preferences.subagentCompleted, () => { void notify({ subagentCompleted: !preferences.subagentCompleted }) }),
      settingToggle('workbenchNotifications.failed', preferences.failed, () => { void notify({ failed: !preferences.failed }) }),
    ] }, { title: uiText("怎么提醒"), isCard: true, rows: [
      settingToggle('workbenchNotifications.system', preferences.system, () => { void notify({ system: !preferences.system }) }),
      settingToggle('workbenchNotifications.sound', preferences.sound, () => { void notify({ sound: !preferences.sound }) }),
      settingToggle('workbenchNotifications.quietHours.enabled', preferences.quietHours.enabled, () => { void notify({ quietHours: { enabled: !preferences.quietHours.enabled } }) }),
      ...(preferences.quietHours.enabled ? [{ ...settingRow('workbenchNotifications.quietHours.start'), isSeg: true, segs: settingSegments(BUILTIN_SETTINGS['workbenchNotifications.quietHours.start'].suggestions, preferences.quietHours.start, (start) => { void notify({ quietHours: { start } }) }) }, { ...settingRow('workbenchNotifications.quietHours.end'), isSeg: true, segs: settingSegments(BUILTIN_SETTINGS['workbenchNotifications.quietHours.end'].suggestions, preferences.quietHours.end, (end) => { void notify({ quietHours: { end } }) }) }] : []),
    ] }]
  }
  return { blocks, reset: async () => {
    await saveNotifications(host => host.updateNotificationSettings(DEFAULT_WORKBENCH_NOTIFICATION_PREFERENCES))
  } }
}

export function useWindowSettings(form: SettingsSectionForm): SettingsSectionModel {
  const { uiText, setError, run, settingRow, settingToggle, settingSegments } = form
  const { value: bootstrap, save: saveBootstrap } = useSettingsRead(bootstrapRead, setError)
  const [managedRefreshEpoch, setManagedRefreshEpoch] = useState(0)
  const { value: terminal } = useSettingsRead(terminalShellsRead, setError, managedRefreshEpoch)
  const managed = useConfigManagedSettings('window', managedRefreshEpoch, terminal?.shells)
  const accelerationKey = 'windowBehavior.hardwareAccelerationEnabled'
  const startupSessionKey = 'windowBehavior.startupSessionBehavior'
  const enabled = bootstrap?.windowBehavior.hardwareAccelerationEnabled ?? BUILTIN_SETTINGS[accelerationKey].default
  const startupSessionBehavior = bootstrap?.windowBehavior.startupSessionBehavior ?? BUILTIN_SETTINGS[startupSessionKey].default
  const startup = bootstrap?.hardwareAccelerationAtStartup
  const acceleration = settingToggle(accelerationKey, enabled, () => {
    void run(() => saveBootstrap(host => host.updateProductBootstrap({ windowBehavior: { hardwareAccelerationEnabled: !enabled } })))
  })
  const blocks: PrototypeFormBlockInput[] = bootstrap ? [{ title: uiText("窗口"), isCard: true, rows: [
    { ...settingRow('windowBehavior.closeAction'), isSeg: true, segs: settingSegments(BUILTIN_SETTINGS['windowBehavior.closeAction'].options, bootstrap.windowBehavior.closeAction, (closeAction) => { void run(() => saveBootstrap(host => host.updateProductBootstrap({ windowBehavior: windowClosePreferences(closeAction) }))) }) },
    settingToggle('windowBehavior.floatingDockEnabled', bootstrap.windowBehavior.floatingDockEnabled, () => { void run(() => saveBootstrap(host => host.updateProductBootstrap({ windowBehavior: { floatingDockEnabled: !bootstrap.windowBehavior.floatingDockEnabled } }))) }),
    { ...acceleration, desc: startup === 'disabled-by-environment'
      ? uiText('环境变量 HBS_DISABLE_GPU 已禁用硬件加速。取消该设置并重启工作台后，此偏好才会生效。')
      : startup !== undefined && startup !== enabled
        ? uiText('已保存。完全退出并重新打开工作台后生效。')
        : acceleration.desc },
  ] }, { title: uiText("启动"), isCard: true, rows: [
    { ...settingRow(startupSessionKey), isSeg: true, segs: settingSegments(BUILTIN_SETTINGS[startupSessionKey].options, startupSessionBehavior, (nextBehavior) => { void run(() => saveBootstrap(host => host.updateProductBootstrap({ windowBehavior: { startupSessionBehavior: nextBehavior } }))) }) },
  ] }] : []
  return { blocks: [...blocks, ...managed], reset: async () => {
    await saveBootstrap(host => host.updateProductBootstrap({
      windowBehavior: {
        ...windowClosePreferences(BUILTIN_SETTINGS['windowBehavior.closeAction'].default),
        floatingDockEnabled: BUILTIN_SETTINGS['windowBehavior.floatingDockEnabled'].default,
        hardwareAccelerationEnabled: BUILTIN_SETTINGS[accelerationKey].default,
        startupSessionBehavior: BUILTIN_SETTINGS[startupSessionKey].default,
      },
    }))
    if (typeof window.workbench?.terminalWorkbenchSetDefaultShell === 'function') {
      await window.workbench.terminalWorkbenchSetDefaultShell(BUILTIN_SETTINGS.terminalDefaultShell.default)
    }
    setManagedRefreshEpoch((epoch) => epoch + 1)
  } }
}

export function useConversationPreferenceBlocks(form: SettingsSectionForm): PrototypeFormBlockInput[] {
  const { uiText, setError, settingRow, settingDropdown } = form
  const navigate = useNavigate()
  const secretary = useInstalledExtensions().extensions.find(item => item.enabled && item.packageId === 'hbs.secretary')
  const { value: savedProfile, save } = useSettingsRead(profileRead, setError)
  const [draft, setDraft] = useSettingsDraft<UserProfilePatch>('profile.fields', {})
  const [failures, setFailures] = useSettingsDraft<Record<string, string>>('profile.saveErrors', {})
  const latest = useSettingsDraftRef<Partial<Record<keyof UserProfilePatch, number>>>('profile.saves', {})
  const profile = savedProfile && { ...savedProfile, ...draft }
  const edit = (patch: UserProfilePatch) => setDraft(current => ({ ...current, ...patch }))
  const writeProfile = async (key: keyof UserProfilePatch, value: string) => {
    const ticket = (latest.current[key] ?? 0) + 1
    latest.current[key] = ticket
    edit({ [key]: value })
    try {
      await save(host => host.updateUserProfile({ [key]: value }))
      if (latest.current[key] !== ticket) return
      setDraft(current => {
        if (current[key] !== value) return current
        const next = { ...current }; delete next[key]; return next
      })
      setFailures(current => { const next = { ...current }; delete next[key]; return next })
    } catch (failure) {
      if (latest.current[key] === ticket) setFailures(current => ({ ...current, [key]: failure instanceof Error ? failure.message : String(failure) }))
    }
  }
  let blocks: PrototypeFormBlockInput[] = []
  if (profile) {
    const profileTokens = String(Math.ceil((createUserProfilePromptModule(profile)?.asset.inlineContent?.length ?? 0) / 4))
    blocks = [
      { title: uiText('对话偏好'), isCard: true, rows: [
        { ...settingRow('userProfile.name'), isInput: true, dval: profile.name, inputW: '200px', input: (event) => edit({ name: event.currentTarget.value }), blur: (event) => { void writeProfile('name', event.currentTarget.value) } },
        { ...settingRow('userProfile.occupation'), isInput: true, dval: profile.occupation, inputW: '240px', input: (event) => edit({ occupation: event.currentTarget.value }), blur: (event) => { void writeProfile('occupation', event.currentTarget.value) } },
        settingDropdown('userProfile.replyLanguage', profile.replyLanguage, (replyLanguage) => { void writeProfile('replyLanguage', replyLanguage) }),
        ...(secretary ? [{ label:uiText('记忆与共享'), desc:uiText('管理个人集合、角色授权与遗忘'),
          acts:[{ label:uiText('管理'), click:() => navigate(extensionAppPath(secretary.id,'secretary') +
            '?' + new URLSearchParams({panel:'memory',intent:crypto.randomUUID()})) }] }] : []),
      ] },
      { isCard: true, rows: [{
        ...settingRow('userProfile.instructions'),
        isTextarea: true,
        taMinH: '120px',
        dval: profile.instructions,
        headerBadge: {
          label: uiText("当前占用"),
          value: uiText("约 {{p0}} tokens", { p0: profileTokens }),
        },
        input: (event) => edit({ instructions: event.currentTarget.value }),
        blur: (event) => { void writeProfile('instructions', event.currentTarget.value) },
      }] },
    ]
  }
  return [...blocks, ...Object.values(failures).map(note => ({ isNote: true, note, noteBg: 'var(--warning-soft)' }))]
}

export function useAboutSettings(form: SettingsSectionForm): SettingsSectionModel {
  const { uiText, setError, busy, toggle } = form
  const appUpdate = useAppUpdates()
  const { value: buildInfo } = useSettingsRead(versionRead, setError)
  const updateState = appUpdate.state
  // Wait for the host's packaging flag before using the updater's numeric fallback.
  const version = buildInfo === undefined ? '' : formatAppVersionDisplay({
    version: updateState?.currentVersion,
    packaged: updateState?.unsupportedReason !== 'unpackaged',
    ...buildInfo,
  }, uiText('开发版'))
  const updateRow: PrototypeFormRowInput = (() => {
    if (appUpdate.shutdown?.phase === 'waiting' && appUpdate.shutdown.updateReady) {
      const { title, note } = shutdownWaitCopy(appUpdate.shutdown, uiText)
      return {
        label: title, desc: note, isBtn: true, btnLabel: uiText('撤销安排'), locked: busy,
        click: () => appUpdate.actOnShutdown('cancel'),
      }
    }
    if (!updateState || updateState.status === 'idle' || updateState.status === 'up_to_date') {
      return {
        label: uiText("检查更新"),
        desc: updateState?.status === 'up_to_date' ? uiText("当前已是最新版本") : uiText("自动从发布源检测并后台下载新版本"),
        isBtn: true,
        btnLabel: uiText("检查更新"),
        locked: busy,
        click: () => { void appUpdate.checkForUpdates() },
      }
    }
    if (updateState.status === 'unsupported') {
      return {
        label: uiText("检查更新"),
        desc: updateState.unsupportedReason === 'platform_not_supported'
          ? uiText("当前平台暂不支持自动更新")
          : uiText("仅正式打包安装版支持自动检查与下载更新"),
        isBtn: true,
        btnLabel: uiText("检查更新"),
        locked: true,
      }
    }
    if (updateState.status === 'checking') {
      return {
        label: uiText("检查更新"),
        desc: uiText("正在连接发布源检查新版本…"),
        isBtn: true,
        btnLabel: uiText("正在检查…"),
        locked: true,
      }
    }
    if (updateState.status === 'available' || updateState.status === 'downloading') {
      const pct = downloadPercent(updateState)
      return {
        desc: updateTransferNote(updateState, uiText),
        label: updateState.preparing ? uiText("正在准备更新…") : updateState.availableVersion
          ? uiText("正在下载 {{version}}", { version: updateState.availableVersion })
          : uiText("正在下载更新"),
        isRO: true,
        roValue: pct === undefined ? '…' : `${pct}%`,
      }
    }
    if (updateState.status === 'downloaded' || updateState.status === 'installing') {
      const installing = updateState.status === 'installing'
      return {
        desc: updateTransferNote(updateState, uiText),
        label: updateState.availableVersion
          ? uiText("{{version}} 已就绪", { version: updateState.availableVersion })
          : uiText("更新已就绪"),
        isBtn: true,
        btnVariant: 'primary',
        btnLabel: installing ? uiText("正在重启…") : uiText("重启并更新"),
        locked: busy || installing,
        click: () => { void appUpdate.restartAndInstall() },
      }
    }
    return {
      label: uiText("检查更新"),
      desc: updateState.errorMessage || uiText("检查或下载更新失败"),
      isBtn: true,
      btnLabel: updateState.availableVersion ? uiText("重试下载") : uiText("重新检查"),
      locked: busy,
      click: () => {
        void (updateState.availableVersion ? appUpdate.downloadUpdate() : appUpdate.checkForUpdates())
      },
    }
  })()

  const blocks: PrototypeFormBlockInput[] = [
    {
      title: uiText("版本"),
      isCard: true,
      rows: [
        {
          label: uiText("鸿宝书"),
          isRO: true,
          roValue: version || uiText("正在读取…"),
        },
        {
          label: uiText("开发团队"),
          isRO: true,
          roValue: 'Maowu Studio',
        },
        {
          label: uiText("开发者"),
          isRO: true,
          roValue: 'StarSkyChiba638、NovEt-Chan',
        },
        {
          label: uiText("开源许可"),
          isRO: true,
          roValue: 'MPL-2.0',
        },
      ],
    },
    {
      title: uiText("软件更新"),
      isCard: true,
      rows: [
        updateRow,
        toggle(
          uiText("在最新更新可用后立即获取"),
          Boolean(updateState?.allowPrerelease),
          () => { void appUpdate.setAllowPrerelease(!updateState?.allowPrerelease) },
          uiText("在推出最新的测试版、修复和改进时，成为第一批获得这些更新的人员。"),
        ),
      ],
    },
  ]
  return { blocks }
}
