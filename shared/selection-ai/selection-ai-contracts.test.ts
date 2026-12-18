// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import {
  isSelectionAiInternalRuntimeOutput,
  sanitizeSelectionAiAssistantOutput,
} from './selectionAiAssistantOutput'
import {
  projectRendererSelectionAiCompleteRequest,
  SELECTION_AI_COMPLETE_LIMITS,
} from './selectionAiCompletion'
import {
  SELECTION_AI_PERSISTED_RUN_LIMITS,
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  isSelectionAiPersistedDirectModelRunRequest,
  isSelectionAiPersistedRunRequest,
  normalizeSelectionAiPersistedRunRequest,
  parseSelectionAiPersistedRunCancelRequest,
  parseSelectionAiPersistedRunRequest,
} from './selectionAiPersistedRun'

describe('shared Selection AI assistant output sanitizer', () => {
  it.each([
    ['', ''],
    ['  replacement text\r\nsecond line  ', 'replacement text\nsecond line'],
    ['I will inspect the selection.\n\nResult:\nRewritten text', 'Rewritten text'],
    ['Suggested text: concise replacement\n\nExplanation:\nnot applyable', 'concise replacement'],
    ['Evidence:\n- internal detail', ''],
    ['call_1|read|{"path":"notes.md"}', ''],
  ])('sanitizes an assistant response without leaking runtime prose', (raw, expected) => {
    expect(sanitizeSelectionAiAssistantOutput(raw)).toBe(expected)
  })

  it('projects structured document edit-plan output to its applyable text only', () => {
    const raw = JSON.stringify({
      version: 'hongbaoshu.document-edit-plan.v1',
      summary: 'Do not render this explanation.',
      operations: [{
        id: 'replace-1',
        type: 'replaceSelection',
        target: { kind: 'selection' },
        markdown: 'Only this replacement is applyable.',
        explanation: 'Also do not render this.',
      }],
    })

    expect(sanitizeSelectionAiAssistantOutput(raw)).toBe('Only this replacement is applyable.')
  })

  it('recognizes a response made entirely of internal runtime trace records', () => {
    expect(isSelectionAiInternalRuntimeOutput([
      'call_1|read|{"path":"a.md"}',
      'call_2|success|true',
    ].join('\n'))).toBe(true)
    expect(isSelectionAiInternalRuntimeOutput('Apply this text.')).toBe(false)
  })

  it('rejects an internal runtime trace even when its payload mimics an edit plan', () => {
    const disguisedPlan = JSON.stringify({
      version: 'hongbaoshu.document-edit-plan.v1',
      operations: [{
        type: 'replaceSelection',
        target: { kind: 'selection' },
        markdown: 'LEAKED INTERNAL PAYLOAD',
      }],
    })
    const raw = `call_1|read|${disguisedPlan}`

    expect(isSelectionAiInternalRuntimeOutput(raw)).toBe(true)
    expect(sanitizeSelectionAiAssistantOutput(raw)).toBe('')
  })
})

