// SPDX-License-Identifier: MPL-2.0
export interface SuggestionPosition {
  baseDraft: string
  start: number
  end: number
}

export function captureSuggestionPosition(textarea: HTMLTextAreaElement | null, baseDraft: string): SuggestionPosition {
  return { baseDraft, start: textarea?.selectionStart ?? baseDraft.length, end: textarea?.selectionEnd ?? baseDraft.length }
}

export function matchesSuggestionPosition(textarea: HTMLTextAreaElement | null, position: SuggestionPosition) {
  return Boolean(textarea && textarea.value === position.baseDraft && textarea.selectionStart === position.start
    && textarea.selectionEnd === position.end && position.start >= 0 && position.end >= position.start
    && position.end <= position.baseDraft.length)
}

export function insertSuggestion({ baseDraft, start, end }: SuggestionPosition, text: string) {
  return { value: baseDraft.slice(0, start) + text + baseDraft.slice(end), caret: start + text.length }
}

/** Keep a native undo step in Chromium. The React input handler must not treat this as a typed command. */
export function applySuggestion(textarea: HTMLTextAreaElement, position: SuggestionPosition, text: string, write: (value: string) => void) {
  const { value, caret } = insertSuggestion(position, text)
  textarea.focus({ preventScroll: true })
  // Intercept the synthetic input only during this synchronous insertion.
  const stop = (event: Event) => event.stopImmediatePropagation()
  textarea.addEventListener('input', stop, true)
  try {
    textarea.ownerDocument.execCommand?.('insertText', false, text)
  } finally {
    textarea.removeEventListener('input', stop, true)
  }
  // execCommand edits the DOM without going through the controlled field's setter.
  // Refresh its tracked value without changing the native edit or losing Chromium's undo step.
  // Otherwise undoing back to the pre-insert value may skip React's change handler.
  if (textarea.value === value) textarea.value = value
  write(value)
  const place = () => {
    if (textarea.value === value && textarea.ownerDocument.activeElement === textarea) textarea.setSelectionRange(caret, caret)
  }
  if (textarea.value === value) place()
  else requestAnimationFrame(place)
}
