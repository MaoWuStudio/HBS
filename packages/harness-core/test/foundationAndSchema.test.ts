// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_HARNESS_CONFIG,
  HarnessStorageConflictError,
  SchemaDefinitionError,
  assertObjectJsonSchema,
  cloneFrozenJsonValue,
  createHarnessCore,
  createInMemoryHarnessStorage,
  isJsonValue,
  iterateJson,
  resolveHarnessConfig,
  serializeCanonicalJson,
  serializeJson,
  validateToolArguments,
  type HarnessEvent,
  type HarnessTool,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
  type ObjectJsonSchema,
} from '../src/index.js'
import { persistedSession, text } from './support/harnessTestHelpers.js'

describe('Harness Core foundation', () => {
  it('keeps array elements in index order when the source enumerates them in reverse', () => {
    const reversed = new Proxy(['first', 'last'], { ownKeys: () => ['1', '0', 'length'] })
    expect(serializeJson(reversed)).toBe('["first","last"]')
    expect(cloneFrozenJsonValue(reversed)).toEqual(['first', 'last'])
  })

  it('pull-encodes large escaped Unicode strings with the exact native JSON representation', () => {
    const value = { text: 'a'.repeat(16_383) + '😀' + '\n"\\\u0000\ud800中文'.repeat(50_000), last: 'END_TAIL' }
    const chunks = [...iterateJson(value)]
    expect(chunks.join('')).toBe(JSON.stringify(value))
    expect(chunks.length).toBeGreaterThan(10)
    expect(Math.max(...chunks.map(chunk => chunk.length))).toBeLessThan(value.text.length)
    expect(JSON.parse(chunks.join(''))).toEqual(value)
  })

  it('encodes deep finite JSON iteratively while preserving normal wire escaping and canonical key order', () => {
    const json = '{"payload":' + '{"value":'.repeat(5_000) + '"leaf"' + '}'.repeat(5_000) + '}'
    const value = JSON.parse(json) as JsonObject
    expect(serializeJson(value)).toBe(json)
    expect(serializeCanonicalJson(value)).toBe(json)
    const mixed = { z: [null, true, -0, '中文😀\n"\\\ud800'], a: { key: 'value' } }
    expect(serializeJson(mixed)).toBe(JSON.stringify(mixed))
    expect(serializeCanonicalJson(mixed)).toBe(JSON.stringify({ a: mixed.a, z: mixed.z }))
  })

  it('rejects cycles, enumerable accessors, and sparse arrays across JSON validation, cloning, and serialization', () => {
    let reads = 0
    const accessor: Record<string, unknown> = {}
    Object.defineProperty(accessor, 'payload', {
      enumerable: true,
      get() {
        reads += 1
        return reads === 1 ? 'initially valid' : () => undefined
      },
    })
    expect(isJsonValue(accessor)).toBe(false)
    expect(() => cloneFrozenJsonValue(accessor as JsonObject)).toThrow(TypeError)
    expect(() => serializeJson(accessor as JsonObject)).toThrow(/data properties/u)
    expect(reads).toBe(0)

    const direct: Record<string, unknown> = {}
    direct.self = direct
    const outer: Record<string, unknown> = {}
    const inner: Record<string, unknown> = { outer }
    outer.inner = inner
    expect(isJsonValue(direct)).toBe(false)
    expect(isJsonValue(outer)).toBe(false)
    expect(() => cloneFrozenJsonValue(direct as JsonObject)).toThrow(TypeError)
    expect(() => cloneFrozenJsonValue(outer as JsonObject)).toThrow(TypeError)
    expect(() => serializeJson(direct as JsonObject)).toThrow(/cyclic/u)

    const sparse = new Array(2) as unknown[]
    sparse[1] = 'present'
    const sparseValue = { sparse } as unknown as JsonObject
    expect(isJsonValue(sparseValue)).toBe(false)
    expect(() => cloneFrozenJsonValue(sparseValue)).toThrow(TypeError)
  })

  it('preserves own __proto__ keys, omits undefined plain-object fields, and rejects undefined array entries', () => {
    const value = Object.create(null) as Record<string, unknown>
    Object.defineProperty(value, '__proto__', {
      configurable: true,
      enumerable: true,
      value: { polluted: true },
      writable: true,
    })
    value.label = 'safe'

    const clone = cloneFrozenJsonValue(value as JsonObject)
    expect(Object.hasOwn(clone, '__proto__')).toBe(true)
    expect(clone.__proto__).toEqual({ polluted: true })
    expect(Object.getPrototypeOf(clone)).toBe(Object.prototype)
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
    expect(Object.isFrozen(clone)).toBe(true)
    expect(Object.isFrozen(clone.__proto__)).toBe(true)

    const withOptional = { kept: 'ok', omitted: undefined, nested: { a: 1, b: undefined } } as unknown as JsonObject
    expect(isJsonValue(withOptional)).toBe(true)
    const cloned = cloneFrozenJsonValue(withOptional)
    expect(cloned).toEqual({ kept: 'ok', nested: { a: 1 } })
    expect(Object.hasOwn(cloned, 'omitted')).toBe(false)
    expect(cloneFrozenJsonValue(cloned)).toBe(cloned)
    expect(isJsonValue(['ok', undefined])).toBe(false)
  })

  it('uses one immutable provider-neutral default configuration and enforces in-memory CAS isolation', async () => {
    expect(Object.isFrozen(DEFAULT_HARNESS_CONFIG)).toBe(true)
    expect(Object.isFrozen(DEFAULT_HARNESS_CONFIG.transcript)).toBe(true)
    expect(Object.isFrozen(DEFAULT_HARNESS_CONFIG.context)).toBe(true)
    expect(resolveHarnessConfig().context.compactionMaxOutputTokens).toBeUndefined()
    expect(resolveHarnessConfig().context.retainRecentTokens).toBe(64_000)
    expect(resolveHarnessConfig().context.compactToRatio).toBeLessThan(
      resolveHarnessConfig().context.compactAtRatio,
    )
    expect(() => resolveHarnessConfig({ context: { compactToRatio: 0.9 } })).toThrow(/compactToRatio/)

    const storage = createInMemoryHarnessStorage()
    const first = persistedSession('session-1', [])
    await storage.save(first, null)
    const loaded = await storage.load(first.id)
    expect(loaded).toEqual(first)
    expect(loaded).not.toBe(first)

    await expect(storage.save({ ...first, revision: 1 }, null)).rejects.toBeInstanceOf(
      HarnessStorageConflictError,
    )
    await storage.save({ ...first, revision: 1, updatedAt: 2 }, 0)
    expect((await storage.load(first.id))?.revision).toBe(1)
  })

  it('validates the bounded object-schema dialect', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 2 },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
      },
    } as const

    expect(validateToolArguments(schema, { query: 'cardiology', limit: 3 })).toMatchObject({
      valid: true,
      issues: [],
      truncated: false,
    })
    const invalid = validateToolArguments(schema, { query: '', extra: true })
    expect(invalid.valid).toBe(false)
    if (!invalid.valid) {
      expect(invalid.issues.map((entry) => entry.code).sort()).toEqual([
        'additional_property',
        'min_length',
      ])
    }
  })
})

