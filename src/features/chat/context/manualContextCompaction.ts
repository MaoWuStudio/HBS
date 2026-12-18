// SPDX-License-Identifier: MPL-2.0
import type {
  ContextCompactionSubmissionInput,
  ContextCompactionSubmissionResult,
} from '@shared/chat/contextCompactionCommand'
import { compactContext } from '@/app/workbenchBridge'
import {
  beginManualContextCompactionActivity,
  finishManualContextCompactionActivity,
} from './manualContextCompactionActivity'

export interface ManualContextCompactionNotice {
  type: 'success' | 'warning' | 'error'
  messageKey:
    | 'chatSlash.compactDone'
    | 'chatSlash.compactNotViable'
    | 'chatSlash.compactFailed'
    | 'prototype.chat.compactQueued'
  values?: Record<string, string | number>
  detail?: string
}

export async function runManualContextCompaction(
  sessionId: string,
  options: Pick<ContextCompactionSubmissionInput, 'focusInstruction' | 'queueIfBusy'> | ((
    input: ContextCompactionSubmissionInput,
  ) => Promise<ContextCompactionSubmissionResult>) = {},
): Promise<ContextCompactionSubmissionResult> {
  const queueIfBusy = typeof options === 'object' ? options.queueIfBusy : undefined
  // Main publishes the actual start when this submission may have to wait in the queue.
  const activity = queueIfBusy ? undefined : beginManualContextCompactionActivity(sessionId)
  try {
    const request = typeof options === 'function' ? options : compactContext
    const focusInstruction = typeof options === 'object' ? options.focusInstruction?.trim() : undefined
    return await request({
      ...(focusInstruction ? { focusInstruction } : {}),
      ...(queueIfBusy ? { queueIfBusy } : {}),
      sessionId,
      mode: 'commit',
    })
  } finally {
    if (activity) finishManualContextCompactionActivity(activity)
  }
}

export function describeManualContextCompactionResult(
  result: ContextCompactionSubmissionResult,
): ManualContextCompactionNotice {
  switch (result.status) {
    case 'queued':
      return { type: 'success', messageKey: 'prototype.chat.compactQueued' }
    case 'compacted':
      return {
        type: 'success',
        messageKey: 'chatSlash.compactDone',
      }
    case 'not_viable':
      return {
        type: 'warning',
        messageKey: 'chatSlash.compactNotViable',
        ...(result.reason ? { detail: result.reason } : {}),
      }
    case 'failed':
      return {
        type: 'error',
        messageKey: 'chatSlash.compactFailed',
        ...(result.reason ? { detail: result.reason } : {}),
      }
  }
}
