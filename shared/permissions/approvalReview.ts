// SPDX-License-Identifier: MPL-2.0
import { normalizeProviderToolCallReference } from '../providers/providerToolCallReference'
import type { ProviderToolCallReference } from '../providers/providerToolCallReferenceContract'

import { projectApprovalModelUsage, type ApprovalModelUsage } from './approvalReviewUsage'
import { describeHbsApprovalReviewerLocalLimit, projectHbsCommandApprovalReviewerFailure, type HbsCommandApprovalReviewerFailure } from '../commands/commandApprovalFailure'

export const APPROVAL_REVIEW_CHANGED_CHANNEL = 'permissions:review:changed'
export const APPROVAL_REVIEW_READ_CHANNEL = 'permissions:review:read'

export type HbsApprovalReviewStage = 'preparing' | 'sampling' | 'investigating' | 'finalizing'
export type HbsApprovalReviewEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'provider_default'

/** Host-measured metadata only; prompt text, reasoning and credentials never belong here. */
export interface HbsApprovalReviewDiagnostics {
  readonly provider: string
  readonly model?: string
  readonly reasoningEffort: HbsApprovalReviewEffort
  readonly attempt: number
  readonly stage: HbsApprovalReviewStage
  /** Time until decision/failure/cancellation; private environment cleanup is excluded. */
  readonly elapsedMs: number
  readonly stageMs: Readonly<Record<HbsApprovalReviewStage, number>>
  /** First observable model output/activity, not the HTTP first-byte time. */
  readonly firstResponseMs?: number
  readonly modelSteps: number
  readonly toolCalls: number
  readonly retryReason?: 'provider_failure' | 'decision_format'
  readonly sessionMode?: 'cold' | 'warm' | 'fork' | 'isolated'
  readonly preparationMs?: number
  readonly reusedTurns?: number
  /** Only this approval's requests, including failed attempts; never parent chat usage. */
  readonly modelUsage?: readonly ApprovalModelUsage[]
}

/** UI-only assessment. It neither authorizes execution nor contains the reviewer transport. */
export interface HbsApprovalReviewDisplay {
  readonly requestId: string
  readonly state: 'judging' | 'allowed' | 'denied' | 'incomplete'
  readonly rationale: string
  readonly incomplete?: 'timed_out' | 'failed_closed' | 'aborted'
  readonly circuit?: 'consecutive_denials' | 'repeated_denials'
  readonly diagnostics?: HbsApprovalReviewDiagnostics
  readonly reviewerFailure?: HbsCommandApprovalReviewerFailure
}

export interface HbsApprovalReviewEvent {
  readonly sessionId: string
  /** Exact canonical Core assistant message, resolved by Main before terminal persistence. */
  readonly assistantMessageId?: string
  readonly revision: number
  readonly providerToolCallRef: ProviderToolCallReference
  readonly review: HbsApprovalReviewDisplay
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_.:-]+$/.test(value)
const duration = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const stages = ['preparing', 'sampling', 'investigating', 'finalizing'] as const
const efforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'provider_default'] as const

export function projectHbsApprovalReviewDiagnostics(value: unknown): HbsApprovalReviewDiagnostics | undefined {
  if (!isRecord(value) || typeof value.provider !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(value.provider)
    || (value.model !== undefined && (typeof value.model !== 'string' || !/^[a-zA-Z0-9_./:+-]{1,256}$/.test(value.model)))
    || !efforts.includes(value.reasoningEffort as HbsApprovalReviewEffort)
    || !stages.includes(value.stage as HbsApprovalReviewStage)
    || !duration(value.attempt) || !duration(value.elapsedMs) || !duration(value.modelSteps) || !duration(value.toolCalls)
    || !isRecord(value.stageMs) || stages.some(stage => !duration((value.stageMs as Record<string, unknown>)[stage]))
    || (value.firstResponseMs !== undefined && !duration(value.firstResponseMs))) return undefined
  const { sessionMode, preparationMs, reusedTurns } = value
  const modelUsage = projectApprovalModelUsage(value.modelUsage)
  return {
    provider: value.provider,
    ...(value.model === undefined ? {} : { model: value.model as string }),
    reasoningEffort: value.reasoningEffort as HbsApprovalReviewEffort,
    attempt: value.attempt,
    stage: value.stage as HbsApprovalReviewStage,
    elapsedMs: value.elapsedMs,
    stageMs: Object.fromEntries(stages.map(stage => [stage, (value.stageMs as Record<string, number>)[stage]])) as Record<HbsApprovalReviewStage, number>,
    ...(value.firstResponseMs === undefined ? {} : { firstResponseMs: value.firstResponseMs as number }),
    modelSteps: value.modelSteps,
    toolCalls: value.toolCalls,
    ...(value.retryReason === 'provider_failure' || value.retryReason === 'decision_format' ? { retryReason: value.retryReason } : {}),
    ...(['cold', 'warm', 'fork', 'isolated'].includes(sessionMode as string) ? { sessionMode: sessionMode as HbsApprovalReviewDiagnostics['sessionMode'] } : {}),
    ...(duration(preparationMs) ? { preparationMs } : {}),
    ...(duration(reusedTurns) ? { reusedTurns } : {}),
    ...(modelUsage === undefined ? {} : { modelUsage }),
  }
}

/** Enumerate fields at both live and history boundaries; never spread Provider objects. */
export function projectHbsApprovalReview(value: unknown): HbsApprovalReviewDisplay | undefined {
  if (!isRecord(value) || !identifier(value.requestId)
    || !['judging', 'allowed', 'denied', 'incomplete'].includes(String(value.state))
    || typeof value.rationale !== 'string') return undefined
  const incomplete = value.incomplete === 'timed_out' || value.incomplete === 'failed_closed' || value.incomplete === 'aborted' ? value.incomplete : undefined
  if (value.state === 'incomplete' && !incomplete) return undefined
  const completed = value.state === 'allowed' || value.state === 'denied'
  const diagnostics = projectHbsApprovalReviewDiagnostics(value.diagnostics)
  const reviewerFailure = value.state === 'incomplete' ? projectHbsCommandApprovalReviewerFailure(value.reviewerFailure) : undefined
  const localLimitReason = describeHbsApprovalReviewerLocalLimit(reviewerFailure?.code)
  return {
    requestId: value.requestId, state: value.state as HbsApprovalReviewDisplay['state'],
    rationale: completed ? value.rationale : localLimitReason ?? '',
    ...(reviewerFailure && localLimitReason ? { reviewerFailure } : {}),
    ...(incomplete && value.state === 'incomplete' ? { incomplete } : {}),
    ...(value.circuit === 'consecutive_denials' || value.circuit === 'repeated_denials' ? { circuit: value.circuit } : {}),
    ...(diagnostics ? { diagnostics } : {}),
  }
}

export function projectHbsApprovalReviewEvent(value: unknown): HbsApprovalReviewEvent | undefined {
  if (!isRecord(value) || typeof value.sessionId !== 'string' || !value.sessionId || !Number.isSafeInteger(value.revision) || Number(value.revision) < 0) return undefined
  const providerToolCallRef = normalizeProviderToolCallReference(value.providerToolCallRef)
  const review = projectHbsApprovalReview(value.review)
  const assistantMessageId = typeof value.assistantMessageId === 'string' && value.assistantMessageId.trim() && !/[\0\r\n]/u.test(value.assistantMessageId) ? value.assistantMessageId : undefined
  return providerToolCallRef && review ? { sessionId: value.sessionId, ...(assistantMessageId ? { assistantMessageId } : {}), revision: Number(value.revision), providerToolCallRef, review } : undefined
}