describe('restricted JSON Schema combinators', () => {
  const ADDITIONAL_PERMISSIONS_SCHEMA = {
    type: 'object',
    properties: {
      network: {
        type: 'object',
        properties: { enabled: { type: 'boolean' } },
        required: ['enabled'],
        additionalProperties: false,
      },
      file_system: {
        oneOf: [
          {
            type: 'object',
            properties: {
              read: { type: 'array', items: { type: 'string' } },
              write: { type: 'array', items: { type: 'string' } },
            },
            anyOf: [{ required: ['read'] }, { required: ['write'] }],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              entries: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    path: {
                      oneOf: [
                        {
                          type: 'object',
                          properties: {
                            type: { const: 'path' },
                            path: { type: 'string', minLength: 1 },
                          },
                          required: ['type', 'path'],
                          additionalProperties: false,
                        },
                        {
                          type: 'object',
                          properties: {
                            type: { const: 'glob_pattern' },
                            pattern: { type: 'string', minLength: 1 },
                          },
                          required: ['type', 'pattern'],
                          additionalProperties: false,
                        },
                      ],
                    },
                    access: { type: 'string', enum: ['read', 'write', 'deny'] },
                    missing_path_behavior: { const: 'skip' },
                  },
                  required: ['path', 'access'],
                  additionalProperties: false,
                },
              },
              glob_scan_max_depth: { type: 'integer', minimum: 1 },
            },
            required: ['entries'],
            additionalProperties: false,
          },
        ],
      },
    },
    anyOf: [{ required: ['network'] }, { required: ['file_system'] }],
    additionalProperties: false,
  } as const satisfies ObjectJsonSchema

  const COMMAND_SCHEMA = {
    type: 'object',
    properties: {
      cmd: { type: 'string', minLength: 1 },
      sandbox_permissions: {
        type: 'string',
        enum: ['use_default', 'require_escalated', 'with_additional_permissions'],
      },
      additional_permissions: ADDITIONAL_PERMISSIONS_SCHEMA,
    },
    required: ['cmd'],
    additionalProperties: false,
  } as const satisfies ObjectJsonSchema

  function definitionError(schema: unknown): SchemaDefinitionError {
    try {
      assertObjectJsonSchema(schema)
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaDefinitionError)
      return error as SchemaDefinitionError
    }
    throw new Error('Expected schema definition to be rejected.')
  }

  it('accepts and validates the nested command additional-permissions contract without weakening it', () => {
    expect(() => assertObjectJsonSchema(COMMAND_SCHEMA)).not.toThrow()
    expect(validateToolArguments(COMMAND_SCHEMA, {
      cmd: 'Get-ChildItem',
      sandbox_permissions: 'with_additional_permissions',
      additional_permissions: { file_system: { read: ['D:/reference'] } },
    }).valid).toBe(true)
    expect(validateToolArguments(COMMAND_SCHEMA, {
      cmd: 'Get-ChildItem',
      additional_permissions: {
        file_system: {
          entries: [{
            path: { type: 'glob_pattern', pattern: '**/*.md' },
            access: 'deny',
            missing_path_behavior: 'skip',
          }],
          glob_scan_max_depth: 4,
        },
      },
    }).valid).toBe(true)

    const emptyLegacyShape = validateToolArguments(COMMAND_SCHEMA, {
      cmd: 'Get-ChildItem',
      additional_permissions: { file_system: {} },
    })
    expect(emptyLegacyShape.valid).toBe(false)
    expect(emptyLegacyShape.issues).toContainEqual(expect.objectContaining({
      path: '/additional_permissions/file_system',
      code: 'one_of',
    }))
    expect(validateToolArguments(COMMAND_SCHEMA, {
      cmd: 'Get-ChildItem',
      additional_permissions: {
        file_system: { entries: [{ path: { type: 'path', pattern: '*' }, access: 'read' }] },
      },
    }).valid).toBe(false)
  })

  it('names mutually exclusive fields on failure without echoing values or simplifying mixed constraints', () => {
    const choice = {
      type: 'object', properties: { id: { type: 'string' }, path: { type: 'string' } },
      oneOf: [{ required: ['id'] }, { required: ['path'] }],
    } as const satisfies ObjectJsonSchema
    for (const [value, count] of [[{}, 'none'], [{ id: 'private', path: 'private' }, 'more than one']] as const) {
      expect(validateToolArguments(choice, value).issues).toEqual([{
        path: '', code: 'one_of', message: `specify exactly one of "id", "path" when supplying this object (found ${count})`,
      }])
    }
    expect(validateToolArguments(choice, { id: 'ok' }).valid).toBe(true)
    const mixed = { ...choice, oneOf: [{ required: ['id'], const: { id: 'fixed' } }, { required: ['path'] }] } as const
    expect(validateToolArguments(mixed, { id: 'other' }).issues[0]?.message).toBe('expected exactly one oneOf branch to match; matched none')
  })

  it('enforces oneOf, anyOf, and deep JSON const equality', () => {
    const oneOfSchema = {
      type: 'object',
      properties: { value: { oneOf: [{ const: 'overlap' }, { type: 'string', minLength: 1 }] } },
      required: ['value'],
      additionalProperties: false,
    } as const satisfies ObjectJsonSchema
    expect(validateToolArguments(oneOfSchema, { value: 'only-string' }).valid).toBe(true)
    expect(validateToolArguments(oneOfSchema, { value: 'overlap' }).issues).toContainEqual({
      path: '/value',
      code: 'one_of',
      message: 'expected exactly one oneOf branch to match; matched more than one',
    })
    expect(validateToolArguments(oneOfSchema, { value: 1 }).issues).toContainEqual({
      path: '/value',
      code: 'one_of',
      message: 'expected exactly one oneOf branch to match; matched none',
    })

    const anyOfSchema = {
      type: 'object',
      properties: {
        permissions: {
          type: 'object',
          properties: { read: { type: 'array', items: { type: 'string' } }, write: { type: 'array', items: { type: 'string' } } },
          anyOf: [{ required: ['read'] }, { required: ['write'] }],
          additionalProperties: false,
        },
      },
      required: ['permissions'],
      additionalProperties: false,
    } as const satisfies ObjectJsonSchema
    expect(validateToolArguments(anyOfSchema, { permissions: { read: [] } }).valid).toBe(true)
    expect(validateToolArguments(anyOfSchema, { permissions: { read: [], write: [] } }).valid).toBe(true)
    expect(validateToolArguments(anyOfSchema, { permissions: {} }).issues).toContainEqual({
      path: '/permissions',
      code: 'any_of',
      message: 'expected at least one anyOf branch to match',
    })

    const sharedConstantLeaf = { enabled: true }
    const constSchema = {
      type: 'object',
      properties: {
        payload: { const: { entries: [1, 'two', { enabled: true }], nullable: null } },
        zero: { const: 0 },
        shared: { const: { left: sharedConstantLeaf, right: sharedConstantLeaf } },
      },
      required: ['payload', 'zero', 'shared'],
      additionalProperties: false,
    } as const satisfies ObjectJsonSchema
    expect(validateToolArguments(constSchema, {
      payload: { nullable: null, entries: [1, 'two', { enabled: true }] },
      zero: -0,
      shared: { left: { enabled: true }, right: { enabled: true } },
    }).valid).toBe(true)
    expect(validateToolArguments(constSchema, {
      payload: { nullable: null, entries: [1, 'two', { enabled: false }] },
      zero: 0,
      shared: { left: { enabled: true }, right: { enabled: true } },
    }).issues).toContainEqual({
      path: '/payload',
      code: 'const',
      message: 'value does not deeply equal the required constant',
    })
  })

  it('fails closed on unknown keywords, invalid bounds, cycles, mutations, and explicit depth limits', () => {
    expect(definitionError({ type: 'object', properties: { value: { oneOf: [{ const: 'x', pattern: '^x$' }] } } }).path)
      .toBe('/properties/value/oneOf/0/pattern')
    expect(definitionError({ type: 'object', properties: { value: { oneOf: [] } } }).path)
      .toBe('/properties/value/oneOf')
    expect(definitionError({ type: 'object', properties: { value: { required: [] } } }).path)
      .toBe('/properties/value')

    const cyclicBranch: Record<string, unknown> = {}
    cyclicBranch.oneOf = [cyclicBranch]
    expect(definitionError({ type: 'object', properties: { value: cyclicBranch } }).path)
      .toBe('/properties/value/oneOf/0')

    const depthSchema = {
      type: 'object',
      properties: {
        payload: {
          type: 'object',
          properties: {
            nested: {
              type: 'object',
              properties: { value: { const: true } },
              required: ['value'],
              additionalProperties: false,
            },
          },
          required: ['nested'],
          additionalProperties: false,
        },
      },
      required: ['payload'],
      additionalProperties: false,
    } as const satisfies ObjectJsonSchema
    expect(validateToolArguments(depthSchema, { payload: { nested: { value: true } } }, { maxDepth: 1 }).issues).toContainEqual({
      path: '/payload/nested',
      code: 'max_depth',
      message: 'value exceeds the configured depth of 1',
    })

    const leaf = { type: 'string' }
    const mutableSchema = { type: 'object', properties: { value: leaf } }
    expect(() => assertObjectJsonSchema(mutableSchema)).not.toThrow()
    leaf.type = 'invalid'
    expect(() => assertObjectJsonSchema(mutableSchema)).toThrow(SchemaDefinitionError)
  })

  it('checks shared DAGs, deep trees, wide schemas/arrays iteratively, and honors diagnostic budgets', () => {
    let dagBranch: JsonSchema = { const: 'value' }
    for (let index = 0; index < 30; index += 1) dagBranch = { anyOf: [dagBranch, dagBranch] }
    const dagSchema = { type: 'object', properties: { value: dagBranch } } as const
    expect(validateToolArguments(dagSchema, { value: 'no-match' }).issues[0]?.code).toBe('any_of')
    expect(validateToolArguments(dagSchema, { value: 'value' }).valid).toBe(true)

    let left: JsonValue = { leaf: true }
    let right: JsonValue = { leaf: true }
    for (let index = 0; index < 30; index += 1) {
      left = { left, right: left }
      right = { left: right, right }
    }
    expect(validateToolArguments({ type: 'object', properties: { value: { const: right } } }, { value: left }).valid).toBe(true)

    let deepSchema: JsonSchema = { type: 'string' }
    let deepValue: JsonValue = 'leaf'
    for (let index = 0; index < 5_000; index += 1) {
      deepSchema = { type: 'object', properties: { next: deepSchema }, required: ['next'] }
      deepValue = { next: deepValue }
    }
    expect(validateToolArguments(deepSchema as ObjectJsonSchema, deepValue).valid).toBe(true)
    expect(validateToolArguments({ type: 'object', properties: { value: { const: deepValue } } }, { value: deepValue }).valid).toBe(true)
    let deepBranch: JsonSchema = { const: 'leaf' }
    for (let index = 0; index < 5_000; index += 1) deepBranch = { anyOf: [deepBranch] }
    expect(validateToolArguments({ type: 'object', properties: { value: deepBranch } }, { value: 'leaf' }).valid).toBe(true)

    const properties = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => ['field' + i, { type: 'string' as const }]))
    expect(validateToolArguments({ type: 'object', properties }, Object.fromEntries(Object.keys(properties).map(key => [key, 'value']))).valid).toBe(true)
    const branches = Array.from({ length: 100 }, (_, i) => ({ const: i }))
    for (const keyword of ['anyOf', 'oneOf'] as const) {
      const schema = { type: 'object', properties: { value: { [keyword]: branches } } } as ObjectJsonSchema
      expect(validateToolArguments(schema, { value: 99 }).valid).toBe(true)
      expect(validateToolArguments(schema, { value: 101 }).valid).toBe(false)
    }
    const arraySchema = { type: 'object', properties: { values: { type: 'array', items: { type: 'string' } } } } as const
    for (const length of [8_190, 8_191, 20_000]) {
      expect(validateToolArguments(arraySchema, { values: Array.from({ length }, () => 'value') }).valid).toBe(true)
    }
    expect(validateToolArguments(arraySchema, { values: [...Array.from({ length: 8_191 }, () => 'value'), 7] }).issues)
      .toEqual([{ path: '/values/8191', code: 'type', message: 'expected string' }])

    const invalidArray = { values: Array.from({ length: 100 }, () => false) }
    const complete = validateToolArguments(arraySchema, invalidArray)
    expect(complete).toMatchObject({ valid: false, truncated: false })
    expect(complete.issues).toHaveLength(100)
    expect(complete.issues[99]?.path).toBe('/values/99')
    const bounded = validateToolArguments(arraySchema, invalidArray, { maxIssues: 2 })
    expect(bounded).toMatchObject({ valid: false, truncated: true })
    expect(bounded.issues).toHaveLength(2)
  })
})

