// SPDX-License-Identifier: MPL-2.0
import { assertObjectJsonSchema, validateObjectJsonSchema } from '@hongbaoshu/harness-core'
import { describe, expect, it } from 'vitest'

import type { RuntimeCapabilityEntry } from '../runtime/runtimeCapability'
import { BUILTIN_TOOL_MODEL_DEFINITIONS } from './builtinToolModelDefinitions'
import { CANONICAL_TOOL_REGISTRY, getCanonicalToolRegistryEntry } from './canonicalToolRegistry'
import {
  buildClarificationRequestFromToolArgs,
  buildClarificationResult,
  parseClarificationResponsePayload,
} from './clarification'
import {
  createDedicatedRuntimeToolParameters,
  DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE,
  listDedicatedRuntimeToolSchemaDefinitions,
  resolveDedicatedRuntimeToolSchemaDefinitionExact,
} from './dedicatedRuntimeToolSchema'
import { DESKTOP_BUILTIN_TOOL_MODEL_DEFINITIONS } from './desktopBuiltinToolModelDefinitions'
import {
  createMediaReadParameters,
  disabledMediaReadRoutes,
  resolveMediaReadRoute,
  supportsGoogleNativeFileSlicing,
} from './mediaRead'
import { createWebObservation } from './webObservation'

