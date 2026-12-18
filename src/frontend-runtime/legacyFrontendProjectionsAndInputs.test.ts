// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import type { HbsClarificationView } from '@hongbaoshu/frontend-api/experimental'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import type { ChatMessage, SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { ClarificationRecord, ClarificationRequest } from '@shared/tools/clarification'
import type { WorkbenchActions, WorkbenchState } from '@/app/workbenchStoreTypes'
import {
  createEmptyPendingClarificationQueue,
  enqueuePendingClarification,
  pendingClarificationKey,
} from '@/features/chat/turn-control/pendingClarificationQueue'
import type { BackendType, ModelOption } from '@/store'
import {
  decodeFrontendClarificationSkipInput,
  decodeFrontendClarificationSubmitInput,
} from './frontendClarificationResponseInput'
import { decodeFrontendConversationSendInput } from './frontendConversationSendInput'
import { projectCurrentLegacyClarification } from './legacyClarificationProjection'
import { createLegacyConversationCommandCoordinator } from './legacyConversationCommandCoordinator'
import {
  createLegacyMessageProjector,
  createPublicConversationProjector,
  projectLegacyMessageStates,
} from './legacyConversationProjection'
import { projectLegacyModels } from './legacyModelProjection'
import { projectLegacySessionStates } from './legacySessionProjection'
import { decodeLegacyWorkspaceRegistrationSelection } from './legacyWorkspaceRegistration'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => { resolve = complete })
  return { promise, resolve }
}

