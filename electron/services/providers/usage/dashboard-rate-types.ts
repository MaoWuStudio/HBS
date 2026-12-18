// SPDX-License-Identifier: MPL-2.0
import type { DashboardAccessIssue, DashboardModelRates } from '@shared/providers/providerRateLimits'

/** Login/key identity and the verified account and project it can read. */
export interface DashboardBinding { connectionId: string; organizationId: string; projectId: string }
export interface DashboardObservationSet { models: Map<string, DashboardModelRates>; truncated: boolean }
export type DashboardReadError = 'authorization_required' | 'rate_limited' | 'unavailable'
export class DashboardRateError extends Error {
  constructor(readonly status: DashboardReadError, readonly retryAfterMs?: number, readonly accessIssue?: DashboardAccessIssue) { super(status) }
}
