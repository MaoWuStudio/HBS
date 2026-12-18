// SPDX-License-Identifier: MPL-2.0
import { useState, type ReactElement } from 'react'
import {
  type HbsApprovalChecklistView,
  type HbsApprovalChoiceView,
  type HbsApprovalsCapabilityV1,
  type HbsApprovalView,
} from '@hongbaoshu/frontend-api/experimental'

type MinimalApprovalActions = Pick<HbsApprovalsCapabilityV1, 'choose'>

export function minimalApprovalDefaultSelection(
  checklist: HbsApprovalChecklistView | undefined,
): readonly string[] {
  return checklist?.items
    .filter((item) => item.selectedByDefault)
    .slice(0, checklist.maximumSelected)
    .map((item) => item.id) ?? []
}

export function toggleMinimalApprovalSelection(
  checklist: HbsApprovalChecklistView,
  selectedItemIds: readonly string[],
  itemId: string,
): readonly string[] {
  if (!checklist.items.some((item) => item.id === itemId)) return selectedItemIds
  if (selectedItemIds.includes(itemId)) {
    return selectedItemIds.filter((selectedId) => selectedId !== itemId)
  }
  if (selectedItemIds.length >= checklist.maximumSelected) return selectedItemIds
  return [...selectedItemIds, itemId]
}

export function minimalApprovalChoiceDisabled(
  choice: HbsApprovalChoiceView,
  checklist: HbsApprovalChecklistView | undefined,
  selectedCount: number,
): boolean {
  if (choice.selection === 'none') return false
  if (!checklist) return choice.selection === 'required'
  const withinBounds = selectedCount >= checklist.minimumSelected
    && selectedCount <= checklist.maximumSelected
  return choice.selection === 'required'
    ? !withinBounds
    : selectedCount > 0 && !withinBounds
}

export async function chooseMinimalApproval({
  actions,
  approvalId,
  choice,
  selectedItemIds,
  reportError,
}: Readonly<{
  actions: MinimalApprovalActions
  approvalId: string
  choice: HbsApprovalChoiceView
  selectedItemIds: readonly string[]
  reportError: (message: string | null) => void
}>): Promise<boolean> {
  reportError(null)
  try {
    const result = await actions.choose({
      approvalId,
      choiceId: choice.id,
      ...(choice.selection === 'none' ? {} : { selectedItemIds }),
    })
    if (result.ok) return true
    reportError(result.error.message)
  } catch {
    reportError('Unable to submit the approval decision.')
  }
  return false
}

export function MinimalApprovalPanel({
  actions,
  approval,
}: Readonly<{
  actions: MinimalApprovalActions
  approval: HbsApprovalView
}>): ReactElement {
  const [selectedItemIds, setSelectedItemIds] = useState<readonly string[]>(() => (
    minimalApprovalDefaultSelection(approval.checklist)
  ))
  const [choosingChoiceId, setChoosingChoiceId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const applying = approval.phase === 'applying'
  const submitting = choosingChoiceId !== null
  const busy = applying || submitting

  const choose = async (choice: HbsApprovalChoiceView) => {
    if (
      busy
      || minimalApprovalChoiceDisabled(choice, approval.checklist, selectedItemIds.length)
    ) return
    setChoosingChoiceId(choice.id)
    try {
      await chooseMinimalApproval({
        actions,
        approvalId: approval.id,
        choice,
        selectedItemIds,
        reportError: setError,
      })
    } finally {
      setChoosingChoiceId(null)
    }
  }

  return (
    <section
      aria-busy={busy}
      aria-label="Approval required"
      className="minimal-frontend__approval"
      data-appearance={approval.appearanceHint}
      data-phase={approval.phase}
    >
      <header className="minimal-frontend__approval-header">
        <p className="minimal-frontend__eyebrow">Approval required</p>
        <h3>{approval.title}</h3>
        <p>{approval.description}</p>
      </header>

      <div className="minimal-frontend__approval-subject">
        <strong>{approval.subject.label}</strong>
        {approval.subject.format === 'code'
          ? <pre>{approval.subject.text}</pre>
          : <p>{approval.subject.text}</p>}
      </div>

      {approval.details.length > 0 ? (
        <dl className="minimal-frontend__approval-details">
          {approval.details.map((detail) => (
            <div key={detail.id}>
              <dt>{detail.label}</dt>
              <dd>
                {detail.format === 'code'
                  ? <pre>{detail.text}</pre>
                  : detail.text}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {approval.warnings.map((warning, index) => (
        <p className="minimal-frontend__approval-warning" key={`${approval.id}-warning-${index}`}>
          {warning}
        </p>
      ))}

      {approval.checklist ? (
        <fieldset className="minimal-frontend__approval-checklist" disabled={busy}>
          <legend>Select items</legend>
          {approval.checklist.items.map((item, index) => {
            const checked = selectedItemIds.includes(item.id)
            const descriptionId = item.description
              ? `minimal-approval-item-${index}-description`
              : undefined
            return (
              <label key={item.id}>
                <input
                  aria-describedby={descriptionId}
                  checked={checked}
                  disabled={
                    !checked
                    && selectedItemIds.length >= approval.checklist!.maximumSelected
                  }
                  type="checkbox"
                  onChange={() => setSelectedItemIds((current) => (
                    toggleMinimalApprovalSelection(approval.checklist!, current, item.id)
                  ))}
                />
                <span>
                  {item.label}
                  {item.description ? <small id={descriptionId}>{item.description}</small> : null}
                </span>
              </label>
            )
          })}
          <small className="minimal-frontend__approval-selection-bounds">
            Select {approval.checklist.minimumSelected}–{approval.checklist.maximumSelected} items.
          </small>
        </fieldset>
      ) : null}

      {error ? <p className="minimal-frontend__action-error" role="alert">{error}</p> : null}
      {applying || submitting ? (
        <p className="minimal-frontend__approval-progress" role="status">
          {applying ? 'Applying decision…' : 'Submitting decision…'}
        </p>
      ) : null}

      <div className="minimal-frontend__approval-actions">
        {approval.choices.map((choice) => (
          <button
            className={`minimal-frontend__approval-choice minimal-frontend__approval-choice--${choice.tone}`}
            data-choice-id={choice.id}
            disabled={
              busy
              || minimalApprovalChoiceDisabled(
                choice,
                approval.checklist,
                selectedItemIds.length,
              )
            }
            key={choice.id}
            type="button"
            onClick={() => void choose(choice)}
          >
            <span>{choice.label}</span>
            {choice.description ? <small>{choice.description}</small> : null}
          </button>
        ))}
      </div>
    </section>
  )
}
