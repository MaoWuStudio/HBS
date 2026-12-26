// SPDX-License-Identifier: MPL-2.0
/**
 * Host 授权确认窗口的显示合同。
 *
 * 提示正文由 Main 解析后下发，授权窗口只负责显示与回答：窗口无法改写本次
 * 确认的目标、范围或文案。回答只接受绑定窗口的一次回应，其余一律按未批准处理。
 */

import type { ResolvedThemePreset } from '../app/productBootstrap'

export const HBS_PERMISSION_CONFIRMATION_BRIDGE_NAME = 'hbsPermissionConfirmation' as const
export const HBS_PERMISSION_CONFIRMATION_READ_CHANNEL = 'permission-confirmation:read' as const
export const HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL = 'permission-confirmation:respond' as const
export const HBS_PERMISSION_CONFIRMATION_READY_CHANNEL = 'permission-confirmation:ready' as const
export const HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL = 'permission-confirmation:unavailable' as const

/** 提示外观档：full_access 使用危险样式，其余使用普通确认样式。 */
export type HbsPermissionConfirmationTone = 'danger' | 'question'

export interface HbsPermissionConfirmationBullet {
  readonly title: string
  /** 该项在完全访问下实际允许的行为，不做概括性夸大。 */
  readonly description: string
  /** 图标标识；授权窗口自行映射，未知值退回通用图标。 */
  readonly icon: 'files' | 'terminal' | 'network' | 'scope'
}

/**
 * 复选框只在完全访问提示上出现，勾选表示建立一份可撤销的免确认授权。
 * 文案必须直说后续切换不再确认，不用「不再提醒」掩盖实际效果。
 */
export interface HbsPermissionConfirmationRemember {
  readonly label: string
  readonly detail: string
}

export interface HbsPermissionConfirmationPrompt {
  readonly requestId: string
  readonly tone: HbsPermissionConfirmationTone
  readonly title: string
  readonly message: string
  readonly detail: string
  readonly bullets: readonly HbsPermissionConfirmationBullet[]
  readonly confirmLabel: string
  readonly cancelLabel: string
  /** 省略表示本次提示不提供免确认授权（自定义档位、非完全访问提示）。 */
  readonly remember?: Readonly<HbsPermissionConfirmationRemember>
  /** 已解析的主题档；system 由 Main 按当前系统外观解析后下发。页面缩放由 Main 直接施加。 */
  readonly theme: ResolvedThemePreset
  /** 当前界面语言标记，供授权窗口同步 <html lang>。 */
  readonly locale?: string
  /** 本地化的窗口标题，供授权窗口同步 document.title。 */
  readonly windowTitle?: string
}

export type HbsPermissionConfirmationReadResult =
  | Readonly<{ ok: true; prompt: Readonly<HbsPermissionConfirmationPrompt> }>
  | Readonly<{ ok: false }>

export interface HbsPermissionConfirmationResponse {
  readonly requestId: string
  readonly decision: 'confirm' | 'cancel'
  /** 只有 confirm 且提示带复选框时才有意义；其余情况 Main 忽略。 */
  readonly rememberFullAccess: boolean
}

export function readHbsPermissionConfirmationResponse(
  raw: unknown,
): Readonly<HbsPermissionConfirmationResponse> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Partial<HbsPermissionConfirmationResponse>
  if (typeof value.requestId !== 'string' || !value.requestId) return null
  if (value.decision !== 'confirm' && value.decision !== 'cancel') return null
  return Object.freeze({
    requestId: value.requestId,
    decision: value.decision,
    rememberFullAccess: value.decision === 'confirm' && value.rememberFullAccess === true,
  })
}

/** 授权窗口专用接口；界面故障与用户取消分别报告。 */
export interface HbsPermissionConfirmationBridge {
  readPrompt: () => Promise<HbsPermissionConfirmationReadResult>
  /** 卡片已经渲染出来；在此之前 Main 不显示窗口，免得先闪一层空遮挡。 */
  reportReady: (requestId: string) => Promise<void>
  reportUnavailable: () => Promise<void>
  respond: (response: Readonly<HbsPermissionConfirmationResponse>) => Promise<void>
}

export const HBS_FULL_ACCESS_CONFIRMATION_GRANT_GET_CHANNEL = 'permission:full-access-grant:get' as const
export const HBS_FULL_ACCESS_CONFIRMATION_GRANT_REVOKE_CHANNEL = 'permission:full-access-grant:revoke' as const

/** HBS 本机授权范围；旧存储标识保持稳定，不跨设备同步，也不覆盖其它 agent 或远程环境。 */
export const HBS_FULL_ACCESS_CONFIRMATION_GRANT_SCOPE = 'local-codex-environment' as const

/**
 * 用户在可信授权窗口里主动建立的免确认授权：此后切换到完全访问不再要求本次点击确认。
 * 它不改变新会话默认档位，也不关闭其它审批；撤销它只恢复确认要求，不收回已经生效的权限。
 */
export interface HbsFullAccessConfirmationGrant {
  readonly scope: typeof HBS_FULL_ACCESS_CONFIRMATION_GRANT_SCOPE
  readonly grantedAt: string
}

export type HbsFullAccessConfirmationGrantReadResult =
  | Readonly<{ granted: true; grant: Readonly<HbsFullAccessConfirmationGrant> }>
  | Readonly<{ granted: false }>

/** 本次提权的批准来源：交互确认，或命中已保存的免确认授权。两者不互相伪装。 */
export type HbsPermissionApprovalSource = 'interactive' | 'stored_grant'