describe('frontend input decoders', () => {
  const CURRENT_CLARIFICATION: HbsClarificationView = {
    id: '["session-current","request-current"]',
    sessionId: 'session-current',
    questions: [
      {
        id: 'single',
        title: 'Single choice',
        prompt: 'Choose one option',
        selection: 'single',
        options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
      },
      {
        id: 'multiple',
        title: 'Multiple choice',
        prompt: 'Choose any options',
        selection: 'multiple',
        options: [{ id: 'alpha', label: 'Alpha' }, { id: 'beta', label: 'Beta' }],
      },
      {
        id: 'custom',
        title: 'Custom answer',
        prompt: 'Provide a custom answer',
        selection: 'single',
        options: [{ id: 'suggested', label: 'Suggested' }],
        customAnswer: true,
      },
    ],
  }

  it('decodes valid clarification submit/skip inputs including long multiline custom answers', () => {
    expect(decodeFrontendClarificationSubmitInput({
      clarificationId: CURRENT_CLARIFICATION.id,
      answers: [
        { questionId: 'single', optionIds: ['one'] },
        { questionId: 'multiple', optionIds: ['alpha', 'beta'] },
        { questionId: 'custom', optionIds: [], customText: 'my own answer' },
      ],
    }, CURRENT_CLARIFICATION)).toEqual({
      ok: true,
      value: {
        clarificationId: CURRENT_CLARIFICATION.id,
        answers: {
          single: { optionIds: ['one'] },
          multiple: { optionIds: ['alpha', 'beta'] },
          custom: { optionIds: [], otherText: 'my own answer' },
        },
      },
    })

    const customText = `  first\n${'完整回答🌏\n'.repeat(5_000)}last  `
    const longDecoded = decodeFrontendClarificationSubmitInput({
      clarificationId: CURRENT_CLARIFICATION.id,
      answers: [{ questionId: 'custom', optionIds: [], customText }],
    }, CURRENT_CLARIFICATION)
    expect(longDecoded.ok && longDecoded.value.answers.custom.otherText === customText).toBe(true)

    expect(decodeFrontendClarificationSkipInput({ clarificationId: CURRENT_CLARIFICATION.id }, CURRENT_CLARIFICATION)).toEqual({
      ok: true,
      clarificationId: CURRENT_CLARIFICATION.id,
    })
    expect(decodeFrontendClarificationSkipInput({ clarificationId: '["session-current","expired"]' }, CURRENT_CLARIFICATION))
      .toMatchObject({ ok: false, code: 'not_found' })
  })

  it('rejects invalid, duplicate, empty, malformed, expired, and throwing clarification inputs', () => {
    const invalidSubmits: readonly unknown[] = [
      null,
      [],
      {},
      { clarificationId: 42 },
      { clarificationId: CURRENT_CLARIFICATION.id },
      { clarificationId: CURRENT_CLARIFICATION.id, answers: [] },
      { clarificationId: CURRENT_CLARIFICATION.id, answers: [{ questionId: 'unknown', optionIds: [] }] },
      { clarificationId: CURRENT_CLARIFICATION.id, answers: [{ questionId: 'single', optionIds: ['unknown'] }] },
      { clarificationId: CURRENT_CLARIFICATION.id, answers: [{ questionId: 'single', optionIds: ['one', 'two'] }] },
      { clarificationId: CURRENT_CLARIFICATION.id, answers: [{ questionId: 'single', optionIds: ['one'] }, { questionId: 'single', optionIds: ['two'] }] },
      { clarificationId: CURRENT_CLARIFICATION.id, answers: [{ questionId: 'multiple', optionIds: ['alpha', 'alpha'] }] },
      { clarificationId: CURRENT_CLARIFICATION.id, answers: [{ questionId: 'custom', optionIds: [], customText: '   ' }] },
      Object.defineProperty({}, 'clarificationId', { get: () => { throw new Error('private') } }),
      {
        clarificationId: CURRENT_CLARIFICATION.id,
        answers: [Object.defineProperties({}, { questionId: { value: 'single' }, optionIds: { get: () => { throw new Error('private') } } })],
      },
    ]
    for (const candidate of invalidSubmits) {
      expect(decodeFrontendClarificationSubmitInput(candidate, CURRENT_CLARIFICATION))
        .toMatchObject({ ok: false, code: 'invalid_input' })
    }
    for (const candidate of [null, [], {}, { clarificationId: 42 }, Object.defineProperty({}, 'clarificationId', { get: () => { throw new Error('private') } })]) {
      expect(decodeFrontendClarificationSkipInput(candidate, CURRENT_CLARIFICATION))
        .toMatchObject({ ok: false, code: 'invalid_input' })
    }
    expect(decodeFrontendClarificationSubmitInput({
      clarificationId: '["session-current","expired-request"]',
      answers: [{ questionId: 'single', optionIds: ['one'] }],
    }, CURRENT_CLARIFICATION)).toMatchObject({ ok: false, code: 'not_found' })
  })

  it('copies accessor-backed clarification fields once and snapshots mutable arrays', () => {
    const reads = { clarificationId: 0, answers: 0, questionId: 0, optionIds: 0, customText: 0 }
    const sourceOptionIds = ['one']
    const answer = Object.defineProperties({}, {
      questionId: { get: () => { reads.questionId += 1; return 'single' } },
      optionIds: { get: () => { reads.optionIds += 1; return sourceOptionIds } },
      customText: { get: () => { reads.customText += 1; return undefined } },
    })
    const request = Object.defineProperties({}, {
      clarificationId: { get: () => { reads.clarificationId += 1; return CURRENT_CLARIFICATION.id } },
      answers: { get: () => { reads.answers += 1; return [answer] } },
    })

    const decoded = decodeFrontendClarificationSubmitInput(request, CURRENT_CLARIFICATION)
    sourceOptionIds[0] = 'two'

    expect(decoded).toEqual({
      ok: true,
      value: { clarificationId: CURRENT_CLARIFICATION.id, answers: { single: { optionIds: ['one'] } } },
    })
    expect(reads).toEqual({ clarificationId: 1, answers: 1, questionId: 1, optionIds: 1, customText: 1 })
  })

  it('decodes conversation send inputs including >1 MiB text, single-read accessors, and fail-closed rejection', () => {
    expect(decodeFrontendConversationSendInput({
      target: { kind: 'session', sessionId: 'opaque-session' },
      text: '  keep whitespace  ',
    })).toEqual({
      ok: true,
      value: { target: { kind: 'session', sessionId: 'opaque-session' }, text: '  keep whitespace  ' },
    })

    const largePrompt = `head-${'日志与大段补丁\n'.repeat(80_000)}-tail`
    expect(new TextEncoder().encode(largePrompt).byteLength).toBeGreaterThan(1024 * 1024)
    expect(decodeFrontendConversationSendInput({ target: { kind: 'new' }, text: largePrompt }))
      .toEqual({ ok: true, value: { target: { kind: 'new' }, text: largePrompt } })

    expect(decodeFrontendConversationSendInput(null)).toMatchObject({ ok: false })
    expect(decodeFrontendConversationSendInput({ target: { kind: 'new' }, text: '   ' })).toMatchObject({ ok: false })
    expect(decodeFrontendConversationSendInput(Object.defineProperty({}, 'text', { get: () => { throw new Error('private') } })))
      .toMatchObject({ ok: false })

    const reads = { text: 0, target: 0, kind: 0, sessionId: 0 }
    const target = Object.defineProperties({}, {
      kind: { get: () => { reads.kind += 1; return 'session' } },
      sessionId: { get: () => { reads.sessionId += 1; return 'opaque-session' } },
    })
    const request = Object.defineProperties({}, {
      text: { get: () => { reads.text += 1; return 'snapshot me' } },
      target: { get: () => { reads.target += 1; return target } },
    })
    const decoded = decodeFrontendConversationSendInput(request)
    expect(decoded).toEqual({
      ok: true,
      value: { target: { kind: 'session', sessionId: 'opaque-session' }, text: 'snapshot me' },
    })
    expect(reads).toEqual({ text: 1, target: 1, kind: 1, sessionId: 1 })
    expect(decoded.ok && Object.isFrozen(decoded.value)).toBe(true)
  })

  it('decodes workspace registration selections, freezes valid fields, and rejects malformed records', () => {
    const valid = (): Record<string, unknown> => ({
      id: 'workspace-id', name: 'Workspace name', path: 'D:\\Projects\\Workspace', branch: 'main',
    })
    expect(decodeLegacyWorkspaceRegistrationSelection(null)).toBeNull()
    expect(decodeLegacyWorkspaceRegistrationSelection({ ...valid(), branch: '', gitStatusError: 'git not found' }))
      .toMatchObject({ branch: '', workspaceAvailability: 'available', gitStatusError: 'git not found' })

    const input = {
      id: ' workspace-id ', name: ' Workspace name ', path: ' D:\\Projects\\Workspace ',
      branch: ' feature/workspace-registration ', kind: 'worktree', basePath: ' D:\\Projects\\Base ',
      baseWorkspaceId: null, sessionId: ' session-id ', isGitRepo: true, hasChanges: false,
      changedFiles: 3, stagedFiles: 2, ahead: 1, behind: 0,
    }
    const decoded = decodeLegacyWorkspaceRegistrationSelection(input)
    expect(decoded).toEqual({
      id: 'workspace-id', name: 'Workspace name', path: 'D:\\Projects\\Workspace',
      branch: 'feature/workspace-registration', kind: 'worktree', basePath: 'D:\\Projects\\Base',
      baseWorkspaceId: null, sessionId: 'session-id', workspaceAvailability: 'available',
      isGitRepo: true, hasChanges: false, changedFiles: 3, stagedFiles: 2, ahead: 1, behind: 0,
    })
    expect(Object.isFrozen(decoded)).toBe(true)
    input.name = 'Changed after decoding'
    expect(decoded?.name).toBe('Workspace name')

    for (const nonRecord of [undefined, 'selection', [], 1, true]) {
      expect(() => decodeLegacyWorkspaceRegistrationSelection(nonRecord)).toThrow('workspace_registration_result_invalid')
    }
    for (const key of ['id', 'name', 'path', 'branch']) {
      const missing = valid()
      delete missing[key]
      expect(() => decodeLegacyWorkspaceRegistrationSelection(missing)).toThrow(`workspace_registration_${key}_invalid`)
    }
    const badFields: Array<readonly [string, unknown]> = [
      ['id', null], ['name', '   '], ['path', 42], ['branch', false],
      ['kind', 'secondary'], ['basePath', '   '], ['baseWorkspaceId', 12],
      ['sessionId', false], ['isGitRepo', 'yes'], ['hasChanges', 1],
    ]
    for (const [key, value] of badFields) {
      expect(() => decodeLegacyWorkspaceRegistrationSelection({ ...valid(), [key]: value }))
        .toThrow(`workspace_registration_${key}_invalid`)
    }
    for (const key of ['changedFiles', 'stagedFiles', 'ahead', 'behind']) {
      for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, '1']) {
        expect(() => decodeLegacyWorkspaceRegistrationSelection({ ...valid(), [key]: value }))
          .toThrow(`workspace_registration_${key}_invalid`)
      }
    }
  })
})

