// SPDX-License-Identifier: MPL-2.0
import { createHash, type Hash } from 'node:crypto'
import {
  decodeHarnessSamplingCheckpointWithMessagePrefix,
  getHarnessSamplingCheckpointMessageIds,
  isJsonObject,
  serializeJson,
  type HarnessSamplingCheckpoint,
  type JsonObject,
  type JsonValue,
} from '@hongbaoshu/harness-core'

const MESSAGE_PREFIX_KEY = 'hbsSamplingMessagePrefixV1'
type MessagePrefix = Readonly<{ count: number; digest: string }>
type StoredCheckpoint = Readonly<HarnessSamplingCheckpoint>
const encodedMessagePrefixes = new WeakMap<object, Readonly<{ prefix: MessagePrefix; idsLength: number }>>()
const samplingVectorDigests = new WeakMap<object, Readonly<{ count: number; hash: Hash; idCharacters: number }>>()
const verifiedStoredPrefixes = new WeakMap<object, MessagePrefix>()

/** Only a prefix resolved against the ordered SQLite history has this tag. */
export function readVerifiedStoredSamplingCheckpointPrefix(value: unknown): MessagePrefix | undefined {
  return value && typeof value === 'object' ? verifiedStoredPrefixes.get(value) : undefined
}

function addMessageId(hash: Hash, id: string): number {
  const json = JSON.stringify(id)
  hash.update(json).update('\n')
  return json.length
}

/** Persist the exact validated message prefix without repeating every message ID. */
export function encodeStoredSamplingCheckpoint(checkpoint: StoredCheckpoint): { json: string; compact: boolean } {
  let prefix = readVerifiedStoredSamplingCheckpointPrefix(checkpoint)
  if (!prefix) {
    let encoded = encodedMessagePrefixes.get(checkpoint)
    if (!encoded) {
      const source = getHarnessSamplingCheckpointMessageIds(checkpoint)
      const prior = source.identity ? samplingVectorDigests.get(source.identity) : undefined
      const prefixState = prior && prior.count <= source.count ? prior : undefined
      const hash = prefixState?.hash.copy() ?? createHash('sha256')
      let idCharacters = prefixState?.idCharacters ?? 0
      source.visit(prefixState?.count ?? 0, (id) => { idCharacters += addMessageId(hash, id) })
      if (source.identity && (!prior || prior.count < source.count)) {
        samplingVectorDigests.set(source.identity, { count: source.count, hash, idCharacters })
      }
      encoded = { prefix: { count: source.count, digest: hash.copy().digest('hex') }, idsLength: idCharacters + 2 + Math.max(0, source.count - 1) }
      if (source.identity) encodedMessagePrefixes.set(checkpoint, encoded)
    }
    if (encoded.idsLength + JSON.stringify('messageIds').length <= JSON.stringify(MESSAGE_PREFIX_KEY).length + JSON.stringify(encoded.prefix).length) {
      return { json: serializeJson(checkpoint as unknown as JsonValue), compact: false }
    }
    prefix = encoded.prefix
  }
  const { requestId, contextCheckpointIds, modelTurn, attempt, context, retryOf } = checkpoint
  return { compact: true, json: serializeJson({
    requestId, [MESSAGE_PREFIX_KEY]: prefix, contextCheckpointIds, modelTurn, attempt,
    ...(context === undefined ? {} : { context }), ...(retryOf === undefined ? {} : { retryOf }),
  } as unknown as JsonValue) }
}

function readMessagePrefix(value: JsonValue | undefined): MessagePrefix | undefined {
  if (!isJsonObject(value) || !Object.hasOwn(value, MESSAGE_PREFIX_KEY)) return
  const prefix = value[MESSAGE_PREFIX_KEY]
  if (Object.hasOwn(value, 'messageIds') || !isJsonObject(prefix) || Object.keys(prefix).length !== 2
    || typeof prefix.count !== 'number' || !Number.isSafeInteger(prefix.count) || prefix.count < 0
    || typeof prefix.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(prefix.digest)) {
    throw new TypeError('Stored sampling checkpoint has an invalid message prefix.')
  }
  return Object.freeze({ count: prefix.count, digest: prefix.digest })
}

