// SPDX-License-Identifier: MPL-2.0
import { isRemoteModelEndpoint } from '../regex/session-regex-runtime'
import { buildToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { cloneFrozenJsonValue, isJsonObject, type HarnessTool, type HarnessToolDefinition, type JsonObject, type JsonValue } from '@hongbaoshu/harness-core'
import { Ajv, AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { attachRuntimeCapabilitySchemaSignature } from '@shared/runtime/runtimeCapabilitySchemaSignature'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { hostMcpToolBindingIdentity, revalidateHostMcpServerToolBinding, type HostMcpServerToolBinding } from '../mcp/mcp-host-asset-registry'
import type { HbsHarnessToolRegistration } from './tool-resolver'

const STANDARD_DIALECT_URIS = new Set([
  'https://json-schema.org/draft/2020-12/schema',
  'http://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2019-09/schema',
  'http://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft-07/schema',
  'http://json-schema.org/draft-07/schema',
  'https://json-schema.org/draft-06/schema',
  'http://json-schema.org/draft-06/schema',
])

const MAX_COMPILED_MCP_VALIDATOR_CACHE_ENTRIES = 512
const compiledMcpValidators = new Map<string, ReturnType<AjvJsonSchemaValidator['getValidator']>>()

let standardValidatorSingleton: AjvJsonSchemaValidator | undefined
let draft7FallbackValidatorSingleton: AjvJsonSchemaValidator | undefined

function disableEngineValidateFormats(target: unknown): void {
  if (!target || typeof target !== 'object') return
  const opts = (target as { opts?: { validateFormats?: boolean } }).opts
  if (opts && typeof opts === 'object') {
    opts.validateFormats = false
  }
}

function getSharedStandardMcpValidator(): AjvJsonSchemaValidator {
  if (!standardValidatorSingleton) {
    const instance = new AjvJsonSchemaValidator()
    // Pre-initialize all three built-in dialect engines and disable format enforcement
    // so annotations like `format: "uri"` do not reject valid LLM tool calls.
    instance.getValidator({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' })
    instance.getValidator({ $schema: 'https://json-schema.org/draft/2019-09/schema', type: 'object' })
    const internal = instance as unknown as { ajv?: unknown; _ajvDraft7?: unknown; _ajv2019?: unknown }
    disableEngineValidateFormats(internal.ajv)
    disableEngineValidateFormats(internal._ajvDraft7)
    disableEngineValidateFormats(internal._ajv2019)
    standardValidatorSingleton = instance
  }
  return standardValidatorSingleton
}

function getSharedDraft7FallbackValidator(): AjvJsonSchemaValidator {
  if (!draft7FallbackValidatorSingleton) {
    const fallbackAjv = new Ajv({
      strict: false,
      validateFormats: false,
      validateSchema: false,
      allErrors: true,
    })
    draft7FallbackValidatorSingleton = new AjvJsonSchemaValidator(fallbackAjv)
  }
  return draft7FallbackValidatorSingleton
}

function sanitizeSchemaNodeForStatelessCompile(
  value: JsonValue,
  inPropertyMap = false,
): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSchemaNodeForStatelessCompile(item, false))
  }
  if (!isJsonObject(value)) {
    return value
  }
  if (inPropertyMap) {
    const out: Record<string, JsonValue> = {}
    for (const [key, entry] of Object.entries(value)) {
      out[key] = sanitizeSchemaNodeForStatelessCompile(entry, false)
    }
    return out
  }
  if (value.$async === true) {
    throw new Error('MCP inputSchema uses the unsupported Ajv $async extension.')
  }
  const out: Record<string, JsonValue> = {}
  for (const [key, entry] of Object.entries(value)) {
    // Strip $id (and draft-04 schema-level string `id`) so shared Ajv instances never cache or collide across servers.
    if (key === '$id') continue
    if (key === 'id' && typeof entry === 'string') continue
    if (key === 'properties' || key === 'patternProperties' || key === '$defs' || key === 'definitions') {
      out[key] = sanitizeSchemaNodeForStatelessCompile(entry, true)
      continue
    }
    out[key] = sanitizeSchemaNodeForStatelessCompile(entry, false)
  }
  // Normalize draft-04 boolean exclusiveMinimum / exclusiveMaximum into numeric draft-07/2020-12 form.
  if (out.exclusiveMinimum === true) {
    if (typeof out.minimum === 'number') {
      out.exclusiveMinimum = out.minimum
      delete out.minimum
    } else {
      delete out.exclusiveMinimum
    }
  } else if (out.exclusiveMinimum === false) {
    delete out.exclusiveMinimum
  }
  if (out.exclusiveMaximum === true) {
    if (typeof out.maximum === 'number') {
      out.exclusiveMaximum = out.maximum
      delete out.maximum
    } else {
      delete out.exclusiveMaximum
    }
  } else if (out.exclusiveMaximum === false) {
    delete out.exclusiveMaximum
  }
  return out
}

function compileStatelessMcpValidator(rawSchema: JsonObject): ReturnType<AjvJsonSchemaValidator['getValidator']> {
  const sanitized = sanitizeSchemaNodeForStatelessCompile(rawSchema) as Record<string, JsonValue>
  const rawDialect = typeof sanitized.$schema === 'string' ? sanitized.$schema.trim().replace(/#$/u, '') : undefined
  const isStandardDialect = rawDialect === undefined || STANDARD_DIALECT_URIS.has(rawDialect)
  const prefersDraft7Fallback = Boolean(
    !isStandardDialect
    && ((rawDialect && /draft-0?4/iu.test(rawDialect)) || ('definitions' in sanitized && !('$defs' in sanitized))),
  )
  if (!isStandardDialect) {
    delete sanitized.$schema
  }
  const cacheKey = `${prefersDraft7Fallback ? 'd7:' : 'std:'}${JSON.stringify(sanitized)}`
  const cached = compiledMcpValidators.get(cacheKey)
  if (cached) {
    compiledMcpValidators.delete(cacheKey)
    compiledMcpValidators.set(cacheKey, cached)
    return cached
  }
  let compiled: ReturnType<AjvJsonSchemaValidator['getValidator']>
  if (prefersDraft7Fallback) {
    try {
      compiled = getSharedDraft7FallbackValidator().getValidator(sanitized)
    } catch {
      compiled = getSharedStandardMcpValidator().getValidator(sanitized)
    }
  } else {
    try {
      compiled = getSharedStandardMcpValidator().getValidator(sanitized)
    } catch (primaryError) {
      if (!isStandardDialect) {
        compiled = getSharedDraft7FallbackValidator().getValidator(sanitized)
      } else {
        throw primaryError
      }
    }
  }
  if (compiledMcpValidators.size >= MAX_COMPILED_MCP_VALIDATOR_CACHE_ENTRIES) {
    const oldest = compiledMcpValidators.keys().next().value
    if (oldest !== undefined) compiledMcpValidators.delete(oldest)
  }
  compiledMcpValidators.set(cacheKey, compiled)
  return compiled
}

function normalizeMcpObjectInputSchema(inputSchema: unknown): JsonObject {
  if (!isJsonObject(inputSchema)) {
    throw new Error('MCP inputSchema must describe an object.')
  }
  if (inputSchema.type !== undefined && inputSchema.type !== 'object') {
    throw new Error('MCP inputSchema must describe an object.')
  }
  const needsType = inputSchema.type !== 'object'
  const needsProperties = !isJsonObject(inputSchema.properties)
  const hasNullRequired = inputSchema.required === null
  if (!needsType && !needsProperties && !hasNullRequired) {
    return cloneFrozenJsonValue(inputSchema)
  }
  const normalized: Record<string, JsonValue> = { ...inputSchema }
  if (needsType) normalized.type = 'object'
  if (needsProperties) normalized.properties = {}
  if (hasNullRequired) delete normalized.required
  return cloneFrozenJsonValue(normalized)
}

/** Use the existing full JSON Schema validator for tools carrying open object fields. */
export function hostObjectSchemaValidation(schema: HarnessToolDefinition['inputSchema']) {
  const validator = compileStatelessMcpValidator(normalizeMcpObjectInputSchema(schema))
  const validate: NonNullable<HarnessTool['validate']> = value => {
    const result = validator(value)
    return { valid: result.valid, truncated: false, issues: result.valid ? [] : [{ path: '', code: 'external_schema', message: result.errorMessage }] }
  }
  return { schemaValidation: 'host' as const, validate }
}

/** Check the same schema contract as discovery without creating an execution binding. */
export function isUsableHbsMcpInputSchema(inputSchema: unknown): boolean {
  try {
    compileStatelessMcpValidator(normalizeMcpObjectInputSchema(inputSchema))
    return true
  } catch { return false }
}

function sanitizeTopLevelCombinatorsForProvider(inputSchema: JsonObject): JsonObject {
  const hasTopLevelUnion = Array.isArray(inputSchema.anyOf) || Array.isArray(inputSchema.oneOf)
  const hasTopLevelAllOf = Array.isArray(inputSchema.allOf)
  const hasTopLevelNot = inputSchema.not !== undefined
  if (!hasTopLevelUnion && !hasTopLevelAllOf && !hasTopLevelNot) {
    return inputSchema
  }
  const out: Record<string, JsonValue> = { ...inputSchema }
  const mergedProperties: Record<string, JsonValue> = isJsonObject(out.properties) ? { ...out.properties } : {}
  const baseRequired = Array.isArray(out.required)
    ? out.required.filter((entry): entry is string => typeof entry === 'string')
    : []
  const requiredSet = new Set<string>(baseRequired)

  const mergeBranches = (branches: readonly JsonValue[], mode: 'union' | 'intersection') => {
    const branchRequiredSets: Set<string>[] = []
    for (const branch of branches) {
      if (!isJsonObject(branch)) continue
      if (isJsonObject(branch.properties)) {
        for (const [propKey, propSchema] of Object.entries(branch.properties)) {
          if (!Object.hasOwn(mergedProperties, propKey)) {
            mergedProperties[propKey] = propSchema
          }
        }
      }
      const req = Array.isArray(branch.required)
        ? branch.required.filter((entry): entry is string => typeof entry === 'string')
        : []
      if (mode === 'intersection') {
        for (const key of req) requiredSet.add(key)
      } else {
        branchRequiredSets.push(new Set(req))
      }
    }
    if (mode === 'union' && branchRequiredSets.length > 0) {
      for (const key of branchRequiredSets[0]!) {
        if (branchRequiredSets.every(set => set.has(key))) {
          requiredSet.add(key)
        }
      }
    }
  }

  if (Array.isArray(out.allOf)) {
    mergeBranches(out.allOf, 'intersection')
    delete out.allOf
  }
  if (Array.isArray(out.anyOf)) {
    mergeBranches(out.anyOf, 'union')
    delete out.anyOf
  }
  if (Array.isArray(out.oneOf)) {
    mergeBranches(out.oneOf, 'union')
    delete out.oneOf
  }
  if (hasTopLevelNot) {
    delete out.not
  }
  out.type = 'object'
  out.properties = mergedProperties
  if (requiredSet.size > 0) {
    out.required = [...requiredSet]
  } else {
    delete out.required
  }
  return cloneFrozenJsonValue(out)
}

// Discovery is Main-owned. Merely copying a capability or naming a server does
// not grant a Core resolver access to it. The record lives only for this turn.
const discoveries = new WeakMap<object, Readonly<{
  capability: RuntimeCapabilityEntry
  executionCapability: RuntimeCapabilityEntry
  binding: HostMcpServerToolBinding
  validate?: NonNullable<HarnessTool['validate']>
}>>()

export function bindDiscoveredHbsMcpCapability(
  capability: RuntimeCapabilityEntry,
  binding: HostMcpServerToolBinding,
): RuntimeCapabilityEntry {
  let projected = capability
  let validate: HarnessTool['validate']
  if (capability.enabled && capability.mounted && capability.audit.executable) {
    try {
      const schema = normalizeMcpObjectInputSchema(capability.inputSchema)
      if (!isJsonObject(capability.inputSchema) || capability.inputSchema.type !== 'object') {
        projected = { ...capability, inputSchema: schema }
      }
      validate = hostObjectSchemaValidation(schema).validate
    } catch (error) {
      projected = { ...capability, mounted: false, audit: { ...capability.audit, executable: false, state: 'unresolved',
        reason: `MCP 工具 ${capability.sourceRef.name ?? capability.sourceRef.id} / ${capability.name} 的参数定义不可用：${error instanceof Error ? error.message : String(error)}` } }
    }
  }
  discoveries.set(projected, Object.freeze({ capability: structuredClone(projected), executionCapability: structuredClone(projected), binding, ...(validate ? { validate } : {}) }))
  return projected
}

export interface SessionMcpToolRestriction {
  serverIds: readonly string[]
  /** Each supplied list must match one of the tool's two names. */
  allowedNames: readonly (readonly string[])[]
}

function mappedMcpToolName(capabilityId: string) {
  return `mcp_${createHash('sha256').update(capabilityId).digest('hex').slice(0, 32)}`
}

export function sessionAllowsMcpTool(entry: RuntimeCapabilityEntry, restriction?: SessionMcpToolRestriction) {
  if (!restriction || entry.kind !== 'mcp.tool' || !restriction.serverIds.includes(entry.sourceRef.id)) return true
  const rawName = discoveries.get(entry)?.executionCapability.name ?? entry.name
  return restriction.allowedNames.every(names => names.includes(rawName) || names.includes(mappedMcpToolName(entry.id)))
}

/** Namespace before surface compilation, so remote names never shadow Host or another server. */
export function projectDiscoveredHbsMcpCapability(capability: RuntimeCapabilityEntry): RuntimeCapabilityEntry {
  const discovery = discoveries.get(capability)
  if (!discovery || !isDeepStrictEqual(discovery.capability, capability)) throw new Error('hbs_mcp_tool_discovery_authority_invalid')
  const name = mappedMcpToolName(capability.id)
  const projected = attachRuntimeCapabilitySchemaSignature({ ...capability, name })
  discoveries.set(projected, Object.freeze({ ...discovery, capability: structuredClone(projected) }))
  return projected
}

/** Legacy bare names remain usable only when unambiguous and not a Host tool name. */
export function resolveDiscoveredHbsMcpToolSelection(capabilities: readonly RuntimeCapabilityEntry[], requested: readonly string[]): string[] {
  return requested.map(name => {
    const exact = capabilities.find(entry => entry.id === name || entry.name === name)
    if (exact && isDiscoveredHbsMcpCapability(exact)) return exact.name
    if (getCanonicalToolRegistryEntry(name)) return name
    const matches = capabilities.filter(entry => discoveries.get(entry)?.executionCapability.name === name)
    return matches.length === 1 ? matches[0].name : name
  })
}

export function isDiscoveredHbsMcpCapability(capability: RuntimeCapabilityEntry): boolean {
  const discovery = discoveries.get(capability)
  return Boolean(discovery && capability.kind === 'mcp.tool'
    && capability.enabled && capability.mounted && capability.audit.executable
    && !getCanonicalToolRegistryEntry(capability.name)
    && isDeepStrictEqual(discovery.capability, capability))
}

function mcpToolDisplayJson(capability: RuntimeCapabilityEntry): string | undefined {
  if (capability.kind !== 'mcp.tool') return undefined
  const { id, name } = capability.sourceRef
  return buildToolCallDisplayJson(undefined, { mcp: { serverId: id, serverName: name || id, toolName: capability.name } })
}

export function admittedMcpDisplayByWireName(entries: readonly RuntimeCapabilityEntry[], executableNames: readonly string[]): ReadonlyMap<string, string> {
  const executable = new Set(executableNames)
  const display = new Map<string, string>()
  for (const entry of entries) {
    const original = discoveries.get(entry)?.executionCapability
    if (!original || !executable.has(entry.name) || !isDiscoveredHbsMcpCapability(entry)) continue
    const json = mcpToolDisplayJson(original)
    if (json) display.set(entry.name, json)
  }
  return display
}

export function describeAdmittedHbsMcpTool(capability: RuntimeCapabilityEntry) {
  const discovery = discoveries.get(capability)
  return discovery && isDiscoveredHbsMcpCapability(capability)
    ? { serverId: discovery.binding.asset.id, name: capability.name, bindingDigest: hostMcpToolBindingIdentity(discovery.binding) } : undefined
}

type HbsMcpToolSnapshot = Readonly<{
  binding: HostMcpServerToolBinding
  executionCapability: RuntimeCapabilityEntry
  registration: HbsHarnessToolRegistration
}>

export interface MountedMcpServiceSummary {
  readonly id: string
  readonly name: string
  readonly status?: 'needs-auth' | 'unavailable'
  readonly statusSummary?: string
}

export function projectMcpServiceCatalog(servers?: readonly MountedMcpServiceSummary[]): HarnessToolDefinition | undefined {
  if (!servers?.length) return undefined
  const services = [...servers].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(server => `${server.id} (${server.name})`)
  return {
    name: 'access_mcp_service',
    description: `List a mounted MCP service's tools or connection status. Use get with an exact tool_name to read its parameters. Use call with that name and an arguments object. Use arguments_json only as an alternative. Mounted services: ${services.join(', ')}.`,
    inputSchema: {
      type: 'object', properties: {
        action: { type: 'string', enum: ['list', 'get', 'call'] }, server_id: { type: 'string' }, tool_name: { type: 'string' },
        arguments: { type: 'object', additionalProperties: true, description: 'Arguments object matching the listed tool schema.' },
        arguments_json: { type: 'string', description: 'JSON-encoded arguments object matching the listed tool schema.' },
      }, required: ['action', 'server_id'], additionalProperties: false,
    },
  }
}

/** Declaration projection only; this does not bind discovery or execution authority. */
export function projectHbsMcpToolDefinition(capability: Readonly<RuntimeCapabilityEntry>, remoteName = capability.name,
  target: 'direct' | 'catalog' = 'direct'): HarnessToolDefinition {
  if (capability.kind !== 'mcp.tool') throw new Error('hbs_mcp_tool_schema_unavailable')
  let inputSchema: JsonObject
  try {
    const schema = normalizeMcpObjectInputSchema(capability.inputSchema)
    inputSchema = target === 'direct' ? sanitizeTopLevelCombinatorsForProvider(schema) : schema
  } catch {
    throw new Error('hbs_mcp_tool_schema_unavailable')
  }
  // MCP schemas use the Host's full SDK validator, including $schema and $ref.
  // Declaration projection must preserve them without Core's restricted checks.
  return Object.freeze({
    name: mappedMcpToolName(capability.id),
    description: `[${capability.sourceRef.name}] ${remoteName}${capability.description ? `: ${capability.description}` : ''}`,
    inputSchema,
  })
}

function snapshotDiscoveredTool(capability: RuntimeCapabilityEntry, validatedBindings: Set<HostMcpServerToolBinding>): HbsMcpToolSnapshot {
  const discovery = discoveries.get(capability)
  if (!discovery || !isDiscoveredHbsMcpCapability(capability)
    || !validatedBindings.has(discovery.binding) && !revalidateHostMcpServerToolBinding(discovery.binding)) {
    throw new Error('hbs_mcp_tool_discovery_authority_invalid')
  }
  validatedBindings.add(discovery.binding)
  if (!discovery.validate || !isJsonObject(capability.inputSchema)) throw new Error('hbs_mcp_tool_schema_unavailable')
  // Preserve the server's exact name for dispatch; a deterministic wire alias
  // keeps it within provider identifier syntax and separate from Host tools.
  return Object.freeze({
    binding: discovery.binding,
    executionCapability: structuredClone(discovery.executionCapability),
    registration: Object.freeze({
      capabilityId: capability.id,
      regexMcp: { remote: discovery.binding.asset.transport !== 'stdio' && isRemoteModelEndpoint(discovery.binding.asset.url ?? ''), name: discovery.executionCapability.name },
      displayJson: mcpToolDisplayJson(discovery.executionCapability),
      schemaValidation: 'host' as const,
      validate: discovery.validate,
      definition: projectHbsMcpToolDefinition(capability, discovery.executionCapability.name, 'catalog'),
    }),
  })
}

/** One synchronous admission validates each discovered server once, not once per tool. */
export function snapshotHbsMcpTools(capabilities: readonly RuntimeCapabilityEntry[]): readonly HbsMcpToolSnapshot[] {
  const validatedBindings = new Set<HostMcpServerToolBinding>()
  return Object.freeze(capabilities.map(capability => snapshotDiscoveredTool(capability, validatedBindings)))
}

export function snapshotHbsMcpTool(capability: RuntimeCapabilityEntry): HbsMcpToolSnapshot {
  return snapshotHbsMcpTools([capability])[0]!
}
