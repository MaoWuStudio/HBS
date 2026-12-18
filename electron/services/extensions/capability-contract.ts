// SPDX-License-Identifier: MPL-2.0
import { isDeepStrictEqual } from 'node:util'
import { Ajv } from '@modelcontextprotocol/client/validators/ajv'
import type {
  HbsCapabilityProvider as Provider,
  HbsCapabilityRequirement as Requirement,
} from '@hongbaoshu/frontend-api/plugin'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { routedCapabilities } from '@shared/providers/auxiliaryRouting'
import { field } from './background-manifest'

export function ensure(ok: unknown, reason = 'invalid_declaration'): asserts ok {
  if (!ok) throw new Error(reason)
}

export function identifier(value: unknown) {
  const id = field(value)
  ensure(/^[\w.-]+$/u.test(id) && !['__proto__', 'prototype', 'constructor'].includes(id))
  return id
}

function exact(obj: Record<string, unknown>, fields: string) {
  ensure(Object.keys(obj).every((k) => fields.split(' ').includes(k)))
}

export function validateShape(schema: unknown, ...values: unknown[]) {
  ensure(isJsonObject(schema), 'missing_schema')
  // Do not share ids, load external references or execute asynchronous schema extensions.
  const valid = new Ajv({ strict: false, ownProperties: true, logger: false, validateFormats: false }).compile(schema)
  ensure(!('$async' in valid), 'invalid_schema')
  for (const value of values) ensure(isJsonObject({ value }) && valid(value), 'contract_mismatch')
}

function checkBase(raw: Record<string, unknown>) {
  identifier(raw.id)
  const name = field(raw.capability)
  ensure(routedCapabilities.some((c) => c === name) || /^[\w.-]+:[\w.-]+$/u.test(name), 'invalid_namespace')
  ensure(raw.contractVersion === 1, 'unknown_contract_version')
  for (const key of ['features', 'aliases', 'mediaTypes']) {
    const value = raw[key]
    if (value !== undefined) ensure(Array.isArray(value) && value.every((v) => field(v)))
  }
}

export function parseCapabilityRequirement(raw: Record<string, unknown>): Requirement {
  exact(raw, 'id capability contractVersion appId features mediaTypes localOnly')
  checkBase(raw)
  field(raw.appId)
  ensure(raw.localOnly === undefined || typeof raw.localOnly === 'boolean')
  return raw as unknown as Requirement
}

export function parseCapabilityProvider(raw: unknown): Provider {
  ensure(isJsonObject(raw))
  exact(
    raw,
    'id capability contractVersion version title purpose aliases features mediaTypes inputSchema outputSchema effects target input output examples',
  )
  checkBase(raw)
  field(raw.title)
  field(raw.purpose)
  field(raw.version)
  ensure(
    Array.isArray(raw.effects) &&
      raw.effects.length &&
      raw.effects.every((v) => ['read', 'write', 'network', 'metered'].includes(String(v)) && typeof v === 'string'),
  )
  validateShape(raw.inputSchema)
  validateShape(raw.outputSchema)
  const t = raw.target
  ensure(isJsonObject(t))
  if ('inference' in t) {
    exact(t, 'inference instruction')
    ensure(t.inference === 'text.extract' || t.inference === 'media.understand')
    field(t.instruction)
    ensure(raw.effects.includes('metered'))
  } else {
    exact(t, 'packageId version server tool')
    if (t.packageId !== undefined && t.packageId !== '@profile') identifier(t.packageId)
    if (t.packageId === '@profile') ensure(!field(t.server).startsWith('plugin:') && !t.version, 'invalid_target')
    if (t.version !== undefined) field(t.version)
    field(t.server)
    field(t.tool)
  }
  for (const map of [raw.input, raw.output]) if (map !== undefined) transform(map, {}, true)
  if (raw.examples !== undefined) {
    ensure(Array.isArray(raw.examples))
    for (const item of raw.examples) {
      ensure(isJsonObject(item) && ['input', 'response', 'expected'].every((key) => Object.hasOwn(item, key)))
      exact(item, 'input response expected arguments')
    }
  }
  return raw as unknown as Provider
}

// This is a data projection. Only own fields in the current input may be selected.
export function transform(map: unknown, value: unknown, check = false): unknown {
  if (map === undefined) return value
  ensure(isJsonObject(map), 'invalid_mapping')
  const entries: [string, unknown][] = []
  for (const [name, spec] of Object.entries(map)) {
    identifier(name)
    ensure(isJsonObject(spec), 'invalid_mapping')
    if ('literal' in spec) {
      exact(spec, 'literal')
      entries.push([name, spec.literal])
      continue
    }
    if ('fields' in spec) {
      exact(spec, 'fields')
      entries.push([name, transform(spec.fields, value, check)])
      continue
    }
    exact(spec, 'from optional fallback values each convert fps')
    ensure(spec.optional === undefined || typeof spec.optional === 'boolean')
    const parts = field(spec.from).split('.').map(identifier)
    ensure(['each', 'values', 'convert'].filter((k) => k in spec).length <= 1)
    if ('convert' in spec)
      ensure(spec.convert === 'seconds-ms' || spec.convert === 'ms-seconds' || spec.convert === 'frames-ms')
    if (spec.convert === 'frames-ms') ensure(typeof spec.fps === 'number' && spec.fps > 0, 'unknown_frame_rate')
    else ensure(!('fps' in spec))
    if ('values' in spec) ensure(isJsonObject(spec.values))
    if (check) {
      if ('each' in spec) transform(spec.each, {}, true)
      continue
    }
    let current = value
    for (const part of parts) current = isJsonObject(current) && Object.hasOwn(current, part) ? current[part] : undefined
    if (current === undefined) {
      if ('fallback' in spec) {
        entries.push([name, spec.fallback])
        continue
      }
      if (spec.optional) continue
      throw new Error('missing_field')
    }
    if ('each' in spec) {
      ensure(Array.isArray(current), 'expected_array')
      current = current.map((v) => transform(spec.each, v))
    } else if ('convert' in spec) {
      ensure(typeof current === 'number' && Number.isFinite(current) && current >= 0, 'invalid_time')
      current =
        spec.convert === 'ms-seconds'
          ? current / 1000
          : Math.round((current * 1000) / (spec.convert === 'frames-ms' ? Number(spec.fps) : 1))
    } else if (isJsonObject(spec.values)) {
      ensure(
        ['number', 'boolean', 'string'].includes(typeof current) && Object.hasOwn(spec.values, String(current)),
        'unknown_enum',
      )
      current = spec.values[String(current)]
    }
    entries.push([name, current])
  }
  const result = Object.fromEntries(entries)
  ensure(isJsonObject(result), 'invalid_mapping')
  return result
}

export function verifyExamples(p: Provider, examples: unknown) {
  ensure(Array.isArray(examples) && examples.length, 'missing_examples')
  for (const ex of examples) {
    ensure(isJsonObject(ex))
    validateShape(p.inputSchema, ex.input)
    const args = transform(p.input, ex.input)
    if ('arguments' in ex) ensure(isDeepStrictEqual(args, ex.arguments), 'argument_mismatch')
    const out = transform(p.output, ex.response)
    validateShape(p.outputSchema, out)
    ensure(isDeepStrictEqual(out, ex.expected), 'example_mismatch')
  }
}
