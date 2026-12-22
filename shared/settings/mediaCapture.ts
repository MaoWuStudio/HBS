// SPDX-License-Identifier: MPL-2.0
import { BUILTIN_SETTINGS } from './settingsRegistry'

export interface MediaCapturePreferences {
  defaultAudioScope: 'none' | 'target' | 'system_exclude_hbs'
  muteBrowserOutputWhileRecording: boolean
}

export function mediaCapturePreferences(value: unknown): MediaCapturePreferences {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const scope = raw.defaultAudioScope
  return {
    defaultAudioScope: scope === 'none' || scope === 'system_exclude_hbs' ? scope : BUILTIN_SETTINGS['mediaCapture.defaultAudioScope'].default,
    muteBrowserOutputWhileRecording: typeof raw.muteBrowserOutputWhileRecording === 'boolean'
      ? raw.muteBrowserOutputWhileRecording : BUILTIN_SETTINGS['mediaCapture.muteBrowserOutputWhileRecording'].default,
  }
}

export function patchMediaCapturePreferences(current: unknown, update: unknown) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) throw new TypeError('media_capture_preferences_invalid')
  const prefs = mediaCapturePreferences({ ...mediaCapturePreferences(current), ...update })
  for (const [key, value] of Object.entries(update)) {
    if (!Object.hasOwn(prefs, key) || prefs[key as keyof MediaCapturePreferences] !== value) throw new TypeError('media_capture_preferences_invalid')
  }
  return prefs
}
