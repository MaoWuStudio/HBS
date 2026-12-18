// SPDX-License-Identifier: MPL-2.0
export const DOCUMENT_EDIT_PLAN_VERSION = 'hongbaoshu.document-edit-plan.v1'

export type DocumentEditOperationType =
  | 'replaceSelection'
  | 'insertBelow'
  | 'createAnnotation'
  | 'replaceAllMatches'
  | 'appendUnderHeading'
  | 'patchBlockText'

export type DocumentEditOperationAction =
  | 'replace-selection'
  | 'insert-below'
  | 'create-annotation'

export interface DocumentEditTarget {
  kind: 'selection' | 'cursor' | 'document' | 'heading' | 'block'
  quote?: string
  heading?: string
  blockId?: string
}

export interface DocumentEditOperation {
  id: string
  type: DocumentEditOperationType
  target: DocumentEditTarget
  markdown: string
  summary?: string
  explanation?: string
  matchText?: string
  replacementText?: string
}

export interface DocumentEditPlan {
  version: typeof DOCUMENT_EDIT_PLAN_VERSION
  summary?: string
  explanation?: string
  operations: DocumentEditOperation[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function readRecord(value: unknown) {
  return isRecord(value) ? value : null
}

function normalizeMarkdown(value: unknown) {
  return readString(value).replace(/\r\n?/g, '\n').trim()
}

function normalizeOperationType(value: unknown): DocumentEditOperationType | null {
  const normalized = readString(value).replace(/[-_\s]/g, '').toLowerCase()
  switch (normalized) {
    case 'replaceselection':
    case 'replace':
    case 'selectionreplace':
      return 'replaceSelection'
    case 'insertbelow':
    case 'appendbelow':
    case 'insert':
      return 'insertBelow'
    case 'createannotation':
    case 'annotation':
    case 'comment':
      return 'createAnnotation'
    case 'replaceallmatches':
    case 'replaceall':
    case 'batchreplace':
      return 'replaceAllMatches'
    case 'appendunderheading':
    case 'appendtoheading':
      return 'appendUnderHeading'
    case 'patchblocktext':
    case 'patchblock':
      return 'patchBlockText'
    default:
      return null
  }
}

function actionToOperationType(action: DocumentEditOperationAction): DocumentEditOperationType {
  switch (action) {
    case 'insert-below':
      return 'insertBelow'
    case 'create-annotation':
      return 'createAnnotation'
    case 'replace-selection':
    default:
      return 'replaceSelection'
  }
}

function readTarget(value: unknown, quote: string): DocumentEditTarget {
  const target = readRecord(value)
  const kindValue = readString(target?.kind).replace(/[-_\s]/g, '').toLowerCase()
  const kind: DocumentEditTarget['kind'] = kindValue === 'cursor'
    ? 'cursor'
    : kindValue === 'document'
      ? 'document'
      : kindValue === 'heading'
        ? 'heading'
        : kindValue === 'block'
          ? 'block'
          : 'selection'

  return {
    kind,
    ...(quote ? { quote } : {}),
    ...(readString(target?.quote) ? { quote: readString(target?.quote) } : {}),
    ...(readString(target?.heading) ? { heading: readString(target?.heading) } : {}),
    ...(readString(target?.blockId) ? { blockId: readString(target?.blockId) } : {}),
  }
}

function normalizeOperation(value: unknown, index: number, fallbackQuote = ''): DocumentEditOperation | null {
  const candidate = readRecord(value)
  if (!candidate) {
    return null
  }

  const type = normalizeOperationType(candidate.type ?? candidate.kind ?? candidate.action)
  if (!type) {
    return null
  }
  const rawMatchText = typeof candidate.matchText === 'string'
    ? candidate.matchText
    : typeof candidate.find === 'string'
      ? candidate.find
      : ''
  const matchText = rawMatchText.replace(/\r\n?/g, '\n')
  const hasMatchText = matchText.trim().length > 0
  const hasReplacementText = typeof candidate.replacementText === 'string' || typeof candidate.replaceWith === 'string'
  const replacementText = hasReplacementText
    ? String(candidate.replacementText ?? candidate.replaceWith ?? '').replace(/\r\n?/g, '\n').trim()
    : ''

  const markdown = normalizeMarkdown(
    candidate.markdown
      ?? candidate.text
      ?? candidate.content
      ?? candidate.replacement
      ?? (hasReplacementText ? replacementText : undefined)
      ?? candidate.note,
  )

  if (!markdown && !((type === 'patchBlockText' || type === 'replaceAllMatches') && hasMatchText && hasReplacementText)) {
    return null
  }

  const id = readString(candidate.id) || `op-${index + 1}`
  const target = readTarget(candidate.target, fallbackQuote)

  return {
    id,
    type,
    target,
    markdown,
    ...(readString(candidate.summary) ? { summary: readString(candidate.summary) } : {}),
    ...(readString(candidate.explanation) ? { explanation: readString(candidate.explanation) } : {}),
    ...(hasMatchText ? { matchText } : {}),
    ...(hasReplacementText ? { replacementText } : {}),
  }
}

function extractJsonCandidate(rawOutput: string) {
  const normalized = rawOutput.trim()
  if (!normalized) {
    return ''
  }

  if (normalized.startsWith('{') && normalized.endsWith('}')) {
    return normalized
  }

  const fencedMatch = normalized.match(/```(?:json|document-edit-plan)?\s*([\s\S]*?)```/i)
  if (fencedMatch?.[1]?.trim().startsWith('{')) {
    return fencedMatch[1].trim()
  }

  const start = normalized.indexOf('{')
  const end = normalized.lastIndexOf('}')
  if (start >= 0 && end > start) {
    return normalized.slice(start, end + 1)
  }

  return ''
}

export function parseDocumentEditPlanOutput(rawOutput: string, fallbackQuote = ''): DocumentEditPlan | null {
  const jsonCandidate = extractJsonCandidate(rawOutput)
  if (!jsonCandidate) {
    return null
  }

  try {
    const parsed = JSON.parse(jsonCandidate) as unknown
    const candidate = readRecord(parsed)
    if (!candidate) {
      return null
    }

    const version = readString(candidate.version ?? candidate.format)
    if (version && version !== DOCUMENT_EDIT_PLAN_VERSION) {
      return null
    }

    const operationsInput = Array.isArray(candidate.operations)
      ? candidate.operations
      : Array.isArray(candidate.ops)
        ? candidate.ops
        : candidate.operation
          ? [candidate.operation]
          : []
    const operations = operationsInput
      .map((operation, index) => normalizeOperation(operation, index, fallbackQuote))
      .filter((operation): operation is DocumentEditOperation => Boolean(operation))

    if (operations.length === 0) {
      return null
    }

    return {
      version: DOCUMENT_EDIT_PLAN_VERSION,
      ...(readString(candidate.summary) ? { summary: readString(candidate.summary) } : {}),
      ...(readString(candidate.explanation) ? { explanation: readString(candidate.explanation) } : {}),
      operations,
    }
  } catch {
    return null
  }
}

export function createDocumentEditOperation(input: {
  action: DocumentEditOperationAction
  markdown: string
  quote: string
  summary?: string
  explanation?: string
}): DocumentEditOperation {
  const type = actionToOperationType(input.action)
  return {
    id: `${type}-1`,
    type,
    target: {
      kind: input.action === 'insert-below' ? 'cursor' : 'selection',
      ...(input.quote.trim() ? { quote: input.quote.trim() } : {}),
    },
    markdown: normalizeMarkdown(input.markdown),
    ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
    ...(input.explanation?.trim() ? { explanation: input.explanation.trim() } : {}),
  }
}

export function createDocumentEditPlanForAction(input: {
  action: DocumentEditOperationAction
  markdown: string
  quote: string
  summary?: string
  explanation?: string
}): DocumentEditPlan {
  return {
    version: DOCUMENT_EDIT_PLAN_VERSION,
    ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
    ...(input.explanation?.trim() ? { explanation: input.explanation.trim() } : {}),
    operations: [createDocumentEditOperation(input)],
  }
}

export function getPrimaryDocumentEditOperation(plan: DocumentEditPlan, action?: DocumentEditOperationAction) {
  if (!action) {
    return plan.operations[0] ?? null
  }

  const expectedType = actionToOperationType(action)
  return plan.operations.find((operation) => operation.type === expectedType)
    ?? plan.operations[0]
    ?? null
}

export function getDocumentEditOperationApplyMarkdown(operation: DocumentEditOperation, fallbackQuote = '') {
  const matchText = operation.matchText ?? ''
  const replacementText = operation.replacementText !== undefined
    ? operation.replacementText.trim()
    : operation.markdown.trim()
  const sourceText = fallbackQuote.replace(/\r\n?/g, '\n')

  if (
    (operation.type === 'patchBlockText' || operation.type === 'replaceAllMatches')
    && matchText.trim()
    && sourceText.includes(matchText)
  ) {
    return operation.type === 'replaceAllMatches'
      ? sourceText.split(matchText).join(replacementText)
      : sourceText.replace(matchText, replacementText)
  }

  return operation.markdown.trim()
}

export function resolveDocumentEditOperationForAction(input: {
  action: DocumentEditOperationAction
  output: string
  quote: string
  rawOutput?: string
}): {
  plan: DocumentEditPlan
  operation: DocumentEditOperation
} {
  const parsedPlan = parseDocumentEditPlanOutput(input.rawOutput ?? input.output, input.quote)
  const parsedOperation = parsedPlan ? getPrimaryDocumentEditOperation(parsedPlan, input.action) : null
  if (parsedPlan && parsedOperation) {
    const expectedType = actionToOperationType(input.action)
    const canUsePreciseSelectionPatch = input.action === 'replace-selection'
      && (parsedOperation.type === 'patchBlockText' || parsedOperation.type === 'replaceAllMatches')
    if (parsedOperation.type === expectedType || canUsePreciseSelectionPatch) {
      return { plan: parsedPlan, operation: parsedOperation }
    }

    const coercedOperation = createDocumentEditOperation({
      action: input.action,
      markdown: parsedOperation.markdown,
      quote: input.quote,
      summary: parsedOperation.summary ?? parsedPlan.summary,
      explanation: parsedOperation.explanation ?? parsedPlan.explanation,
    })
    return {
      plan: {
        ...parsedPlan,
        operations: [coercedOperation],
      },
      operation: coercedOperation,
    }
  }

  const fallbackPlan = createDocumentEditPlanForAction({
    action: input.action,
    markdown: input.output,
    quote: input.quote,
  })
  return {
    plan: fallbackPlan,
    operation: fallbackPlan.operations[0],
  }
}

export function extractDocumentEditPlanApplyMarkdown(rawOutput: string, fallbackQuote = '') {
  const plan = parseDocumentEditPlanOutput(rawOutput, fallbackQuote)
  const operation = plan ? getPrimaryDocumentEditOperation(plan) : null
  return operation ? getDocumentEditOperationApplyMarkdown(operation, fallbackQuote) : ''
}
