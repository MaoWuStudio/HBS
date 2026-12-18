// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import {
  cloneFrozenJsonValue,
  type HarnessModelMessage,
  type HarnessProviderContinuation,
  type JsonObject,
} from '@hongbaoshu/harness-core'

export interface ProviderContinuationScope {
  readonly provider: string
  readonly protocol: string
  readonly modelId: string
  readonly endpoint: string
}

export function fingerprintProviderContinuationEndpoint(endpoint: string): string {
  return createHash('sha256').update(endpoint.trim().replace(/\/+$/u, '')).digest('hex')
}

export function createProviderContinuation(
  scope: Readonly<ProviderContinuationScope>,
  data: JsonObject,
): Readonly<HarnessProviderContinuation> {
  return Object.freeze({
    schemaVersion: 1 as const,
    provider: scope.provider,
    protocol: scope.protocol,
    modelId: scope.modelId,
    data: cloneFrozenJsonValue({ ...data, endpointScope: fingerprintProviderContinuationEndpoint(scope.endpoint) }),
  })
}

/** Native state is meaningful only to the protocol and endpoint that issued it. */
export function readProviderContinuation(
  message: Readonly<HarnessModelMessage>,
  scope: Readonly<ProviderContinuationScope>,
): Readonly<JsonObject> | undefined {
  const continuation = message.providerContinuation
  if (!continuation
    || continuation.schemaVersion !== 1
    || continuation.provider !== scope.provider
    || continuation.protocol !== scope.protocol
    || continuation.modelId !== scope.modelId
    || continuation.data.endpointScope !== fingerprintProviderContinuationEndpoint(scope.endpoint)) return undefined
  return continuation.data
}
