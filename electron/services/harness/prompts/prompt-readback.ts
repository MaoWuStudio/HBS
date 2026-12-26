// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isSystemPromptPlacement } from '@shared/prompts/prompt-envelope/compiler'
import { readEffectivePromptSegments } from '@shared/runtime/runtimeContextLedgerCodec'
import type { DraftPromptContextPreview, EffectivePromptSegment } from '@shared/runtime/runtimeContextLedgerContract'
import { getDb, getSessionMetadata, patchMainSessionMetadataFields } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_STATE_TABLE, HBS_HARNESS_CORE_TURNS_TABLE } from '../../persistence/database/hbs-harness-storage-schema'

export type PromptReadback = Pick<DraftPromptContextPreview, 'route' | 'effectivePromptSegments'>
const key = 'effectivePromptReadbackV1'
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Core retains the system text. Keep its segment layout and the actual injected turn-tail texts. */
export function retainPromptReadback(sessionId: string, turnId: string, systemPrompt: string, readback: PromptReadback) {
  const previous = getSessionMetadata(sessionId)?.[key]
  if (previous !== undefined && (!record(previous) || previous.version !== 1)) return
  let offset = 0
  const segments = readback.effectivePromptSegments.map(({ content, excerpt: _excerpt, ...item }) => {
    if (item.category === 'plugin-context' || item.placement === 'model-step' || !isSystemPromptPlacement(item.placement)) return { ...item, content }
    if (offset > 0) offset += 2
    if (!systemPrompt.startsWith(content, offset)) throw new Error('prompt_readback_layout_changed')
    const begin = offset
    offset += content.length
    return { ...item, offset: begin, length: content.length }
  })
  if (offset !== systemPrompt.length) return
  const receipt = { version: 1, sessionId, turnId, systemHash: digest(systemPrompt), route: readback.route, segments }
  if (!isDeepStrictEqual(previous, receipt)) patchMainSessionMetadataFields(sessionId, { set: { [key]: receipt } })
}

export function readRetainedPromptReadback(sessionId: string, metadata: Record<string, unknown>): PromptReadback | undefined {
  const receipt = metadata[key]
  if (!record(receipt) || receipt.version !== 1 || receipt.sessionId !== sessionId || typeof receipt.turnId !== 'string'
      || !Array.isArray(receipt.segments) || !record(receipt.route)) return
  const { backendType, apiProvider, model } = receipt.route
  if ((backendType !== null && typeof backendType !== 'string') || (apiProvider !== null && typeof apiProvider !== 'string')
      || (model !== null && typeof model !== 'string')) return
  const prompt = getDb().prepare(`SELECT system_prompt FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
    WHERE session_id = ? AND EXISTS (SELECT 1 FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id = ? AND turn_id = ?)`)
    .pluck().get(sessionId, sessionId, receipt.turnId)
  if (typeof prompt !== 'string' || digest(prompt) !== receipt.systemHash) return
  const parts: unknown[] = []
  for (const item of receipt.segments) {
    if (!record(item)) return
    const { content, length, offset } = item
    let body: string
    if (typeof content === 'string') body = content
    else if (typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0
        && typeof length === 'number' && Number.isSafeInteger(length) && length >= 0 && offset + length <= prompt.length) {
      body = prompt.slice(offset, offset + length)
    } else return
    parts.push({ ...item, content: body, excerpt: body.split('\n', 1)[0] ?? '' })
  }
  const effectivePromptSegments = readEffectivePromptSegments(parts)
  return effectivePromptSegments ? { route: { backendType, apiProvider, model }, effectivePromptSegments } : undefined
}

export const systemPromptTokenTotal = (segments: readonly EffectivePromptSegment[]) =>
  segments.reduce((total, segment) => total + segment.estimatedTokens, 0)
