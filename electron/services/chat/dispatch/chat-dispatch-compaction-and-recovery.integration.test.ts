// SPDX-License-Identifier: MPL-2.0
import {
  admittedUserTurn,
  completedHistoryTurns,
  createCoreProfileSession,
  durableCoreWorkspaceToolMetadata,
  harness,
  installChatDispatchHarnessLifecycle,
  ONE_PIXEL_PNG_BASE64,
  registerCoreToolWorkspace,
  runTestHeadlessTurn,
  selectWorkspacePermissionProfile,
} from './test-support/chat-dispatch-harness'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter, once } from 'node:events'
import Database from 'better-sqlite3'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessMessage, HarnessModelEvent, HarnessModelRequest, JsonObject } from '@hongbaoshu/harness-core'
import { projectWebSources } from '@shared/runtime/readback/webSources'
import { projectAnthropicWebCitations } from '../../providers/protocol/provider-web-citations'
import { commitContextCompactionSessionSegment, loadContextCompactionSessionSegments } from '../../harness/compaction/context-compaction-session-store'
import type { ContextCompactionSegment } from '../../harness/compaction/context-compaction'
import { compactHbsHarnessCoreSession } from '../../harness/compaction/manual-compaction-runtime'
import { HBS_DURABLE_SAMPLING_RETRY_POLICY } from '../../harness/sessions/durable-harness-runtime'
import { conversationContextPolicy } from '../../harness/context/conversation-context-policy'
import { createOptionalProviderTranscriptTable } from '../../persistence/database/test-support/optional-provider-transcript'
import { createSession, updateSessionMeta, getDb, getMessages, getSessionMetadata, getSessionHistoryRevision } from '../../persistence/database/app-database'
import { appendLegacySessionHistoryForTest } from '../../persistence/database/test-support/legacy-session-history-test-fixtures'
import { CONTEXT_COMPACTION_PROJECTION_KEY } from '../../persistence/database/context-compaction-schema'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { readHbsHarnessCoreSessionHistory, readHbsHarnessCoreSessionHistoryInDatabase } from '../../persistence/database/hbs-harness-core-session-history-read'
import { ensureSessionAsyncStateSchema } from '../../persistence/database/session-async-state-store'
import * as coreStorage from '../../persistence/database/hbs-harness-storage'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { readHbsHarnessCoreProviderMessageMetadata } from '../../persistence/database/hbs-harness-core-presentation'
import { HBS_HARNESS_CORE_SESSION_STATE_TABLE } from '../../persistence/database/hbs-harness-storage-schema'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../../persistence/database/harness-session-transcript-owner'
import { resetChatSessionContext } from '../../persistence/database/session-context-reset'
import { readAgentUsageInDatabase } from '../../persistence/agent-usage-read-model'
import { executeManualCompaction } from '../context/manual-compaction'
import { dispatchChatToSession, handleChatContinue, initializeChatRuntime } from './chat-runtime'

