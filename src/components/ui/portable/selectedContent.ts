// SPDX-License-Identifier: MPL-2.0
/** Chromium copies the selected option when selection changes. A translation
 * or rename can update its text without a selection change. Leave rich markup
 * and the original option, value, focus and events under native ownership. */
export function syncSelectedContent(label: HTMLElement) {
  const option = label.closest('select')?.selectedOptions.item(0)
  if (option && !option.childElementCount && label.textContent !== option.textContent) {
    label.textContent = option.textContent
  }
}
