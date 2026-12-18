// SPDX-License-Identifier: MPL-2.0
import type { HbsCapabilityProvider, HbsCapabilityRequirement } from '@hongbaoshu/frontend-api/plugin'

export interface CapabilityClient extends HbsCapabilityRequirement {
  key: string
  label: string
  revision: string
  installationId: string
  taskId?: string
  selected?: string
  reason?: string
  local?: boolean
  automatic?: boolean
  options: string[]
}
export interface CapabilityOption {
  key: string
  installationId?: string
  packageId?: string
  targetId?: string
  targetName: string
  revision: string
  provider: HbsCapabilityProvider
  reason?: string
  checked?: number
  observed?: number
  verified?: number
  review?: string[]
  upstream?: string
  repaired?: boolean
}
export interface CapabilityView {
  options: CapabilityOption[]
  consumers: CapabilityClient[]
  drafts: HbsCapabilityProvider[]
  revisions: Record<string, string>
  previous: string[]
  services: { packageId: string; server: string; version: string }[]
  result?: unknown
  export?: { file: string; content: string; directory?: string }
}
