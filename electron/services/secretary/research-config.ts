// SPDX-License-Identifier: MPL-2.0
import type { HbsProactiveResearch } from '@hongbaoshu/frontend-api/plugin'
import { record, scheduleZone } from './secretary-validation'
function defaults(): HbsProactiveResearch {
  return {
    enabled: false,
    pollIntervalSec: 300,
    sources: { email: { enabled: true }, github: { enabled: true }, calendar: { enabled: true } },
    mutedMatterCount: 0,
  }
}
export function researchConfig(raw: unknown): HbsProactiveResearch {
  if (raw === undefined) return defaults()
  if (
    !record(raw) ||
    typeof raw.enabled !== 'boolean' ||
    !Number.isSafeInteger(raw.pollIntervalSec) ||
    Number(raw.pollIntervalSec) < 1 ||
    !record(raw.sources)
  )
    throw new Error('主动研究设置无效。')
  const sources: HbsProactiveResearch['sources'] = {}
  for (const [id, source] of Object.entries(raw.sources)) {
    if (!['email', 'github', 'calendar'].includes(id) || !record(source) || typeof source.enabled !== 'boolean')
      throw new Error('研究来源无效。')
    sources[id] = { enabled: source.enabled }
  }
  const q = raw.quietHours
  let quietHours: HbsProactiveResearch['quietHours']
  if (q !== undefined) {
    if (
      !record(q) ||
      typeof q.enabled !== 'boolean' ||
      typeof q.start !== 'string' ||
      typeof q.end !== 'string' ||
      ![q.start, q.end].every((v) => /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(v))
    )
      throw new Error('免打扰时间无效。')
    quietHours = { enabled: q.enabled, start: q.start, end: q.end, ...scheduleZone(q) }
  }
  return {
    enabled: raw.enabled,
    pollIntervalSec: Number(raw.pollIntervalSec),
    sources,
    quietHours,
    mutedMatterCount: 0,
  }
}
