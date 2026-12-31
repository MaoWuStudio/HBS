// SPDX-License-Identifier: MPL-2.0
import { parseCommandLayout } from '@shared/commands/commandLayout'
import { patchMediaCapturePreferences } from '@shared/settings/mediaCapture'
import { patchUserProfile, readUserProfile, type UserProfilePatch } from '@shared/agents/userProfile'
import { normalizeInstructionPredictionSettings, patchInstructionPredictionSettings } from '@shared/agents/instructionPrediction'
import { normalizeAppearanceFontFamily, type AppearanceBootstrap, type WindowBehaviorBootstrap } from '@shared/app/productBootstrap'
import {
  isAppearanceColorRole,
  normalizeAppearanceColorOverrides,
  parseAppearanceColorRoleSettingInput,
} from '@shared/settings/appearanceColorOverrides'
import { isLocalePreference, type LocalePreference } from '@shared/i18n/core'
import {
  DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
  DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  normalizeVoiceMicrophoneDeviceId,
  normalizeVoiceRecognitionLanguage,
  normalizeVoiceVocabularyList,
} from '@shared/contracts/modalityRouting'
import { isSettingValue, type SettingValue } from '@shared/settings/settingsOperations'
import { BUILTIN_SETTINGS, isAutoArchiveDays, readSettingPath, windowClosePreferences, type BuiltinSettingDefinition } from '@shared/settings/settingsRegistry'
import { isDeepStrictEqual } from 'node:util'
import { prepareWorkbenchNotificationPreferences, readWorkbenchNotificationPreferences } from '../notifications/workbench-notification-service'
import { loadConfig, toWebSearchSettingsDto, preparePublicWebSearchSettings, updateConfig, type AppConfig } from './config-store'
import { applyVoicePreference } from './modality-settings'

export type SettingsValues = Readonly<Record<string, SettingValue>>
const CONFIG_OWNERS = new Set<BuiltinSettingDefinition['owner']>(['media-capture', 'product-bootstrap', 'locale', 'voice', 'user-profile', 'notifications', 'archive', 'config-readonly', 'web-search', 'terminal', 'command-layout', 'instruction-prediction'])
const INTERNAL_KEYS = new Set(['appearance.extensionTheme', 'windowBehavior.minimizeToTray', 'windowBehavior.reopenEntryPoint'])

export function configOwnsSetting(key: string): boolean {
  return INTERNAL_KEYS.has(key) || Object.hasOwn(BUILTIN_SETTINGS, key)
    && CONFIG_OWNERS.has(BUILTIN_SETTINGS[key as keyof typeof BUILTIN_SETTINGS].owner)
}

export function readConfigSettings(keys: readonly string[], config: Readonly<AppConfig> = loadConfig()): Record<string, SettingValue> {
  return Object.fromEntries(keys.map((key) => {
    if (!configOwnsSetting(key)) throw new Error(`settings_config_key_unsupported:${key}`)
    const parts = key.split('.')
    let value: unknown
    if (parts[0] === 'userProfile') value = readSettingPath(readUserProfile(config.userProfile), parts.slice(1))
    else if (parts[0] === 'voice') {
      const field = parts[1]
      if (field === 'microphoneDeviceId') {
        value = normalizeVoiceMicrophoneDeviceId(config.voiceSettings?.microphoneDeviceId, DEFAULT_VOICE_MICROPHONE_DEVICE_ID)
      } else if (field === 'recognitionLanguage') {
        value = normalizeVoiceRecognitionLanguage(config.voiceSettings?.speechToText?.recognitionLanguage) ?? DEFAULT_VOICE_RECOGNITION_LANGUAGE
      } else if (field === 'dictationBufferEnabled') {
        value = config.voiceSettings?.speechToText?.dictationBufferEnabled !== false
      } else if (field === 'vocabulary') {
        value = normalizeVoiceVocabularyList(config.voiceSettings?.speechToText?.vocabulary)
      }
    }
    else if (parts[0] === 'instructionPrediction') value = readSettingPath(normalizeInstructionPredictionSettings(config.instructionPrediction), parts.slice(1))
    else if (parts[0] === 'workbenchNotifications') value = readSettingPath(readWorkbenchNotificationPreferences(config.workbenchNotifications), parts.slice(1))
    else if (parts[0] === 'webSearchSettings') value = readSettingPath(toWebSearchSettingsDto(config.webSearchSettings, config), parts.slice(1))
    else if (parts[0] === 'appearance' && parts[1] === 'colors' && parts[2] && isAppearanceColorRole(parts[2])) {
      const normalized = normalizeAppearanceColorOverrides(config.appearance?.colors)
      value = normalized?.[parts[2]] ?? null
    }
    else value = readSettingPath(config, parts)
    if (value === undefined) value = Object.hasOwn(BUILTIN_SETTINGS, key) ? BUILTIN_SETTINGS[key as keyof typeof BUILTIN_SETTINGS].default : null
    if (!isSettingValue(value)) throw new Error(`settings_config_value_invalid:${key}`)
    return [key, value]
  }))
}