describe('legacy public projections (conversation, clarification, model, session)', () => {
  function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
    return { id: 'message-1', role: 'assistant', content: 'Visible text', timestamp: 42, isComplete: true, ...overrides }
  }

  function clarificationRequest(id: string, title: string, responseRequestId?: string): ClarificationRequest {
    return {
      id,
      ...(responseRequestId ? { responseRequestId } : {}),
      source: 'clarify',
      questions: [{
        key: 'choice',
        title,
        prompt: `Choose for ${title}`,
        options: [{ id: 'yes', label: 'Yes', description: 'Proceed' }, { id: 'no', label: 'No' }],
        multiSelect: false,
        allowOther: true,
      }],
    }
  }

  function decidedRecord(value: ClarificationRequest): ClarificationRecord {
    return {
      request: value,
      result: { id: value.id, status: 'skipped', answers: {}, projection: 'Skipped.', decidedAt: 1 },
    }
  }

  function model(overrides: Partial<ModelOption> = {}): ModelOption {
    return {
      id: 'api_anthropic::claude-sonnet',
      modelId: 'claude-sonnet',
      name: 'Claude Sonnet',
      provider: 'Anthropic',
      providerId: 'anthropic',
      channelName: 'Anthropic API',
      channelType: 'api',
      backendType: 'native_agent',
      available: true,
      ...overrides,
    }
  }

  it('projects frozen conversation messages with structural reuse, strict errors, lazy text, and internal session gating', () => {
    const [incomplete] = projectLegacyMessageStates([message({
      meta: {
        turnOutcome: { status: 'incomplete', reason: 'hosted_incomplete', retryable: true },
        providerActivities: [{
          id: 'activity', tool: 'web_search', provider: 'xai', protocol: 'openai-responses',
          status: 'incomplete', declared: true, details: { encrypted_content: 'opaque' },
          sources: [{ url: 'https://source.example/', title: 'Read source' }],
        }],
      },
    })])
    expect(incomplete).toMatchObject({
      status: 'settled',
      outcome: { status: 'incomplete' },
      providerActivities: [{ id: 'activity', status: 'incomplete', sources: [{ url: 'https://source.example/', title: 'Read source' }] }],
    })
    expect(JSON.stringify(incomplete)).not.toContain('opaque')

    const projector = createLegacyMessageProjector()
    const firstSource = [message({ id: 'user-1', role: 'user', content: 'Question' }), message({ id: 'assistant-1', content: 'Par' })]
    const first = projector.project(firstSource)
    expect(projector.project(firstSource)).toBe(first)
    expect(projector.project([...firstSource])).toBe(first)
    const streamed = projector.project([firstSource[0]!, message({ id: 'assistant-1', content: 'Partial', isComplete: false })])
    expect(streamed[0]).toBe(first[0])
    expect(streamed[1]).not.toBe(first[1])
    const withHistory = projector.project([message({ id: 'earlier', content: 'Earlier' }), firstSource[0]!, firstSource[1]!])
    expect(withHistory[1]).toBe(first[0])
    expect(withHistory[2]).toBe(first[1])

    expect(projectLegacyMessageStates([message({
      toolCalls: [{ id: 'tool-1', name: 'read_file', arguments: {}, status: 'running' }],
    })])[0]).toMatchObject({ status: 'in_progress' })

    const [withError] = projectLegacyMessageStates([message({
      meta: { turnError: { source: 'bridge', code: ' provider_failed ', message: ' Provider failed ', occurredAt: 100 } },
    })])
    expect(withError).toEqual({
      id: 'message-1', role: 'assistant', text: 'Visible text', createdAt: 42, status: 'settled', error: { message: 'Provider failed' },
    })
    for (const invalid of [
      message({ role: 'user', meta: { turnError: { source: 'bridge', code: 'failed', message: 'No', occurredAt: 100 } } }),
      message({ meta: { turnError: { source: 'provider', code: 'failed', message: 'No', occurredAt: 100 } } }),
      message({ meta: { turnError: { source: 'bridge', code: ' ', message: 'No', occurredAt: 100 } } }),
      message({ meta: { turnError: { source: 'bridge', code: 'failed', message: ' ', occurredAt: 100 } } }),
      message({ meta: { turnError: { source: 'bridge', code: 'failed', message: 'No', occurredAt: Number.NaN } } }),
    ]) {
      expect(projectLegacyMessageStates([invalid])[0]).not.toHaveProperty('error')
    }

    const narrow = projectLegacyMessageStates([message({
      timestamp: 0, historySequence: 7, backendType: 'native_agent', modelId: 'private-model',
      thinking: 'private', meta: { privateField: 'secret' },
      attachments: [{ privateField: 'secret' }] as unknown as NonNullable<ChatMessage['attachments']>,
    })])
    expect(narrow).toEqual([{ id: 'message-1', role: 'assistant', text: 'Visible text', createdAt: null, status: 'settled' }])
    expect(Object.isFrozen(narrow) && Object.isFrozen(narrow[0])).toBe(true)

    expect(projectLegacyMessageStates([
      message({ id: 'first', timestamp: 30 }),
      message({ id: 'second', timestamp: 10 }),
      message({ id: 'third', timestamp: Number.NaN }),
    ]).map((entry) => [entry.id, entry.createdAt])).toEqual([['first', 30], ['second', 10], ['third', null]])

    const publicProjector = createPublicConversationProjector()
    const read = vi.fn(() => 'history')
    const lazySource = { ...message({ id: 'historical' }), get content() { return read() } }
    const snap1 = publicProjector('chat', [lazySource])
    const snap2 = publicProjector('chat', [lazySource, message({ id: 'live', isComplete: false })])
    expect(snap2.activity).toBe('in_progress')
    expect(read).not.toHaveBeenCalled()
    expect(snap1.items.map((item) => item.text)).toEqual(['history'])
    expect(snap2.items.map((item) => item.id)).toEqual(['historical', 'live'])
    expect(read).toHaveBeenCalledOnce()

    expect(publicProjector(null, [message({ id: 'internal', isComplete: false })])).toMatchObject({
      sessionId: null, items: [], activity: 'idle',
    })
  })

  it('projects active-session clarifications without leaking Host response identities or decided items', () => {
    const background = clarificationRequest('shared-request', 'Background')
    const active = clarificationRequest('shared-request', 'Active', 'provider-private-response-id')
    const unresolved = clarificationRequest('unresolved-request', 'Unresolved')
    const queue = enqueuePendingClarification(
      enqueuePendingClarification(
        enqueuePendingClarification(createEmptyPendingClarificationQueue(), 'session-background', background),
        'session-active',
        active,
      ),
      'session-active',
      unresolved,
    )

    const projected = projectCurrentLegacyClarification({ activeSessionId: 'session-active', queue, results: {} })
    expect(projected).toEqual({
      id: pendingClarificationKey('session-active', active.id),
      sessionId: 'session-active',
      questions: [{
        id: 'choice',
        title: 'Active',
        prompt: 'Choose for Active',
        selection: 'single',
        options: [{ id: 'yes', label: 'Yes', description: 'Proceed' }, { id: 'no', label: 'No' }],
        customAnswer: true,
      }],
    })
    expect(JSON.stringify(projected)).not.toContain('provider-private-response-id')

    expect(projectCurrentLegacyClarification({ activeSessionId: 'session-other', queue, results: {} })).toBeNull()

    const results = { [pendingClarificationKey('session-active', active.id)]: decidedRecord(active) }
    expect(projectCurrentLegacyClarification({ activeSessionId: 'session-active', queue, results })).toMatchObject({
      id: pendingClarificationKey('session-active', unresolved.id),
      questions: [{ title: 'Unresolved' }],
    })
    expect(projectCurrentLegacyClarification({
      activeSessionId: 'session-active',
      queue,
      results: { ...results, [pendingClarificationKey('session-active', unresolved.id)]: decidedRecord(unresolved) },
    })).toBeNull()
  })

  it('projects available native models deeply frozen without internal capability metadata', () => {
    const projected = projectLegacyModels([
      model({ sourceKind: 'api', productRoute: 'private-route', contextWindow: 200_000, supportsThinking: true }),
      model({
        id: 'api_xai::grok', modelId: 'grok', name: 'Grok', provider: 'xAI',
        providerId: 'xai', channelName: 'Grok 订阅额度通道 API', sourceKind: 'subscription',
      }),
      model({
        id: 'api_local::qwen', modelId: 'qwen', name: 'Qwen', provider: 'Local',
        providerId: undefined, channelName: '本地模型 API', sourceKind: 'local',
      }),
      model({ id: 'api_plain::m', modelId: 'm', name: 'Plain', providerId: 'plain' }),
      model({ id: 'unavailable', available: false }),
      model({ id: 'cli-model', channelType: 'cli', backendType: 'codex' }),
      model({ id: 'default::sonnet' }),
    ], 'claude-sonnet', 'native_agent')

    expect(projected.selectedModelId).toBe('api_anthropic::claude-sonnet')
    expect(projected.items).toEqual([
      { id: 'api_anthropic::claude-sonnet', name: 'Claude Sonnet', description: 'claude-sonnet', source: { id: 'anthropic', name: 'Anthropic API', kind: 'api' } },
      { id: 'api_xai::grok', name: 'Grok', description: 'grok', source: { id: 'xai', name: 'Grok 订阅额度通道 API', kind: 'subscription' } },
      { id: 'api_local::qwen', name: 'Qwen', description: 'qwen', source: { id: 'Local', name: '本地模型 API', kind: 'local' } },
      { id: 'api_plain::m', name: 'Plain', description: 'm', source: { id: 'plain', name: 'Anthropic API' } },
    ])
    expect(projected.items[3]?.source).not.toHaveProperty('kind')
    expect(Object.isFrozen(projected) && Object.isFrozen(projected.items) && Object.isFrozen(projected.items[0]?.source)).toBe(true)

    const select = (id: string, backend: BackendType = 'native_agent') => (
      projectLegacyModels([model(), model({ id: 'api_openai::unavailable', modelId: 'unavailable', available: false })], id, backend).selectedModelId
    )
    expect(select('api_anthropic::claude-sonnet', 'codex')).toBeNull()
    expect(select('default::sonnet')).toBeNull()
    expect(select('api_openai::unavailable')).toBeNull()
    expect(select('internal::maintenance')).toBeNull()
  })

  it('projects user-facing sessions with stable archive/timestamp fallbacks and filters internal rows', () => {
    const base = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
      id: 'session-1', title: 'Session 1', createdAt: 10, updatedAt: 20, lastMessageAt: 30,
      messageCount: 2, metadata: { privateField: 'must-not-cross-boundary' }, ...overrides,
    })

    const [archived] = projectLegacySessionStates([base({ metadata: { archivedAt: '42', privateField: 'secret' } })])
    expect(archived).toEqual({
      id: 'session-1', title: 'Session 1', createdAt: 10, lastActivityAt: 30, messageCount: 2, archived: true,
    })
    expect(archived).not.toHaveProperty('metadata')

    expect(projectLegacySessionStates([
      base({ id: 'internal', sessionKind: 'local_tool' }),
      base({ id: 'visible', lastMessageAt: 0, updatedAt: 25 }),
      base({ id: 'invalid-ts', createdAt: 0, updatedAt: Number.NaN, lastMessageAt: undefined }),
    ])).toEqual([
      expect.objectContaining({ id: 'visible', lastActivityAt: 25 }),
      expect.objectContaining({ id: 'invalid-ts', createdAt: null, lastActivityAt: null }),
    ])
  })
})

