// SPDX-License-Identifier: MPL-2.0
/** Canonical runtime hydration and environment prompt projection for one chat turn. */

import {
  isRuntimeTurnCheckpointRecoverable,
  type RuntimeTurnCheckpointSnapshot,
} from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import {
  buildChatDispatchProviderMessageOverlayUserModelContent,
  type ChatDispatchProviderMessageOverlayParts,
} from '../../harness/prompts/chat-dispatch-system-prompt-inventory'
import {
  buildRuntimeContextHydrationSnapshot,
  formatRuntimeContextHydrationBlock,
  type RuntimeContextHydrationInput,
} from '../../harness/context/runtime-context-hydration'
import { buildRuntimeLongTaskHarnessRuntimeContext } from '../../harness/long-tasks/runtime-long-task-harness-runtime-context'
import { readRuntimeVerificationPolicy } from '../../harness/long-tasks/runtime-quality-gate-store'
import { readRuntimeTodoList } from '../../harness/long-tasks/runtime-todo-store'
import { readRuntimeWorkflowRunLedgerRaw } from '../../harness/long-tasks/runtime-workflow-run-ledger-store'
import { getSessionMetadata } from '../../persistence/database/app-database'

type MutableContentMessage = {
  role: 'user' | 'assistant' | 'system'
  content: string
}

export { projectChatDispatchPermissionPrompt } from '../../harness/prompts/runtime-permission-prompt'

export function replaceCurrentUserContentInWorkingHistory(
  messages: MutableContentMessage[],
  accountingMessages: MutableContentMessage[],
  content: string,
): void {
  const currentUserMessage = messages[messages.length - 1]
  if (currentUserMessage?.role === 'user') {
    messages[messages.length - 1] = { ...currentUserMessage, content }
  }
  const currentAccountingMessage = accountingMessages[accountingMessages.length - 1]
  if (currentAccountingMessage?.role === 'user') {
    accountingMessages[accountingMessages.length - 1] = {
      ...currentAccountingMessage,
      content,
    }
  }
}

const RUNTIME_CONTEXT_HYDRATION_OPEN_TAG = '<runtime_context_hydration authority="host" version="2">'
const RUNTIME_CONTEXT_HYDRATION_CLOSE_TAG = '</runtime_context_hydration>'
const RUNTIME_CONTEXT_HYDRATION_HEADER = 'This block applies to the user turn that carries it; a newer Host block supersedes it.'
export const RUNTIME_CONTEXT_HYDRATION_CLEARED_BODY = 'No active runtime todos, quality gates, or workflow runs remain.'

export function readLatestRetainedRuntimeContextHydrationBody(
  texts: Iterable<string>,
): string | undefined {
  let latest: string | undefined
  for (const text of texts) {
    if (!text.includes(RUNTIME_CONTEXT_HYDRATION_OPEN_TAG)) continue
    let cursor = 0
    while (cursor < text.length) {
      const start = text.indexOf(RUNTIME_CONTEXT_HYDRATION_OPEN_TAG, cursor)
      if (start === -1) break
      const bodyStart = start + RUNTIME_CONTEXT_HYDRATION_OPEN_TAG.length
      const end = text.indexOf(RUNTIME_CONTEXT_HYDRATION_CLOSE_TAG, bodyStart)
      if (end === -1) break
      let inner = text.slice(bodyStart, end).trim()
      if (inner.startsWith(RUNTIME_CONTEXT_HYDRATION_HEADER)) {
        inner = inner.slice(RUNTIME_CONTEXT_HYDRATION_HEADER.length).trim()
      }
      latest = inner
      cursor = end + RUNTIME_CONTEXT_HYDRATION_CLOSE_TAG.length
    }
  }
  return latest
}