describe('portable tool model guidance and desktop supplements', () => {
  function withoutDescriptions(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutDescriptions)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'description').map(([key, entry]) => [key, withoutDescriptions(entry)]))
    }
    return value
  }

  it('carries every desktop built-in description into the canonical registry', () => {
    for (const [name, definition] of Object.entries(DESKTOP_BUILTIN_TOOL_MODEL_DEFINITIONS)) {
      expect(getCanonicalToolRegistryEntry(name)?.description, name).toBe(definition.description)
    }
  })

  it('describes automatic parent creation and no replacement for move on both surfaces', () => {
    for (const definitions of [BUILTIN_TOOL_MODEL_DEFINITIONS, DESKTOP_BUILTIN_TOOL_MODEL_DEFINITIONS]) {
      expect(definitions.file_move.description).toContain('Creates missing destination parent directories inside the workspace')
      expect(definitions.file_move.description).toContain('never overwrites an existing path')
    }
  })

  it('keeps desktop-only instructions out of both portable tool and argument descriptions', () => {
    for (const definition of Object.values(BUILTIN_TOOL_MODEL_DEFINITIONS)) {
      const wording = JSON.stringify({ description: definition.description, parameters: definition.createParameters() })
      expect(wording).not.toMatch(/hongbaoshu:\/\/|\bUNC\b|absolute|parent-relative|Runtime Gate|\bHost\b|run glob or grep|use grep|ripgrep|shell|run_command|recycle bin|UI undo/iu)
    }
  })

  it('preserves portable schemas while desktop adds file and retained-web arguments', () => {
    for (const name of Object.keys(BUILTIN_TOOL_MODEL_DEFINITIONS) as (keyof typeof BUILTIN_TOOL_MODEL_DEFINITIONS)[]) {
      const desktop = DESKTOP_BUILTIN_TOOL_MODEL_DEFINITIONS[name].createParameters()
      if (name === 'file_read') {
        const properties = desktop.properties as Record<string, unknown>
        expect(properties.detail).toMatchObject({ enum: ['auto', 'low', 'high', 'original'] })
        expect(properties.slice).toMatchObject({ properties: { pages: {}, spreadsheet: {} } })
        for (const key of ['column_offset', 'column_limit', 'source_version', 'notebook_image', 'ranges', 'detail', 'slice']) {
          expect(properties[key]).toBeDefined()
          delete properties[key]
        }
        const portable = BUILTIN_TOOL_MODEL_DEFINITIONS.file_read.createParameters().properties as Record<string, unknown>
        expect(properties.format).toMatchObject({ enum: expect.arrayContaining(['notebook', 'media']) })
        for (const key of ['format', 'start', 'length']) properties[key] = portable[key]
      }
      if (name === 'file_write') {
        const properties = desktop.properties as Record<string, unknown>
        expect(properties.source_attachment).toMatchObject({ type: 'string' })
        expect(desktop.required).toEqual(['path'])
        delete properties.source_attachment
        delete properties.create_only
        desktop.required = ['path', 'content']
      }
      if (name === 'file_edit') {
        const properties = desktop.properties as Record<string, unknown>
        expect(desktop.oneOf).toBeUndefined()
        expect(properties.patch).toBeUndefined()
        expect(properties.notebook).toBeUndefined()
        expect(desktop.required).toEqual(['path', 'edits'])
      }
      if (name === 'glob_files') {
        const properties = desktop.properties as Record<string, unknown>
        expect(properties.preview).toMatchObject({ enum: ['recent', 'by_directory'] })
        delete properties.preview
        expect(desktop.required).toBeUndefined()
        desktop.required = ['pattern']
      }
      if (name === 'search_files') {
        const properties = desktop.properties as Record<string, unknown>
        expect(properties.multiline).toMatchObject({ type: 'boolean' })
        delete properties.multiline
        expect(properties.output_mode).toMatchObject({ type: 'string', enum: ['content', 'files_with_matches', 'count'] })
        expect(properties.page_size).toMatchObject({ type: 'integer', minimum: 1 })
        expect(properties.column_limit).toMatchObject({ type: 'integer', minimum: 1 })
        delete properties.page_size
        delete properties.column_limit
        expect(desktop.required).toBeUndefined()
        desktop.required = ['pattern']
        expect(properties.count_unit).toMatchObject({ enum: ['lines', 'matches'] })
        delete properties.count_unit
        delete properties.output_mode
      }
      if (name === 'web_fetch') {
        const properties = desktop.properties as Record<string, unknown>
        expect(properties.cursor).toMatchObject({ type: 'string' })
        expect(properties.timeoutMs).toMatchObject({ type: 'integer', minimum: 1 })
        expect(desktop.required).toEqual(['url'])
        delete properties.cursor
        delete properties.timeoutMs
      }
      if (name === 'web_search') {
        const properties = desktop.properties as Record<string, unknown>
        expect(desktop.required).toBeUndefined()
        expect(properties.type).toMatchObject({ enum: ['text', 'text_to_image', 'image_to_image'] })
        expect(properties.image).toMatchObject({
          type: 'object', additionalProperties: false,
          properties: { url: { type: 'string' }, base64: { type: 'string' }, region: { properties: {
            x_min: { minimum: 0 }, x_max: { maximum: 1 }, y_min: { minimum: 0 }, y_max: { maximum: 1 },
          } } },
        })
        delete properties.type
        delete properties.image
        desktop.required = ['query']
        expect(properties.page).toMatchObject({ type: 'integer', minimum: 0, maximum: 9 })
        expect(properties.timeoutMs).toMatchObject({ type: 'integer', minimum: 1 })
        delete properties.page
        delete properties.timeoutMs
      }
      expect(withoutDescriptions(desktop), name)
        .toEqual(withoutDescriptions(BUILTIN_TOOL_MODEL_DEFINITIONS[name].createParameters()))
    }
  })

  it('does not let desktop parameter decoration change a subsequent portable schema', () => {
    const before = BUILTIN_TOOL_MODEL_DEFINITIONS.file_move.createParameters()
    DESKTOP_BUILTIN_TOOL_MODEL_DEFINITIONS.file_move.createParameters()
    expect(BUILTIN_TOOL_MODEL_DEFINITIONS.file_move.createParameters()).toEqual(before)
  })
})

