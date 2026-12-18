// SPDX-License-Identifier: MPL-2.0
import { AsyncLocalStorage } from 'node:async_hooks'
import type { HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import { projectHbsApprovalReview, projectHbsApprovalReviewDiagnostics, type HbsApprovalReviewDisplay, type HbsApprovalReviewEvent } from '@shared/permissions/approvalReview'
import type { ProviderToolCallReference } from '@shared/providers/providerToolCallReferenceContract'
import { projectToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'

interface Capture {
  sessionId: string
  turnId: string
  invocationId: string
  callId: string
  parentCallId?: string
  modelTurn: number
  assistantMessageId?: string
  revision?: number
  review?: HbsApprovalReviewDisplay
  closed?: boolean
}
const storage = new AsyncLocalStorage<Capture>()
const active = new Set<Capture>()
const scopes = new Map<string, { scope: Pick<ProviderToolCallReference, 'protocol' | 'transcriptKey'>; events: Map<string, HbsApprovalReviewEvent> }>()
const scopeKey = (sessionId: string, turnId: string) => JSON.stringify([sessionId, turnId])
let sink: ((event: HbsApprovalReviewEvent) => void) | undefined
let revision = 0

export function installApprovalReviewDisplaySink(next: typeof sink): void { sink = next }

export function bindApprovalReviewDisplayScope(sessionId: string, turnId: string, scope: Pick<ProviderToolCallReference, 'protocol' | 'transcriptKey'>): () => void {
  const key = scopeKey(sessionId, turnId)
  const entry = { scope, events: new Map<string, HbsApprovalReviewEvent>() }
  scopes.set(key, entry)
  return () => { if (scopes.get(key) === entry) scopes.delete(key) }
}

/** Terminal Host metadata preserves review facts even if Core cancellation wins the tool-result race. */
export function readTurnApprovalReviews(sessionId: string, turnId: string, cancelled: boolean): readonly HbsApprovalReviewEvent[] {
  return [...scopes.get(scopeKey(sessionId, turnId))?.events.values() ?? []].map(event => event.review.state === 'judging'
    ? { ...event, review: { ...event.review, state: 'incomplete', incomplete: cancelled ? 'aborted' : 'failed_closed' } }
    : event)
}

function eventFor(capture: Capture): HbsApprovalReviewEvent | undefined {
  // Program children have Host identities. Their review snapshot stays on the
  // child result instead of minting a Provider transcript/replay reference.
  if (capture.parentCallId !== undefined) return undefined
  const scope = scopes.get(scopeKey(capture.sessionId, capture.turnId))?.scope
  return capture.review && scope ? {
    sessionId: capture.sessionId,
    ...(capture.assistantMessageId ? { assistantMessageId: capture.assistantMessageId } : {}),
    revision: capture.revision ?? 0,
    providerToolCallRef: { schemaVersion: 1, authority: 'host-provider-transcript', ...scope, turnSequence: capture.modelTurn, toolCallId: capture.callId },
    review: capture.review,
  } : undefined
}

function publish(capture: Capture) {
  capture.revision = ++revision
  const event = eventFor(capture)
  if (event) scopes.get(scopeKey(capture.sessionId, capture.turnId))?.events.set(JSON.stringify([capture.modelTurn, capture.callId]), event)
  try { if (event) sink?.(event) } catch { /* Display delivery never changes approval or execution. */ }
}

/** Core yields tool_result after persisting its assistant and tool rows, before terminal metadata. */
export async function bindApprovalReviewToolOwner(input: {
  sessionId: string; turnId: string; modelTurn: number; callId: string
  readSession: () => Promise<HarnessSessionSnapshot | null>
}): Promise<HbsApprovalReviewEvent | undefined> {
  const entry = scopes.get(scopeKey(input.sessionId, input.turnId))
  const callKey = JSON.stringify([input.modelTurn, input.callId])
  const current = entry?.events.get(callKey)
  if (!entry || !current || current.assistantMessageId) return current
  try {
    const session = await input.readSession()
    const turn = session?.turns.find(candidate => candidate.id === input.turnId)
    const checkpoint = turn?.samplingCheckpoint
    if (!session || session.id !== input.sessionId || !turn || checkpoint?.modelTurn !== input.modelTurn) return current
    const beforeSampling = new Set(checkpoint.messageIds)
    const ownedOutputs = new Set(turn.outputMessageIds)
    const owners = session.messages.filter(message => message.role === 'assistant'
      && ownedOutputs.has(message.id) && !beforeSampling.has(message.id)
      && message.toolCalls?.some(call => call.id === input.callId))
    if (owners.length !== 1 || scopes.get(scopeKey(input.sessionId, input.turnId)) !== entry) return current
    const latest = entry.events.get(callKey) ?? current
    const event = { ...latest, assistantMessageId: owners[0].id, revision: ++revision }
    entry.events.set(callKey, event)
    for (const capture of active) if (capture.sessionId === input.sessionId && capture.turnId === input.turnId && capture.modelTurn === input.modelTurn && capture.callId === input.callId) capture.assistantMessageId = event.assistantMessageId
    try { sink?.(event) } catch { /* Display delivery does not affect settlement. */ }
    return event
  } catch { return current }
}

export function readActiveApprovalReviews(sessionId: string): readonly HbsApprovalReviewEvent[] {
  return [...active].filter(capture => capture.sessionId === sessionId).flatMap(capture => { const event = eventFor(capture); return event ? [event] : [] })
}

export function reportApprovalReview(invocationId: string, value: unknown): void {
  const capture = storage.getStore(), review = projectHbsApprovalReview(value)
  if (!capture || capture.closed || capture.invocationId !== invocationId || !review) return
  capture.review = { ...review, ...(capture.review?.requestId === review.requestId && capture.review.diagnostics && !review.diagnostics
    ? { diagnostics: capture.review.diagnostics } : {}) }
  publish(capture)
}

/** Abort events may originate outside the invocation's async context. Pin its exact capture once. */
export function bindApprovalReviewDiagnostics(invocationId: string): (value: unknown) => void {
  const capture = storage.getStore()
  return value => {
    const diagnostics = projectHbsApprovalReviewDiagnostics(value)
    if (!capture?.review || capture.closed || capture.invocationId !== invocationId || !diagnostics) return
    capture.review = { ...capture.review, diagnostics }
    publish(capture)
  }
}

export function reportApprovalReviewCircuit(reason: HbsApprovalReviewDisplay['circuit']): void {
  const capture = storage.getStore()
  if (!capture?.review || capture.closed || !reason) return
  capture.review = { ...capture.review, circuit: reason }
  publish(capture)
}

/** Capture is scoped to one actual Host invocation, including concurrent calls and cancellation. */
export async function withApprovalReviewDisplay<T extends { readonly displayJson?: string }>(
  input: Omit<Capture, 'review' | 'closed' | 'revision'> & { signal: AbortSignal }, execute: () => T | Promise<T>,
): Promise<T> {
  const capture: Capture = { ...input }
  active.add(capture)
  try {
    return await storage.run(capture, async () => {
      const outcome = await execute()
      if (!capture.review) return outcome
      if (capture.review.state === 'judging') {
        capture.review = { ...capture.review, state: 'incomplete', incomplete: input.signal.aborted ? 'aborted' : 'failed_closed' }
        publish(capture)
      }
      const prior = projectToolCallDisplayJson(outcome.displayJson)
      return { ...outcome, displayJson: JSON.stringify({ ...(prior ? JSON.parse(prior) : {}), approvalReview: capture.review }) }
    })
  } finally {
    capture.closed = true
    active.delete(capture)
  }
}
