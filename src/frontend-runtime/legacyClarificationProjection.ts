// SPDX-License-Identifier: MPL-2.0
import type {
  HbsClarificationView,
} from '@hongbaoshu/frontend-api/experimental'
import type { ClarificationRecord } from '@shared/tools/clarification'
import {
  pendingClarificationKey,
  type PendingClarificationQueue,
} from '@/features/chat/turn-control/pendingClarificationQueue'

export function projectPendingLegacyClarifications(input: Readonly<{
  activeSessionId: string | null
  queue: PendingClarificationQueue
  results: Readonly<Record<string, ClarificationRecord>>
}>): readonly HbsClarificationView[] {
  if (!input.activeSessionId) return []
  const pending: HbsClarificationView[] = []

  for (const key of input.queue.order) {
    const entry = input.queue.entries[key]
    if (!entry || entry.sessionId !== input.activeSessionId) continue
    if (input.results[pendingClarificationKey(entry.sessionId, entry.request.id)]) continue

    pending.push(Object.freeze({
      id: entry.key,
      sessionId: entry.sessionId,
      ...(entry.request.async === undefined ? {} : { async: entry.request.async }),
      questions: Object.freeze(entry.request.questions.map((question) => Object.freeze({
        id: question.key,
        title: question.title,
        prompt: question.prompt,
        selection: question.multiSelect ? 'multiple' as const : 'single' as const,
        options: Object.freeze(question.options.map((option) => Object.freeze({
          id: option.id,
          label: option.label,
          ...(option.description ? { description: option.description } : {}),
        }))),
        ...(question.allowOther
          ? { customAnswer: true as const }
          : {}),
      }))),
    }))
  }

  return pending
}

export function projectCurrentLegacyClarification(input: Parameters<typeof projectPendingLegacyClarifications>[0]): HbsClarificationView | null {
  return projectPendingLegacyClarifications(input)[0] ?? null
}