describe('media generation tools', () => {
  it('keeps GIF frame controls optional, typed and bounded on the image tool', () => {
    const schema = createDedicatedRuntimeToolParameters({ kind: 'builtin.tool', name: 'generate_image' } as RuntimeCapabilityEntry)
    assertObjectJsonSchema(schema)
    const accepts = (fields: Record<string, unknown>) => validateObjectJsonSchema(schema, { prompt: 'Loop', ...fields }).valid
    expect(accepts({})).toBe(true)
    expect(accepts({ outputFormat: 'svg' })).toBe(true)
    expect(accepts({ outputFormat: 'gif', frameCount: 2, frameDurationMs: 2000 })).toBe(true)
    expect(accepts({ outputPath: 'animation.gif', frameCount: 16, frameDurationMs: 20 })).toBe(true)
    for (const fields of [{ frameCount: 1 }, { frameCount: 2.5 }, { frameCount: 17 }, { frameDurationMs: 19 }, { frameDurationMs: 2001 }]) {
      expect(accepts({ outputFormat: 'gif', ...fields })).toBe(false)
    }
  })

  it.each([
    ['generate_image', 'hbs-image-generation'],
    ['generate_video', 'hbs-video-generation'],
    ['generate_audio', 'hbs-audio-generation'],
    ['generate_3d', 'hbs-3d-generation'],
  ])('links %s to its on-demand guide in the tool definition', (name, guide) => {
    expect(getCanonicalToolRegistryEntry(name)?.description).toContain(guide)
  })
})

describe('dedicated runtime MCP tool schema', () => {
  function mcpCapability(inputSchema: Record<string, unknown>): RuntimeCapabilityEntry {
    return {
      kind: 'mcp.tool',
      name: 'external_tool',
      inputSchema,
    } as unknown as RuntimeCapabilityEntry
  }

  it('resolves every dedicated catalog reference to the authoritative parameter factory', () => {
    for (const entry of CANONICAL_TOOL_REGISTRY) {
      if (entry.schema?.schemaSource !== DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE) continue
      const definition = resolveDedicatedRuntimeToolSchemaDefinitionExact(entry.schema.toolName)
      expect(definition, entry.logicalName).toMatchObject(entry.schema)
      expect(createDedicatedRuntimeToolParameters({ kind: 'builtin.tool', name: entry.logicalName } as RuntimeCapabilityEntry))
        .toEqual(definition!.createParameters())
    }
  })

  it.each(['browser', 'present_browser'])('requires the installed Host definition for %s instead of emitting an empty schema', name => {
    expect(() => createDedicatedRuntimeToolParameters({ kind: 'builtin.tool', name } as RuntimeCapabilityEntry)).toThrow('browser_tool_schema_requires_installed_plugin')
  })

  it('canonicalizes external object keys while preserving array order', () => {
    const first = createDedicatedRuntimeToolParameters(mcpCapability({
      type: 'object',
      required: ['zeta', 'alpha'],
      properties: {
        zeta: { description: 'Last key', type: 'string' },
        alpha: { type: 'number', description: 'First key' },
      },
    }))
    const second = createDedicatedRuntimeToolParameters(mcpCapability({
      properties: {
        alpha: { description: 'First key', type: 'number' },
        zeta: { type: 'string', description: 'Last key' },
      },
      required: ['zeta', 'alpha'],
      type: 'object',
    }))

    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    expect(first.required).toEqual(['zeta', 'alpha'])
  })

  it('produces Harness Core valid ObjectJsonSchemas without oneOf across every dedicated runtime tool', () => {
    for (const definition of listDedicatedRuntimeToolSchemaDefinitions()) {
      const schema = definition.createParameters()
      expect(() => assertObjectJsonSchema(schema), definition.toolName).not.toThrow()
      expect(JSON.stringify(schema), definition.toolName).not.toContain('"oneOf"')
    }
  })

  it('validates file_read media format and multimodal slicing controls against its ObjectJsonSchema', () => {
    const schema = createDedicatedRuntimeToolParameters({
      kind: 'builtin.tool',
      name: 'file_read',
    } as RuntimeCapabilityEntry)
    assertObjectJsonSchema(schema)

    expect(validateObjectJsonSchema(schema, {
      path: 'docs/report.pdf',
      format: 'media',
      detail: 'high',
      slice: {
        pages: {
          start_page: 1,
          end_page: 4,
          content_layers: ['page_text', 'page_image'],
        },
      },
    })).toMatchObject({ valid: true, issues: [] })

    expect(validateObjectJsonSchema(schema, {
      path: 'sheets/budget.xlsx',
      format: 'media',
      slice: {
        spreadsheet: {
          sheet_index: 1,
          visible_cells: 'A1:F20',
          content_layers: ['data', 'formulas'],
        },
      },
    })).toMatchObject({ valid: true, issues: [] })

    expect(validateObjectJsonSchema(schema, {
      path: 'clips/demo.mp4',
      format: 'media',
      slice: {
        video: {
          start_offset_seconds: 5,
          end_offset_seconds: 30,
          fps: 1,
          content_layers: ['frames', 'transcript'],
          processing: 'agentic',
        },
      },
    }).valid).toBe(false)

    expect(validateObjectJsonSchema(schema, {
      path: 'docs/report.pdf',
      format: 'media',
      slice: {
        pages: {
          start_page: 0,
        },
      },
    }).valid).toBe(false)
  })
})

