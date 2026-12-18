// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryEntry, PromptModuleAsset } from '../assets/assetContracts'

export const USER_PROFILE_GET_CHANNEL = 'config:user-profile:get' as const
export const USER_PROFILE_UPDATE_CHANNEL = 'config:user-profile:update' as const
export const USER_PROFILE_CHANGED_CHANNEL = 'config:user-profile:changed' as const
export const USER_PROFILE_MODULE_ID = 'hbs:user-profile' as const

export interface UserProfile {
  schemaVersion: 1
  name: string
  occupation: string
  replyLanguage: string
  instructions: string
}
export type UserProfilePatch = Partial<Pick<UserProfile, 'name' | 'occupation' | 'replyLanguage' | 'instructions'>>
export type PersistedUserProfile = UserProfile & Record<string, unknown>
const PROFILE_FIELDS = ['name', 'occupation', 'replyLanguage', 'instructions'] as const

export function readUserProfile(value: unknown): UserProfile {
  if (value === undefined || value === null) return { schemaVersion: 1, name: '', occupation: '', replyLanguage: '', instructions: '' }
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('user_profile_document_invalid')
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== undefined && record.schemaVersion !== 1) throw new TypeError('user_profile_version_unsupported')
  const profile: UserProfile = { schemaVersion: 1, name: '', occupation: '', replyLanguage: '', instructions: '' }
  for (const key of PROFILE_FIELDS) {
    if (record[key] !== undefined && typeof record[key] !== 'string') throw new TypeError(`user_profile_${key}_invalid`)
    profile[key] = typeof record[key] === 'string' ? record[key] : ''
  }
  return profile
}

/** A patch changes only named fields; unknown persisted fields remain in place. */
export function patchUserProfile(current: unknown, patch: unknown): PersistedUserProfile {
  const profile = readUserProfile(current)
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('user_profile_patch_invalid')
  const definedPatch: Partial<Pick<UserProfile, typeof PROFILE_FIELDS[number]>> = {}
  for (const [key, value] of Object.entries(patch)) {
    if (!PROFILE_FIELDS.includes(key as typeof PROFILE_FIELDS[number])) throw new TypeError('user_profile_patch_invalid')
    if (value === undefined) continue
    if (typeof value !== 'string') throw new TypeError('user_profile_patch_invalid')
    definedPatch[key as typeof PROFILE_FIELDS[number]] = value
  }
  return { ...(current as Record<string, unknown> | undefined), ...profile, ...definedPatch }
}

/** Main supplies this user layer independently of Persona reference chains. */
export function createUserProfilePromptModule(profile: UserProfile | undefined, options?: { includeEmpty?: boolean }): AssetInventoryEntry<PromptModuleAsset> | null {
  if (!profile) return null
  const text = [profile.name.trim() ? `称呼：${profile.name}` : '', profile.occupation.trim() ? `职业：${profile.occupation}` : '', profile.replyLanguage.trim() ? `默认回复语言：${profile.replyLanguage}` : '', profile.instructions.trim() ? `用户给 AI 的说明：\n${profile.instructions}` : ''].filter(Boolean).join('\n')
  if (!text && !options?.includeEmpty) return null
  return { scope: 'profile', kind: 'prompt-module', manifestPath: 'config://user-profile', asset: { id: USER_PROFILE_MODULE_ID, kind: 'prompt-module', schemaVersion: 1, version: '1.0.0', name: '用户资料', source: 'local', scope: 'global', enabled: Boolean(text), inlineContent: text, metadata: { owner: 'user-profile', layer: 'user', automaticallyMounted: true } } }
}
export interface UserProfileApi {
  getUserProfile(): Promise<UserProfile>
  updateUserProfile(patch: UserProfilePatch): Promise<UserProfile>
  onUserProfileChanged(listener: (profile: UserProfile) => void): () => void
}
