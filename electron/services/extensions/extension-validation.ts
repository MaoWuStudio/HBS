// SPDX-License-Identifier: MPL-2.0
import type { ExtensionErrorCode } from '@shared/extensions/extensionContracts'

export class ExtensionOperationError extends Error {
  constructor(readonly code: ExtensionErrorCode, message: string) {
    super(message)
    this.name = 'ExtensionOperationError'
  }
}

export function isExtensionRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function extensionRelativePath(value: unknown): string {
  if (
    typeof value !== 'string'
    || !value
    || /[\\:\u0000-\u001f\u007f?#]/u.test(value)
    || value.startsWith('/')
    || value.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new ExtensionOperationError('invalid_package_path', 'Extension resources must use paths within their installed bundle.')
  }
  return value
}