describe('clarification response boundary', () => {
  it('preserves complete question and option text including surrounding whitespace', () => {
    const longText = '  开头\n' + '完整问题、选项和说明🌏\n'.repeat(200) + '结尾  '
    const built = buildClarificationRequestFromToolArgs('long-question', {
      questions: [{ key: 'q', title: longText, prompt: longText, options: [{ id: 'yes', label: longText, description: longText }] }],
    })
    expect(built).toMatchObject({ ok: true, request: { questions: [{ title: longText, prompt: longText, options: [{ label: longText, description: longText }] }] } })
    if (!built.ok) throw new Error(built.reason)
    expect(buildClarificationResult({ request: built.request, status: 'submitted', answers: { q: { optionIds: ['yes'] } } }).projection).toContain(longText)
  })

  it('rejects excessive question and option counts without dropping later entries', () => {
    expect(buildClarificationRequestFromToolArgs('questions', {
      questions: Array.from({ length: 5 }, () => ({ prompt: 'Question' })),
    })).toEqual({ ok: false, reason: 'too_many_questions' })
    expect(buildClarificationRequestFromToolArgs('options', {
      prompt: 'Question',
      options: Array.from({ length: 5 }, () => ({ label: 'Option' })),
    })).toEqual({ ok: false, reason: 'too_many_options' })
    expect(buildClarificationRequestFromToolArgs('exact', {
      questions: Array.from({ length: 4 }, () => ({ prompt: 'Question', options: Array.from({ length: 4 }, () => ({ label: 'Option' })) })),
    }).ok).toBe(true)
  })

  it('preserves a long multiline Unicode answer through admission, settlement and model projection', () => {
    const otherText = '  开头\n' + '多行需求：保留空格、路径 F:\\project\\main.ts 和表情 🌏。\n'.repeat(2_000) + '\n结尾  '
    const built = buildClarificationRequestFromToolArgs('long-answer', {
      questions: [{ key: 'details', prompt: '请补充完整需求。' }],
    })
    if (!built.ok) throw new Error(built.reason)
    const payload = parseClarificationResponsePayload({
      requestId: 'long-answer',
      status: 'submitted',
      answers: { details: { otherText } },
    })
    expect(payload?.answers?.details.otherText === otherText).toBe(true)
    const result = buildClarificationResult({
      request: built.request,
      status: 'submitted',
      answers: payload?.answers,
    })
    expect(result.answers.details?.otherText === otherText).toBe(true)
    expect(result.projection.includes(otherText)).toBe(true)
  })

  it('preserves ordinary diagnostic text in questions, options and submitted answers', () => {
    const firstPath = 'F:\\workspace\\a.ts'
    const secondPath = '/home/user/project/b.ts'
    const prompt = 'Inspect ' + firstPath + ' after ECONNREFUSED at 192.168.1.10?'
    const description = 'Compare abcdef0123456789abcdef0123456789abcdef0123'
    const built = buildClarificationRequestFromToolArgs('request-1', {
      questions: [{
        key: 'target',
        title: firstPath,
        prompt,
        options: [{ id: 'a', label: firstPath, description }, { id: 'b', label: secondPath }],
      }],
    })
    expect(built.ok).toBe(true)
    if (!built.ok) throw new Error(built.reason)
    expect(built.request.questions[0]).toMatchObject({
      title: firstPath,
      prompt,
      options: [{ id: 'a', label: firstPath, description }, { id: 'b', label: secondPath }],
    })
    const otherText = 'Use 192.168.1.10 and commit abcdef0123456789abcdef0123456789abcdef0123; EACCES is the error.'
    const result = buildClarificationResult({
      request: built.request,
      status: 'submitted',
      answers: { target: { optionIds: ['b'], otherText } },
    })
    expect(result.answers.target).toEqual({ optionIds: ['b'], otherText })
    expect(result.projection).toContain(secondPath)
    expect(result.projection).toContain(otherText)
  })

  it('drops benign unknown fields while rejecting prototype-pollution keys', () => {
    const built = buildClarificationRequestFromToolArgs('request-1', {
      questions: [{ prompt: 'Which file?', command: 'echo not-an-execution-request', path: 'src/index.ts' }],
    })
    expect(built).toEqual({
      ok: true,
      request: {
        id: 'request-1',
        source: 'clarify',
        questions: [{
          key: 'q-0',
          title: 'Which file?',
          prompt: 'Which file?',
          multiSelect: false,
          allowOther: true,
          options: [],
        }],
      },
    })
    const pollutedQuestion = JSON.parse('{"prompt":"Which file?","__proto__":{"polluted":true}}')
    expect(buildClarificationRequestFromToolArgs('request-2', {
      questions: [pollutedQuestion],
    })).toEqual({ ok: false, reason: 'forbidden_field' })
  })

  it('projects a bounded response and drops unknown fields', () => {
    expect(parseClarificationResponsePayload({
      requestId: 'request-1',
      status: 'submitted',
      answers: {
        audience: {
          optionIds: ['maintainers'],
          otherText: 'reviewers',
          ignored: true,
        },
      },
      internal: 'not projected',
    })).toEqual({
      requestId: 'request-1',
      status: 'submitted',
      answers: {
        audience: {
          optionIds: ['maintainers'],
          otherText: 'reviewers',
        },
      },
    })
  })

  it('rejects malformed and unbounded responses', () => {
    expect(parseClarificationResponsePayload(null)).toBeNull()
    expect(parseClarificationResponsePayload({ requestId: '', status: 'submitted' })).toBeNull()
    expect(parseClarificationResponsePayload({ requestId: 'request-1', status: 'approved' })).toBeNull()
    expect(parseClarificationResponsePayload({
      requestId: 'request-1',
      status: 'submitted',
      answers: {
        question: { optionIds: ['a', 'b', 'c', 'd', 'e'] },
      },
    })).toBeNull()
  })

  it.each([
    ['oversized request id', { requestId: 'r'.repeat(257), status: 'submitted' }],
    ['non-record answers', { requestId: 'request-1', status: 'submitted', answers: [] }],
    ['too many questions', {
      requestId: 'request-1',
      status: 'submitted',
      answers: Object.fromEntries(Array.from({ length: 5 }, (_, index) => [
        `q-${index}`,
        { optionIds: [] },
      ])),
    }],
    ['unsafe question key', {
      requestId: 'request-1',
      status: 'submitted',
      answers: { 'question key': { optionIds: [] } },
    }],
    ['non-record answer', {
      requestId: 'request-1',
      status: 'submitted',
      answers: { question: 'answer' },
    }],
    ['non-array option ids', {
      requestId: 'request-1',
      status: 'submitted',
      answers: { question: { optionIds: 'a' } },
    }],
    ['oversized option id', {
      requestId: 'request-1',
      status: 'submitted',
      answers: { question: { optionIds: ['a'.repeat(41)] } },
    }],
    ['non-string other text', {
      requestId: 'request-1',
      status: 'submitted',
      answers: { question: { otherText: 42 } },
    }],
    ['non-plain response', new Date()],
    ['prototype key', {
      requestId: 'request-1',
      status: 'submitted',
      answers: JSON.parse('{"__proto__":{"optionIds":[]}}'),
    }],
  ])('rejects %s', (_label, payload) => {
    expect(parseClarificationResponsePayload(payload)).toBeNull()
  })

  it('replaces reserved question and option identifiers before rendering', () => {
    const result = buildClarificationRequestFromToolArgs('request-1', {
      questions: [{
        key: 'constructor',
        prompt: 'Choose one',
        options: [{ id: '__proto__', label: 'Yes' }],
      }],
    })

    expect(result).toMatchObject({
      ok: true,
      request: {
        questions: [{
          key: 'q-0',
          options: [{ id: 'opt-0' }],
        }],
      },
    })
  })
})