export function hydrateChatDispatchRuntimeContext(input: Readonly<{
  sessionId: string
  sessionMetadata?: unknown
  previousCheckpoint?: RuntimeTurnCheckpointSnapshot | null
  providerMessageOverlayParts: ChatDispatchProviderMessageOverlayParts
  currentUserProviderContent: string
  messages: MutableContentMessage[]
  accountingMessages: MutableContentMessage[]
  priorRetainedHydrationTexts?: Iterable<string>
  hydration: Pick<
    RuntimeContextHydrationInput,
    'allowedTools' | 'capabilityEntries' | 'compiledToolSurface' | 'mcpServerAssets'
  >
}>) {
  const runtimeHydrationMetadata = getSessionMetadata(input.sessionId) ?? input.sessionMetadata
  const rawRuntimeTodoList = readRuntimeTodoList(input.sessionId)
  const runtimeVerificationPolicy = readRuntimeVerificationPolicy(input.sessionId)
  const runtimeWorkflowRunLedger = readRuntimeWorkflowRunLedgerRaw(input.sessionId)
  const hasActiveTodoItems = Boolean(
    rawRuntimeTodoList?.items.some((item) => item.status !== 'completed' && item.status !== 'skipped'),
  )
  const hasRecoverableCheckpoint = isRuntimeTurnCheckpointRecoverable(input.previousCheckpoint)
  const hasActiveVerificationPolicy = Boolean(
    runtimeVerificationPolicy && (
      runtimeVerificationPolicy.checks.length > 0
      || runtimeVerificationPolicy.status === 'pending'
      || runtimeVerificationPolicy.status === 'running'
      || runtimeVerificationPolicy.status === 'failed'
      || runtimeVerificationPolicy.status === 'blocked'
    ),
  )
  const runtimeTodoList = (hasActiveTodoItems || hasRecoverableCheckpoint || hasActiveVerificationPolicy)
    ? rawRuntimeTodoList
    : null
  const longTaskRuntimeContext = buildRuntimeLongTaskHarnessRuntimeContext({
    metadata: runtimeHydrationMetadata,
    runtimeTodoList,
    runtimeVerificationPolicy,
    previousCheckpoint: input.previousCheckpoint,
    staleChecked: false,
  })
  const previousLongTaskDecisionSnapshot = isRuntimeTurnCheckpointRecoverable(input.previousCheckpoint)
    ? input.previousCheckpoint.longTaskDecisionSnapshot
    : undefined
  const previousLongTaskToolReconciliation = isRuntimeTurnCheckpointRecoverable(input.previousCheckpoint)
    ? input.previousCheckpoint.longTaskToolReconciliation
    : undefined
  const runtimeContextHydration = buildRuntimeContextHydrationSnapshot({
    metadata: runtimeHydrationMetadata,
    runtimeTodoList,
    runtimeVerificationPolicy,
    workflowRunLedger: runtimeWorkflowRunLedger,
    recoveryPolicies: [input.previousCheckpoint?.recoveryPolicy],
    ...input.hydration,
    safeResumeContext: longTaskRuntimeContext.safeResumeContext,
    finalAnswerContract: longTaskRuntimeContext.finalAnswerContract,
    longTaskReadback: longTaskRuntimeContext.longTaskReadback,
    toolReconciliation: previousLongTaskToolReconciliation,
    decisionSnapshot: previousLongTaskDecisionSnapshot,
  })
  const runtimeContextHydrationBlock = formatRuntimeContextHydrationBlock(runtimeContextHydration)
  const priorHydrationBody = readLatestRetainedRuntimeContextHydrationBody(
    input.priorRetainedHydrationTexts
      ?? input.messages.slice(0, -1).filter((m) => m.role === 'user').map((m) => m.content),
  )
  const effectiveHydrationBody = runtimeContextHydrationBlock
    ? (priorHydrationBody === runtimeContextHydrationBlock ? '' : runtimeContextHydrationBlock)
    : (priorHydrationBody !== undefined && priorHydrationBody !== RUNTIME_CONTEXT_HYDRATION_CLEARED_BODY
        ? RUNTIME_CONTEXT_HYDRATION_CLEARED_BODY
        : '')
  const hydrationBlock = (body: string) => [
    RUNTIME_CONTEXT_HYDRATION_OPEN_TAG, RUNTIME_CONTEXT_HYDRATION_HEADER, body, RUNTIME_CONTEXT_HYDRATION_CLOSE_TAG,
  ].join('\n')
  let currentUserModelContent = input.currentUserProviderContent
  if (effectiveHydrationBody) {
    input.providerMessageOverlayParts['runtime-context-hydration'] = hydrationBlock(effectiveHydrationBody)
    currentUserModelContent = buildChatDispatchProviderMessageOverlayUserModelContent(
      input.providerMessageOverlayParts,
      input.currentUserProviderContent,
    )
    replaceCurrentUserContentInWorkingHistory(
      input.messages,
      input.accountingMessages,
      currentUserModelContent,
    )
  }

  return {
    currentUserModelContent,
    // A later activity boundary can remove the only retained copy.
    retainedHydration: !effectiveHydrationBody && runtimeContextHydrationBlock ? hydrationBlock(runtimeContextHydrationBlock) : undefined,
    longTaskRuntimeContext,
    runtimeHydrationMetadata,
    runtimeTodoList,
    runtimeVerificationPolicy,
  }
}
