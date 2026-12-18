// SPDX-License-Identifier: MPL-2.0
import type { ObjectJsonSchema } from '@hongbaoshu/harness-core'

const hostFinalOutputJsonSchemaBrand: unique symbol = Symbol('host-final-output-json-schema')

export interface HostFinalOutputJsonSchema {
  readonly [hostFinalOutputJsonSchemaBrand]: true
  readonly owner: 'approval-reviewer'
  readonly name: 'hbs_approval_review'
  readonly strict: true
  readonly schema: Readonly<ObjectJsonSchema>
}

const HBS_APPROVAL_REVIEWER_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({
    risk_level: Object.freeze({
      type: 'string',
      enum: Object.freeze(['low', 'medium', 'high', 'critical']),
    }),
    user_authorization: Object.freeze({
      type: 'string',
      enum: Object.freeze(['unknown', 'low', 'medium', 'high']),
    }),
    outcome: Object.freeze({
      type: 'string',
      enum: Object.freeze(['allow', 'deny']),
    }),
    rationale: Object.freeze({ type: 'string' }),
  }),
  required: Object.freeze(['outcome']),
}) satisfies ObjectJsonSchema

const HBS_APPROVAL_REVIEWER_FINAL_OUTPUT = Object.freeze(Object.defineProperty({
  owner: 'approval-reviewer' as const,
  name: 'hbs_approval_review' as const,
  strict: true as const,
  schema: HBS_APPROVAL_REVIEWER_SCHEMA,
}, hostFinalOutputJsonSchemaBrand, {
  value: true,
  enumerable: false,
}) as unknown as HostFinalOutputJsonSchema)

/** Main-only fixed contract. No caller-supplied schema is accepted. */
export function issueHbsApprovalReviewerFinalOutputSchema(): Readonly<HostFinalOutputJsonSchema> {
  return HBS_APPROVAL_REVIEWER_FINAL_OUTPUT
}

export function isIssuedHbsApprovalReviewerFinalOutputSchema(
  value: unknown,
): value is Readonly<HostFinalOutputJsonSchema> {
  return value === HBS_APPROVAL_REVIEWER_FINAL_OUTPUT
}

export interface HbsApprovalReviewPayload {
  readonly outcome: 'allow' | 'deny'
  readonly risk_level?: 'low' | 'medium' | 'high' | 'critical'
  readonly user_authorization?: 'unknown' | 'low' | 'medium' | 'high'
  readonly rationale?: string
}

/** Codex-compatible decision parsing, shared by native and text transports. */
export function parseHbsApprovalReviewPayload(value: string): (HbsApprovalReviewPayload & import('@hongbaoshu/harness-core').JsonObject) | null {
  const normalized = value.trim()
  if (!normalized) return null
  let json = normalized
  let parsed: unknown
  try {
    parsed = JSON.parse(normalized)
  } catch {
    // Same thin recovery as Codex: one complete JSON object inside prose.
    // Using the whole brace span rejects contradictory adjacent decisions.
    const start = normalized.indexOf('{')
    const end = normalized.lastIndexOf('}')
    if (start < 0 || start >= end) return null
    json = normalized.slice(start, end + 1)
    try { parsed = JSON.parse(json) } catch { return null }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  // serde rejects duplicate recognized fields; JSON.parse otherwise silently
  // picks the last outcome. Scan only root keys, honoring escaped strings.
  const recognized = new Set(['outcome', 'risk_level', 'user_authorization', 'rationale'])
  const seen = new Set<string>()
  let depth = 0
  let start = -1
  let escaped = false
  for (let index = 0; index < json.length; index++) {
    const character = json[index]
    if (start >= 0) {
      if (escaped) { escaped = false; continue }
      if (character === '\\') { escaped = true; continue }
      if (character !== '"') continue
      let next = index + 1
      while (/\s/u.test(json[next] ?? '') && next < json.length) next++
      if (depth === 1 && json[next] === ':') {
        const key = JSON.parse(json.slice(start, index + 1)) as string
        if (recognized.has(key) && seen.has(key)) return null
        seen.add(key)
      }
      start = -1
    } else if (character === '"') start = index
    else if (character === '{' || character === '[') depth++
    else if (character === '}' || character === ']') depth--
  }
  const record = parsed as Record<string, unknown>
  if (record.outcome !== 'allow' && record.outcome !== 'deny') return null
  const risk = record.risk_level
  const authorization = record.user_authorization
  const rationale = record.rationale
  if (risk != null && risk !== 'low' && risk !== 'medium' && risk !== 'high' && risk !== 'critical') return null
  if (authorization != null && authorization !== 'unknown' && authorization !== 'low' && authorization !== 'medium' && authorization !== 'high') return null
  if (rationale != null && typeof rationale !== 'string') return null
  return Object.freeze({ outcome: record.outcome,
    ...(risk == null ? {} : { risk_level: risk }),
    ...(authorization == null ? {} : { user_authorization: authorization }),
    ...(rationale == null ? {} : { rationale }),
  })
}
