// SPDX-License-Identifier: MPL-2.0
import { isJsonObject, type JsonObject } from '../providers/providerContinuationJson'

export class ToolObjectInputError extends Error {
  constructor(readonly path: string, readonly code: 'conflict' | 'invalid_json_object', message: string) {
    super(message)
  }

  get diagnostic() {
    return { stage: 'arguments', action: 'correct_input', path: this.path, code: this.code, hint: this.message }
  }
}

/** Decode exactly one selected transport field. Nested strings (including source code) stay opaque. */
export function readToolObject(row: Readonly<Record<string, unknown>>, field: string, legacy: string, prefix = ''): JsonObject | undefined {
  const direct = Object.hasOwn(row, field) && row[field] !== undefined
  const encoded = Object.hasOwn(row, legacy) && row[legacy] !== undefined
  if (!direct && !encoded) return undefined
  const path = prefix + '/' + (encoded ? legacy : field)
  if (direct && encoded) throw new ToolObjectInputError(path, 'conflict', 'Use ' + field + ' alone. Omit ' + legacy + '.')
  let value = row[field]
  const hint = 'Pass a JSON object in ' + field + ' without stringifying it.'
  if (encoded) {
    const raw = row[legacy]
    if (typeof raw !== 'string') throw new ToolObjectInputError(path, 'invalid_json_object', hint)
    try { value = JSON.parse(raw) } catch (error) {
      // Parser messages can quote private source or credentials. Report positions only.
      const offset = error instanceof SyntaxError ? /\bposition (\d+)\b/u.exec(error.message)?.[1] : undefined
      throw new ToolObjectInputError(path, 'invalid_json_object', 'Invalid JSON' + (offset ? ' at offset ' + offset : '') + '. ' + hint)
    }
  }
  if (!isJsonObject(value)) throw new ToolObjectInputError(path, 'invalid_json_object', hint)
  return value
}
