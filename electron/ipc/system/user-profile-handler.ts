// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { USER_PROFILE_CHANGED_CHANNEL, USER_PROFILE_GET_CHANNEL, USER_PROFILE_UPDATE_CHANNEL } from '@shared/agents/userProfile'
import { loadUserProfile, updateUserProfile } from '../../services/config/user-profile'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

export function registerUserProfileHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation) {
  ipcMain.handle(USER_PROFILE_GET_CHANNEL, (event) => { assertHostPinnedMainFrame(event, getWindow, location); return loadUserProfile() })
  ipcMain.handle(USER_PROFILE_UPDATE_CHANNEL, (event, patch: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const profile = updateUserProfile(patch)
    const window = getWindow(); if (window && !window.isDestroyed()) window.webContents.send(USER_PROFILE_CHANGED_CHANNEL, profile)
    return profile
  })
}