describe('media_read declaration and route', () => {
  it('registers one reader and keeps native callbacks and preferences outside the catalog', () => {
    expect(getCanonicalToolRegistryEntry('media_read')).toMatchObject({ wireName: 'media_read', actionKind: 'read', nativeDispatchable: true })
    expect(getCanonicalToolRegistryEntry('video_read')).toBeUndefined()
    expect(getCanonicalToolRegistryEntry('media_read:openai')).toBeUndefined()
    expect(disabledMediaReadRoutes({ media_read: false, 'media_read:google': false })).toEqual(['google'])
    expect(disabledMediaReadRoutes({ media_read: false })).toEqual([])
    const common = createMediaReadParameters('openai')
    const gemini = createMediaReadParameters('google')
    assertObjectJsonSchema(common)
    assertObjectJsonSchema(gemini)
    const media = { path: 'intro.mp4', start_sec: 2.5, tracks: ['video'] }
    expect(validateObjectJsonSchema(common, media).valid).toBe(true)
    expect(validateObjectJsonSchema(common, { ...media, fps: 5 }).valid).toBe(false)
    expect(validateObjectJsonSchema(gemini, { ...media, fps: 5 }).valid).toBe(true)
  })

  it('requires the official Astra responses route and no custom adapter', () => {
    const route = { providerName: 'openai-responses', provider: 'openai', model: 'gpt-6.3-astra' }
    expect(resolveMediaReadRoute(route)).toBe('openai')
    expect(resolveMediaReadRoute({ ...route, baseUrl: 'https://eu.api.openai.com/v1' })).toBe('openai')
    for (const change of [
      { baseUrl: 'https://example.invalid/v1' },
      { provider: 'openai-codex' },
      { providerName: 'openai-chat-completions' },
      { protocolAdapterId: 'custom' },
      { model: 'gpt-6.2-astra' },
    ]) {
      expect(resolveMediaReadRoute({ ...route, ...change })).toBeUndefined()
    }
  })

  it.each(['gemini-3-flash-preview', 'google/gemini-3.1-pro-preview', 'gemini-4-argon', 'gemini-4-argon-cyber-permissive'])(
    'keeps document support separate from Vertex audio/video for %s',
    model => {
      const route = { providerName: 'google-generate-content', model }
      expect(supportsGoogleNativeFileSlicing(model)).toBe(true)
      expect(resolveMediaReadRoute({ ...route, provider: 'google-vertex' })).toBeUndefined()
      expect(resolveMediaReadRoute({ ...route, provider: 'google' })).toBe('google')
    },
  )

  it.each(['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen'])('allows native Vertex media for %s', model => {
    expect(resolveMediaReadRoute({ providerName: 'google-generate-content', provider: 'google-vertex', model })).toBe('google')
  })
})

describe('web observation timestamp normalization', () => {
  it.each([
    ['Asia/Hong_Kong', '2026-10-21T21:15:51.218Z', '2026-10-22T05:15:51.218+08:00'],
    ['America/Los_Angeles', '2026-10-22T01:15:51.218Z', '2026-10-21T18:15:51.218-07:00'],
    ['UTC', '2026-10-21T21:15:51.218Z', '2026-10-21T21:15:51.218+00:00'],
  ])('labels the same capture in %s without losing its UTC instant', (timeZone, capturedAt, localTime) => {
    const observation = createWebObservation({ source: 'http_response', representation: 'extracted_html', url: 'https://example.org/page', capturedAt, timeZone })
    expect(observation).toMatchObject({ capturedAt, localTime, timeZone })
    expect(Date.parse(observation.localTime)).toBe(Date.parse(capturedAt))
  })
})
