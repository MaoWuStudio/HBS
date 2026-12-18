// SPDX-License-Identifier: MPL-2.0
import { patchUserProfile, readUserProfile, type UserProfile } from '@shared/agents/userProfile'
import { loadConfig, updateConfig } from './config-store'

export function loadUserProfile(): UserProfile { return readUserProfile(loadConfig().userProfile) }
export function updateUserProfile(patch: unknown): UserProfile {
  const next = updateConfig((current) => ({ userProfile: patchUserProfile(current.userProfile, patch) }))
  return readUserProfile(next.userProfile)
}