/** Side effects of the existing UI action are part of the same approval and atomic file write. */
export function expandConfigSettingsChanges(values: SettingsValues, current: Readonly<AppConfig>): Record<string, SettingValue> {
  const expanded = { ...values }
  if (Object.hasOwn(values, 'appearance.themePreset')) {
    if (values['appearance.extensionTheme'] != null) throw new TypeError('settings_theme_selection_conflict')
    expanded['appearance.extensionTheme'] = null
  } else if (Object.hasOwn(values, 'appearance.extensionTheme')) expanded['appearance.themePreset'] = readConfigSettings(['appearance.themePreset'], current)['appearance.themePreset']
  if (Object.hasOwn(values, 'windowBehavior.closeAction')) {
    const action = values['windowBehavior.closeAction']
    if (action !== 'hide' && action !== 'quit') throw new TypeError('settings_window_action_invalid')
    const preferences = windowClosePreferences(action)
    expanded['windowBehavior.minimizeToTray'] = preferences.minimizeToTray
    expanded['windowBehavior.reopenEntryPoint'] = preferences.reopenEntryPoint
  }
  return expanded
}

/** Pure owner preparation. It can fail without committing any other settings in this file. */
export function prepareConfigSettingsPatch(current: Readonly<AppConfig>, values: SettingsValues): Partial<AppConfig> {
  const patch: Partial<AppConfig> = {}
  const profile: UserProfilePatch = {}
  const instructionPrediction: Record<string, unknown> = {}
  const notifications: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    if (!configOwnsSetting(key)) throw new Error(`settings_config_key_unsupported:${key}`)
    if(key==='commandLayout'){patch.commandLayout=parseCommandLayout(value);continue}
    if (key.startsWith('appearance.')) {
      const appearance = patch.appearance ?? { themePreset: 'light', fontScale: 100, ...current.appearance }
      if (key === 'appearance.themePreset') {
        if (!BUILTIN_SETTINGS['appearance.themePreset'].options.some((option) => option.value === value)) throw new TypeError('settings_theme_invalid')
        appearance.themePreset = value as AppearanceBootstrap['themePreset']
      } else if (key === 'appearance.fontScale') {
        const definition = BUILTIN_SETTINGS['appearance.fontScale']
        if (typeof value !== 'number' || !Number.isFinite(value) || value < definition.min || value > definition.max) throw new TypeError('settings_font_scale_invalid')
        appearance.fontScale = Math.round(value)
      } else if (key === 'appearance.uiFontFamily' || key === 'appearance.contentFontFamily' || key === 'appearance.codeFontFamily') {
        if (typeof value !== 'string') throw new TypeError('settings_font_family_invalid')
        const field = key.slice('appearance.'.length) as 'uiFontFamily' | 'contentFontFamily' | 'codeFontFamily'
        const trimmed = value.trim()
        if (!trimmed) {
          delete appearance[field]
        } else {
          const normalizedFont = normalizeAppearanceFontFamily(trimmed)
          if (!normalizedFont) throw new TypeError('settings_font_family_invalid')
          appearance[field] = normalizedFont
        }
      } else if (key === 'appearance.uiFontSize' || key === 'appearance.contentFontSize' || key === 'appearance.codeFontSize' || key === 'appearance.contrast') {
        const definition = BUILTIN_SETTINGS[key]
        if (typeof value !== 'number' || !Number.isFinite(value) || value < definition.min || value > definition.max) {
          throw new TypeError(`settings_number_invalid:${key}`)
        }
        const field = key.slice('appearance.'.length) as 'uiFontSize' | 'contentFontSize' | 'codeFontSize' | 'contrast'
        appearance[field] = Math.round(value)
      } else if (key === 'appearance.uiFontStyle' || key === 'appearance.contentFontStyle' || key === 'appearance.codeFontStyle') {
        if (value !== 'normal' && value !== 'medium' && value !== 'semibold') {
          throw new TypeError(`settings_font_style_invalid:${key}`)
        }
        const field = key.slice('appearance.'.length) as 'uiFontStyle' | 'contentFontStyle' | 'codeFontStyle'
        appearance[field] = value
      } else if (key === 'appearance.reducedMotion') {
        if (value !== 'system' && value !== 'on' && value !== 'off') throw new TypeError('settings_reduced_motion_invalid')
        appearance.reducedMotion = value
      } else if (key === 'appearance.diffMarkers') {
        if (value !== 'color' && value !== 'signs') throw new TypeError('settings_diff_markers_invalid')
        appearance.diffMarkers = value
      } else if (key === 'appearance.composerAttachmentLayout') {
        if (value !== 'clustered' && value !== 'collapsed') throw new TypeError('settings_composer_attachment_layout_invalid')
        appearance.composerAttachmentLayout = value
      } else if (
        key === 'appearance.separateModeThemes'
        || key === 'appearance.translucentSidebar'
        || key === 'appearance.smartPunctuation'
        || key === 'appearance.fullWidthPage'
        || key === 'appearance.pasteLongTextAsAttachment'
        || key === 'appearance.showTurnEditedFilesSummary'
        || key === 'appearance.pointerCursor'
      ) {
        if (typeof value !== 'boolean') throw new TypeError(`settings_boolean_invalid:${key}`)
        const field = key.slice('appearance.'.length) as
          | 'separateModeThemes'
          | 'translucentSidebar'
          | 'smartPunctuation'
          | 'fullWidthPage'
          | 'pasteLongTextAsAttachment'
          | 'showTurnEditedFilesSummary'
          | 'pointerCursor'
        appearance[field] = value
      } else if (key === 'appearance.extensionTheme') {
        if (value !== null && (typeof value !== 'object' || Array.isArray(value)
            || typeof (value as Record<string, unknown>).extensionId !== 'string' || typeof (value as Record<string, unknown>).themeId !== 'string')) throw new TypeError('settings_extension_theme_invalid')
        appearance.extensionTheme = value as AppearanceBootstrap['extensionTheme']
      } else if (key.startsWith('appearance.colors.')) {
        const role = key.slice('appearance.colors.'.length)
        if (!isAppearanceColorRole(role)) throw new Error(`settings_config_key_unsupported:${key}`)
        const parsed = parseAppearanceColorRoleSettingInput(role, value)
        const existingColors = appearance.colors && typeof appearance.colors === 'object' && !Array.isArray(appearance.colors)
          ? { ...(appearance.colors as Record<string, unknown>) }
          : {}
        if (parsed === null) delete existingColors[role]
        else existingColors[role] = parsed
        if (Object.keys(existingColors).length) appearance.colors = existingColors as AppearanceBootstrap['colors']
        else delete appearance.colors
      }
      patch.appearance = appearance
    } else if (key.startsWith('windowBehavior.')) {
      const window: WindowBehaviorBootstrap = patch.windowBehavior ?? {
        ...windowClosePreferences(BUILTIN_SETTINGS['windowBehavior.closeAction'].default),
        floatingDockEnabled: BUILTIN_SETTINGS['windowBehavior.floatingDockEnabled'].default,
        hardwareAccelerationEnabled: BUILTIN_SETTINGS['windowBehavior.hardwareAccelerationEnabled'].default,
        startupSessionBehavior: BUILTIN_SETTINGS['windowBehavior.startupSessionBehavior'].default,
        closeTipShown: false,
        ...current.windowBehavior,
      }
      const field = key.slice('windowBehavior.'.length)
      if (field === 'closeAction') {
        if (value !== 'quit' && value !== 'hide') throw new TypeError('settings_window_action_invalid')
        window.closeAction = value
      } else if (field === 'reopenEntryPoint') {
        if (value !== 'activity_bar' && value !== 'titlebar_menu' && value !== 'system_tray') throw new TypeError('settings_window_entry_invalid')
        window.reopenEntryPoint = value
      } else if (field === 'startupSessionBehavior') {
        if (value !== 'new_session' && value !== 'restore_last') throw new TypeError('settings_window_startup_session_invalid')
        window.startupSessionBehavior = value
      } else {
        if (typeof value !== 'boolean') throw new TypeError('settings_window_toggle_invalid')
        window[field as 'floatingDockEnabled' | 'hardwareAccelerationEnabled' | 'minimizeToTray'] = value
      }
      patch.windowBehavior = window
    } else if (key === 'localePreference') {
      if (!isLocalePreference(value)) throw new TypeError('settings_locale_invalid')
      patch.localePreference = value
    } else if (key === 'terminalDefaultShell') {
      if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/u.test(value)) throw new TypeError('terminal_default_shell_invalid')
      patch.terminalDefaultShell = value
    } else if (key.startsWith('userProfile.')) {
      if (typeof value !== 'string') throw new TypeError('user_profile_patch_invalid')
      profile[key.slice('userProfile.'.length) as keyof UserProfilePatch] = value
    } else if (key.startsWith('voice.')) {
      const voice = patch.voiceSettings ?? { ...current.voiceSettings }
      applyVoicePreference(voice, key.slice('voice.'.length), value)
      patch.voiceSettings = voice
    } else if (key.startsWith('mediaCapture.')) {
      patch.mediaCapture = patchMediaCapturePreferences(patch.mediaCapture ?? current.mediaCapture, { [key.slice('mediaCapture.'.length)]: value })
    } else if (key.startsWith('instructionPrediction.')) {
      instructionPrediction[key.slice('instructionPrediction.'.length)] = value
    } else if (key.startsWith('workbenchNotifications.')) {
      const field = key.slice('workbenchNotifications.'.length)
      if (field.startsWith('quietHours.')) {
        const quiet = notifications.quietHours as Record<string, unknown> | undefined
        notifications.quietHours = { ...quiet, [field.slice('quietHours.'.length)]: value }
      } else notifications[field] = value
    } else if (key === 'archiveSettings.autoArchiveDays') {
      if (!isAutoArchiveDays(value)) throw new TypeError('settings_archive_days_invalid')
      patch.archiveSettings = { ...current.archiveSettings, autoArchiveDays: value === null ? null : Math.round(value) }
    } else if (key.startsWith('webSearchSettings.')) {
      // Prepare once after collecting the batch; raw secrets are rejected by the search owner.
    } else {
      throw new Error(`settings_config_key_readonly:${key}`)
    }
  }
  if (Object.keys(profile).length) patch.userProfile = patchUserProfile(current.userProfile, profile)
  if (Object.keys(instructionPrediction).length) patch.instructionPrediction = patchInstructionPredictionSettings(current.instructionPrediction, instructionPrediction)
  if (Object.keys(notifications).length) patch.workbenchNotifications = prepareWorkbenchNotificationPreferences(current.workbenchNotifications, notifications)
  if (Object.keys(values).some(key => key.startsWith('webSearchSettings.'))) Object.assign(patch, preparePublicWebSearchSettings(current, values))
  return patch
}

export function commitConfigSettings(before: SettingsValues, after: SettingsValues): Record<string, SettingValue> {
  const keys = Object.keys(after)
  const saved = updateConfig((current) => {
    if (!isDeepStrictEqual(readConfigSettings(keys, current), before)) throw new Error('settings_changed_since_review')
    return prepareConfigSettingsPatch(current, after)
  })
  return readConfigSettings(keys, saved)
}
