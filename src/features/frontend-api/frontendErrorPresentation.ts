// SPDX-License-Identifier: MPL-2.0
import type { HbsFrontendErrorCode } from '@hongbaoshu/frontend-api/experimental'
import type { TranslationKey } from '@shared/i18n/core'

const FRONTEND_ERROR_KEYS = Object.freeze({
  invalid_input: 'frontendError.invalidInput',
  not_ready: 'frontendError.notReady',
  not_found: 'frontendError.notFound',
  cancelled: 'frontendError.cancelled',
  unavailable: 'frontendError.unavailable',
  unknown: 'frontendError.unknown',
} satisfies Record<HbsFrontendErrorCode, TranslationKey>)

export function frontendErrorTranslationKey(code: HbsFrontendErrorCode): TranslationKey {
  return FRONTEND_ERROR_KEYS[code]
}
