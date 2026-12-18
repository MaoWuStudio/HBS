// SPDX-License-Identifier: MPL-2.0
import type { McpToolApprovalMode } from '@shared/assets/assetContracts'
import type { HbsTurnPermissionState } from '../permissions/turn-permission-state'

export interface HbsMcpPermissionRequestHookInput {
  readonly sessionId: string
  readonly turnId: string
  readonly cwd: string
  readonly model?: string
  readonly permissionMode: HbsTurnPermissionState['profileId']
  readonly toolName: string
  readonly matcherAliases: readonly string[]
  readonly runIdSuffix: string
  readonly toolInput: Readonly<Record<string, unknown>>
  readonly serverId: string
  readonly mcpToolName: string
  readonly approvalMode: McpToolApprovalMode
  readonly signal?: AbortSignal
}

export type HbsMcpPermissionRequestHookDecision = Readonly<
  | { behavior: 'allow' }
  | { behavior: 'deny'; message: string }
>

export type HbsMcpPermissionRequestHook = (
  input: Readonly<HbsMcpPermissionRequestHookInput>,
) => Promise<HbsMcpPermissionRequestHookDecision | null | undefined>

let installedHook: HbsMcpPermissionRequestHook | undefined

export function installHbsMcpPermissionRequestHook(
  hook: HbsMcpPermissionRequestHook,
): () => void {
  installedHook = hook
  return () => {
    if (installedHook === hook) installedHook = undefined
  }
}

export async function runHbsMcpPermissionRequestHook(
  input: Readonly<HbsMcpPermissionRequestHookInput>,
): Promise<HbsMcpPermissionRequestHookDecision | null> {
  if (!installedHook || input.signal?.aborted) return null
  let result: HbsMcpPermissionRequestHookDecision | null | undefined
  try {
    result = await installedHook(input)
  } catch {
    return null
  }
  if (result?.behavior === 'allow') return Object.freeze({ behavior: 'allow' })
  if (
    result?.behavior === 'deny'
    && typeof result.message === 'string'
    && result.message.trim()
    && result.message.length <= 4_096
    && !result.message.includes('\0')
  ) return Object.freeze({ behavior: 'deny', message: result.message.trim() })
  return null
}
