// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

export const MAIN_PROVIDER_USER_CONTENT_PROJECTION_SCHEMA_VERSION = 1
export const MAIN_PROVIDER_USER_CONTENT_PROJECTION_KEY =
  'main-provider-user-content-v1:sha256'

export function hashMainProviderUserContent(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
}
