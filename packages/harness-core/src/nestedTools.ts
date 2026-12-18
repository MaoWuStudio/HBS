// SPDX-License-Identifier: MPL-2.0
import { isJsonObject } from './json.js'
import { deferredMessage } from './deferredTranscript.js'
import type { HarnessMessage } from './types.js'

export const HARNESS_NESTED_TOOL_METADATA_KEY = 'harnessNestedToolV1'

/** A Host record in retained history, never a Provider-issued invocation. */
export interface HarnessNestedToolSource {
  readonly parentCallId: string
  readonly modelTurn: number
}

export function readHarnessNestedToolSource(message: Pick<HarnessMessage, 'metadata' | 'modelVisibility'>): Readonly<HarnessNestedToolSource> | undefined {
  const deferred = deferredMessage(message)
  if (deferred) return deferred.shape.nestedSource
  if (message.modelVisibility !== 'history_only') return undefined
  const source = message.metadata?.[HARNESS_NESTED_TOOL_METADATA_KEY]
  if (!isJsonObject(source) || typeof source.parentCallId !== 'string' || !source.parentCallId
      || !Number.isSafeInteger(source.modelTurn) || Number(source.modelTurn) < 1) return undefined
  return { parentCallId: source.parentCallId, modelTurn: Number(source.modelTurn) }
}
