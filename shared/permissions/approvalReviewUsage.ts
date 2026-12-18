// SPDX-License-Identifier: MPL-2.0
/** Provider-reported counts only. Details are already included in input/output. */
export const APPROVAL_TOKEN_FIELDS = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens'] as const
export type ApprovalTokenField = typeof APPROVAL_TOKEN_FIELDS[number]
export type ApprovalTokenUsage = Readonly<Partial<Record<ApprovalTokenField, number>>>

export interface ApprovalModelUsage {
  readonly modelRequestId: string
  readonly attempt: number
  readonly phase: 'sampling' | 'finalizing'
  readonly provider: string
  readonly model?: string
  /** Latest cumulative report for this request, not a delta or session total. */
  readonly tokens: ApprovalTokenUsage
  readonly final: boolean
}

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !/[\0\r\n]/u.test(value)

export function projectApprovalTokenUsage(value: unknown): ApprovalTokenUsage {
  if (!record(value)) return {}
  return Object.fromEntries(APPROVAL_TOKEN_FIELDS.flatMap(field => {
    const count = value[field]
    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? [[field, count]] : []
  }))
}

export function projectApprovalModelUsage(value: unknown): readonly ApprovalModelUsage[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: ApprovalModelUsage[] = []
  for (const item of value) {
    if (!record(item) || !id(item.modelRequestId) || !id(item.provider)
      || (item.model !== undefined && !id(item.model)) || !Number.isSafeInteger(item.attempt) || Number(item.attempt) < 1
      || (item.phase !== 'sampling' && item.phase !== 'finalizing') || typeof item.final !== 'boolean' || !record(item.tokens)) return undefined
    result.push({ modelRequestId: item.modelRequestId, provider: item.provider,
      ...(item.model === undefined ? {} : { model: item.model as string }), attempt: Number(item.attempt), phase: item.phase,
      tokens: projectApprovalTokenUsage(item.tokens), final: item.final })
  }
  return result
}

/** Missing reports stay missing; a partial sum is never presented as a complete bill. */
export function summarizeApprovalUsage(requests: readonly ApprovalModelUsage[]) {
  const unique = new Map<string, ApprovalModelUsage>()
  for (const request of requests) {
    const prior = unique.get(request.modelRequestId)
    unique.set(request.modelRequestId, { ...request, final: request.final || prior?.final === true,
      tokens: { ...prior?.tokens, ...request.tokens } })
  }
  const samples = [...unique.values()]
  const tokens: Partial<Record<ApprovalTokenField, number>> = {}
  const complete: Partial<Record<ApprovalTokenField, boolean>> = {}
  for (const field of APPROVAL_TOKEN_FIELDS) {
    const known = samples.filter(request => request.tokens[field] !== undefined)
    const sum = known.reduce((total, request) => total + request.tokens[field]!, 0)
    if (known.length > 0 && Number.isSafeInteger(sum)) tokens[field] = sum
    complete[field] = known.length > 0 && known.length === samples.length && samples.every(request => request.final) && Number.isSafeInteger(sum)
  }
  return { samples, tokens, complete, requestCount: samples.length,
    incompleteRequests: samples.filter(request => !request.final || request.tokens.inputTokens === undefined || request.tokens.outputTokens === undefined || request.tokens.totalTokens === undefined).length }
}
