// SPDX-License-Identifier: MPL-2.0
import type { ProviderConfig } from '../../ai/types'
import type { GoogleInteractions } from '../google-interactions/interactions'
import { type GoogleGenerateContentTransport } from './wire-client'

export interface CreateGoogleGenerateContentHarnessModelOptions {
  readonly interactions: GoogleInteractions
  readonly getTransport: (overrideModel?: string) => GoogleGenerateContentTransport | null
  readonly getConfig: () => Readonly<ProviderConfig>
  readonly registerAbortController: (
    sessionId: string,
    controller: AbortController,
  ) => (() => void)
}

export function integrationError(path: string, detail: string): never {
  throw new TypeError(`Invalid Harness Core request field "${path}": ${detail}`)
}

export function requiredIdentifier(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    integrationError(path, 'expected a non-empty identifier.')
  }
  return value.trim()
}
