// SPDX-License-Identifier: MPL-2.0
import type {
  HbsClarificationView,
} from '@hongbaoshu/frontend-api/experimental'

export interface DecodedFrontendClarificationResponse {
  readonly clarificationId: string
  readonly answers: Readonly<Record<string, Readonly<{
    optionIds: readonly string[]
    otherText?: string
  }>>>
}

type FrontendClarificationDecodeFailure = Readonly<{
  ok: false
  code: 'invalid_input' | 'not_found'
  message: string
}>

export type FrontendClarificationDecodeResult =
  | Readonly<{ ok: true; value: DecodedFrontendClarificationResponse }>
  | FrontendClarificationDecodeFailure

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function invalid(
  message: string,
  code: 'invalid_input' | 'not_found' = 'invalid_input',
): FrontendClarificationDecodeFailure {
  return Object.freeze({ ok: false, code, message })
}

export function decodeFrontendClarificationSubmitInput(
  rawInput: unknown,
  current: HbsClarificationView,
): FrontendClarificationDecodeResult {
  if (!isRecord(rawInput)) {
    return invalid('The clarification response must be an object.')
  }
  try {
    const clarificationId = rawInput.clarificationId
    if (typeof clarificationId !== 'string' || !clarificationId.trim()) {
      return invalid('The clarification request identifier is invalid.')
    }
    if (clarificationId !== current.id) {
      return invalid('The clarification request is no longer current.', 'not_found')
    }
    const rawAnswers = rawInput.answers
    if (!Array.isArray(rawAnswers) || rawAnswers.length > current.questions.length) {
      return invalid('Clarification answers must be a bounded array.')
    }
    const submittedAnswers = [...rawAnswers]

    const questions = new Map(current.questions.map((question) => [question.id, question]))
    const seenQuestions = new Set<string>()
    const answerEntries: Array<readonly [string, Readonly<{
      optionIds: readonly string[]
      otherText?: string
    }>]> = []
    let hasAnswer = false

    for (const rawAnswer of submittedAnswers) {
      if (!isRecord(rawAnswer)) {
        return invalid('Each clarification answer must be an object.')
      }
      const questionId = rawAnswer.questionId
      if (typeof questionId !== 'string' || seenQuestions.has(questionId)) {
        return invalid('Each clarification question may be answered once.')
      }
      const question = questions.get(questionId)
      if (!question) {
        return invalid('The clarification answer refers to an unknown question.')
      }
      const rawOptionIds = rawAnswer.optionIds
      if (!Array.isArray(rawOptionIds) || rawOptionIds.length > question.options.length) {
        return invalid('Clarification answer options must be an array.')
      }
      const snapshotOptionIds = [...rawOptionIds]
      if (
        snapshotOptionIds.some((optionId) => typeof optionId !== 'string')
        || new Set(snapshotOptionIds).size !== snapshotOptionIds.length
        || (question.selection === 'single' && snapshotOptionIds.length > 1)
      ) {
        return invalid('The clarification answer contains invalid options.')
      }
      const optionIds = Object.freeze(snapshotOptionIds as string[])
      const allowedOptions = new Set(question.options.map((option) => option.id))
      if (optionIds.some((optionId) => !allowedOptions.has(optionId))) {
        return invalid('The clarification answer contains an unavailable option.')
      }

      const customText = rawAnswer.customText
      if (customText !== undefined) {
        if (typeof customText !== 'string' || !question.customAnswer) {
          return invalid('The clarification custom answer is invalid.')
        }
      }

      const normalizedCustomText = typeof customText === 'string' && customText.trim()
        ? customText
        : undefined
      if (optionIds.length > 0 || normalizedCustomText) hasAnswer = true
      answerEntries.push(Object.freeze([
        questionId,
        Object.freeze({
          optionIds,
          ...(normalizedCustomText ? { otherText: normalizedCustomText } : {}),
        }),
      ]))
      seenQuestions.add(questionId)
    }

    if (!hasAnswer) return invalid('At least one clarification answer is required.')
    return Object.freeze({
      ok: true,
      value: Object.freeze({
        clarificationId,
        answers: Object.freeze(Object.fromEntries(answerEntries)),
      }),
    })
  } catch {
    return invalid('The clarification response is invalid.')
  }
}

export function decodeFrontendClarificationSkipInput(
  rawInput: unknown,
  current: HbsClarificationView,
): Readonly<{ ok: true; clarificationId: string }> | Readonly<{
  ok: false
  code: 'invalid_input' | 'not_found'
  message: string
}> {
  if (!isRecord(rawInput)) {
    return invalid('The clarification response must be an object.')
  }
  try {
    const clarificationId = rawInput.clarificationId
    if (typeof clarificationId !== 'string' || !clarificationId.trim()) {
      return invalid('The clarification request identifier is invalid.')
    }
    if (clarificationId !== current.id) {
      return invalid('The clarification request is no longer current.', 'not_found')
    }
    return Object.freeze({ ok: true, clarificationId })
  } catch {
    return invalid('The clarification request identifier is invalid.')
  }
}