describe('JSON Schema Unicode string length', () => {
  const stringSchema = (length: Readonly<{ minLength?: number; maxLength?: number }>) => ({
    type: 'object' as const,
    properties: { value: { type: 'string' as const, ...length } },
    required: ['value'],
    additionalProperties: false as const,
  })

  it.each([
    ['', 0], ['中文', 2], ['😀', 1], ['e\u0301', 2], ['👩‍💻', 3], ['a😀中', 3],
  ] as const)('uses code points for %j, including combining sequences', (value, length) => {
    expect(validateToolArguments(stringSchema({ minLength: length, maxLength: length }), { value }).valid).toBe(true)
    expect(validateToolArguments(stringSchema({ minLength: length + 1 }), { value }).valid).toBe(false)
    if (length > 0) expect(validateToolArguments(stringSchema({ maxLength: length - 1 }), { value }).valid).toBe(false)
  })

  it.each([true, false])('enforces the caller constraint at tool planning and continues after feedback (valid=%s)', async valid => {
    let samples = 0
    let executions = 0
    const tool: HarnessTool = {
      name: 'inspect',
      inputSchema: stringSchema(valid ? { maxLength: 1 } : { minLength: 2 }),
      execute() { executions++; return { status: 'completed', content: [text('Accepted')] } },
    }
    const args: JsonObject = { value: '😀' }
    const core = createHarnessCore({
      tools: [tool],
      compactor: null,
      model: {
        async *stream(request) {
          if (++samples === 1) yield { type: 'tool_call', call: { id: 'inspect', name: tool.name, arguments: args, argumentsJson: JSON.stringify(args) } }
          else {
            expect(request.messages.find(message => message.toolResult?.callId === 'inspect')?.toolResult?.status).toBe(valid ? 'completed' : 'failed')
            yield { type: 'text_delta', delta: 'Continued after tool feedback.' }
          }
          yield { type: 'done' }
        },
      },
    })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: `tool-${valid}`, message: [text('Inspect')] })) events.push(event)
    expect(samples).toBe(2)
    expect(executions).toBe(valid ? 1 : 0)
    expect(events.at(-1)?.type).toBe('turn_completed')
  })

  it.each([true, false])('applies the same constraint to final output and persisted revalidation (valid=%s)', async valid => {
    const core = createHarnessCore({
      config: { retry: { maxAttempts: 1 } },
      model: {
        capabilities: { finalOutputJsonSchema: true, toolCalls: false, reasoning: false },
        async *stream() { yield { type: 'final_output', value: { value: '😀' } }; yield { type: 'done' } },
      },
    })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: `final-${valid}`,
      message: [text('Return the object')],
      finalOutput: { name: 'result', jsonSchema: stringSchema(valid ? { maxLength: 1 } : { minLength: 2 }) },
    })) events.push(event)
    expect(events.at(-1)?.type).toBe(valid ? 'turn_completed' : 'turn_failed')
    const session = await core.getSession(`final-${valid}`)
    const output = session?.messages.find(message => message.finalOutput)?.finalOutput
    if (valid) expect(output?.value).toEqual({ value: '😀' })
    else expect(output).toBeUndefined()
  })
})
