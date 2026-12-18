// SPDX-License-Identifier: Apache-2.0
import type { HbsPluginJson } from './plugin.js'
export interface HbsPluginSurfaceSlot {
  readonly id: string
  readonly label: string
  readonly contract: string
  readonly cardinality?: 'single' | 'multiple'
  readonly description?: string
}
export interface HbsPluginSurfaceView {
  readonly id: string
  readonly targetSlot: string
  readonly contract: string
  readonly title: string
  readonly description?: string
  readonly icon?: string
  readonly kind: 'app-frame' | 'style-pack'
  readonly entry: string
  readonly resourceRoots?: readonly string[]
  readonly replacesViewId?: string
  readonly metadata?: Readonly<Record<string, HbsPluginJson>>
}
export interface HbsResolvedSurfaceSlotItem extends HbsPluginSurfaceView {
  readonly extensionId: string
  readonly packageId: string
  readonly viewRef: string
  readonly overriddenByViewRef?: string
}
export type HbsResolvedSurfaceView = HbsResolvedSurfaceSlotItem & (
  | Readonly<{ kind: 'style-pack'; css: string }>
  | Readonly<{ kind: 'app-frame'; documentUrl: string; slotSessionToken: string }>
)