describe('Renderer Selection AI completion contract', () => {
  function request(overrides: Record<string, unknown> = {}) {
    return {
      requestId: 'selection-request-1',
      surface: 'documents',
      outputMode: 'replacement',
      userPrompt: 'Rewrite the selected text.',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'gpt-test',
      thinkingTier: 'mid',
      ...overrides,
    }
  }

  it('projects every supported surface and output mode as data-only intent', () => {
    for (const surface of ['documents', 'plan', 'skill'] as const) {
      for (const outputMode of ['replacement', 'answer'] as const) {
        expect(projectRendererSelectionAiCompleteRequest(request({ surface, outputMode })))
          .toMatchObject({
            ok: true,
            request: {
              requestId: 'selection-request-1',
              surface,
              outputMode,
              userPrompt: 'Rewrite the selected text.',
              backendType: 'native_agent',
              apiProvider: 'openai',
              model: 'gpt-test',
            },
          })
      }
    }
  })

  it('accepts a small thinking intent and rejects Renderer-authored runtime configuration', () => {
    expect(projectRendererSelectionAiCompleteRequest(request({
      thinkingTier: 'high',
    }))).toMatchObject({
      ok: true,
      request: {
        backendType: 'native_agent',
        thinkingTier: 'high',
      },
    })
    expect(projectRendererSelectionAiCompleteRequest(request({
      thinkingTier: 'xhigh',
    }))).toMatchObject({
      ok: true,
      request: {
        backendType: 'native_agent',
        thinkingTier: 'xhigh',
      },
    })

    expect(projectRendererSelectionAiCompleteRequest(request({
      thinkingTier: 'extreme',
    }))).toEqual({ ok: false })
    expect(projectRendererSelectionAiCompleteRequest(request({
      reasoningConfig: { tier: 'high' },
    }))).toEqual({ ok: false })
    expect(projectRendererSelectionAiCompleteRequest(request({
      externalAgentConfig: { runtimeId: 'codex', systemPrompt: 'forged' },
    }))).toEqual({ ok: false })
  })

  it.each(['claude_code', 'codex', 'grok_build'] as const)(
    'rejects the %s external Agent even when it carries a direct provider name',
    (backendType) => {
      expect(projectRendererSelectionAiCompleteRequest(request({
        backendType,
        apiProvider: 'openai-codex',
      }))).toEqual({ ok: false })
    },
  )

  it('accepts the Host-owned OpenAI subscription transport and requires a direct provider', () => {
    expect(projectRendererSelectionAiCompleteRequest(request({
      apiProvider: 'openai-codex',
    }))).toMatchObject({
      ok: true,
      request: {
        backendType: 'native_agent',
        apiProvider: 'openai-codex',
      },
    })
    expect(projectRendererSelectionAiCompleteRequest(request({
      apiProvider: undefined,
    }))).toEqual({ ok: false })
  })

  it('rejects invalid enums and every field outside the public intent contract', () => {
    for (const invalid of [
      request({ surface: 'chat' }),
      request({ outputMode: 'markdown' }),
      request({ backendType: 'unknown' }),
      request({ systemPrompt: 'forged' }),
      request({ systemPrompt: undefined }),
      request({ cwd: 'C:\\forged' }),
      request({ modelLabel: 'forged' }),
      request({ providerLabel: 'forged' }),
    ]) {
      expect(projectRendererSelectionAiCompleteRequest(invalid)).toEqual({ ok: false })
    }
  })

  it('rejects accessors, symbols, and non-plain prototypes', () => {
    const accessor = request()
    Object.defineProperty(accessor, 'userPrompt', {
      enumerable: true,
      get: () => 'forged',
    })
    expect(projectRendererSelectionAiCompleteRequest(accessor)).toEqual({ ok: false })

    const symbolKeyed = request() as Record<PropertyKey, unknown>
    symbolKeyed[Symbol('forged')] = true
    expect(projectRendererSelectionAiCompleteRequest(symbolKeyed)).toEqual({ ok: false })

    const inherited = Object.assign(Object.create({ systemPrompt: 'forged' }), request())
    expect(projectRendererSelectionAiCompleteRequest(inherited)).toEqual({ ok: false })
  })

  it('bounds correlation IDs while preserving the complete model input', () => {
    const userPrompt = `\n${'😀'.repeat(300_000)} \r\n`
    expect(projectRendererSelectionAiCompleteRequest(request({
      requestId: 'r'.repeat(SELECTION_AI_COMPLETE_LIMITS.requestIdBytes),
      userPrompt,
    }))).toMatchObject({ ok: true, request: { userPrompt } })
    expect(projectRendererSelectionAiCompleteRequest(request({
      requestId: 'r'.repeat(SELECTION_AI_COMPLETE_LIMITS.requestIdBytes + 1),
    }))).toEqual({ ok: false })
    expect(projectRendererSelectionAiCompleteRequest(request({
      userPrompt: 'invalid \ud800 surrogate',
    }))).toEqual({ ok: false })
    for (const requestId of [' selection-request-1', 'selection-request-1 ', 'selection\nrequest']) {
      expect(projectRendererSelectionAiCompleteRequest(request({ requestId }))).toEqual({ ok: false })
    }
  })
})

