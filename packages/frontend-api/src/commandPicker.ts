// SPDX-License-Identifier: Apache-2.0
/** Opaque choices expire on target, declaration, grant or document changes. */
export interface HbsCommandTarget {
  readonly projectId?: string
  readonly objectId: string
  readonly inputTarget: string
  readonly revision: string
}
export interface HbsCommandChoice {
  readonly candidate: string
  readonly label: string
  readonly source: 'plugin' | 'personal' | 'host'
  readonly place: 'menu' | 'bar' | 'more'
}
export type HbsCommandPickerRequest =
  | { type: 'command-picker:list'; target: HbsCommandTarget }
  | { type: 'command-picker:open'; target: HbsCommandTarget; candidate?: string; args?: string; layout?: boolean }
  | { type: 'command-picker:invalidate' }
export type HbsCommandPickerResult =
  | { items: readonly HbsCommandChoice[] }
  | { kind: 'draft'; text: string }
  | { kind: 'action'; action: 'predict' }
  | null
