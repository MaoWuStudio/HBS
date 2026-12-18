// SPDX-License-Identifier: MPL-2.0
import { useState, type ReactElement } from 'react'
import {
  type HbsClarificationView,
  type HbsClarificationsCapabilityV1,
} from '@hongbaoshu/frontend-api/experimental'

type MinimalClarificationDrafts = Record<string, Readonly<{
  optionIds: readonly string[]
  customText: string
}>>

export function MinimalClarificationPanel({
  actions,
  clarification,
}: Readonly<{
  actions: Pick<HbsClarificationsCapabilityV1, 'submit' | 'skip'>
  clarification: HbsClarificationView
}>): ReactElement {
  const [drafts, setDrafts] = useState<MinimalClarificationDrafts>(() => (
    Object.fromEntries(clarification.questions.map((question) => [
      question.id,
      { optionIds: Object.freeze([]), customText: '' },
    ]))
  ))
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const updateOptions = (questionId: string, optionId: string, multiple: boolean) => {
    setDrafts((current) => {
      const draft = current[questionId] ?? { optionIds: [], customText: '' }
      const selected = draft.optionIds.includes(optionId)
      const optionIds = multiple
        ? selected
          ? draft.optionIds.filter((id) => id !== optionId)
          : [...draft.optionIds, optionId]
        : selected ? [] : [optionId]
      return { ...current, [questionId]: { ...draft, optionIds } }
    })
  }

  const updateCustomText = (questionId: string, text: string) => {
    setDrafts((current) => ({
      ...current,
      [questionId]: {
        ...(current[questionId] ?? { optionIds: [] }),
        customText: text,
      },
    }))
  }

  const answered = Object.values(drafts).some((draft) => (
    draft.optionIds.length > 0 || draft.customText.trim().length > 0
  ))

  const run = async (kind: 'submit' | 'skip') => {
    if (submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const result = kind === 'submit'
        ? await actions.submit({
            clarificationId: clarification.id,
            answers: Object.entries(drafts)
              .filter(([, draft]) => (
                draft.optionIds.length > 0 || draft.customText.trim().length > 0
              ))
              .map(([questionId, draft]) => ({
                questionId,
                optionIds: draft.optionIds,
                ...(draft.customText.trim() ? { customText: draft.customText } : {}),
              })),
          })
        : await actions.skip({ clarificationId: clarification.id })
      if (!result.ok) setError(result.error.message)
    } catch {
      setError('Unable to submit the clarification response.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="minimal-frontend__clarification" aria-label="Clarification required">
      <p className="minimal-frontend__eyebrow">The assistant needs your input</p>
      {clarification.questions.map((question) => {
        const draft = drafts[question.id] ?? { optionIds: [], customText: '' }
        return (
          <fieldset key={question.id} disabled={submitting}>
            <legend>{question.prompt}</legend>
            {question.options.map((option) => (
              <label key={option.id} className="minimal-frontend__clarification-option">
                <input
                  checked={draft.optionIds.includes(option.id)}
                  name={question.id}
                  type={question.selection === 'multiple' ? 'checkbox' : 'radio'}
                  onChange={() => updateOptions(
                    question.id,
                    option.id,
                    question.selection === 'multiple',
                  )}
                />
                <span>
                  {option.label}
                  {option.description ? <small>{option.description}</small> : null}
                </span>
              </label>
            ))}
            {question.customAnswer ? (
              <textarea
                aria-label={`${question.title} custom answer`}
                placeholder="Other answer"
                rows={3}
                value={draft.customText}
                onChange={(event) => updateCustomText(
                  question.id,
                  event.currentTarget.value,
                )}
              />
            ) : null}
          </fieldset>
        )
      })}
      {error ? <p className="minimal-frontend__action-error" role="alert">{error}</p> : null}
      <div className="minimal-frontend__clarification-actions">
        <button disabled={submitting} type="button" onClick={() => void run('skip')}>
          Skip
        </button>
        <button disabled={submitting || !answered} type="button" onClick={() => void run('submit')}>
          {submitting ? 'Submitting…' : 'Submit answers'}
        </button>
      </div>
    </section>
  )
}
