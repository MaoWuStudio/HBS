// SPDX-License-Identifier: MPL-2.0
import { estimateUtf8Tokens } from '@shared/runtime/tokenEstimate'
import { sliceUtf8Prefix, sliceUtf8Suffix } from '@shared/runtime/utf8'
import type { HbsApprovalReviewContextMessage } from './approval-review-turn-binding'

// Codex 092d3acd guardian-context/profile.rs synchronous profile. These are
// selection estimates, not Provider token counts or validity constraints.
const SYNC_PROFILE = { message: 5_000, tool: 1_000, messages: 20_000, tools: 10_000, recent: 40 }
export const APPROVAL_REVIEW_RECENT_ENTRIES = SYNC_PROFILE.recent

function preview(content: string, tokens: number, index: number): string {
  if (estimateUtf8Tokens(content) <= tokens) return content
  const marker = `\n[Evidence ${index} shortened for context; read_review_evidence retrieves the original.]\n`
  const bytes = Math.max(0, (tokens - estimateUtf8Tokens(marker)) * 4)
  return `${sliceUtf8Prefix(content, Math.floor(bytes / 2))}${marker}${sliceUtf8Suffix(content, Math.ceil(bytes / 2))}`
}

/** Project once; authorization stays complete and every original remains readable. */
export function projectApprovalReviewEvidence(entries: readonly Readonly<HbsApprovalReviewContextMessage>[]) {
  const selected = new Map<number, Readonly<HbsApprovalReviewContextMessage>>()
  let messageTokens = 0
  let toolTokens = 0
  let recent = 0
  let omitted = false
  for (const [index, entry] of entries.entries()) {
    if (entry.role !== 'context_user') continue
    selected.set(index, entry)
    messageTokens += estimateUtf8Tokens(JSON.stringify(entry))
  }
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]
    if (entry.role === 'context_user') continue
    if (recent >= SYNC_PROFILE.recent || entry.kind === 'reasoning') { omitted = true; continue }
    const tool = entry.role === 'context_tool'
    const content = preview(entry.content, tool ? SYNC_PROFILE.tool : SYNC_PROFILE.message, index)
    const projection = Object.freeze({ ...entry, content: `[Evidence ${index}]\n${content}` })
    const tokens = estimateUtf8Tokens(JSON.stringify(projection))
    // Preserve the newest five tool entries even when the aggregate is tight,
    // matching Codex's required recent-tool evidence before whole input admission.
    const recentTools = [...selected.values()].filter(candidate => candidate.role === 'context_tool').length
    if (!(tool && recentTools < 5) && tokens + (tool ? toolTokens : messageTokens) > (tool ? SYNC_PROFILE.tools : SYNC_PROFILE.messages)) {
      omitted = true
      continue
    }
    selected.set(index, projection)
    recent++
    if (tool) toolTokens += tokens
    else messageTokens += tokens
    omitted ||= content !== entry.content
  }
  return { entries: [...selected].sort(([a], [b]) => a - b).map(([, entry]) => entry), omitted }
}
