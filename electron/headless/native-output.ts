// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import { writeJsonFileAtomic, type HbsHeadlessCompletionReceipt } from './lifecycle'

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const tokenFields = ['requestInputTokens', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens', 'totalTokens'] as const

export function createNativeUsageSummary() {
  const requests = new Map<string, Record<string, unknown>>()
  return {
    record(item: Readonly<Record<string, unknown>>) {
      if (typeof item.requestKey !== 'string' || (item.kind !== 'model_request' && item.kind !== 'model_usage')) return
      const entry = requests.get(item.requestKey) ?? { requestKey: item.requestKey, sessionId: item.sessionId, purpose: item.purpose }
      requests.set(item.requestKey, entry)
      if (item.kind === 'model_request' && record(item.request)) {
        Object.assign(entry, { model: item.request.modelId, requestId: item.request.requestId })
      } else if (item.kind === 'model_usage' && record(item.usage) && (entry.final !== true || item.final === true)) {
        Object.assign(entry, { usage: item.usage, final: item.final === true })
      }
    },
    snapshot() {
      const rows = [...requests.values()]
      const finalUsageRequestCount = rows.filter(row => row.final === true).length
      const totals: Partial<Record<(typeof tokenFields)[number], number | null>> = {}
      const reportedTotals: Record<string, number> = {}
      const coverage: Record<string, number> = {}
      for (const field of tokenFields) {
        const values = rows.map(row => record(row.usage) ? row.usage[field] : undefined)
          .filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
        reportedTotals[field] = values.reduce((sum, value) => sum + value, 0)
        coverage[field] = values.length
        totals[field] = rows.length > 0 && values.length === rows.length && finalUsageRequestCount === rows.length ? reportedTotals[field] : null
      }
      return { ...totals, requests: rows, requestCount: rows.length, finalUsageRequestCount, reportedTotals, coverage,
        tokenWeightedCacheHitRate: typeof totals.inputTokens === 'number' && totals.inputTokens > 0 && typeof totals.cachedInputTokens === 'number'
          ? totals.cachedInputTokens / totals.inputTokens : null }
    },
  }
}

export function openNativeEventLog(file: string) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  const fd = fs.openSync(temporary, 'wx', 0o600)
  try {
    fs.renameSync(temporary, file)
  } catch (error) {
    fs.closeSync(fd)
    fs.rmSync(temporary, { force: true })
    throw error
  }
  return {
    record(observation: Readonly<Record<string, unknown>>) {
      fs.writeFileSync(fd, JSON.stringify({ ...observation, schemaVersion: 1 }) + '\n')
    },
    close() { fs.closeSync(fd) },
  }
}

export interface HeadlessNativeResult {
  readonly model: string
  readonly provider: string
  readonly thinkingLevel: string
  readonly sessionId: string | null
  readonly session: HarnessSessionSnapshot | null
  readonly workspaceBefore: unknown
  readonly workspaceAfter: unknown
  readonly status: 'running' | 'finished'
  readonly [field: string]: unknown
}

export function writeNativeRunResult(file: string, run: HeadlessNativeResult, usage: ReturnType<typeof createNativeUsageSummary>,
  lifecycle: Omit<HbsHeadlessCompletionReceipt, 'trajectorySha256'> | null) {
  writeJsonFileAtomic(file, { ...run, schemaVersion: 1, status: lifecycle ? 'finished' : run.status, usage: usage.snapshot(), lifecycle })
}
