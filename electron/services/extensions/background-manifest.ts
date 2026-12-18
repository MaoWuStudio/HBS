// SPDX-License-Identifier: MPL-2.0
import { Ajv } from '@modelcontextprotocol/client/validators/ajv'
import { routedCapabilities } from '@shared/providers/auxiliaryRouting'
import type { HbsBackgroundTask, HbsBackgroundTrigger } from '@hongbaoshu/frontend-api/plugin'
import { isJsonObject } from '@shared/providers/providerContinuationJson'

export function field(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value) throw new Error('invalid_background_field')
  return value
}

export function triggers(value: unknown): HbsBackgroundTrigger[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    !value.every((t) => t === 'manual' || t === 'schedule' || t === 'event') ||
    new Set(value).size !== value.length
  )
    throw new Error('invalid_background_triggers')
  return value
}

function schema(value: unknown) {
  if (!isJsonObject(value)) throw new Error('invalid_background_schema')
  // A package cannot install schema ids, keywords or external references in a shared validator.
  const validator = new Ajv({ strict: false, ownProperties: true, logger: false }).compile(value)
  if ('$async' in validator) throw new Error('invalid_background_schema')
  return validator
}

export function validateData(contract: unknown, value: unknown) {
  if (!isJsonObject({ value }) || (contract !== undefined && !schema(contract)(value)))
    throw new Error('invalid_background_data')
}

/** The public capability identity is package id + local name, never the display title. */
export function backgroundTaskParser() {
  const names = new Set<string>()
  const ids = new Set<string>()
  return (raw: Record<string, unknown>) => {
    const task = parseBackgroundTask(raw)
    if (ids.has(task.id) || (task.customCapability && names.has(task.customCapability)))
      throw new Error('duplicate_background_task')
    if (task.customCapability) names.add(task.customCapability)
    ids.add(task.id)
    return task
  }
}

export function parseBackgroundTask(raw: Record<string, unknown>): HbsBackgroundTask {
  const id = field(raw.id)
  const base: HbsBackgroundTask = {
    id,
    title: field(raw.title),
    description: field(raw.description),
    appId: field(raw.appId),
    version: field(raw.version),
    triggers: triggers(raw.triggers),
    inputSchema: isJsonObject(raw.inputSchema) ? raw.inputSchema : {},
  }
  schema(raw.inputSchema)
  if (raw.outputSchema !== undefined) {
    if (!isJsonObject(raw.outputSchema)) throw new Error('invalid_background_schema')
    schema(raw.outputSchema)
    base.outputSchema = raw.outputSchema
  }
  if (raw.mediaTypes !== undefined) {
    if (!Array.isArray(raw.mediaTypes) || !raw.mediaTypes.length) throw new Error('invalid_media_types')
    base.mediaTypes = raw.mediaTypes.map(field)
  }
  if (raw.publicCapability !== undefined) {
    if ([raw.capability, raw.service, raw.customCapability, raw.instruction].some(v => v !== undefined))
      throw new Error('invalid_background_capability')
    base.publicCapability = field(raw.publicCapability)
    return base
  }
  if (raw.capability !== undefined) {
    const capability = routedCapabilities.find((c) => c === raw.capability)
    if (!capability || (capability === 'text.extract' && !base.outputSchema))
      throw new Error('invalid_background_capability')
    base.capability = capability
    base.instruction = field(raw.instruction)
  }
  if (raw.service !== undefined) {
    const s = raw.service
    if (!isJsonObject(s)) throw new Error('invalid_background_service')
    base.service = { server: field(s.server), start: field(s.start) }
    if (base.capability) base.service.resume = field(s.resume)
    if (s.query !== undefined) base.service.query = field(s.query)
    if (s.cancel !== undefined) base.service.cancel = field(s.cancel)
    if (raw.customCapability !== undefined) base.customCapability = field(raw.customCapability)
  } else if (!base.capability || raw.customCapability !== undefined) throw new Error('invalid_background_task')
  return base
}
