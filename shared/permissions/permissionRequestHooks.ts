// SPDX-License-Identifier: MPL-2.0
export interface HbsPermissionRequestCommandHook {
  readonly type: 'command'
  readonly command: string
  readonly commandWindows?: string
  readonly timeout?: number
  readonly async?: boolean
  readonly statusMessage?: string
}

export interface HbsPermissionRequestHookGroup {
  readonly matcher?: string
  readonly hooks: readonly Readonly<HbsPermissionRequestCommandHook>[]
}
