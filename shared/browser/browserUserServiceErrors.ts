// SPDX-License-Identifier: MPL-2.0
import { createTranslator, type RuntimeLocale, type TranslationKey } from '../i18n/core'

/** Errors crossing secret-aware boundaries contain codes, never submitted values. */
const ERROR_KEYS: Readonly<Record<string, TranslationKey>> = {
  browser_os_auth_canceled: 'browserErr.osAuthCanceled',
  browser_os_auth_failed: 'browserErr.osAuthFailed',
  browser_saved_data_encryption_unavailable: 'browserErr.encryptionUnavailable',
  browser_saved_data_decryption_failed: 'browserErr.decryptionFailed',
  browser_saved_data_invalid: 'browserErr.savedDataInvalid',
  browser_saved_data_unavailable: 'browserErr.savedDataUnavailable',
  browser_saved_data_not_found: 'browserErr.savedDataNotFound',
  browser_saved_account_password_required: 'browserErr.accountPasswordRequired',
  browser_saved_card_number_required: 'browserErr.cardNumberRequired',
  browser_billing_address_missing: 'browserErr.billingAddressMissing',
  browser_autofill_fields_unavailable: 'browserErr.autofillUnavailable',
  browser_document_changed: 'browserErr.pageChanged',
  browser_page_changed: 'browserErr.pageChanged',
  browser_login_destination_changed: 'browserErr.loginDestinationChanged',
  browser_login_submit_needs_user: 'browserErr.loginSubmitNeedsUser',
  browser_private_login_failed: 'browserErr.privateLoginFailed',
  browser_private_login_navigation_failed: 'browserErr.privateLoginNavigationFailed',
  browser_login_policy_denied: 'browserErr.loginPolicyDenied',
  browser_login_request_withdrawn: 'browserErr.loginRequestWithdrawn',
  browser_login_business_origin_not_authorized: 'browserErr.businessOriginNotAuthorized',
  browser_original_page_closed: 'browserErr.originalPageClosed',
  browser_private_login_waiting_user: 'browserErr.privateLoginWaitingUser',
  browser_translation_source_changed: 'browserErr.translationSourceChanged',
  browser_translation_not_ready: 'browserErr.translationNotReady',
  browser_translation_language_pack_missing: 'browserErr.languagePackMissing',
  browser_translation_local_language_unsupported: 'browserErr.localLanguageUnsupported',
  browser_translation_local_runtime_missing: 'browserErr.localRuntimeMissing',
  browser_language_pack_unknown: 'browserErr.languagePackUnknown',
  browser_language_pack_direction_invalid: 'browserErr.languagePackDirectionInvalid',
  browser_language_pack_bundled_protected: 'browserErr.languagePackBundledProtected',
  browser_language_pack_integrity_failed: 'browserErr.languagePackIntegrityFailed',
  browser_language_pack_mirror_invalid: 'browserErr.languagePackMirrorInvalid',
  browser_language_pack_import_invalid: 'browserErr.languagePackImportInvalid',
  browser_language_pack_import_no_matching_model: 'browserErr.languagePackImportNoMatch',
  browser_save_offer_expired: 'browserErr.saveOfferExpired',
}

export function isBrowserOsAuthCanceled(value: unknown): boolean {
  const message = value instanceof Error ? value.message : String(value ?? '')
  return /\bbrowser_os_auth_canceled\b/u.test(message)
}

export function browserUserServiceError(
  value: unknown,
  options?: Readonly<{ locale?: RuntimeLocale; translate?: (key: TranslationKey) => string }>,
): string {
  const message = value instanceof Error ? value.message : String(value)
  const code = message.match(/\bbrowser_[a-z_]+\b/u)?.[0]
  const key = code ? ERROR_KEYS[code] : undefined
  if (!key) return message
  if (options?.translate) return options.translate(key)
  return createTranslator(options?.locale ?? 'zh-CN')(key)
}