describe('chat dispatch compaction, checkpoints, continuation, and recovery', () => {
  installChatDispatchHarnessLifecycle('chat-dispatch-compaction-')

  it.each([false, true])('binds automatic Host retry to its original account and settled file write (account changed: %s)', async (accountChanged) => {
    harness.providerName = 'xai-responses'
    harness.hostSearchEnabled = true
    const sessionId = `hosted-auto-retry-integration-${accountChanged}`
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'hosted-auto-retry')
    createSession({
      id: sessionId, title: 'Hosted auto retry', createdAt: 1, updatedAt: 1,
      metadata: { ...durableCoreWorkspaceToolMetadata(workspaceRoot, ['file_write', 'web_search'], 'hosted-auto-retry'), webSearchExecution: 'auto' },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    selectWorkspacePermissionProfile(sessionId)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          expect(request.hostedTools?.[0]?.profileId).toBe('xai-responses:web_search')
          yield { type: 'tool_call', call: { id: 'write-before-search', name: 'write', arguments: { path: 'saved.txt', content: 'saved once' }, argumentsJson: '{"path":"saved.txt","content":"saved once"}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else if (requests.length === 2) {
          expect(request.hostedTools?.[0]?.profileId).toBe('xai-responses:web_search')
          if (accountChanged) harness.xaiApiKey = 'another-account-test-key'
          yield { type: 'error', code: 'provider_hosted_search_unsupported', message: 'This model does not support web_search.' }
        } else {
          expect(request.hostedTools ?? []).toEqual([])
          expect(request.tools.some((tool) => tool.name === 'web_search'), JSON.stringify(request.tools.map((tool) => tool.name))).toBe(true)
          expect(request.messages).toEqual(requests[1].messages)
          yield { type: 'text_delta', delta: 'Host search is available for this attempt.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Save once, then search.' })
    const result = await dispatchChatToSession({
      sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'xai', model: 'grok-4.6',
      allowedTools: ['file_write', 'web_search'], emitResponses: false,
    })
    expect(result, JSON.stringify(result)).toMatchObject(accountChanged ? { ok: false } : { ok: true, assistantResponseText: 'Host search is available for this attempt.' })
    expect(result).not.toHaveProperty('automaticSamplingRetry')
    expect(requests).toHaveLength(accountChanged ? 2 : 3)
    expect(harness.workspaceAuthorityWriteCount).toBe(1)
    expect(fs.readFileSync(path.join(workspaceRoot, 'saved.txt'), 'utf8')).toBe('saved once')
    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.messages.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(snapshot.turns).toHaveLength(accountChanged ? 1 : 2)
    expect(snapshot.turns[0].outcome?.reason).toBe('provider_hosted_search_unsupported')
    if (!accountChanged) expect(snapshot.turns[1].retryOf).toBe(snapshot.turns[0].samplingCheckpoint?.requestId)
  })

  it('keeps hosted search out of the manual summary request after a hosted-search-enabled answer', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'hosted-search-manual-summary'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'hosted-summary')
    createSession({ id: sessionId, title: 'Manual summary', createdAt: 1, updatedAt: 1,
      metadata: { ...durableCoreWorkspaceToolMetadata(workspaceRoot, ['web_search'], 'hosted-summary'), webSearchExecution: 'provider' },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    selectWorkspacePermissionProfile(sessionId)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: 'Summary fixture.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const admission = admittedUserTurn({ messageId: 'hosted-summary-user', displayContent: 'Retain the findings. '.repeat(100) })
    expect(await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'xai', model: 'grok-4.6', allowedTools: ['web_search'], emitResponses: false,
    })).toMatchObject({ ok: true, completed: true })
    expect(requests[0]?.hostedTools?.[0]?.profileId).toBe('xai-responses:web_search')
    const compacted = await executeManualCompaction(() => null, { compactContext: compactHbsHarnessCoreSession }, { sessionId, mode: 'commit' })
    expect(compacted, compacted.reason).toMatchObject({ status: 'compacted' })
    expect(requests).toHaveLength(2)
    expect(requests[1]?.turnId).toMatch(/^compaction:/u)
    expect(requests[1]).not.toHaveProperty('hostedTools')
  })

  it('preserves large search records after local finalization fails, then completes later turns and reopens the history', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'large-search-finalization'
    createSession({ id: sessionId, title: 'Large search', createdAt: 1, updatedAt: 1,
      metadata: { webSearchExecution: 'provider' }, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const rawSources = Array.from({ length: 60 }, (_, index) => ({ url: `https://example.com/source/${index}`, title: `Saved source ${index}: ${'Evidence title. '.repeat(24)}` }))
    const sources = projectWebSources(rawSources)
    const content = 'Sources remain available.'
    const citations = projectAnthropicWebCitations([{ type: 'text', text: content, citations: [{ type: 'web_search_result_location', url: sources[0]!.url, title: sources[0]!.title, cited_text: 'Source evidence.' }] }], content)
    let sampling = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      sampling += 1
      if (sampling <= 4) {
        for (let index = 0; index < 6; index++) yield { type: 'provider_activity', activity: {
          id: `sample-${sampling}-search-${index}`, tool: 'web_search', provider: 'xai', protocol: 'openai-responses', declared: true, status: 'completed', sources: rawSources,
        } }
        yield { type: 'text_delta', delta: content }
        yield { type: 'metadata', metadata: { providerVisitedSources: sources, providerWebCitations: citations!, providerReportedUsage: { scope: 'request', snapshot: 'final', toolUnits: { web_search_requests: 6 } } } as unknown as JsonObject }
        if (sampling % 2 === 1) {
          yield { type: 'provider_continuation', continuation: { schemaVersion: 1, provider: 'xai', protocol: 'openai-responses', data: { responseId: `response-${sampling}` } } }
          yield { type: 'done', nextAction: 'provider_continuation' }
          return
        }
      } else yield { type: 'text_delta', delta: 'A later normal answer.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const send = async (index: number) => {
      const admission = admittedUserTurn({ messageId: `${sessionId}-user-${index}`, displayContent: `Question ${index}` })
      return dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'xai', model: 'grok-4.6', allowedTools: ['web_search'], emitResponses: false })
    }
    harness.coreTerminalMetadataFailure = 'invalid'
    expect(await send(1)).toMatchObject({ ok: false, errorCode: 'terminal_assistant_metadata_failed' })
    harness.coreTerminalMetadataFailure = undefined
    expect(await send(2)).toMatchObject({ ok: true, completed: true })
    expect(await send(3)).toMatchObject({ ok: true, completed: true })
    const storage = createHbsHarnessStorage({ resolveDatabase: getDb })
    const saved = (await storage.load(sessionId))!
    expect(saved.turns.map((turn) => turn.status)).toEqual(['failed', 'completed', 'completed'])
    expect(saved.turns.some((turn) => turn.outcome)).toBe(false)
    const searched = saved.messages.filter((message) => message.providerActivities?.length)
    expect(searched).toHaveLength(4)
    expect(JSON.stringify(searched[2]!.providerActivities).length).toBeGreaterThan(65_536)
    for (const message of searched) {
      expect(message.providerActivities).toHaveLength(6)
      expect(message.providerActivities?.[5]?.sources).toEqual(rawSources)
      expect(readHbsHarnessCoreProviderMessageMetadata(message.metadata)?.providerActivities).toBeUndefined()
    }
    const before = readHbsHarnessCoreSessionHistory({ sessionId })
    // Reopen from disk independently: the running Host's other stores retain
    // their own connection for the rest of this integration suite.
    const reopenedDatabase = new Database(getDb().name, { readonly: true })
    let reopened: ReturnType<typeof readHbsHarnessCoreSessionHistory>
    try {
      reopened = reopenedDatabase.transaction(() => readHbsHarnessCoreSessionHistoryInDatabase(reopenedDatabase, { sessionId }))()
    } finally {
      reopenedDatabase.close()
    }
    expect(reopened.messages).toEqual(before.messages)
    for (const message of reopened.messages.filter((row) => searched.some((original) => original.id === row.id))) {
      const meta = JSON.parse(message.metadata!)
      expect(meta.providerActivities).toHaveLength(6)
      expect(meta.providerVisitedSources).toEqual(sources)
      expect(meta.providerWebCitations).toEqual(citations)
      expect(meta.providerReportedUsage.toolUnits.web_search_requests).toBe(6)
    }
    const errors = reopened.messages.filter((message) => JSON.parse(message.metadata ?? '{}').turnError)
    expect(errors).toHaveLength(1)
    expect(JSON.parse(errors[0]!.metadata!).turnError.code).toBe('terminal_assistant_metadata_failed')
    expect(JSON.parse(reopened.messages.at(-1)!.metadata ?? '{}')).not.toHaveProperty('turnOutcome')
  })

  it('retries only the selected current failed assistant through the public continuation command', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'hosted-manual-retry-integration'
    createSession({ id: sessionId, title: 'Hosted manual retry', createdAt: 1, updatedAt: 1,
      metadata: { webSearchExecution: 'provider' },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield { type: 'text_delta', delta: 'Opening retained.' }
        yield { type: 'provider_activity', activity: { id: 'web-1', nativeId: 'web-1', tool: 'web_search', provider: 'xai', protocol: 'openai-responses', declared: true, status: 'running' } }
        yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'provider_hosted_activity_incomplete', retryable: true } }
      } else {
        expect(request.messages).toEqual(requests[0].messages)
        yield { type: 'text_delta', delta: 'Retried answer.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Search.' })
    const first = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'xai', model: 'grok-4.6', allowedTools: ['web_search'], emitResponses: false })
    expect(first).toMatchObject({ ok: false, completed: true, outcome: { status: 'incomplete' } })
    const before = readHbsHarnessCoreSessionHistory({ sessionId })
    const failedAssistantId = before.turnSettlement!.assistantMessageId!
    expect(before.messages.at(-1)?.metadata).toContain('retryCheckpointId')
    expect(await handleChatContinue({ sessionId, continuationMessageId: 'wrong-message' })).toMatchObject({ ok: false })
    const retried = await handleChatContinue({ sessionId, continuationMessageId: failedAssistantId })
    expect(retried, JSON.stringify(retried)).toMatchObject({ ok: true, assistantResponseText: 'Retried answer.' })
    const after = readHbsHarnessCoreSessionHistory({ sessionId })
    expect(after.messages.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(after.messages.find((message) => message.id === failedAssistantId)?.content).toBe('Opening retained.')
    expect(after.messages.find((message) => message.id === failedAssistantId)?.metadata).not.toContain('retryCheckpointId')
    expect(await handleChatContinue({ sessionId, continuationMessageId: failedAssistantId })).toMatchObject({ ok: false })
    expect(requests).toHaveLength(2)
    expect(readAgentUsageInDatabase(getDb(), { executor: 'chat', provider: 'xai' })).toMatchObject({
      retries: 1, unmeasuredRequests: 2, totalTokens: null,
    })
  })

  it('continues and retries an interrupted turn whose long user prompt is packed in Text CAS', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'text-cas-continuation-integration'
    createSession({
      id: sessionId,
      title: 'Text CAS continuation integration',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const longPrompt = 'Long localization instructions preserved in Text CAS. '.repeat(20)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'provider_activity_interrupted', message: '[google_http_429] Resource exhausted', retryable: true } }
        } else {
          yield { type: 'text_delta', delta: 'Continued after Text CAS.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: longPrompt })
    const first = await dispatchChatToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'xai',
      model: 'grok-4.6',
      allowedTools: [],
      emitResponses: false,
    })
    expect(first).toMatchObject({ ok: false, completed: true, outcome: { status: 'incomplete' } })
    const rawUser = getDb().prepare('SELECT content, metadata FROM messages WHERE session_id = ? AND id = ?')
      .get(sessionId, admission.messageId) as { content: string; metadata: string }
    expect(rawUser.content).toBe('')
    expect(rawUser.metadata).toContain('hbsStoredTextSlotsV1')
    const failedAssistantId = readHbsHarnessCoreSessionHistory({ sessionId }).turnSettlement!.assistantMessageId!
    const continued = await handleChatContinue({
      sessionId,
      continuationMessageId: failedAssistantId,
      continuationReason: 'manual',
    })
    expect(continued, JSON.stringify(continued)).toMatchObject({
      ok: true,
      assistantResponseText: 'Continued after Text CAS.',
    })
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1].messages)).toContain(longPrompt)
  })

  it('routes unadmitted continuation admission errors to the interrupted continuationMessageId without an uncommitted messageId', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'text-cas-unadmitted-continuation-error'
    createSession({
      id: sessionId,
      title: 'Unadmitted continuation error routing',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream() {
        yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'provider_activity_interrupted', message: '[google_http_429] Resource exhausted', retryable: true } }
      },
    }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Resume me.' })
    const first = await dispatchChatToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'xai',
      model: 'grok-4.6',
      allowedTools: [],
      emitResponses: false,
    })
    expect(first).toMatchObject({ ok: false, completed: true, outcome: { status: 'incomplete' } })
    const failedAssistantId = readHbsHarnessCoreSessionHistory({ sessionId }).turnSettlement!.assistantMessageId!

    const send = vi.fn()
    const origin = 'http://127.0.0.1:5173'
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: `${origin}/#/chat` },
      getURL: () => `${origin}/#/chat`,
      isDestroyed: () => false,
      send,
    })
    const win = Object.assign(new EventEmitter(), {
      webContents,
      isDestroyed: () => false,
    }) as unknown as BrowserWindow
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const preflight = vi.spyOn(coreStorage, 'readVerifiedCoreDispatchBoundaryInDatabase')
      .mockImplementationOnce(() => {
        throw new Error('simulated pre-admission failure')
      })
    initializeChatRuntime(() => win, { kind: 'development-origin', origin })
    try {
      const rejected = await handleChatContinue({
        sessionId,
        continuationMessageId: failedAssistantId,
        continuationReason: 'manual',
        waitFor: 'admission',
      })
      expect(rejected).toMatchObject({
        ok: false,
        errorCode: 'chat_dispatch_internal_error',
      })
      const errorEvents = send.mock.calls
        .filter(([channel]) => channel === 'chat:response')
        .map(([, event]) => event)
        .filter((event): event is Record<string, unknown> => Boolean(event && typeof event === 'object' && event.type === 'error'))
      expect(errorEvents).toHaveLength(1)
      expect(errorEvents[0]).toMatchObject({
        type: 'error',
        code: 'chat_dispatch_internal_error',
        sessionId,
        continuationMessageId: failedAssistantId,
      })
      expect(errorEvents[0]).not.toHaveProperty('messageId')
    } finally {
      preflight.mockRestore()
      consoleError.mockRestore()
      initializeChatRuntime(() => null)
    }
  })

  it.each(['provider_hosted_activity_incomplete', 'provider_activity_interrupted'] as const)(
    'resumes %s in Headless with the original file write and continuous native evidence',
    async (reason) => {
      harness.providerName = 'xai-responses'
      const sessionId = `headless-${reason}`
      const workspace = registerCoreToolWorkspace(sessionId, 'headless-continuation')
      createSession({
        id: sessionId, title: 'Headless continuation', createdAt: 1, updatedAt: 1,
        metadata: { ...durableCoreWorkspaceToolMetadata(workspace, ['file_write', 'web_search'], 'headless'), webSearchExecution: 'provider' },
        hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
        harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
      })
      selectWorkspacePermissionProfile(sessionId)
      const requests: HarnessModelRequest[] = []
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          yield { type: 'tool_call', call: { id: 'saved-before-interruption', name: 'write', arguments: { path: 'saved.txt', content: 'saved once' }, argumentsJson: '{"path":"saved.txt","content":"saved once"}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else if (requests.length === 2) {
          yield { type: 'provider_activity', activity: { id: 'unfinished-search', tool: 'web_search', provider: 'xai', protocol: 'openai-responses', declared: true, status: 'running' } }
          if (reason === 'provider_activity_interrupted') {
            yield { type: 'error', code: 'test_stream_interrupted', message: 'Synthetic stream interruption.' }
          } else {
            yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason, retryable: true } }
          }
        } else {
          yield { type: 'text_delta', delta: 'Finished in the original session.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      } }

      const { outcome, outputTrajectoryPath, eventsPath } = await runTestHeadlessTurn(sessionId, workspace)
      expect(outcome.receipt).toMatchObject({ phase: 'host_closed', ok: true, sessionId })
      expect(harness.workspaceAuthorityWriteCount).toBe(1)
      expect(fs.readFileSync(path.join(workspace, 'saved.txt'), 'utf8')).toBe('saved once')
      expect(requests).toHaveLength(3)
      expect(requests[2]?.messages).toEqual(requests[1]?.messages)
      expect(requests[2]?.messages.find(message => message.role === 'tool')?.toolResult).toMatchObject({ callId: 'saved-before-interruption', status: 'completed' })
      const native = JSON.parse(fs.readFileSync(outputTrajectoryPath, 'utf8'))
      expect(native.result).toMatchObject({ ok: true, assistantResponseText: 'Finished in the original session.' })
      expect(native.session.turns).toHaveLength(2)
      expect(native.session.turns[0].outcome).toMatchObject({ reason, retryable: true })
      expect(native.session.turns[1].retryOf).toBe(native.session.turns[0].samplingCheckpoint.requestId)
      expect(native.session.messages.filter((message: HarnessMessage) => message.role === 'user')).toHaveLength(1)
      expect(native.session.messages.filter((message: HarnessMessage) => message.toolResult?.callId === 'saved-before-interruption')).toHaveLength(1)
      const events = fs.readFileSync(eventsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      expect(events.filter(event => event.kind === 'model_request')).toMatchObject(
        requests.map(request => ({ sessionId, request: { requestId: request.requestId } })),
      )
    },
  )

  it.each(['exhausted', 'progress', 'non-retryable'] as const)(
    'uses the original retry policy for a Headless turn with %s',
    async (scenario) => {
      harness.providerName = 'xai-responses'
      const sessionId = `headless-recovery-${scenario}`
      const workspace = registerCoreToolWorkspace(sessionId, 'headless-retry-policy')
      createSession({
        id: sessionId, title: 'Headless retry policy', createdAt: 1, updatedAt: 1,
        metadata: durableCoreWorkspaceToolMetadata(workspace, ['file_write'], 'headless'),
        hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
        harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
      })
      selectWorkspacePermissionProfile(sessionId)
      const maxAttempts = HBS_DURABLE_SAMPLING_RETRY_POLICY.maxAttempts
      const requestIds: string[] = []
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        requestIds.push(request.requestId!)
        if (scenario === 'progress' && requestIds.length === maxAttempts) {
          yield { type: 'tool_call', call: { id: 'new-work', name: 'write', arguments: { path: 'progress.txt', content: 'progress' }, argumentsJson: '{"path":"progress.txt","content":"progress"}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else if (scenario === 'progress' && requestIds.length === maxAttempts + 2) {
          yield { type: 'done', finishReason: 'stop' }
        } else if (scenario === 'non-retryable') {
          yield { type: 'error', code: 'invalid_request', message: 'Synthetic permanent request error.', retryable: false }
        } else {
          yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'provider_hosted_activity_incomplete', retryable: true } }
        }
      } }

      const { outcome } = await runTestHeadlessTurn(sessionId, workspace)
      expect(new Set(requestIds).size).toBe(requestIds.length)
      if (scenario === 'progress') {
        expect(requestIds).toHaveLength(maxAttempts + 2)
        expect(outcome.ok).toBe(true)
        expect(harness.workspaceAuthorityWriteCount).toBe(1)
      } else {
        expect(requestIds).toHaveLength(scenario === 'exhausted' ? maxAttempts : 1)
        expect(outcome.receipt).toMatchObject({ phase: 'failed', ok: false, sessionId })
        expect(outcome.receipt.failure).toContain(scenario === 'exhausted' ? 'headless_recovery_exhausted' : 'Synthetic permanent request error.')
      }
    },
  )

  it('continues a durable retryable interruption without a sampling checkpoint', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'headless-interruption-without-sampling-checkpoint'
    const workspace = registerCoreToolWorkspace(sessionId, 'headless-interruption')
    createCoreProfileSession(sessionId, 'Headless interrupted continuation')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: 'Continued from the saved turn.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const dispatch = vi.spyOn(await import('./chat-runtime'), 'dispatchChatToSession').mockImplementationOnce(async params => {
      const inputMessageId = params.userMessageId!
      const assistantMessageId = 'interrupted-assistant'
      const outcome = { status: 'incomplete' as const, reason: 'provider_activity_interrupted',
        message: 'Synthetic restored interruption.', retryable: true }
      const storage = createHbsHarnessStorage({ resolveDatabase: getDb })
      await storage.save({
        schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: 2,
        messages: [
          { id: inputMessageId, role: 'user', createdAt: 1, content: [{ type: 'text', text: params.content }] },
          { id: assistantMessageId, role: 'assistant', createdAt: 2, content: [], outcome, modelVisibility: 'history_only' },
        ],
        turns: [{ id: 'interrupted-turn', status: 'completed', inputMessageId, assistantMessageId,
          outputMessageIds: [assistantMessageId], startedAt: 1, completedAt: 2, outcome }],
        contextCheckpoints: [],
      }, null)
      return { ok: false, assistantResponseText: '', completed: true, errorCode: outcome.reason, errorMessage: outcome.message, outcome }
    })
    try {
      const { outcome, outputTrajectoryPath } = await runTestHeadlessTurn(sessionId, workspace)
      expect(outcome.receipt, outcome.receipt.failure).toMatchObject({ phase: 'host_closed', ok: true, sessionId })
      expect(requests).toHaveLength(1)
      const { session } = JSON.parse(fs.readFileSync(outputTrajectoryPath, 'utf8'))
      expect(session.turns).toHaveLength(2)
      expect(session.turns[0].samplingCheckpoint).toBeUndefined()
      expect(session.turns[1].continuationOf).toBe('interrupted-turn')
      expect(session.messages.filter((message: HarnessMessage) => message.role === 'user')).toHaveLength(1)
    } finally {
      dispatch.mockRestore()
    }
  })

  it('continues an exhausted filtered turn through the public command with its settled tool in SQLite history', async () => {
    harness.providerName = 'openai-responses'
    const sessionId = 'resume-interrupted-tool'
    const workspace = registerCoreToolWorkspace(sessionId, 'interrupted-tool')
    fs.writeFileSync(path.join(workspace, 'notes.txt'), 'settled tool evidence', 'utf8')
    createSession({ id: sessionId, title: 'Resume', createdAt: 1, updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(workspace, ['file_read'], 'resume-integration'),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield { type: 'tool_call', call: { id: 'one-read', name: 'read', arguments: { path: 'notes.txt' }, argumentsJson: '{"path":"notes.txt"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else if (requests.length <= 4) {
        yield { type: 'text_delta', delta: 'partial-' + requests.length }
        yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'content_filter', retryable: true } }
      } else {
        yield { type: 'text_delta', delta: 'Finished.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const admission = admittedUserTurn({ messageId: sessionId + '-user', displayContent: 'Read notes.txt.' })
    const first = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, userTurnAdmission: admission, rendererUserTurnClaim: 'new', backendType: 'native_agent',
      apiProvider: 'openai', model: 'gpt-5.6', allowedTools: ['file_read'], emitResponses: false })
    expect(first).toMatchObject({ ok: false, outcome: { reason: 'content_filter', retryable: false } })
    const history = readHbsHarnessCoreSessionHistory({ sessionId })
    const id = history.turnSettlement!.assistantMessageId!
    expect(JSON.parse(history.messages.at(-1)!.metadata!)).toMatchObject({ hasCompletedToolSteps: true })
    expect(JSON.stringify(requests[2]!.messages)).toContain('partial-2')
    expect(JSON.stringify(requests[3]!.messages)).not.toContain('partial-2')
    updateSessionMeta(sessionId, { metadata: { ...getSessionMetadata(sessionId), preferredBackendType: 'native_agent',
      preferredApiProvider: 'openai', preferredModelId: 'api_openai::gpt-5.5', preferredModelLabel: 'GPT-5.5' } })
    const resumed = await handleChatContinue({ sessionId, continuationMessageId: id, continuationReason: 'manual' })
    expect(resumed).toMatchObject({ ok: true, assistantResponseText: 'Finished.' })
    expect(requests).toHaveLength(5)
    expect(requests[4]!.modelId).toBe('gpt-5.5')
    expect(requests[4]!.messages.filter(message => message.role === 'tool')).toHaveLength(1)
    expect(JSON.stringify(requests[4]!.messages)).toContain('settled tool evidence')
    expect(JSON.stringify(requests[4]!.messages)).not.toContain('partial-2')
    const stored = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(stored.turns[1]?.continuationOf).toBe(stored.turns[0]?.id)
    expect(stored.messages.filter(message => message.role === 'user')).toHaveLength(1)
    expect(stored.messages.filter(message => message.toolResult?.callId === 'one-read')).toHaveLength(1)
  })

  it('sends only new or corrected speech across durable tasks and manual compaction', async () => {
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { checkpointVoiceTranscript } = await import('../../voice/live-voice-history')
    const { registerVoiceDelegation, voiceDelegationContext, voiceDelegationForInput } = await import('../../voice/voice-delegated-turn')
    const sessionId = 'voice-compact-delta'
    harness.providerName = 'xai-responses'
    createSession({ id: sessionId, title: 'Voice delta', createdAt: 1, updatedAt: 1,
      metadata: { webSearchExecution: 'provider' }, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const requests: HarnessModelRequest[] = []
    const latestInput = () => requests.at(-1)?.messages.filter(message => message.role === 'user').at(-1)?.content
      .flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
    const speech = (turnIndex: number, userText: string, assistantText = '') => checkpointVoiceTranscript(sessionId, {
      type: 'turn_sealed', callId: callId!, turnIndex, userText, assistantText,
    })
    const send = async (id: string) => {
      const user = admittedUserTurn({ messageId: id, displayContent: '核对界面' })
      registerVoiceDelegation(sessionId, id, user.displayContent, callId)
      const preview = () => voiceDelegationContext(voiceDelegationForInput(sessionId, id), sessionId, id)
      const before = requests.length
      const pending = preview()
      expect(preview()).toEqual(pending)
      expect(requests).toHaveLength(before)
      expect(await dispatchChatToSession({ sessionId, userMessageId: id, content: user.displayContent,
        rawUserContent: user.displayContent, userTurnAdmission: user, rendererUserTurnClaim: 'new', backendType: 'native_agent',
        apiProvider: 'xai', model: 'grok-4.6', allowedTools: ['web_search'], emitResponses: false })).toMatchObject({ ok: true })
      expect(requests).toHaveLength(before + 1)
      return pending
    }
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'usage', final: true, usage: {
        inputTokens: 1000, outputTokens: 100, cachedInputTokens: requests.length === 1 ? 0 : 600,
      } }
      yield { type: 'text_delta', delta: '已核对当前界面。'.repeat(100) }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      speech(1, '初始窗口', '收到窗口描述')
      checkpointVoiceTranscript(sessionId, {
        type: 'turn_sealed', callId: 'different-call', turnIndex: 1, userText: '另一通电话', assistantText: '',
      })
      expect(requests).toHaveLength(0)
      expect(await send('voice-user-a')).toContain('初始窗口')
      expect(latestInput()).toContain('收到窗口描述')
      expect(latestInput()).not.toContain('另一通电话')
      speech(3, '第三个标签')
      speech(4, '闲聊问候', '闲聊答复')
      expect(requests).toHaveLength(1)
      const next = await send('voice-user-b')
      expect(next).toContain('第三个标签')
      expect(next).not.toContain('初始窗口')
      // Prior turns can remain in history. Only the newly appended envelope is incremental.
      expect(JSON.stringify(requests[1]!.messages)).toContain('初始窗口')
      expect(latestInput()).not.toContain('初始窗口')
      expect(latestInput()).toContain('第三个标签')
      expect(latestInput()).toContain('闲聊问候')
      expect(latestInput()).toContain('闲聊答复')
      expect(readAgentUsageInDatabase(getDb(), { executor: 'chat', provider: 'xai' })).toMatchObject({
        measuredRequests: 2, unmeasuredRequests: 0, cacheMeasuredInputTokens: 2000, cachedInputTokens: 600,
      })
      const compact = await executeManualCompaction(() => null, { compactContext: compactHbsHarnessCoreSession },
        { sessionId, mode: 'commit' })
      expect(compact, compact.reason).toMatchObject({ status: 'compacted' })
      speech(2, '迟到的指令')
      speech(1, '更正后的窗口', '收到窗口描述')
      const corrected = await send('voice-user-c')
      expect(latestInput()).toContain('迟到的指令')
      expect(latestInput()).toContain('更正后的窗口')
      expect(latestInput()).toContain('"correction":true')
      expect(latestInput()).not.toMatch(/收到窗口描述|闲聊问候|闲聊答复|第三个标签|另一通电话/u)
      expect(corrected).toContain('迟到的指令')
      expect(corrected).toContain('更正后的窗口')
      expect(corrected).toContain('"correction":true')
      expect(corrected).not.toContain('第三个标签')
      expect(voiceDelegationContext(undefined, sessionId)).toBeUndefined()
    } finally { livePerception.end(callId!) }
  })

  it('commits an interrupted hosted turn with retained native image steering to SQLite without disconnecting Live', async () => {
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const sessionId = 'interrupted-live-steering'
    harness.providerName = 'xai-responses'
    createSession({ id: sessionId, title: 'Interrupted steering', createdAt: 1, updatedAt: 1,
      metadata: { webSearchExecution: 'provider' }, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const inputs = [{ id: 'voice-user-2', message: [{ type: 'text' as const, text: 'Additional input' },
      { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 } }] }]
    let requests = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      requests++
      yield { type: 'text_delta', delta: 'Partial output' }
      yield { type: 'steering', status: 'accepted', inputs }
      yield { type: 'steering', status: 'unknown', inputs }
      yield { type: 'error', code: 'openai_websocket_delivery_unknown', message: 'Disconnected', retryable: false }
    } }
    const user = admittedUserTurn({ messageId: 'voice-user-1', displayContent: 'Begin' })
    try {
      const result = await dispatchChatToSession({ sessionId, userMessageId: user.messageId, content: user.displayContent,
        rawUserContent: user.displayContent, userTurnAdmission: user, rendererUserTurnClaim: 'new', backendType: 'native_agent',
        apiProvider: 'xai', model: 'grok-4.6', allowedTools: ['web_search'], emitResponses: false })
      expect(result).toMatchObject({ ok: false, completed: true, outcome: { reason: 'provider_activity_interrupted' } })
      expect(requests).toBe(1)
      const restored = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
      expect(restored?.turns.at(-1)).toMatchObject({ status: 'completed', steeringMessageIds: ['voice-user-2'] })
      expect(restored?.messages.at(-2)?.content[1]?.type).toBe('image')
      expect(restored?.messages.at(-1)?.outcome?.reason).toBe('provider_activity_interrupted')
      expect(livePerception.snapshot().call?.callId).toBe(callId)
    } finally { livePerception.end(callId!) }
  })

  it('uses the newly selected session preferred model on manual retry while preserving failed turns in durable storage', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'manual-retry-switched-model-integration'
    createSession({
      id: sessionId,
      title: 'Manual retry model switch',
      createdAt: 1,
      updatedAt: 1,
      metadata: { webSearchExecution: 'provider' },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    let finishRetry!: () => void
    const gate = new Promise<void>(resolve => { finishRetry = resolve })
    const observedModels: Array<string | undefined> = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        observedModels.push(request.modelId)
        if (observedModels.length === 1) {
          throw Object.assign(new Error("Permission 'aiplatform.endpoints.predict' denied"), {
            code: 'xai_http_403',
          })
        }
        await gate
        yield { type: 'text_delta', delta: 'Switched model succeeded.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Continue writing.' })
    const first = await dispatchChatToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'xai',
      model: 'grok-4.6',
      modelLabel: 'Grok 4.6',
      providerLabel: 'xAI',
      allowedTools: ['web_search'],
      emitResponses: false,
    })
    expect(first).toMatchObject({
      ok: false,
      completed: true,
      outcome: { status: 'incomplete', reason: 'provider_activity_interrupted', retryable: true },
    })

    const before = readHbsHarnessCoreSessionHistory({ sessionId })
    const failedAssistantId = before.turnSettlement!.assistantMessageId!
    const failedSessionMeta = getSessionMetadata(sessionId) ?? {}
    updateSessionMeta(sessionId, {
      metadata: {
        ...failedSessionMeta,
        preferredBackendType: 'native_agent',
        preferredApiProvider: 'xai',
        preferredModelId: 'api_xai::grok-4.6-mini',
        preferredModelLabel: 'Grok 4.6 Mini',
        preferredProviderLabel: 'xAI',
      },
    })

    const preflight = vi.spyOn(coreStorage, 'readVerifiedCoreDispatchBoundaryInDatabase')
    try {
      const admitted = await handleChatContinue({ sessionId, continuationMessageId: failedAssistantId, waitFor: 'admission' })
      expect(admitted).toEqual({ ok: true })
      expect(preflight.mock.results.some(result => typeof result.value === 'number')).toBe(true)
      expect(getDb().prepare('SELECT status FROM hbs_harness_core_turns WHERE session_id=? ORDER BY turn_ordinal DESC LIMIT 1')
        .pluck().get(sessionId)).toBe('running')
    } finally { finishRetry(); preflight.mockRestore() }
    await vi.waitFor(() => expect(readHbsHarnessCoreSessionHistory({ sessionId }).messages.at(-1)?.content).toBe('Switched model succeeded.'))
    expect(observedModels).toEqual(['grok-4.6', 'grok-4.6-mini'])
    expect(getSessionMetadata(sessionId)).toMatchObject({
      preferredModelId: 'api_xai::grok-4.6-mini',
      preferredModelLabel: 'Grok 4.6 Mini',
      lastExecutionModel: 'grok-4.6-mini',
      lastExecutionModelLabel: 'Grok 4.6 Mini',
    })
    const after = readHbsHarnessCoreSessionHistory({ sessionId })
    expect(after.messages.some((message) => message.id === failedAssistantId)).toBe(true)
    const snapshot = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
    expect(snapshot.turns.map((turn) => [turn.modelId, turn.outcome?.reason ?? 'ok'])).toEqual([
      ['grok-4.6', 'provider_activity_interrupted'],
      ['grok-4.6-mini', 'ok'],
    ])
  })

  it('keeps the complete visible transcript while actual Core requests restart after a durable context reset', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'session-real-context-reset'
    createCoreProfileSession(sessionId, 'Fresh model context')
    harness.providerSendHarnessCoreModelMessage.mockImplementation(() => (async function* () { yield { type: 'text', content: 'A completed reply.' }; yield { type: 'done', content: '', finishReason: 'stop' } })())
    const turn = async (id: string, content: string) => {
      const admission = admittedUserTurn({ messageId: id, displayContent: content })
      await expect(dispatchChatToSession({ sessionId, content, rawUserContent: content, userMessageId: id, rendererUserTurnClaim: 'new', userTurnAdmission: admission, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], requestId: `${id}-request`, emitResponses: false })).resolves.toMatchObject({ ok: true, completed: true })
    }
    await turn('before-reset', 'BEFORE_RESET_RETAINED_HISTORY')
    const before = getMessages(sessionId)
    const reset = resetChatSessionContext({ sessionId, requestId: 'actual-reset', expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
    expect(reset).toMatchObject({ ok: true, value: { changed: true, messageCount: 2 } })
    expect(getMessages(sessionId)).toEqual(before)
    await turn('after-reset', 'AFTER_RESET_FIRST_USER')
    const secondRequest = harness.providerSendHarnessCoreModelMessage.mock.calls.at(-1)![0]
    expect(JSON.stringify(secondRequest)).toContain('AFTER_RESET_FIRST_USER')
    expect(JSON.stringify(secondRequest)).not.toContain('BEFORE_RESET_RETAINED_HISTORY')
    expect(JSON.stringify(secondRequest)).not.toContain('先前对话的模型摘要')
    await turn('continued-reset', 'AFTER_RESET_NEXT_USER')
    const thirdRequest = JSON.stringify(harness.providerSendHarnessCoreModelMessage.mock.calls.at(-1)![0])
    expect(thirdRequest).toContain('AFTER_RESET_FIRST_USER')
    expect(thirdRequest).toContain('AFTER_RESET_NEXT_USER')
    expect(thirdRequest).not.toContain('BEFORE_RESET_RETAINED_HISTORY')
    expect(readHbsHarnessCoreSessionHistory({ sessionId }).messages.filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['BEFORE_RESET_RETAINED_HISTORY', 'AFTER_RESET_FIRST_USER', 'AFTER_RESET_NEXT_USER'])
  })

  it('sends a direct turn from a proved checkpoint without loading a full snapshot or reading archived image bytes', async () => {
    // First dispatch installs incidental Main schemas. Seal the test checkpoint
    // afterwards so SQLite's DDL cookie stays valid throughout the measured turn.
    let interrupt = false
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      if (interrupt) {
        interrupt = false
        yield { type: 'text_delta', delta: 'Incomplete.' }
        yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'provider_activity_interrupted', retryable: true } }
        return
      }
      yield { type: 'text_delta', delta: 'done' }; yield { type: 'done', finishReason: 'stop' }
    } }
    createCoreProfileSession('warm-schemas', 'Initialize dispatch')
    const warm = admittedUserTurn({ messageId: 'warm-user', displayContent: 'hello' })
    expect(await dispatchChatToSession({ sessionId: 'warm-schemas', content: 'hello', rawUserContent: 'hello',
      userMessageId: warm.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: warm,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [],
      requestId: 'warm-schema-request', emitResponses: false })).toMatchObject({ ok: true })
    ensureSessionAsyncStateSchema(getDb())
    const sessionId = 'direct-after-generated-image'
    createCoreProfileSession(sessionId, 'Checkpoint with archived image')
    const storage = createHbsHarnessStorage({ resolveDatabase: getDb })
    const messages: HarnessMessage[] = Array.from({ length: 920 }, (_, index) => ({
      id: `archived-${index}`, role: index % 2 === 0 ? 'user' : 'assistant', createdAt: index + 1,
      content: index < 2 ? [{ type: 'image', source: { type: 'base64', mediaType: 'image/png',
        data: Buffer.alloc(65536, index + 1).toString('base64') } }] : [{ type: 'text', text: `history ${index}` }],
    }))
    await storage.save({ schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: messages.length,
      messages,
      turns: completedHistoryTurns(messages),
      contextCheckpoints: [{ id: 'cp', createdAt: messages.length, sourceMessageCount: messages.length,
        sourceMessageIds: messages.map(message => message.id), summary: [{ type: 'text', text: 'generated an image' }],
        estimatedTokensBefore: 5000, estimatedTokensAfter: 5 }],
    }, null)
    const db = getDb()
    expect(db.transaction(() => coreStorage.readVerifiedCoreDispatchBoundaryInDatabase(db, sessionId))()).toBe(messages.length)
    const full = vi.spyOn(coreStorage, 'loadHbsHarnessCoreSnapshotInDatabase')
    const sql = vi.spyOn(db, 'prepare')
    try {
      const admission = admittedUserTurn({ messageId: 'new-user', displayContent: 'continue' })
      const result = await dispatchChatToSession({ sessionId, content: 'continue', rawUserContent: 'continue',
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [],
        requestId: 'new-image-followup', emitResponses: false })
      expect(result).toMatchObject({ ok: true, completed: true })
      interrupt = true
      const next = admittedUserTurn({ messageId: 'retry-user', displayContent: 'continue again' })
      expect(await dispatchChatToSession({ sessionId, content: next.displayContent, rawUserContent: next.displayContent,
        userMessageId: next.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: next,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [],
        requestId: 'interrupt-for-retry', emitResponses: false })).toMatchObject({ completed: true, outcome: { retryable: true } })
      const failedId = db.prepare('SELECT assistant_message_id FROM hbs_harness_core_turns WHERE session_id=? ORDER BY turn_ordinal DESC LIMIT 1')
        .pluck().get(sessionId) as string
      expect(await handleChatContinue({ sessionId, continuationMessageId: failedId })).toMatchObject({ ok: true, assistantResponseText: 'done' })
      expect(full).not.toHaveBeenCalled()
      expect(sql.mock.calls.filter(([query]) => query.includes('SELECT b.bytes'))).toEqual([])
    } finally { full.mockRestore(); sql.mockRestore() }
  })

  it('automatically compacts a durable Core session before its context budget is exhausted', async () => {
    harness.providerName = 'xai-responses'
    // Keep enough capacity for the normal system/tool prefix now reused by the
    // summary request, while exercising a catalog-provided early trigger. The
    // payload must also grow beyond Core's retained-recent history window so a
    // genuinely compressible prefix exists.
    harness.contextWindowTokens = 64_000
    harness.autoCompactTriggerTokens = 10_000
    const sessionId = 'session-core-automatic-compaction'
    createCoreProfileSession(sessionId, 'Automatic Core compaction')
    let summaryRequests = 0
    harness.rawHarnessModel = Object.freeze({
      capabilities: Object.freeze({ toolCalls: true, reasoning: false }),
      async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
        if (request.turnId.startsWith('compaction:')) {
          summaryRequests += 1
          yield { type: 'text_delta', delta: 'x' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        yield { type: 'text_delta', delta: 'Durable answer.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    })

    for (let index = 0; index < 8 && summaryRequests === 0; index += 1) {
      const content = `turn-${index + 1}: ${'context '.repeat(2_500)}`
      const admission = admittedUserTurn({
        messageId: `core-automatic-compaction-user-${index + 1}`,
        displayContent: content,
      })
      const dispatchResult = await dispatchChatToSession({
        sessionId,
        content,
        rawUserContent: content,
        userMessageId: admission.messageId,
        rendererUserTurnClaim: 'new',
        userTurnAdmission: admission,
        backendType: 'native_agent',
        apiProvider: 'deepseek',
        model: 'deepseek-v4-flash',
        allowedTools: [],
        requestId: `request-core-automatic-compaction-${index + 1}`,
        emitResponses: false,
      })
      expect(
        dispatchResult,
        `automatic compaction turn ${index + 1}: ${JSON.stringify(dispatchResult)}`,
      ).toMatchObject({ ok: true, completed: true })
    }

    expect(summaryRequests).toBeGreaterThan(0)
    const durableSnapshot = await createHbsHarnessStorage({
      resolveDatabase: getDb,
    }).load(sessionId)
    expect(durableSnapshot?.contextCheckpoints.length).toBeGreaterThan(0)
  })

  it('pins a committed conversation budget for the active turn and compacts with the new budget on the next turn', async () => {
    const sessionId = 'session-context-budget-next-turn'
    createCoreProfileSession(sessionId, 'Context budget next turn')
    const target = { sessionId, selection: { backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash' } }
    const policy = conversationContextPolicy.read(target)
    conversationContextPolicy.update({ ...target, expectedRevision: policy.revision, inputBudgetTokens: 96_000 })
    let answers = 0
    let summaries = 0
    harness.rawHarnessModel = Object.freeze({
      capabilities: Object.freeze({ toolCalls: true, reasoning: false }),
      async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
        if (request.turnId.startsWith('compaction:')) {
          summaries += 1
          yield { type: 'text_delta', delta: 'Earlier context summarized.' }
        } else {
          answers += 1
          if (answers === 4) conversationContextPolicy.update({ ...target, expectedRevision: conversationContextPolicy.read(target).revision, inputBudgetTokens: 12_000 })
          yield { type: 'text_delta', delta: 'Budget-aware answer.' }
        }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    for (let index = 0; index < 5; index += 1) {
      const content = index < 4 ? `Seed ${index}: ${'context '.repeat(3_500)}` : 'Continue with the new budget.'
      const admission = admittedUserTurn({ messageId: `budget-user-${index}`, displayContent: content })
      expect(await dispatchChatToSession({ sessionId, content, rawUserContent: content, userMessageId: admission.messageId,
        rendererUserTurnClaim: 'new', userTurnAdmission: admission, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash',
        allowedTools: [], requestId: `budget-request-${index}`, emitResponses: false })).toMatchObject({ ok: true, completed: true })
      if (index < 4) expect(summaries).toBe(0)
    }
    expect(answers).toBe(5)
    expect(summaries).toBeGreaterThan(0)
    const messages = getMessages(sessionId)
    const saved = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    const budgets = saved?.messages.filter((message) => message.role === 'assistant').map((message) => readHbsHarnessCoreProviderMessageMetadata(message.metadata)?.runtimeContextBudget)
    expect(budgets?.[3]).toMatchObject({ inputBudgetTokens: 96_000, effectiveInputBudgetTokens: 96_000, contextWindowTokens: 128_000 })
    expect(budgets?.[4]).toMatchObject({ inputBudgetTokens: 12_000, effectiveInputBudgetTokens: 12_000, contextWindowTokens: 128_000 })
    expect(messages.filter((message) => message.role === 'user')).toHaveLength(5)
    expect(saved?.contextCheckpoints.length).toBeGreaterThan(0)
  })

  it('persists Provider usage in Core and reuses it as the next-turn planning anchor', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'session-durable-core-provider-usage-anchor'
    createCoreProfileSession(sessionId, 'Durable Core Provider usage anchor')
    let providerRequest = 0
    harness.providerSendHarnessCoreModelMessage.mockImplementation(() => (async function* () {
      providerRequest += 1
      if (providerRequest === 1) {
        yield {
          type: 'metadata',
          content: '',
          meta: {
            providerUsage: {
              source: 'xai-responses-test',
              scope: 'request',
              rawInputTokenSemantics: 'includes_cache_read_and_creation',
              rawOutputTokenSemantics: 'includes_reasoning',
              totalTokenSemantics: 'input_plus_output',
              inputTokens: 120_000,
              outputTokens: 20,
              totalTokens: 120_020,
              liveContextTokens: 120_000,
              liveContextSemantics: 'current_request_input',
              usageEventSemantics: 'final_snapshot',
            },
          },
        }
      }
      yield { type: 'text', content: `usage-backed answer ${providerRequest}` }
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())

    const first = admittedUserTurn({
      messageId: 'usage-anchor-user-1',
      displayContent: `establish a Provider usage anchor ${'earlier details '.repeat(400)}`,
    })
    await expect(dispatchChatToSession({
      sessionId,
      content: first.displayContent,
      rawUserContent: first.displayContent,
      userMessageId: first.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: first,
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      model: 'deepseek-v4-flash',
      allowedTools: [],
      requestId: 'request-usage-anchor-1',
      emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })

    const firstSnapshot = await createHbsHarnessStorage({
      resolveDatabase: getDb,
    }).load(sessionId)
    const firstAssistant = firstSnapshot?.messages.find((message) => (
      message.role === 'assistant'
    ))
    expect(readHbsHarnessCoreProviderMessageMetadata(firstAssistant?.metadata))
      .toMatchObject({
        providerUsage: {
          inputTokens: 120_000,
          outputTokens: 20,
          liveContextTokens: 120_000,
        },
        contextAccounting: {
          source: 'chat_handler',
          stage: 'usage',
          anchorTokens: 120_000,
        },
      })

    const second = admittedUserTurn({
      messageId: 'usage-anchor-user-2',
      displayContent: `reuse the durable usage anchor ${'delta '.repeat(10_000)}`,
    })
    await expect(dispatchChatToSession({
      sessionId,
      content: second.displayContent,
      rawUserContent: second.displayContent,
      userMessageId: second.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: second,
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      model: 'deepseek-v4-flash',
      allowedTools: [],
      requestId: 'request-usage-anchor-2',
      emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })

    expect(harness.providerAcquireHarnessCoreSessionModelLease).toHaveBeenCalledTimes(2)
    expect(harness.providerSendHarnessCoreModelMessage).toHaveBeenCalledTimes(3)
    const secondSnapshot = await createHbsHarnessStorage({
      resolveDatabase: getDb,
    }).load(sessionId)
    expect(secondSnapshot?.contextCheckpoints).toHaveLength(1)
    expect(secondSnapshot?.contextCheckpoints[0]).toMatchObject({
      estimatedTokensBefore: expect.any(Number),
      estimatedTokensAfter: expect.any(Number),
      sourceMessageIds: expect.arrayContaining([first.messageId]),
    })
  })
  it('rejects a legacy compaction checkpoint for a Core-owned transcript', () => {
    const sessionId = 'session-core-rejects-legacy-compaction'
    createSession({
      id: sessionId,
      title: 'Core transcript compaction boundary',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })

    expect(() => commitContextCompactionSessionSegment({
      version: 1,
      id: 'forbidden-legacy-compaction-segment',
      sessionId,
      channel: 'active_compaction',
      trigger: 'manual_user',
      scope: 'session',
      createdAt: '2026-08-29T00:00:00.000Z',
      createdBy: 'user',
      sourceRefs: [{ kind: 'session', id: sessionId }],
      summary: 'This legacy checkpoint must not be persisted.',
      replacementCheckpoint: {
        kind: 'history-replacement',
        sourceHistoryRevision: getSessionHistoryRevision(sessionId),
        prefixEndSequence: 1,
        prefixEndMessageId: 'nonexistent-core-message',
        rawHistoryPrefixMessageCount: 1,
        retainedTailMessageCount: 0,
        projectionKey: CONTEXT_COMPACTION_PROJECTION_KEY,
        retainedMessageRefs: [],
      },
    } satisfies ContextCompactionSegment)).toThrow(
      'harness_session_transcript_owner_mismatch:legacy:core_v1',
    )
    expect(loadContextCompactionSessionSegments(sessionId)).toEqual([])
  })

  it('never migrates populated legacy transcripts or unattested pre-cutover sessions into Core', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'session-populated-legacy-core-rejection'
    createSession({ id: sessionId, title: 'Populated legacy rejection', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest(sessionId, [{
      id: 'populated-legacy-user', sessionId, role: 'user', content: 'Legacy verified question',
      timestamp: 1, historySequence: 1, isComplete: true,
      metadata: JSON.stringify({ modelContent: 'Legacy verified question' }),
    }, {
      id: 'populated-legacy-assistant', sessionId, role: 'assistant', content: 'Legacy verified answer',
      backendType: 'native_agent', modelId: 'deepseek-v4-flash', timestamp: 2, historySequence: 2, isComplete: true,
      metadata: JSON.stringify({
        finishReason: 'stop',
        turnSettlement: {
          version: 1, status: 'normal', assistantMessageId: 'populated-legacy-assistant', settledAt: 2,
          metadataDigest: 'sha256:5c6b094072874e51023035c2a36f8879eee25e184b46dd0f0c3c313538cf156b',
          requestId: 'request-populated-legacy', userMessageId: 'populated-legacy-user',
        },
      }),
    }])
    const legacyTranscriptPayload = JSON.stringify({
      schemaVersion: 1, provider: 'deepseek', model: 'deepseek-v4-flash', answer: 'Legacy verified answer',
    })
    createOptionalProviderTranscriptTable(getDb())
    getDb().prepare(`
      INSERT INTO openai_compatible_provider_transcripts (
        session_id, provider, endpoint_fingerprint, model, profile, transcript_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(sessionId, 'deepseek', `sha256:${'a'.repeat(64)}`, 'deepseek-v4-flash', 'test-profile@1', legacyTranscriptPayload, 3)
    const legacyMessagesBeforeDispatch = getMessages(sessionId)

    await expect(dispatchChatToSession({
      sessionId, content: 'Do not import the old transcript', rawUserContent: 'Do not import the old transcript',
      userMessageId: 'rejected-current-user', rendererUserTurnClaim: 'new',
      userTurnAdmission: admittedUserTurn({ messageId: 'rejected-current-user', displayContent: 'Do not import the old transcript' }),
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash',
      allowedTools: [], requestId: 'request-populated-legacy-rejection', emitResponses: false,
    })).resolves.toMatchObject({ ok: false, errorCode: 'chat_session_core_route_unsupported' })

    expect(harness.providerAcquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId)).toBe('legacy')
    expect(getDb().prepare(`SELECT COUNT(*) AS count FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} WHERE session_id = ?`).get(sessionId)).toEqual({ count: 0 })
    expect(getMessages(sessionId)).toEqual(legacyMessagesBeforeDispatch)
    expect(getDb().prepare('SELECT transcript_json AS transcriptJson FROM openai_compatible_provider_transcripts WHERE session_id = ?').get(sessionId))
      .toEqual({ transcriptJson: legacyTranscriptPayload })

    // Custom Anthropic vision override on an unattested legacy session also stays fail-closed.
    harness.providerName = 'anthropic-messages'
    harness.anthropicEndpoint = 'https://anthropic-proxy.example.test/v1'
    harness.anthropicVisionOverride = true
    const anthropicSessionId = 'session-custom-anthropic-images'
    createSession({ id: anthropicSessionId, title: 'Custom Anthropic images', createdAt: 1, updatedAt: 1 })
    const imageAdmission = admittedUserTurn({
      messageId: 'custom-anthropic-image-user',
      displayContent: 'Describe this image.',
      attachments: [{ type: 'image', name: 'custom-endpoint-map.png', mimeType: 'image/png', content: ONE_PIXEL_PNG_BASE64 }],
    })
    await expect(dispatchChatToSession({
      sessionId: anthropicSessionId, content: imageAdmission.displayContent, rawUserContent: imageAdmission.displayContent,
      userMessageId: imageAdmission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: imageAdmission,
      backendType: 'native_agent', apiProvider: 'anthropic', model: 'claude-sonnet-4-5',
      allowedTools: [], requestId: 'request-custom-anthropic-images', emitResponses: false,
    })).resolves.toMatchObject({ ok: false, errorCode: 'chat_session_core_route_unsupported' })
    expect(getMessages(anthropicSessionId)).toEqual([])
  })
})
