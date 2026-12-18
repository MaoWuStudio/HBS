// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
  HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  HBS_PERMISSION_MODE_DEFINITIONS,
  type HbsDefaultPermissionProfileReadResult,
  type HbsPermissionModeId,
} from '@shared/permissions/permissionProfiles'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'

type ReadResult = HbsDefaultPermissionProfileReadResult
export const COMPOSER_PERMISSION_MODES = [
  { id: 'request' as const, name: '请求批准', desc: '改工作区以外的文件、联网，都先问你', p1: 'M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2', p2: 'M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-6-2.3l-3.6-3.6a2 2 0 0 1 2.8-2.8L7 15' },
  { id: 'approve_for_me' as const, name: '帮我批准', desc: '只有识别出风险的操作才问你', p1: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', p2: 'M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01' },
  { id: 'full_access' as const, name: '完全访问', desc: '不受限制地联网、读写你电脑上的任何文件', p1: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', p2: 'M12 8v4M12 16h.01' },
]

export function resolveEffectivePermissionModeId(
  selection: {
    modeId?: HbsPermissionModeId
    profileId: string
    approvalReviewer?: string
  } | null | undefined,
): HbsPermissionModeId | undefined {
  if (!selection) return undefined
  if (selection.modeId) return selection.modeId
  if (selection.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS) return 'full_access'
  if (selection.profileId === HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE) {
    return selection.approvalReviewer === 'reviewer' ? 'approve_for_me' : 'request'
  }
  return undefined
}

/** The existing Host profile transaction, projected into the source permission menu. */
export function usePrototypeComposerPermission(draft: PrototypeComposerDraft, workspaceId: string | undefined) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const effectiveWorkspaceId = draft.sessionId ? undefined : workspaceId
  const [result, setResult] = useState<ReadResult | null>(null)
  const [pending, setPending] = useState(false)
  const [revision, setRevision] = useState(0)
  const scope = useRef({ sessionId: draft.sessionId, workspaceId: effectiveWorkspaceId, generation: 0 })
  const pendingRef = useRef(false)
  const refresh = useCallback(() => setRevision((value) => value + 1), [])
  useEffect(() => {
    if (draft.sessionId) return
    return window.workbench?.onHbsDefaultPermissionProfileChanged?.((changedScope) => {
      if (!changedScope.workspaceId || changedScope.workspaceId === effectiveWorkspaceId) refresh()
    })
  }, [draft.sessionId, effectiveWorkspaceId, refresh])
  useEffect(() => {
    const previous = scope.current
    const current = { sessionId: draft.sessionId, workspaceId: effectiveWorkspaceId, generation: previous.generation + 1 }
    scope.current = current
    // 只有换了作用域才清空：写入后的回读如果先清一下，胶囊会闪一下「正在读取权限」。
    if (previous.sessionId !== current.sessionId || previous.workspaceId !== current.workspaceId) setResult(null)
    const read = async () => {
      try {
        const value = draft.sessionId
          ? await window.workbench.getHbsSessionPermissionProfile({ sessionId: draft.sessionId })
          : await window.workbench.getHbsDefaultPermissionProfile(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {})
        if (scope.current === current) setResult(value)
      } catch { if (scope.current === current) setResult({ ok: false, reasonCode: 'hbs_permission_profile_catalog_unavailable' }) }
    }
    void read()
    return () => { if (scope.current === current) scope.current = { ...current, generation: current.generation + 1 } }
  }, [draft.sessionId, effectiveWorkspaceId, revision])

  const pick = useCallback(async (id: HbsPermissionModeId): Promise<boolean> => {
    if (pendingRef.current || !result?.ok) { if (result?.ok === false) refresh(); return false }
    const definition = HBS_PERMISSION_MODE_DEFINITIONS[id]
    const activeModeId = resolveEffectivePermissionModeId(result.selection)
    if (activeModeId === id && !(effectiveWorkspaceId && result.overridden)) return true
    pendingRef.current = true; setPending(true)
    const current = scope.current
    try {
      const profile = result.profiles.find((item) => item.profileId === definition.profileId && item.selectable)
      if (!profile) throw new Error('permission_profile_unavailable')
      // 用户自己按了取消不是异常：胶囊仍显示原档位，不再额外弹一条提示。
      const failed = (reasonCode: string): boolean => {
        if (reasonCode === 'hbs_permission_profile_revision_conflict' || reasonCode === 'hbs_permission_session_instance_changed' || reasonCode === 'hbs_permission_defaults_changed') { draft.addToast({ type: 'warning', message: t('permissions.profile.conflict') }); refresh() }
        else if (reasonCode !== 'hbs_permission_profile_confirmation_cancelled') draft.addToast({ type: 'warning', message: t('permissions.profile.changeFailed') })
        return false
      }
      if (!draft.sessionId) {
        // 还没有会话时，统一写入全局新会话默认档；若当前工作区曾遗留独立覆盖，一并恢复继承避免切工作区或新建对话时回跳。
        const attemptGlobalDefault = async (base: Extract<ReadResult, { ok: true }>) => {
          const targetProfile = base.profiles.find((item) => item.profileId === definition.profileId && item.selectable)
          if (!targetProfile || !base.defaultsDigest) throw new Error('permission_defaults_unavailable')
          return await window.workbench.setHbsDefaultPermissionProfile({
            modeId: id,
            expectedDefaultsDigest: base.defaultsDigest,
            expectedCatalogDigest: base.catalogDigest,
            expectedProfileDigest: targetProfile.profileDigest,
          })
        }
        let globalBase: Extract<ReadResult, { ok: true }> = result
        if (effectiveWorkspaceId) {
          if (result.overridden && result.defaultsDigest) {
            const cleared = await window.workbench.setHbsDefaultPermissionProfile({
              workspaceId: effectiveWorkspaceId,
              ...(result.workspacePath ? { expectedWorkspacePath: result.workspacePath } : {}),
              modeId: null,
              expectedDefaultsDigest: result.defaultsDigest,
              expectedCatalogDigest: result.catalogDigest,
            })
            if (!cleared.ok && cleared.reasonCode !== 'hbs_permission_defaults_changed') {
              return failed(cleared.reasonCode)
            }
          }
          const fetchedGlobal = await window.workbench.getHbsDefaultPermissionProfile({})
          if (!fetchedGlobal.ok) return failed(fetchedGlobal.reasonCode)
          globalBase = fetchedGlobal
        }
        let changed = await attemptGlobalDefault(globalBase)
        if (!changed.ok && (changed.reasonCode === 'hbs_permission_defaults_changed' || changed.reasonCode === 'hbs_permission_profile_definition_changed')) {
          const refreshed = await window.workbench.getHbsDefaultPermissionProfile({})
          if (refreshed.ok) changed = await attemptGlobalDefault(refreshed)
        }
        if (scope.current !== current) return false
        if (!changed.ok) return failed(changed.reasonCode)
        setResult(changed)
        return true
      }
      const sessionId = draft.sessionId
      const attemptSession = async (base: Extract<ReadResult, { ok: true }>) => {
        const targetProfile = base.profiles.find((item) => item.profileId === definition.profileId && item.selectable)
        if (!targetProfile) throw new Error('permission_profile_unavailable')
        return await window.workbench.requestHbsSessionPermissionProfileChange({
          sessionId, profileId: definition.profileId, approvalPolicy: definition.approvalPolicy, approvalReviewer: definition.reviewer,
          expectedRevision: base.selection.revision, expectedCatalogDigest: base.catalogDigest, expectedProfileDigest: targetProfile.profileDigest,
          ...(targetProfile.kind === 'custom' && base.workspaceBindingDigest ? { expectedWorkspaceBindingDigest: base.workspaceBindingDigest } : {}),
        })
      }
      let activeRead: Extract<ReadResult, { ok: true }> = result
      let changed = await attemptSession(activeRead)
      if (!changed.ok && (changed.reasonCode === 'hbs_permission_profile_revision_conflict' || changed.reasonCode === 'hbs_permission_profile_definition_changed')) {
        const refreshed = await window.workbench.getHbsSessionPermissionProfile({ sessionId })
        if (refreshed.ok) {
          activeRead = refreshed
          changed = await attemptSession(refreshed)
        }
      }
      if (scope.current !== current) return false
      if (!changed.ok) return failed(changed.reasonCode)
      setResult({ ...activeRead, selection: changed.selection })
      if (changed.outcome === 'updated_default_persistence_failed') draft.addToast({ type: 'warning', message: t('permissions.profile.defaultPersistenceFailed') })
      return true
    } catch { if (scope.current === current) draft.addToast({ type: 'warning', message: t('permissions.profile.changeFailed') }); return false }
    finally { pendingRef.current = false; setPending(false) }
  }, [draft.addToast, draft.sessionId, effectiveWorkspaceId, refresh, result, t])
  const selection = result?.ok ? result.selection : null
  const activeModeId = resolveEffectivePermissionModeId(selection)
  const mode = COMPOSER_PERMISSION_MODES.find((item) => item.id === activeModeId)
  // 切换过程中保持显示当前档位：过渡文案与档位名长短不一，会让权限胶囊来回抖动。
  const fallbackLabel = (current: Extract<ReadResult, { ok: true }>) => {
    const { profileId, approvalReviewer } = current.selection
    if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS) return uiText('完全访问')
    if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY) return t('permissions.profile.readOnlyLabel')
    if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE) {
      return uiText(approvalReviewer === 'reviewer' ? '帮我批准' : '请求批准')
    }
    return current.profiles.find((profile) => profile.profileId === profileId && profile.kind === 'custom')?.description?.trim()
      || profileId
  }
  const label = !result ? uiText('正在读取权限') : result.ok
    ? mode ? uiText(mode.name) : fallbackLabel(result)
    : uiText('重试权限读取')
  return { result, selection, activeModeId, pending, label, pick, refresh }
}
