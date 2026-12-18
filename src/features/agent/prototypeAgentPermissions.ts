// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useEffect, useRef, useState } from 'react'
import type { HbsDefaultPermissionProfileReadResult, HbsPermissionModeId } from '@shared/permissions/permissionProfiles'
import { HBS_PERMISSION_MODE_DEFINITIONS } from '@shared/permissions/permissionProfiles'
import { segList, type PrototypeFormBlockInput } from '@/features/configuration/prototypeFormModel'
import { usePermissionApprovalSettings } from './usePermissionApprovalSettings'

const modeLabels: Record<HbsPermissionModeId, string> = {
  request: '请求批准',
  approve_for_me: '帮我批准',
  full_access: '完全访问',
}

/**
 * 极简权限默认设置卡片（收拢在 设置 · 会话与发送）：
 * 仅保留三档默认权限切换（请求批准 / 帮我批准 / 完全访问），以及在「帮我批准」下选择批准判断模型。
 */
export function usePrototypeAgentPermissions(active: boolean) {
  const approvalSettings = usePermissionApprovalSettings(active)
  const uiText = usePrototypeText()
  const [defaultPermission, setDefaultPermission] = useState<HbsDefaultPermissionProfileReadResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const readRevision = useRef(0)

  const run = async (callback: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    try {
      await callback()
      setError(null)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!active) return
    let live = true
    const reload = () => {
      if (typeof window.workbench?.getHbsDefaultPermissionProfile !== 'function') return
      const revision = ++readRevision.current
      void window.workbench.getHbsDefaultPermissionProfile({})
        .then((value) => {
          if (live && revision === readRevision.current) {
            setDefaultPermission(value)
            setError(null)
          }
        })
        .catch((failure) => {
          if (live && revision === readRevision.current) {
            setError(failure instanceof Error ? failure.message : String(failure))
          }
        })
    }
    reload()
    const unsubscribe = window.workbench?.onHbsDefaultPermissionProfileChanged?.((scope) => {
      if (!scope.workspaceId) reload()
    })
    window.addEventListener('focus', reload)
    return () => {
      live = false
      unsubscribe?.()
      window.removeEventListener('focus', reload)
    }
  }, [active])

  const changeDefaultMode = (modeId: HbsPermissionModeId) => {
    if (!defaultPermission?.ok || !defaultPermission.defaultsDigest) return
    const mode = HBS_PERMISSION_MODE_DEFINITIONS[modeId]
    void run(async () => {
      const attemptSet = async (base: Extract<HbsDefaultPermissionProfileReadResult, { ok: true }>) => {
        const profile = base.profiles.find((item) => item.profileId === mode.profileId)
        if (!profile || !base.defaultsDigest) throw new Error('permission_profile_unavailable')
        return await window.workbench.setHbsDefaultPermissionProfile({
          modeId,
          expectedDefaultsDigest: base.defaultsDigest,
          expectedCatalogDigest: base.catalogDigest,
          expectedProfileDigest: profile.profileDigest,
        })
      }

      let result = await attemptSet(defaultPermission)
      if (!result.ok && (
        result.reasonCode === 'hbs_permission_defaults_changed'
        || result.reasonCode === 'hbs_permission_profile_definition_changed'
      )) {
        const refreshed = await window.workbench.getHbsDefaultPermissionProfile({})
        if (refreshed.ok) result = await attemptSet(refreshed)
      }
      if (!result.ok) {
        const latest = await window.workbench.getHbsDefaultPermissionProfile({})
        ++readRevision.current
        setDefaultPermission(latest)
        throw new Error(result.reasonCode)
      }
      ++readRevision.current
      setDefaultPermission(result)
    })
  }

  const effectiveMode = defaultPermission?.ok ? defaultPermission.selection.modeId : undefined
  const modeDescription = !defaultPermission
    ? uiText('正在读取配置…')
    : !defaultPermission.ok
      ? defaultPermission.reasonCode
      : effectiveMode === 'full_access'
        ? uiText('无限制运行命令、联网和读写电脑上的任何文件，不再弹出权限审批。')
        : effectiveMode === 'approve_for_me'
          ? uiText('工作区内直接执行；需要批准的操作先由 AI 判断，识别出风险才问你。')
          : uiText('读取和编辑工作区内的文件；改工作区外的文件、删文件或联网搜索前先问你。')

  const blocks: PrototypeFormBlockInput[] = [{
    title: uiText('权限'),
    isCard: true,
    rows: [
      {
        settingKey: 'newSessionPermissionMode',
        label: uiText('默认权限'),
        desc: modeDescription,
        isSeg: true,
        segs: segList(
          Object.values(modeLabels),
          effectiveMode ? modeLabels[effectiveMode] : '',
          (label) => {
            const mode = Object.entries(modeLabels).find(([, name]) => name === label)?.[0] as HbsPermissionModeId | undefined
            if (mode) changeDefaultMode(mode)
          },
          uiText,
        ).map((segment) => ({ ...segment, dis: busy || !defaultPermission?.ok })),
      },
      ...(effectiveMode === 'approve_for_me' ? [approvalSettings.modelRow] : []),
    ],
  }]
  if (error) blocks.push({ isCaption: true, caption: error })
  return { blocks, busy }
}