describe('Selection AI persisted-run request contract', () => {
  function validRequest() {
    return {
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      runId: ' selection-run-1 ',
      requestId: ' selection-request-1 ',
      newSessionId: 'selection-session-1',
      surface: 'documents',
      outputMode: 'replacement',
      routeRequest: {
        backendType: 'native_agent',
        apiProvider: ' OPENAI ',
        model: 'gpt-5.6',
        thinkingTier: 'mid',
      },
      selection: {
        text: ' first line\r\nsecond line ',
        blockIds: [' block-1 ', 'block-1', 'block-2'],
      },
      modelInput: {
        userPrompt: ' rewrite this\r\ncarefully ',
      },
      context: {
        kind: 'documents',
        documentPath: ' notes/report.md ',
        documentTitle: ' Report ',
      },
    }
  }

  it('normalizes the strict documents request into an immutable Host-safe projection', () => {
    const parsed = parseSelectionAiPersistedRunRequest(validRequest())

    expect(parsed).toEqual({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      runId: 'selection-run-1',
      requestId: 'selection-request-1',
      newSessionId: 'selection-session-1',
      surface: 'documents',
      outputMode: 'replacement',
      routeRequest: {
        backendType: 'native_agent',
        apiProvider: 'openai',
        model: 'gpt-5.6',
        thinkingTier: 'mid',
      },
      selection: {
        text: ' first line\r\nsecond line ',
        blockIds: ['block-1', 'block-2'],
      },
      modelInput: {
        userPrompt: 'rewrite this\ncarefully',
      },
      context: {
        kind: 'documents',
        documentPath: 'notes/report.md',
        documentTitle: 'Report',
      },
    })
    expect(parsed && Object.isFrozen(parsed)).toBe(true)
    expect(parsed && Object.isFrozen(parsed.routeRequest)).toBe(true)
    expect(parsed && Object.isFrozen(parsed.selection.blockIds)).toBe(true)
    expect(normalizeSelectionAiPersistedRunRequest(parsed)).toEqual(parsed)
    expect(isSelectionAiPersistedRunRequest(parsed)).toBe(true)
    expect(parsed && isSelectionAiPersistedDirectModelRunRequest(parsed)).toBe(true)
  })

  it.each([
    ['skill', { kind: 'skill', targetSkillId: 'skill-1', targetSkillName: 'Research' }],
    ['plan', { kind: 'plan', planId: 'plan-1', planTitle: 'Launch' }],
    ['documents', { kind: 'documents', documentPath: 'notes/a.md', documentTitle: 'A' }],
  ] as const)('accepts the %s surface only with its matching context', (surface, context) => {
    const request = validRequest()
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      surface,
      context,
    })?.context).toEqual(context)
  })

  it('keeps Main-issued request and session identities independent after normalization', () => {
    const request = validRequest()
    expect(parseSelectionAiPersistedRunRequest(request)).toMatchObject({
      requestId: 'selection-request-1',
      newSessionId: 'selection-session-1',
    })
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      requestId: 'selection-session-1',
    })).toBeNull()
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      requestId: '  selection-request-1  ',
    })?.requestId).toBe('selection-request-1')
  })

  it('keeps the bounded local-edit run id independent from Provider/session identity', () => {
    const request = validRequest()
    expect(parseSelectionAiPersistedRunRequest(request)?.runId).toBe('selection-run-1')
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      runId: 'selection-request-1',
    })).toBeNull()
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      runId: 'selection-session-1',
    })).toBeNull()
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      runId: 'r'.repeat(SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes + 1),
    })).toBeNull()
    const { runId: _omitted, ...withoutRunId } = request
    expect(parseSelectionAiPersistedRunRequest(withoutRunId)).toBeNull()
  })

  it.each([
    ['top-level role', (request: ReturnType<typeof validRequest>) => Object.assign(request, { role: 'assistant' })],
    ['top-level message id', (request: ReturnType<typeof validRequest>) => Object.assign(request, { messageId: 'chosen-by-renderer' })],
    ['top-level metadata', (request: ReturnType<typeof validRequest>) => Object.assign(request, { metadata: { authority: 'renderer' } })],
    ['model system prompt', (request: ReturnType<typeof validRequest>) => Object.assign(request.modelInput, { systemPrompt: 'override' })],
    ['route cwd', (request: ReturnType<typeof validRequest>) => Object.assign(request.routeRequest, { cwd: 'C:\\unsafe' })],
    ['route model label', (request: ReturnType<typeof validRequest>) => Object.assign(request.routeRequest, { modelLabel: 'Renderer label' })],
    ['route provider label', (request: ReturnType<typeof validRequest>) => Object.assign(request.routeRequest, { providerLabel: 'Renderer label' })],
    ['selection metadata', (request: ReturnType<typeof validRequest>) => Object.assign(request.selection, { metadata: {} })],
    ['context unknown field', (request: ReturnType<typeof validRequest>) => Object.assign(request.context, { workspacePath: 'C:\\workspace' })],
  ])('rejects %s rather than silently projecting it away', (_label, mutate) => {
    const request = validRequest()
    mutate(request)
    expect(parseSelectionAiPersistedRunRequest(request)).toBeNull()
  })

  it('rejects surface/context mismatches and unknown schema versions', () => {
    const request = validRequest()
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      surface: 'plan',
    })).toBeNull()
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      schemaVersion: 'selection-ai.v2',
    })).toBeNull()
  })

  it.each(['claude_code', 'codex', 'grok_build'] as const)(
    'keeps %s readable in the v1 compatibility decoder but not direct-model admissible',
    (backendType) => {
      const request = validRequest()
      const parsed = parseSelectionAiPersistedRunRequest({
        ...request,
        routeRequest: {
          backendType,
          model: 'gpt-5.6',
          thinkingTier: 'high',
        },
      })
      expect(parsed?.routeRequest).toEqual({
        backendType,
        model: 'gpt-5.6',
        thinkingTier: 'high',
      })
      expect(parsed && isSelectionAiPersistedDirectModelRunRequest(parsed)).toBe(false)
      expect(parseSelectionAiPersistedRunRequest({
        ...request,
        routeRequest: {
          backendType,
          apiProvider: 'openai',
          thinkingTier: 'high',
        },
      })).toBeNull()
    },
  )

  it('requires a provider for the direct-model persisted route', () => {
    const request = validRequest()
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      routeRequest: {
        backendType: 'native_agent',
        thinkingTier: 'high',
      },
    })).toBeNull()
  })

  it('retains complete long selections and model input while rejecting invalid Unicode', () => {
    const request = validRequest()
    const selectedText = `  ${'😀'.repeat(100_000)}\r\nEnd  `
    const userPrompt = '界'.repeat(400_000)
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      selection: { text: selectedText, blockIds: [] },
      modelInput: { userPrompt },
    })).toMatchObject({ selection: { text: selectedText }, modelInput: { userPrompt } })
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      selection: { text: 'lone \ud800 high surrogate', blockIds: [] },
    })).toBeNull()
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      modelInput: { userPrompt: 'lone \udfff low surrogate' },
    })).toBeNull()
  })

  it('retains complete block arrays while validating each identifier', () => {
    const request = validRequest()
    const selectionWithoutBlockIds = { text: 'selection' }
    const missingBlockIdsRequest = {
      ...request,
      selection: selectionWithoutBlockIds,
    }
    expect(parseSelectionAiPersistedRunRequest(missingBlockIdsRequest)).toBeNull()
    expect(isSelectionAiPersistedRunRequest(missingBlockIdsRequest)).toBe(false)
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      selection: {
        text: 'selection',
        blockIds: Array.from(
          { length: 1_024 },
          (_value, index) => `block-${index}`,
        ),
      },
    })?.selection.blockIds).toHaveLength(1_024)
    expect(parseSelectionAiPersistedRunRequest({
      ...request,
      selection: {
        text: 'selection',
        blockIds: ['b'.repeat(SELECTION_AI_PERSISTED_RUN_LIMITS.blockIdBytes + 1)],
      },
    })).toBeNull()
  })

  it('rejects accessor-backed IPC values without invoking the accessor', () => {
    const getter = vi.fn(() => 'selection-session-1')
    const request = validRequest()
    Object.defineProperty(request, 'requestId', {
      enumerable: true,
      get: getter,
    })

    expect(parseSelectionAiPersistedRunRequest(request)).toBeNull()
    expect(getter).not.toHaveBeenCalled()
  })

  it('rejects prototype-key smuggling at the top level and in nested records', () => {
    const topLevel = Object.create(null) as Record<string, unknown>
    Object.defineProperty(topLevel, '__proto__', {
      value: validRequest(),
      enumerable: true,
    })
    expect(parseSelectionAiPersistedRunRequest(topLevel)).toBeNull()

    const nestedRoute = Object.create(null) as Record<string, unknown>
    Object.defineProperty(nestedRoute, '__proto__', {
      value: validRequest().routeRequest,
      enumerable: true,
    })
    expect(parseSelectionAiPersistedRunRequest({
      ...validRequest(),
      routeRequest: nestedRoute,
    })).toBeNull()
  })

  it('fails closed when reflective inspection throws', () => {
    const request = new Proxy(validRequest(), {
      getPrototypeOf() {
        throw new Error('reflection blocked')
      },
    })
    expect(() => parseSelectionAiPersistedRunRequest(request)).not.toThrow()
    expect(parseSelectionAiPersistedRunRequest(request)).toBeNull()
  })

  it('normalizes a strict cancellation request without accepting message authority', () => {
    const parsed = parseSelectionAiPersistedRunCancelRequest({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: ' selection-request-1 ',
      executionSessionId: ' selection-session-1 ',
      runId: ' selection-run-1 ',
    })

    expect(parsed).toEqual({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: 'selection-request-1',
      executionSessionId: 'selection-session-1',
      runId: 'selection-run-1',
    })
    expect(parsed && Object.isFrozen(parsed)).toBe(true)
  })

  it.each([
    ['unknown field', { messageId: 'renderer-message' }],
    ['same request and execution identity', { executionSessionId: 'selection-request-1' }],
    ['same request and local run identity', { runId: 'selection-request-1' }],
    ['same execution and local run identity', { runId: 'selection-session-1' }],
    ['control character', { requestId: 'selection-request-1\nforged' }],
    ['oversized run id', { runId: 'r'.repeat(SELECTION_AI_PERSISTED_RUN_LIMITS.idBytes + 1) }],
  ])('rejects cancellation with %s', (_label, patch) => {
    expect(parseSelectionAiPersistedRunCancelRequest({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: 'selection-request-1',
      executionSessionId: 'selection-session-1',
      runId: 'selection-run-1',
      ...patch,
    })).toBeNull()
  })

  it('requires the execution session in a cancellation request', () => {
    expect(parseSelectionAiPersistedRunCancelRequest({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: 'selection-request-1',
      runId: 'selection-run-1',
    })).toBeNull()
  })

  it('rejects accessor-backed cancellation identities without invoking them', () => {
    const getter = vi.fn(() => 'selection-session-1')
    const request = {
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      executionSessionId: 'selection-session-1',
      runId: 'selection-run-1',
    } as Record<string, unknown>
    Object.defineProperty(request, 'requestId', {
      enumerable: true,
      get: getter,
    })

    expect(parseSelectionAiPersistedRunCancelRequest(request)).toBeNull()
    expect(getter).not.toHaveBeenCalled()
  })
})
