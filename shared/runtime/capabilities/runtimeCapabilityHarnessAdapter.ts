// SPDX-License-Identifier: MPL-2.0
export type RuntimeCapabilityRevisionRefQuality = 'strong' | 'weak' | 'locator' | 'none'

export interface RuntimeCapabilityRevisionRefContext {
  revisionRef: string | null
  quality: RuntimeCapabilityRevisionRefQuality
  source: string
  explicit: boolean
}

export type RuntimeCapabilityRevisionRefInput =
  | string
  | RuntimeCapabilityRevisionRefContext
  | null
  | undefined
