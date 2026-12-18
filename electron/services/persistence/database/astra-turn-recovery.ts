// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { isJsonObject, type JsonObject } from '@hongbaoshu/harness-core'
import { isAstra63, parseAstraTurnOptions, type AstraTurnOptions } from '@shared/providers/openaiAstra'
import { fingerprintProviderContinuationEndpoint } from '../../providers/protocol/provider-continuation'
import { HBS_HARNESS_CORE_MESSAGE_METADATA_KEY } from './hbs-harness-message-codec'
import { HBS_HARNESS_CORE_TURNS_TABLE, HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE } from './hbs-harness-storage-schema'

const ASTRA_TURN_KEY = 'hbsAstraTurnV1'

/** Save intent before the first sample. Local search terms never enter the transcript. */
export function astraTurnMetadata(options: AstraTurnOptions, modelId: string, endpoint: string): JsonObject {
  const { media, persistent } = options
  const selection = media?.kind === 'transcript' ? { kind: media.kind, index: media.index, name: media.name } : media
  return { [ASTRA_TURN_KEY]: {
    modelId, endpointScope: fingerprintProviderContinuationEndpoint(endpoint),
    ...(persistent ? { persistent } : {}), ...(selection ? { media: selection } : {}),
  } }
}

/** Only the current failed/interrupted turn can supply a selection for its own input. */
export function readAstraTurnRecovery(db: Database.Database, input: {
  sessionId: string
  messageId?: string
  requestId?: string
  fromTurnId?: string
  modelId?: string
  endpoint?: string
}): AstraTurnOptions | undefined {
  const turn = db.prepare(`SELECT turn_id AS id, input_message_id AS messageId, model_id AS modelId,
    json_extract(assistant_metadata_json, '$.${ASTRA_TURN_KEY}') AS intent,
    json_extract(sampling_checkpoint_json, '$.requestId') AS requestId
    FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id = ? ORDER BY turn_ordinal DESC LIMIT 1`)
    .get(input.sessionId) as { id: string; messageId: string; modelId: string | null; intent: string | null; requestId: string | null } | undefined
  if (!turn || (turn.intent === null && !isAstra63(turn.modelId))) return
  const invalid = () => new Error('astra_recovery_unavailable')
  if (turn.messageId !== input.messageId || (input.requestId ? turn.requestId !== input.requestId : turn.id !== input.fromTurnId)) throw invalid()
  const endpointScope = input.endpoint && fingerprintProviderContinuationEndpoint(input.endpoint)
  let selection: JsonObject | undefined
  if (turn.intent !== null) {
    const intent: unknown = JSON.parse(turn.intent)
    if (!isJsonObject(intent) || intent.modelId !== input.modelId || !endpointScope || intent.endpointScope !== endpointScope) throw invalid()
    if (!isJsonObject(intent.media) || intent.media.kind !== 'transcript') {
      const options = parseAstraTurnOptions(intent)
      if (!options) throw invalid()
      return options
    }
    selection = intent.media
  }

  // A transcript search is resumable only from its frozen intervals. Older
  // builds also kept explicit selections exclusively on provider receipts.
  const path = '$.' + HBS_HARNESS_CORE_MESSAGE_METADATA_KEY + '.providerContinuation'
  const receipt = db.prepare(`SELECT json_extract(m.metadata, '${path}.data.astra') AS astra,
    json_extract(m.metadata, '${path}.schemaVersion') AS schemaVersion,
    json_extract(m.metadata, '${path}.data.endpointScope') AS endpointScope,
    json_extract(m.metadata, '${path}.modelId') AS modelId
    FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} o JOIN messages m
      ON m.session_id = o.session_id AND m.id = o.message_id
    WHERE o.session_id = ? AND o.turn_id = ? AND m.role = 'assistant'
      AND json_extract(m.metadata, '${path}.provider') = 'openai'
      AND json_extract(m.metadata, '${path}.protocol') = 'openai-responses'
      AND json_type(m.metadata, '${path}.data.astra') IS NOT NULL
    ORDER BY o.output_ordinal DESC LIMIT 1`).get(input.sessionId, turn.id) as
    { astra: string; schemaVersion: number; endpointScope: string; modelId: string } | undefined
  if (!receipt && !selection) return
  if (!receipt || receipt.schemaVersion !== 1 || !endpointScope || receipt.endpointScope !== endpointScope
    || receipt.modelId !== input.modelId) throw invalid()
  const saved: unknown = JSON.parse(receipt.astra)
  if (!isJsonObject(saved) || saved.messageId !== turn.messageId || saved.turnId !== turn.id) throw invalid()
  const options = parseAstraTurnOptions(saved.options)
  if (!options || options.media?.kind === 'transcript' || (selection && (options.media?.kind !== 'video'
    || options.media.name !== selection.name || options.media.index !== selection.index))) throw invalid()
  return options
}
