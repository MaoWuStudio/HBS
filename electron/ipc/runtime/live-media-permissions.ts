// SPDX-License-Identifier: MPL-2.0
import { shell, systemPreferences, type WebContents } from 'electron'
import type {
  VoiceMediaAccessState,
  VoiceMediaPermissionKind,
  VoiceMediaPermissionsStatusDto,
} from '@shared/contracts/voiceRouting'
import { armSettingsCameraPreviewGrant, liveDocumentSignal } from './live-video-grant'

function normalizeAccessState(value: unknown): VoiceMediaAccessState {
  if (
    value === 'not-determined'
    || value === 'granted'
    || value === 'denied'
    || value === 'restricted'
    || value === 'unknown'
  ) {
    return value
  }
  return 'unknown'
}

function readOsMediaAccess(kind: VoiceMediaPermissionKind): VoiceMediaAccessState {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return 'granted'
  try {
    return normalizeAccessState(systemPreferences.getMediaAccessStatus(kind))
  } catch {
    return 'unknown'
  }
}

function readAllStatus(): VoiceMediaPermissionsStatusDto {
  return {
    platform: process.platform,
    microphone: readOsMediaAccess('microphone'),
    camera: readOsMediaAccess('camera'),
    screen: readOsMediaAccess('screen'),
  }
}

function isPermissionKind(value: unknown): value is VoiceMediaPermissionKind {
  return value === 'microphone' || value === 'camera' || value === 'screen'
}

function resolveOsPrivacySettingsUri(media: VoiceMediaPermissionKind): string | null {
  if (process.platform === 'win32') {
    if (media === 'microphone') return 'ms-settings:privacy-microphone'
    if (media === 'camera') return 'ms-settings:privacy-webcam'
    return 'ms-settings:privacy'
  }
  if (process.platform === 'darwin') {
    if (media === 'microphone') return 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
    if (media === 'camera') return 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera'
    return 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
  }
  return null
}

export async function handleVoiceMediaPermissions(
  owner: WebContents,
  raw: unknown,
): Promise<VoiceMediaPermissionsStatusDto> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('action' in raw)) {
    throw new Error('voice_media_permissions_invalid')
  }
  const action = raw.action
  if (action === 'status') {
    return readAllStatus()
  }
  if (action === 'request') {
    const media = 'media' in raw ? raw.media : undefined
    if (media !== 'microphone' && media !== 'camera') {
      throw new Error('voice_media_permissions_invalid')
    }
    let granted = false
    if (process.platform === 'darwin') {
      try {
        granted = Boolean(await systemPreferences.askForMediaAccess(media))
      } catch {
        granted = false
      }
    } else {
      const state = readOsMediaAccess(media)
      granted = state !== 'denied' && state !== 'restricted'
    }
    return { ...readAllStatus(), granted }
  }
  if (action === 'arm-camera-preview') {
    const page = liveDocumentSignal(owner)
    const activated: unknown = await owner.executeJavaScript('navigator.userActivation.isActive')
    page.throwIfAborted()
    if (activated !== true) throw new Error('live_source_requires_user_activation')
    armSettingsCameraPreviewGrant(owner)
    return { ...readAllStatus(), granted: true }
  }
  if (action === 'open-system-settings') {
    const media = 'media' in raw ? raw.media : undefined
    if (!isPermissionKind(media)) throw new Error('voice_media_permissions_invalid')
    const uri = resolveOsPrivacySettingsUri(media)
    if (uri) {
      await shell.openExternal(uri).catch(() => {})
    }
    return readAllStatus()
  }
  throw new Error('voice_media_permissions_invalid')
}