/** Verify every requested prefix in one pass, then keep one shared immutable ID vector. */
export function decodeStoredSamplingCheckpoints(
  values: readonly (JsonValue | undefined)[],
  readMessageIds: (count: number) => readonly string[],
): readonly (StoredCheckpoint | undefined)[] {
  const prefixes = values.map(readMessagePrefix)
  const counts = [...new Set(prefixes.flatMap(prefix => prefix ? [prefix.count] : []))].sort((a, b) => a - b)
  if (!counts.length) return values as readonly (StoredCheckpoint | undefined)[]
  const ids = Object.freeze([...readMessageIds(counts[counts.length - 1]!)])
  const digests = new Map<number, string>()
  const hash = createHash('sha256')
  let index = 0
  for (const count of counts) {
    if (count > ids.length) throw new TypeError('Stored sampling checkpoint references missing history.')
    while (index < count) addMessageId(hash, ids[index++]!)
    digests.set(count, hash.copy().digest('hex'))
  }
  return values.map((value, index) => {
    const prefix = prefixes[index]
    if (!prefix) return value as StoredCheckpoint | undefined
    if (digests.get(prefix.count) !== prefix.digest) throw new TypeError('Stored sampling checkpoint diverges from durable history.')
    const { [MESSAGE_PREFIX_KEY]: _prefix, ...fields } = value as JsonObject
    const checkpoint = decodeHarnessSamplingCheckpointWithMessagePrefix(fields, ids, prefix.count)
    verifiedStoredPrefixes.set(checkpoint, prefix)
    return checkpoint
  })
}

/** Only expose the retained context. A guarded Core revision already attests its ID bindings. */
export function readStoredSamplingContext(value: JsonValue, verified: boolean, readIds: (count: number) => readonly string[]) {
  if (!isJsonObject(value)) throw new TypeError('Stored sampling checkpoint must be an object.')
  let checkpoint: StoredCheckpoint
  if (verified) {
    // The context codec also validates metadata and content parts. Its detached
    // message vector is unused here and must never be returned as a retry receipt.
    const { messageIds: _ids, [MESSAGE_PREFIX_KEY]: _prefix, ...fields } = value
    checkpoint = decodeHarnessSamplingCheckpointWithMessagePrefix(fields, [], 0)
  } else if (Object.hasOwn(value, MESSAGE_PREFIX_KEY)) {
    checkpoint = decodeStoredSamplingCheckpoints([value], readIds)[0]!
  } else {
    const { messageIds, ...fields } = value
    if (!Array.isArray(messageIds)) throw new TypeError('Stored sampling checkpoint has no message IDs.')
    const ids = readIds(messageIds.length)
    if (ids.length !== messageIds.length || ids.some((id, index) => id !== messageIds[index])) {
      throw new TypeError('Stored sampling checkpoint diverges from durable history.')
    }
    checkpoint = decodeHarnessSamplingCheckpointWithMessagePrefix(fields, ids, ids.length)
  }
  const { requestId, context, contextCheckpointIds } = checkpoint
  return { requestId, context, contextCheckpointIds }
}

/** Old archives have explicit IDs. Compact archives bind to the archived rollout, never the live head. */
export function restoreArchivedSamplingCheckpoints(value: unknown, messages: readonly { id: string }[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('turns' in value) || !Array.isArray(value.turns)) {
    throw new TypeError('Invalid archived Core turns.')
  }
  const turns = value.turns.map((turn: unknown) => {
    if (!isJsonObject(turn as JsonValue)) throw new TypeError('Invalid archived Core turn.')
    return turn as JsonObject
  })
  const checkpoints = decodeStoredSamplingCheckpoints(turns.map(turn => turn.samplingCheckpoint),
    count => messages.slice(0, count).map(message => message.id))
  return { ...value, turns: turns.map((turn, index) => checkpoints[index] ? { ...turn, samplingCheckpoint: checkpoints[index] } : turn) }
}
