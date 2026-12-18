// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import {
  createDocumentEditPlanForAction,
  parseDocumentEditPlanOutput,
} from '@shared/documents/documentEditOperations'
import {
  isSelectionAiInternalRuntimeOutput,
  sanitizeSelectionAiAssistantOutput,
} from '@shared/selection-ai/selectionAiAssistantOutput'
import type {
  SelectionAiPersistedRunOutputMode,
  SelectionAiPersistedRunSelectionEditPlan,
} from '@shared/selection-ai/selectionAiPersistedRun'

type SelectionAiPersistedOutputEvidence = Readonly<{
  rawOutputSha256: string
  rawOutputBytes: number
}>

export type SelectionAiPersistedOutputProjection =
  | Readonly<SelectionAiPersistedOutputEvidence & {
      status: 'accepted'
      normalizedResultText: string
      documentEditPlan?: Readonly<SelectionAiPersistedRunSelectionEditPlan>
    }>
  | Readonly<SelectionAiPersistedOutputEvidence & {
      status: 'rejected'
      errorCode:
        | 'selection_ai_empty_output'
        | 'selection_ai_invalid_answer_output'
      errorMessage: string
    }>

export function createSelectionAiPersistedOutputEvidence(
  rawOutput: string,
): SelectionAiPersistedOutputEvidence {
  return {
    rawOutputSha256: createHash('sha256').update(rawOutput, 'utf8').digest('hex'),
    rawOutputBytes: Buffer.byteLength(rawOutput, 'utf8'),
  }
}

function normalizeAnswerOutput(rawOutput: string): string {
  const normalized = rawOutput.replace(/\r\n?/g, '\n').trim()
  if (
    !normalized
    || isSelectionAiInternalRuntimeOutput(normalized)
    || parseDocumentEditPlanOutput(normalized)
  ) {
    return ''
  }
  return normalized
}

export function createSelectionAiSelectionBoundEditPlan(input: Readonly<{
  markdown: string
  selectionText: string
}>): SelectionAiPersistedRunSelectionEditPlan {
  const plan = createDocumentEditPlanForAction({
    action: 'replace-selection',
    markdown: input.markdown,
    quote: input.selectionText,
  })
  const operation = plan.operations[0]
  return {
    version: 'hongbaoshu.document-edit-plan.v1',
    operations: [{
      id: 'replaceSelection-1',
      type: 'replaceSelection',
      target: {
        kind: 'selection',
        quote: input.selectionText,
      },
      markdown: operation.markdown,
    }],
  }
}

/**
 * Converts untrusted Provider text into the only result shape that Main may
 * persist or return to a persisted Selection AI caller. Raw text is represented
 * only by bounded evidence and never leaves this boundary.
 */
export function projectSelectionAiPersistedProviderOutput(input: Readonly<{
  rawOutput: string
  outputMode: SelectionAiPersistedRunOutputMode
  selectionText: string
  includeDocumentEditPlan?: boolean
}>): SelectionAiPersistedOutputProjection {
  const evidence = createSelectionAiPersistedOutputEvidence(input.rawOutput)
  const normalizedResultText = input.outputMode === 'answer'
    ? normalizeAnswerOutput(input.rawOutput)
    : sanitizeSelectionAiAssistantOutput(input.rawOutput).trim()
  if (!normalizedResultText) {
    return {
      status: 'rejected',
      errorCode: input.outputMode === 'answer'
        ? 'selection_ai_invalid_answer_output'
        : 'selection_ai_empty_output',
      errorMessage: input.outputMode === 'answer'
        ? 'Selection AI did not return a safe user-facing answer.'
        : 'Selection AI did not return usable replacement text.',
      ...evidence,
    }
  }

  return {
    status: 'accepted',
    normalizedResultText,
    ...(input.includeDocumentEditPlan && input.outputMode === 'replacement'
      ? {
          documentEditPlan: createSelectionAiSelectionBoundEditPlan({
            markdown: normalizedResultText,
            selectionText: input.selectionText,
          }),
        }
      : {}),
    ...evidence,
  }
}
