// SPDX-License-Identifier: MPL-2.0
import type { HbsModelCapability, HbsModelOption, HbsModelPurpose, HbsModelSelection } from '@hongbaoshu/frontend-api/plugin'

import { directoryCapabilities } from '../providers/modelDirectory'

export function isModelCapability(value: unknown): value is HbsModelCapability {
  return directoryCapabilities.some(capability => value === capability)
}

export function isModelPurpose(value: unknown): value is HbsModelPurpose {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return typeof item.id === 'string' && !!item.id.trim() && typeof item.label === 'string' && !!item.label.trim()
    && (item.localOnly === undefined || typeof item.localOnly === 'boolean')
    && (item.capabilities === undefined || Array.isArray(item.capabilities) && item.capabilities.every(isModelCapability))
    && Object.keys(item).every(key => ['id', 'label', 'capabilities', 'localOnly'].includes(key))
}

/** Trusted renderer only. No directory or channel details cross the iframe on an open request. */
export interface ModelPickerMenu {
  token: string
  title: string
  modes: HbsModelSelection['mode'][]
  items: (HbsModelOption & { channel: string; channelName: string })[]
  localOnly: boolean
  persistent: boolean
  selected?: string
  mode?: HbsModelSelection['mode']
  thinkingTier?: string
  secretaryParent?: 'assistant' | 'application'
  canSetPurpose?: boolean
}
