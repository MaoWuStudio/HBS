// SPDX-License-Identifier: MPL-2.0
import { createElement, useEffect, useRef, useState } from 'react'
import { useCommandLayout, saveCommandLayout } from '@/features/commands/CommandLayout'
import { CommandLayoutSettings } from '@/features/commands/CommandLayoutSettings'
import { useNavigate } from 'react-router-dom'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchCommands } from '@/features/commands/workbenchCommands'
import { useInstructionPredictionState } from '@/features/chat/composer/useInstructionPredictionState'
import { AuxiliaryGlobalTasks } from '@/features/agent/AuxiliaryRouting'
import { ConversationRoutePreview } from './ConversationModelSettings'
import type { PrototypeFormBlockInput } from '@/features/configuration/prototypeFormModel'
import { predictionLearningPanel } from './PredictionLearningPanel'
import { predictionPolicyPanel } from './PredictionPolicyPanel'
import type { ChatRunningSendMode } from '@shared/chat/chatTurnControl'
import { BUILTIN_SETTINGS, type SettingOption } from '@shared/settings/settingsRegistry'
import type { SettingsSectionForm, SettingsSectionModel } from './settingsSectionForm'
import { useConversationPreferenceBlocks } from './usePrototypeSettingsModel'

import { settingsRead, useSettingsRead } from './settingsReads'
import { mediaCapturePreferences, type MediaCapturePreferences } from '@shared/settings/mediaCapture'
import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'

const captureSettings = settingsRead(host => host.getMediaCaptureSettings?.(), (host, invalidate) =>
  host.onSettingsChanged?.(event => { if (event.keys.some(key => key.startsWith('mediaCapture.'))) invalidate() }))

const sendModes = createConfigurationReadCache<ChatRunningSendMode>((host, invalidate) => {
  host.onSettingsChanged?.(event => {
    if (event.keys.includes('conversation.runningSendMode')) invalidate()
  })
})

