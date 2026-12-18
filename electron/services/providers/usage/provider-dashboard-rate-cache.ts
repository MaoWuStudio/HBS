// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import type { DashboardModelRates, DashboardRateReading, SessionDashboardRates } from '@shared/providers/providerRateLimits'
import { replaceConfigDocumentAtomically } from '../../config/config-file-persistence'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { parseDashboardModelRates } from './openai-dashboard-rate-browser'
import type { DashboardBinding, DashboardObservationSet } from './dashboard-rate-types'
import { studioRateReading } from './google-studio-rate-browser'

export interface CachedDashboardRates extends DashboardObservationSet { checkedAt: number }
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** A successful check and the server's per-metric observation times are separate clocks. */
export class ProviderDashboardRateCache {
  constructor(private readonly directory?: string, private readonly provider: SessionDashboardRates['provider'] = 'openai') {}
  private file(binding: DashboardBinding) {
    const scope = createHash('sha256').update(JSON.stringify([binding.organizationId, binding.projectId])).digest('hex')
    return path.join(this.directory ?? path.join(resolveAppStorageBaseDir(), '.config', this.provider + '-dashboard-rates'), `${scope}.v1.json`)
  }
  read(binding: DashboardBinding): CachedDashboardRates | undefined {
    try {
      const row: unknown = JSON.parse(readFileSync(this.file(binding), 'utf8'))
      if (!record(row) || row.version !== 1 || row.organizationId !== binding.organizationId || row.projectId !== binding.projectId
        || typeof row.checkedAt !== 'number' || row.checkedAt <= 0 || !Number.isFinite(new Date(row.checkedAt).getTime())) return
      // Version 1 OpenAI entries predate other dashboards and remain readable.
      if (!Array.isArray(row.readings)) return this.provider === 'openai' ? { ...parseDashboardModelRates(row), checkedAt: row.checkedAt } : undefined
      const models = new Map<string, DashboardModelRates>()
      for (const item of row.readings) {
        if (!record(item) || typeof item.model !== 'string') continue
        const metrics: DashboardModelRates = {}
        for (const key of ['tpm', 'rpm', 'rpd'] as const) {
          const value = item[key]
          if (!record(value)) continue
          if (this.provider === 'google' && typeof value.display === 'string') {
            const reading = studioRateReading(value.display)
            if (reading) metrics[key] = reading
            continue
          }
          const reading: DashboardRateReading = {}
          for (const field of ['usage', 'limit', 'observedAt'] as const) {
            if (typeof value[field] === 'number' && Number.isSafeInteger(value[field]) && value[field] >= 0
              && (field !== 'observedAt' || Number.isFinite(new Date(value[field]).getTime()))) reading[field] = value[field]
          }
          if (reading.usage !== undefined || reading.limit !== undefined) metrics[key] = reading
        }
        if (Object.keys(metrics).length) models.set(item.model, metrics)
      }
      return { models, truncated: row.truncated === true, checkedAt: row.checkedAt }
    } catch { return undefined }
  }
  write(binding: DashboardBinding, result: CachedDashboardRates) {
    const target = this.file(binding)
    const observation = (v?: DashboardRateReading) => v && { usage: v.usage, limit: v.limit, observed_at: v.observedAt === undefined ? undefined : v.observedAt / 1000 }
    const payload = this.provider === 'openai'
      ? { model_summaries_truncated: result.truncated, model_summaries: [...result.models].map(([model, v]) => ({
        model, token_last_observation: observation(v.tpm), request_last_observation: observation(v.rpm),
      })) }
      : { truncated: result.truncated, readings: [...result.models].map(([model, values]) => ({ model, ...values })) }
    mkdirSync(path.dirname(target), { recursive: true })
    replaceConfigDocumentAtomically(target, JSON.stringify({
      version: 1, organizationId: binding.organizationId, projectId: binding.projectId, checkedAt: result.checkedAt, ...payload,
    }))
  }
  invalidate(binding: DashboardBinding) { rmSync(this.file(binding), { force: true }) }
}
