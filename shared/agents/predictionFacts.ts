// SPDX-License-Identifier: MPL-2.0
/** Only scalar estimates cross the renderer boundary. They never authorize an action. */
export interface DraftEstimate {
  model: string
  tokens: number
  capacity: number
}

export function decodeDraftEstimate(value: unknown): DraftEstimate | undefined {
  if (value === undefined) return
  if (value && typeof value === 'object' && 'model' in value && 'tokens' in value && 'capacity' in value
    && typeof value.model === 'string' && value.model.trim() && typeof value.tokens === 'number'
    && Number.isSafeInteger(value.tokens) && value.tokens >= 0 && typeof value.capacity === 'number'
    && Number.isSafeInteger(value.capacity) && value.capacity > 0) {
    return { model: value.model, tokens: value.tokens, capacity: value.capacity }
  }
  throw new TypeError('invalid_prediction_estimate')
}

export interface FactScope { scope: string; revision: string; observedAt: number }
export interface PredictionFact extends FactScope {
  kind: 'input' | 'trigger' | 'clock' | 'elapsed' | 'running' | 'simulation' | 'tracking' | 'handoff'
  value: number | string | null
  source: string
  accuracy: 'measured' | 'estimated' | 'unknown'
  reason?: string
}

export function contextHeadroom(scope: FactScope, input: {
  capacity: number | null; trigger: number | null; estimated: number | null; automatic: boolean; source: string
}): PredictionFact[] {
  const remaining = (kind: 'input' | 'trigger', limit: number | null): PredictionFact => {
    const value = limit != null && limit > 0 && input.estimated !== null ? Math.max(0, limit - input.estimated) : null
    return { ...scope, kind, source: input.source, value, accuracy: value === null ? 'unknown' : 'estimated',
      ...(value === null && { reason: limit ? '缺少同一请求的占用估算' : '没有可用的上限' }) }
  }
  return [remaining('input', input.capacity), ...(input.automatic ? [remaining('trigger', input.trigger)] : [])]
}

export function clockFacts(scope: FactScope, options: {
  wall?: boolean; lastInteraction?: number; startedAt?: number; simulation?: string
}): PredictionFact[] {
  const result: PredictionFact[] = []
  const fact = (kind: PredictionFact['kind'], value: string | number, source: string) =>
    result.push({ ...scope, kind, source, value, accuracy: 'measured' })
  if (options.wall) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    fact('clock', new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' })
      .format(scope.observedAt) + ' ' + zone, '本机时钟')
  }
  if (options.lastInteraction != null && options.lastInteraction <= scope.observedAt)
    fact('elapsed', scope.observedAt - options.lastInteraction, '最近互动 · 毫秒')
  if (options.startedAt != null && options.startedAt <= scope.observedAt)
    fact('running', scope.observedAt - options.startedAt, '任务计时 · 毫秒')
  if (options.simulation) fact('simulation', options.simulation, '场景提供 · 游戏时间')
  return result
}

export function recommendHandoff(facts: readonly PredictionFact[], input: {
  growth?: number; next?: number; decision?: boolean; canPause: boolean; covered: boolean
}) {
  if (!input.canPause || input.covered) return
  const trigger = facts.find(f => f.kind === 'trigger')?.value
  const capacity = facts.find(f => f.kind === 'input')?.value
  const remaining = typeof trigger === 'number' ? trigger : capacity
  if (typeof remaining !== 'number') return
  const planned = Math.max(input.growth ?? 0, input.next ?? 0)
  if (remaining > planned && !(input.decision && remaining <= planned * 2)) return
  const basis = typeof trigger === 'number' ? '自动压缩' : '输入上限'
  return '距' + basis + '约 ' + remaining.toLocaleString('en-US') + ' Token' +
    (planned ? '，' + (input.next === planned ? '下一步预计新增 ' : '最近一轮约增加 ') + planned.toLocaleString('en-US') : '')
}

export const ENVIRONMENT_CHANNEL = 'prediction:environment'
export interface PredictionEnvironment {
  target?: string
  binding?: string
  mediaUnavailable?: string
  media?: ReviewAttachment[]
  facts: PredictionFact[]
  reason?: string
  key?: string
  unavailable?: string
}

export type ReviewAttachment = { id: string; name: string; version: string; kind: 'image' | 'audio' | 'video' }
export interface ReviewMedia {
  binding?: string
  id: string
  version: string
  /** Explicitly permit the model to receive the entire image or original AV file. */
  whole: boolean
  start?: number
  end?: number
}
export function decodeReviewMedia(value: unknown): ReviewMedia {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !value.id ||
    !('version' in value) || typeof value.version !== 'string' || !value.version ||
    !('whole' in value) || typeof value.whole !== 'boolean') throw new TypeError('prediction_media_invalid')
  const { id, version, whole } = value
  const binding = 'binding' in value && typeof value.binding === 'string' ? value.binding : undefined
  if (!('start' in value) && !('end' in value) && whole) return { id, version, whole, binding }
  if ('start' in value && 'end' in value && typeof value.start === 'number' && Number.isFinite(value.start)
    && value.start >= 0 && typeof value.end === 'number' && Number.isFinite(value.end) && value.end > value.start)
    return { id, version, whole, binding, start: value.start, end: value.end }
  throw new TypeError('prediction_media_range_invalid')
}