export function useConversationSettings(form: SettingsSectionForm): SettingsSectionModel {
  const { uiText, setError, busy, run, settingRow, settingToggle, settingDropdown, settingSegments } = form
  const navigate = useNavigate()
  const commands = useWorkbenchCommands()
  const preferences = useConversationPreferenceBlocks(form)
  const { t } = useI18n()
  const [runningSendMode, setRunningSendMode] = useState(() => sendModes.peek('default'))
  const capture = useSettingsRead(captureSettings, setError)
  const prefs = mediaCapturePreferences(capture.value)
  const changeCapture = (patch: Partial<MediaCapturePreferences>) => {
    void run(() => capture.save(host => host.setMediaCaptureSettings(patch)))
  }
  const prediction = useInstructionPredictionState(true)
  const sendModeRevision = useRef(0)
  useEffect(() => {
    let active = true
    const pendingRevision = sendModeRevision.current
    const api = window.workbench
    if (!api?.chatTurnControl) return
    void sendModes.read('default', async () => {
      const result = await api.chatTurnControl({ type: 'preferences' })
      if (!result.ok || !result.defaultMode) throw new Error(t('prototype.chat.queueActionFailed'))
      return result.defaultMode
    }, !api.onSettingsChanged).then(mode => {
      if (!active || sendModeRevision.current !== pendingRevision) return
      setRunningSendMode(mode)
    }).catch(() => { if (active) setError(t('prototype.chat.queueActionFailed')) })
    const stop = window.workbench?.onSettingsChanged?.((event) => {
      const mode = event.values['conversation.runningSendMode']
      if (mode === 'queue' || mode === 'steer') {
        sendModeRevision.current += 1
        sendModes.write('default', mode)
        setRunningSendMode(mode)
      }
    })
    return () => { active = false; stop?.() }
  }, [setError, t])
  const predSettings = prediction.state.settings
  const layout=useCommandLayout()
  const globalPredict=layout.find(layer=>layer.scope==='global')?.items?.find(item=>item.id==='composer.predict')?.place
  const showPrediction=globalPredict?globalPredict==='bar':predSettings.showComposerButton
  const thresholdChoices: readonly SettingOption<number>[] = [
    { value: 10, label: '10 条' },
    { value: 20, label: '20 条' },
    { value: 50, label: '50 条' },
    ...([10, 20, 50].includes(predSettings.profileAutoUpdateThreshold) ? [] :
      [{ value: predSettings.profileAutoUpdateThreshold, label: predSettings.profileAutoUpdateThreshold + ' 条' }]),
  ]
  const activeThreshold = predSettings.profileAutoUpdateThreshold

  const blocks: PrototypeFormBlockInput[] = [
    {
      title: t('prototype.chat.conversationAndSending'),
      isCard: true,
      rows: [{
        ...settingDropdown(
          'conversation.runningSendMode',
          runningSendMode ?? BUILTIN_SETTINGS['conversation.runningSendMode'].default,
          (id) => {
            void run(async () => {
              const result = await window.workbench.chatTurnControl({ type: 'preferences', defaultMode: id as ChatRunningSendMode })
              if (!result.ok || !result.defaultMode) throw new Error(t('prototype.chat.queueActionFailed'))
              ++sendModeRevision.current
              sendModes.write('default', result.defaultMode)
              setRunningSendMode(result.defaultMode)
            })
          },
        ),
        locked: busy || runningSendMode === null,
      }],
    },
    {
      title: uiText('媒体录制'), isCard: true,
      rows: [
        settingDropdown('mediaCapture.defaultAudioScope', prefs.defaultAudioScope, value => {
          if (value === 'target' || value === 'none' || value === 'system_exclude_hbs') changeCapture({ defaultAudioScope: value })
        }),
        settingToggle('mediaCapture.muteBrowserOutputWhileRecording', prefs.muteBrowserOutputWhileRecording,
          () => changeCapture({ muteBrowserOutputWhileRecording: !prefs.muteBrowserOutputWhileRecording })),
      ].map(row => ({ ...row, locked: busy || !capture.value })),
    },
    {content:createElement(CommandLayoutSettings,{showPrediction:predSettings.showComposerButton})},
    ...preferences,
    ...(typeof window.workbench?.getAuxiliaryRouting === 'function' ? [{
      content: createElement('div', { 'data-setting-key': 'instructionPrediction.modelSelection', tabIndex: -1 },
        createElement(AuxiliaryGlobalTasks, { render: snapshot => createElement(ConversationRoutePreview, { snapshot }) })),
    }] : []),
    {
      title: uiText('指令智能预测'),
      isCard: true,
      rows: [
        settingToggle('instructionPrediction.enabled', predSettings.enabled, () => {
          void run(() => prediction.updateSettings({ enabled: !predSettings.enabled }))
        }),
        {
          label: uiText('触发快捷键'),
          desc: uiText('输入框为空时预测下一步指令；已有草稿时顺着光标续写（Tab 采纳，Alt+[ / ] 切换候选）'),
          isRO: true,
          roValue: commands.binding('composer.predict') || uiText('未设置'),
          roLink: uiText('在快捷键中修改 ›'),
          roClick: () => navigate('/settings?section=hotkeys'),
        },
        settingToggle('instructionPrediction.showComposerButton', showPrediction, () => {
          void run(async() => {
            if(globalPredict){
              const next=layout.map(layer=>layer.scope!=='global'?layer:{...layer,items:layer.items?.filter(item=>item.id!=='composer.predict')})
              await saveCommandLayout(layout,next)
            }
            await prediction.updateSettings({showComposerButton:!showPrediction})
          })
        }),
        settingToggle('instructionPrediction.autoTriggerAfterTurn', predSettings.autoTriggerAfterTurn, () => {
          void run(() => prediction.updateSettings({ autoTriggerAfterTurn: !predSettings.autoTriggerAfterTurn }))
        }),
      ],
    },
    { compactTop: true, content: predictionPolicyPanel(prediction) },
    {
      title: uiText('预测输入风格画像'),
      isCard: true,
      rows: [
        settingToggle('instructionPrediction.profileAutoUpdateEnabled', predSettings.profileAutoUpdateEnabled, () => {
          void run(() => prediction.updateSettings({ profileAutoUpdateEnabled: !predSettings.profileAutoUpdateEnabled }))
        }),
        ...(predSettings.profileAutoUpdateEnabled
          ? [{
              ...settingRow('instructionPrediction.profileAutoUpdateThreshold'),
              isSeg: true,
              segs: settingSegments(thresholdChoices, activeThreshold, (threshold) => {
                void run(() => prediction.updateSettings({ profileAutoUpdateThreshold: threshold }))
              }),
            }]
          : []),
      ],
    },
    { compactTop: true, content: predictionLearningPanel(prediction) },
  ]
  return {
    blocks,
    reset: async () => {
      if (typeof window.workbench?.chatTurnControl === 'function') {
        const result = await window.workbench.chatTurnControl({
          type: 'preferences',
          defaultMode: BUILTIN_SETTINGS['conversation.runningSendMode'].default,
        })
        if (result.ok && result.defaultMode) {
          ++sendModeRevision.current
          sendModes.write('default', result.defaultMode)
          setRunningSendMode(result.defaultMode)
        }
      }
      await prediction.updateSettings({
        enabled: BUILTIN_SETTINGS['instructionPrediction.enabled'].default,
        showComposerButton: BUILTIN_SETTINGS['instructionPrediction.showComposerButton'].default,
        autoTriggerAfterTurn: BUILTIN_SETTINGS['instructionPrediction.autoTriggerAfterTurn'].default,
        policy: {},
        profileAutoUpdateEnabled: BUILTIN_SETTINGS['instructionPrediction.profileAutoUpdateEnabled'].default,
        profileAutoUpdateThreshold: BUILTIN_SETTINGS['instructionPrediction.profileAutoUpdateThreshold'].default,
      })
    },
  }
}
