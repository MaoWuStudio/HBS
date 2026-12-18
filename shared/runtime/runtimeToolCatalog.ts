// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_TOOL_CATALOG_CHANNEL = 'runtime:tool-catalog' as const

export type HbsCoreChatToolUnavailableReasonCode =
  | 'browser_control_plugin_unavailable'
  | 'computer_use_plugin_unavailable'
  | 'hbs_core_chat_host_adapter_not_implemented'

export interface RuntimeToolCatalogEntry {
  readonly logicalName: string
  readonly runtime: Readonly<{
    installed: boolean
    enabled: boolean
    defaultMounted: boolean
  }>
  readonly hbsCoreChat: Readonly<{
    available: boolean
    reasonCode: HbsCoreChatToolUnavailableReasonCode | null
    reason: string | null
  }>
}

export interface RuntimeToolCatalogProjection {
  readonly schemaVersion: 1
  readonly entries: readonly Readonly<RuntimeToolCatalogEntry>[]
}
