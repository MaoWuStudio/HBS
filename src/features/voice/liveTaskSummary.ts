// SPDX-License-Identifier: MPL-2.0
/** Only collapse equivalent captions. Keep numeric details, signs and qualifications. */
export function taskSummaryKey(text: string) {
  return text.normalize('NFKC').replace(/\s+/gu, '').replace(/[。.!]+$/u, '')
}
