// SPDX-License-Identifier: MPL-2.0
export interface MarketplaceRepairPlan {
  packageId: string
  consumers: string[]
  revision: string
  catalogId?: string
  source?: string
  blocked?: 'missing' | 'ambiguous' | 'incompatible'
  canAutomate: boolean
  automatic: boolean
}
export type MarketplaceRepairRequest =
  | { action: 'review' }
  | { action: 'install'; revisions: string[] }
  | { action: 'allow' | 'revoke'; revision: string }

export interface MarketplaceRepairResult {
  plans: MarketplaceRepairPlan[]
  receipts: { packageId: string; state: 'installed' | 'failed' | 'changed' | 'uncertain' }[]
}