describe('legacy public conversation command coordinator', () => {
  function makeSession(id: string, metadata: Record<string, unknown> | null = null): SessionInfo {
    return { id, title: id, createdAt: 1, updatedAt: 1, messageCount: 0, metadata }
  }

  function createHarness(input: Readonly<{ currentSessionId?: string | null; onCreate?: () => void }> = {}) {
    const events: string[] = []
    const active = makeSession('session-1')
    const state = {
      availableModels: [{
        id: 'api::model-1', modelId: 'model-1', name: 'Model One', provider: 'Provider One',
        providerId: 'provider-1', channelName: 'Provider One API', channelType: 'api' as const,
        backendType: 'native_agent' as const, available: true,
      }],
      connectionStatus: 'connected' as const,
      currentSessionId: input.currentSessionId === undefined ? active.id : input.currentSessionId,
      currentWorkspace: { id: 'workspace-1', name: 'Workspace', path: 'D:\\Workspace', branch: '', kind: 'main' as const },
      messages: [],
      selectedBackendType: 'native_agent' as const,
      selectedModel: 'api::model-1',
      sessions: [active],
      thinkingTier: 'high' as const,
      abortProvisionalSession: vi.fn(async (sessionId: string, ownerToken: string) => {
        events.push(`abort:${sessionId}:${ownerToken}`)
        state.sessions = state.sessions.filter((candidate) => candidate.id !== sessionId)
        return { aborted: true as const, reason: 'aborted' as const }
      }),
      addSession: vi.fn(async (draft: Readonly<{ title: string }>) => {
        events.push('create')
        const created = makeSession('created-session', {
          [PROVISIONAL_SESSION_METADATA_KEY]: { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'owner-1', createdAt: 2 },
        })
        created.title = draft.title
        state.sessions = [...state.sessions, created]
        input.onCreate?.()
        return { session: created, provisionalOwnerToken: 'owner-1' }
      }),
      beginDraftSession: vi.fn(async () => {
        events.push('begin')
        state.currentSessionId = null
        state.messages = []
        return true
      }),
      finalizeDraftSession: vi.fn(async (sessionId: string) => {
        events.push(`finalize:${sessionId}`)
        state.sessions = state.sessions.map((candidate) => (
          candidate.id === sessionId ? { ...candidate, metadata: null } : candidate
        ))
      }),
      setSession: vi.fn((sessionId: string) => {
        events.push(`activate:${sessionId}`)
        state.currentSessionId = sessionId
        state.messages = []
      }),
    }
    const sendChat = vi.fn(async () => { events.push('send'); return { ok: true as const } })
    const coordinator = createLegacyConversationCommandCoordinator({
      getState: () => state as unknown as WorkbenchState & WorkbenchActions,
      sendChat,
      createMessageId: () => 'message-1',
    })
    return { coordinator, events, sendChat, state }
  }

  it('admits plain text to the exact active session without writing local messages', async () => {
    const { coordinator, sendChat, state } = createHarness()

    await expect(coordinator.send({
      target: { kind: 'session', sessionId: 'session-1' },
      text: '  preserve this text  ',
    })).resolves.toEqual({ status: 'admitted', receipt: { sessionId: 'session-1', messageId: 'message-1' } })

    expect(sendChat).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      '  preserve this text  ',
      expect.objectContaining({
        backendType: 'native_agent',
        apiProvider: 'provider-1',
        model: 'model-1',
        thinkingTier: 'high',
        userTurn: { version: 1, messageId: 'message-1', displayContent: '  preserve this text  ' },
      }),
    )
    expect(state.messages).toEqual([])
    expect(state.addSession).not.toHaveBeenCalled()
  })

  it('uses the session index for an empty draft and never finalizes a populated session from stale metadata', async () => {
    const { coordinator, events, state } = createHarness()
    const draft = { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'owner-1', createdAt: 1 } as const
    const target = { kind: 'session', sessionId: 'session-1' } as const
    state.sessions = [{ ...makeSession(target.sessionId), provisionalDraft: draft }]
    await expect(coordinator.send({ target, text: 'First' })).resolves.toMatchObject({ status: 'admitted' })
    state.sessions = [{ ...makeSession(target.sessionId, { [PROVISIONAL_SESSION_METADATA_KEY]: draft }), messageCount: 2 }]
    await expect(coordinator.send({ target, text: 'Second' })).resolves.toMatchObject({ status: 'admitted' })
    expect(events).toEqual(['finalize:session-1', 'send', 'send'])
  })

  it('uses the Main-owned provisional lifecycle and retains the model channel for an explicit new target', async () => {
    const { coordinator, events, state } = createHarness()
    state.availableModels.unshift({
      ...state.availableModels[0],
      id: 'api_provider-2::model-1',
      providerId: 'provider-2',
      channelName: 'Provider Two API',
    })

    await expect(coordinator.send({ target: { kind: 'new' }, text: 'Create a public conversation' }))
      .resolves.toMatchObject({ status: 'admitted', receipt: { sessionId: 'created-session', messageId: 'message-1' } })

    expect(events).toEqual(['begin', 'create', 'activate:created-session', 'finalize:created-session', 'send'])
    expect(state.addSession).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Create a public conversation',
        backendType: 'native_agent',
        model: 'model-1',
        metadata: { preferredModelId: 'api::model-1' },
      }),
      { provisional: true },
    )
    expect(state.finalizeDraftSession).toHaveBeenCalledWith('created-session', {
      provisionalOwnerToken: 'owner-1',
      title: 'Create a public conversation',
      taskDescription: 'Create a public conversation',
    })
  })

  it('rejects concurrent sends while pending and aborts its owned provisional on scope drift', async () => {
    const admission = deferred<Readonly<{ ok: true }>>()
    const concurrent = createHarness()
    concurrent.sendChat.mockImplementationOnce(() => admission.promise)
    const first = concurrent.coordinator.send({ target: { kind: 'session', sessionId: 'session-1' }, text: 'First' })
    await Promise.resolve()
    await expect(concurrent.coordinator.send({ target: { kind: 'session', sessionId: 'session-1' }, text: 'Second' }))
      .resolves.toMatchObject({ status: 'not_ready', retryable: true })
    admission.resolve({ ok: true })
    await expect(first).resolves.toMatchObject({ status: 'admitted' })
    expect(concurrent.sendChat).toHaveBeenCalledOnce()

    let drifted: ReturnType<typeof createHarness>
    drifted = createHarness({ onCreate: () => { drifted.state.currentSessionId = 'session-1' } })
    await expect(drifted.coordinator.send({ target: { kind: 'new' }, text: 'Superseded' }))
      .resolves.toMatchObject({ status: 'cancelled' })
    expect(drifted.state.abortProvisionalSession).toHaveBeenCalledExactlyOnceWith('created-session', 'owner-1')
    expect(drifted.sendChat).not.toHaveBeenCalled()
  })
})
