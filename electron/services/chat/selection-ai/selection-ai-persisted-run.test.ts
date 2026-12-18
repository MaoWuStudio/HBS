// SPDX-License-Identifier: MPL-2.0
import { readAppShutdownActivity } from '../../config/app-shutdown-activity'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  type SelectionAiPersistedRunIdentityResponse,
  type SelectionAiPersistedRunRequest,
} from '@shared/selection-ai/selectionAiPersistedRun'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import {
  closeDatabase,
  getMessages,
  getSessionById,
  trashSession,
} from '../../persistence/database/app-database'
import { commitCanonicalAssistantTurnTerminal } from '../../persistence/database/canonical-assistant-turn-commit'
import { admitSelectionAiPersistedRun } from '../../persistence/database/selection-ai-persisted-run-admission'
import type { SelectionAiCompleteParams } from './selection-ai-completion'
import { projectSelectionAiPersistedProviderOutput } from './selection-ai-persisted-output'
import {
  buildSelectionAiSystemPrompt,
  SELECTION_AI_SYSTEM_PROMPT_PREFIX,
} from './selection-ai-persisted-prompt'
import {
  completeSelectionAiPersistedProviderRun,
  type SelectionAiPersistedProviderCompletion,
} from './selection-ai-persisted-provider-completion'
import { SelectionAiPersistedRunCoordinator } from './selection-ai-persisted-run-coordinator'
import { SelectionAiPersistedRunIdentityRegistry } from './selection-ai-persisted-run-identity'
import {
  readSelectionAiPersistedTerminal,
  recoverInterruptedSelectionAiPersistedRuns,
  settleInterruptedSelectionAiPersistedRun,
  settleSelectionAiPersistedProviderCompletion,
} from './selection-ai-persisted-terminal'
import {
  createSelectionAiProviderSessionId,
  registerSelectionAiProviderSession,
  SELECTION_AI_PROVIDER_SESSION_PREFIX,
  stopAllSelectionAiProviderSessions,
  stopPersistedSelectionAiProviderSession,
  stopSelectionAiProviderSession,
} from './selection-ai-provider-session'

const SESSION_IDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
] as const

const FORGED_UUID = 'ffffffff-ffff-4fff-bfff-ffffffffffff'
const EXTERNAL_BACKEND_TYPES = ['claude_code', 'codex', 'grok_build'] as const

function entropy(...ids: string[]) {
  return () => ids.shift() ?? FORGED_UUID
}

function persistedRequest(
  identity: Readonly<{ requestId: string; newSessionId: string }> = {
    requestId: SESSION_IDS[0],
    newSessionId: SESSION_IDS[1],
  },
  runId = `run-${identity.requestId.slice(0, 8)}`,
): SelectionAiPersistedRunRequest {
  return {
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    requestId: identity.requestId,
    newSessionId: identity.newSessionId,
    runId,
    surface: 'documents',
    outputMode: 'replacement',
    routeRequest: {
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'gpt-test',
      thinkingTier: 'off',
    },
    selection: { text: 'old text', blockIds: ['block-1'] },
    modelInput: { userPrompt: 'Rewrite the admitted selection.' },
    context: { kind: 'documents', documentPath: 'notes/a.md', documentTitle: 'A' },
  }
}

function externalRequest(
  identity: Readonly<SelectionAiPersistedRunIdentityResponse>,
  backendType: (typeof EXTERNAL_BACKEND_TYPES)[number],
  runId = `run-${identity.requestId.slice(0, 8)}`,
): SelectionAiPersistedRunRequest {
  return {
    ...persistedRequest(identity, runId),
    routeRequest: { backendType, model: 'legacy-external-model', thinkingTier: 'off' },
  }
}

function freshAuthority(requestId: string = SESSION_IDS[0], sessionId: string = SESSION_IDS[1]): unknown {
  const identities = new SelectionAiPersistedRunIdentityRegistry({
    now: () => 1_000,
    randomId: entropy(requestId, sessionId),
  })
  const identity = identities.issue()
  if (!identity) throw new Error('test identity was not issued')
  const consumed = identities.consume({ requestId: identity.requestId, newSessionId: identity.newSessionId })
  if (consumed.status !== 'claimed') throw new Error('test identity was not claimed')
  return consumed.claim
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => { resolve = next })
  return { promise, resolve }
}

describe('persisted Selection AI run coordinator and durable terminal settlement', () => {
  function admitLegacyExternalRun(backendType: (typeof EXTERNAL_BACKEND_TYPES)[number], now = 1_000) {
    const identities = new SelectionAiPersistedRunIdentityRegistry({
      now: () => now,
      randomId: entropy(SESSION_IDS[0], SESSION_IDS[1]),
    })
    const identity = identities.issue()!
    const claim = identities.consume({ requestId: identity.requestId, newSessionId: identity.newSessionId })
    if (claim.status !== 'claimed') throw new Error('identity claim unavailable')
    const admittedRequest = externalRequest(identity, backendType)
    const admission = admitSelectionAiPersistedRun({
      request: admittedRequest,
      createAuthority: claim.claim,
    }, { now: () => now })
    return { identity, admittedRequest, admission }
  }

  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-selection-ai-persisted-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  it('coalesces exact active retries behind one Provider call and publishes canonical history', async () => {
    const provider = deferred<SelectionAiPersistedProviderCompletion>()
    const completeProvider = vi.fn(() => provider.promise)
    const onHistoryCommit = vi.fn()
    let randomIndex = 0
    let now = 1_000
    const coordinator = new SelectionAiPersistedRunCoordinator({
      identityRegistryOptions: {
        now: () => now,
        randomId: () => SESSION_IDS[randomIndex++] ?? SESSION_IDS[0],
      },
      completeProvider,
      onHistoryCommit,
      now: () => now,
    })
    const identity = coordinator.reserve()!
    expect(identity.requestId).not.toBe(identity.newSessionId)
    const admittedRequest = persistedRequest(identity)

    const first = coordinator.complete(admittedRequest)
    const replay = coordinator.complete(structuredClone(admittedRequest))
    expect(completeProvider).toHaveBeenCalledTimes(1)
    expect(onHistoryCommit).toHaveBeenCalledWith(
      'selection_ai_admission',
      expect.objectContaining({ status: 'fresh', sessionId: identity.newSessionId }),
    )

    now = 2_000
    provider.resolve({
      status: 'completed',
      normalizedResultText: 'new text',
      rawOutputSha256: 'a'.repeat(64),
      rawOutputBytes: 8,
    })
    await expect(first).resolves.toMatchObject({
      status: 'completed',
      requestId: identity.requestId,
      executionSessionId: identity.newSessionId,
      normalizedResultText: 'new text',
    })
    await expect(replay).resolves.toMatchObject({ status: 'completed', normalizedResultText: 'new text' })
    expect(completeProvider).toHaveBeenCalledTimes(1)
    expect(onHistoryCommit).toHaveBeenLastCalledWith('selection_ai_terminal', expect.objectContaining({ messageCount: 2 }))
    expect(getSessionById(identity.requestId)).toBeNull()
    expect(getSessionById(identity.newSessionId)).not.toBeNull()
  })

  it('releases committed reservations and retains the full source across durable replay', async () => {
    const provider = deferred<SelectionAiPersistedProviderCompletion>()
    const completeProvider = vi.fn(() => provider.promise)
    const coordinator = new SelectionAiPersistedRunCoordinator({
      identityRegistryOptions: { maxIdentities: 1, now: () => 1_000, randomId: entropy(...SESSION_IDS) },
      now: () => 1_000,
      completeProvider,
    })
    const first = coordinator.reserve()!
    expect(coordinator.reserve()).toBeNull()
    const selectedText = `  ${'😀'.repeat(100_000)}\r\nSource end  `
    const userPrompt = `${'界'.repeat(400_000)} Prompt end`
    const original = {
      ...persistedRequest(first),
      selection: { text: selectedText, blockIds: ['block-1'] },
      modelInput: { userPrompt },
    }
    const pending = coordinator.complete(original)
    expect(completeProvider).toHaveBeenCalledOnce()
    expect(completeProvider).toHaveBeenCalledWith(original)
    expect(coordinator.reserve()).toMatchObject({ requestId: SESSION_IDS[2], newSessionId: SESSION_IDS[3] })
    expect(getMessages(first.newSessionId)[0]?.content).toBe(`Documents 局部 AI\n\n选区：\n${selectedText}`)
    provider.resolve({ status: 'completed', normalizedResultText: 'Rewritten.', rawOutputSha256: 'a'.repeat(64), rawOutputBytes: 10 })
    await expect(pending).resolves.toMatchObject({ status: 'completed', documentEditPlan: { operations: [{ target: { quote: selectedText } }] } })
    await expect(coordinator.complete(original)).resolves.toMatchObject({ status: 'completed', normalizedResultText: 'Rewritten.' })
    await expect(coordinator.complete({ ...original, selection: { text: selectedText + 'changed', blockIds: ['block-1'] } })).resolves.toMatchObject({ status: 'rejected' })
    expect(completeProvider).toHaveBeenCalledOnce()
  })

  it('lets typed cancellation settle the same canonical assistant before late completion', async () => {
    const provider = deferred<SelectionAiPersistedProviderCompletion>()
    let now = 3_000
    const coordinator = new SelectionAiPersistedRunCoordinator({
      identityRegistryOptions: { now: () => now, randomId: entropy(SESSION_IDS[2], SESSION_IDS[3]) },
      completeProvider: () => provider.promise,
      now: () => now,
    })
    const identity = coordinator.reserve()!
    const admittedRequest = persistedRequest(identity)
    const completion = coordinator.complete(admittedRequest)

    now = 4_000
    expect(coordinator.cancel({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: identity.requestId,
      executionSessionId: SESSION_IDS[0],
      runId: admittedRequest.runId,
    })).toMatchObject({ status: 'rejected', errorCode: 'selection_ai_run_not_admitted' })
    expect(coordinator.cancel({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: identity.requestId,
      executionSessionId: identity.newSessionId,
      runId: admittedRequest.runId,
    })).toMatchObject({
      status: 'cancelled',
      requestId: identity.requestId,
      executionSessionId: identity.newSessionId,
    })
    provider.resolve({ status: 'completed', normalizedResultText: 'late text', rawOutputSha256: 'b'.repeat(64), rawOutputBytes: 9 })
    await expect(completion).resolves.toMatchObject({ status: 'cancelled' })
  })

  it('does not create a session for an unreserved or malformed identity', async () => {
    const forgedIdentity = {
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: SESSION_IDS[0],
      newSessionId: SESSION_IDS[1],
    } as const
    const coordinator = new SelectionAiPersistedRunCoordinator({
      completeProvider: async () => ({ status: 'completed', normalizedResultText: 'must not run', rawOutputSha256: 'c'.repeat(64), rawOutputBytes: 12 }),
    })

    await expect(coordinator.complete(persistedRequest(forgedIdentity))).resolves.toMatchObject({
      status: 'rejected',
      errorCode: 'selection_ai_identity_unavailable',
    })
    expect(getSessionById(SESSION_IDS[0])).toBeNull()
    await expect(coordinator.complete({ requestId: SESSION_IDS[0] })).resolves.toMatchObject({
      status: 'rejected',
      errorCode: 'selection_ai_invalid_request',
    })
  })

  it.each(EXTERNAL_BACKEND_TYPES)('rejects a fresh %s run without consuming its Main-issued identity', async (backendType) => {
    const completeProvider = vi.fn(async () => ({
      status: 'completed' as const,
      normalizedResultText: 'direct result',
      rawOutputSha256: '9'.repeat(64),
      rawOutputBytes: 13,
    }))
    const onHistoryCommit = vi.fn()
    const coordinator = new SelectionAiPersistedRunCoordinator({
      identityRegistryOptions: { randomId: entropy(SESSION_IDS[0], SESSION_IDS[1]) },
      completeProvider,
      onHistoryCommit,
    })
    const identity = coordinator.reserve()!
    const runId = `fresh-${backendType}`

    await expect(coordinator.complete(externalRequest(identity, backendType, runId))).resolves.toMatchObject({
      status: 'rejected',
      errorCode: 'selection_ai_direct_model_required',
    })
    expect(getSessionById(identity.newSessionId)).toBeNull()
    expect(completeProvider).not.toHaveBeenCalled()
    expect(onHistoryCommit).not.toHaveBeenCalled()

    await expect(coordinator.complete(persistedRequest(identity, runId))).resolves.toMatchObject({
      status: 'completed',
      normalizedResultText: 'direct result',
    })
    expect(completeProvider).toHaveBeenCalledOnce()
    expect(getSessionById(identity.newSessionId)).not.toBeNull()
  })

  it.each(EXTERNAL_BACKEND_TYPES)('replays a completed legacy %s run and recovers admitted legacy runs without dispatching Provider', async (backendType) => {
    const completeProvider = vi.fn(async () => ({
      status: 'completed' as const,
      normalizedResultText: 'must not run',
      rawOutputSha256: '7'.repeat(64),
      rawOutputBytes: 12,
    }))
    const coordinator = new SelectionAiPersistedRunCoordinator({ completeProvider })

    const completed = admitLegacyExternalRun(backendType)
    settleSelectionAiPersistedProviderCompletion({
      request: completed.admittedRequest,
      admission: completed.admission,
      outcome: { status: 'completed', normalizedResultText: 'persisted legacy result', rawOutputSha256: '8'.repeat(64), rawOutputBytes: 23 },
      now: () => 2_000,
    })
    await expect(coordinator.complete(completed.admittedRequest)).resolves.toMatchObject({
      status: 'completed',
      requestId: completed.identity.requestId,
      executionSessionId: completed.identity.newSessionId,
      normalizedResultText: 'persisted legacy result',
    })

    const interrupted = admitSelectionAiPersistedRun({
      request: externalRequest({ schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION, requestId: SESSION_IDS[2], newSessionId: SESSION_IDS[3] }, backendType),
      createAuthority: freshAuthority(SESSION_IDS[2], SESSION_IDS[3]),
    }, { now: () => 1_000 })
    await expect(coordinator.complete(externalRequest(
      { schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION, requestId: SESSION_IDS[2], newSessionId: SESSION_IDS[3] },
      backendType,
    ))).resolves.toMatchObject({ status: 'failed', errorCode: 'selection_ai_interrupted_before_terminal' })
    expect(interrupted.sessionId).toBe(SESSION_IDS[3])
    expect(completeProvider).not.toHaveBeenCalled()
  })

  it('rejects stale run cancellation, recovers user-only admissions, and settles before trashing session', async () => {
    const staleProvider = deferred<SelectionAiPersistedProviderCompletion>()
    const staleCoordinator = new SelectionAiPersistedRunCoordinator({
      identityRegistryOptions: { randomId: entropy(SESSION_IDS[0], SESSION_IDS[1]) },
      completeProvider: () => staleProvider.promise,
    })
    const staleIdentity = staleCoordinator.reserve()!
    const staleCompletion = staleCoordinator.complete(persistedRequest(staleIdentity))
    expect(staleCoordinator.cancel({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: staleIdentity.requestId,
      executionSessionId: staleIdentity.newSessionId,
      runId: 'stale-run',
    })).toMatchObject({ status: 'rejected' })
    staleProvider.resolve({ status: 'completed', normalizedResultText: 'still completed', rawOutputSha256: 'd'.repeat(64), rawOutputBytes: 15 })
    await expect(staleCompletion).resolves.toMatchObject({ status: 'completed', normalizedResultText: 'still completed' })

    const firstProvider = deferred<SelectionAiPersistedProviderCompletion>()
    const firstCoordinator = new SelectionAiPersistedRunCoordinator({
      identityRegistryOptions: { randomId: entropy(SESSION_IDS[2], SESSION_IDS[3]) },
      completeProvider: () => firstProvider.promise,
    })
    const interruptedIdentity = firstCoordinator.reserve()!
    const interruptedRequest = persistedRequest(interruptedIdentity)
    const firstCompletion = firstCoordinator.complete(interruptedRequest)
    const restartedProvider = vi.fn(async () => ({ status: 'completed' as const, normalizedResultText: 'must not run', rawOutputSha256: 'e'.repeat(64), rawOutputBytes: 12 }))
    const restartedCoordinator = new SelectionAiPersistedRunCoordinator({ completeProvider: restartedProvider })
    await expect(restartedCoordinator.complete(interruptedRequest)).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'selection_ai_interrupted_before_terminal',
    })
    expect(restartedProvider).not.toHaveBeenCalled()
    firstProvider.resolve({ status: 'completed', normalizedResultText: 'late original result', rawOutputSha256: 'f'.repeat(64), rawOutputBytes: 20 })
    await expect(firstCompletion).resolves.toMatchObject({ status: 'failed', errorCode: 'selection_ai_interrupted_before_terminal' })
  })

  it('settles by request identity before deleting the independent execution session', async () => {
    const provider = deferred<SelectionAiPersistedProviderCompletion>()
    const coordinator = new SelectionAiPersistedRunCoordinator({
      identityRegistryOptions: { randomId: entropy(SESSION_IDS[0], SESSION_IDS[1]) },
      completeProvider: () => provider.promise,
    })
    const identity = coordinator.reserve()!
    const admittedRequest = persistedRequest(identity)
    const completion = coordinator.complete(admittedRequest)

    expect(trashSession(identity.newSessionId).id).toBe(identity.newSessionId)
    expect(getSessionById(identity.requestId)).toBeNull()
    provider.resolve({ status: 'completed', normalizedResultText: 'too late', rawOutputSha256: '1'.repeat(64), rawOutputBytes: 8 })
    await expect(completion).resolves.toMatchObject({
      status: 'cancelled',
      requestId: identity.requestId,
      executionSessionId: identity.newSessionId,
      runId: admittedRequest.runId,
    })
    const messages = getMessages(identity.newSessionId)
    expect(messages).toHaveLength(2)
    expect(messages[1]).toMatchObject({ role: 'assistant', content: '', isComplete: 1 })
    expect(JSON.parse(messages[1]?.metadata ?? '{}')).toMatchObject({
      selectionAiPersistedRunTerminal: { status: 'cancelled' },
    })
  })

  it.each(['replacement', 'answer'] as const)('saves and reopens a large %s result without a second output ceiling', async (outputMode) => {
    const admittedRequest = { ...persistedRequest(), outputMode }
    const admission = admitSelectionAiPersistedRun({ request: admittedRequest, createAuthority: freshAuthority() }, { now: () => 10_000 })
    const text = '正文😀'.repeat(300_000)
    const projected = projectSelectionAiPersistedProviderOutput({ rawOutput: text, outputMode, selectionText: admittedRequest.selection.text })
    if (projected.status !== 'accepted') throw new Error(projected.errorCode)
    const first = settleSelectionAiPersistedProviderCompletion({
      request: admittedRequest,
      admission,
      outcome: {
        status: 'completed',
        normalizedResultText: projected.normalizedResultText,
        rawOutputSha256: projected.rawOutputSha256,
        rawOutputBytes: projected.rawOutputBytes,
      },
      now: () => 20_000,
    })
    expect(first.terminalResult).toMatchObject({ status: 'completed', normalizedResultText: text })
    await closeDatabase()
    const reopened = readSelectionAiPersistedTerminal({ requestId: SESSION_IDS[0], executionSessionId: SESSION_IDS[1], runId: admittedRequest.runId })
    expect(reopened).toMatchObject({ status: 'completed', normalizedResultText: text })
    if (outputMode === 'replacement') {
      expect(reopened).toMatchObject({ documentEditPlan: { operations: [{ target: { kind: 'selection', quote: 'old text' }, markdown: text }] } })
    }
    const stored = getMessages(SESSION_IDS[1])[1]!
    expect(stored.content).toBe(text)
    expect(stored.metadata).toContain(projected.rawOutputSha256)
    expect(stored.metadata).toContain(`"rawOutputBytes":${Buffer.byteLength(text, 'utf8')}`)
  })

  it('persists one canonical normalized terminal, replays it without raw output, and repairs legacy trimmed quotes', () => {
    const selected = '  old text\r\n'
    const admittedRequest = { ...persistedRequest(), selection: { text: selected, blockIds: ['block-1'] } }
    const admission = admitSelectionAiPersistedRun({ request: admittedRequest, createAuthority: freshAuthority() }, { now: () => 10_000 })
    commitCanonicalAssistantTurnTerminal({
      sessionId: SESSION_IDS[1],
      assistantMessageId: admission.assistantMessageId,
      requestId: SESSION_IDS[0],
      userMessageId: admission.userMessageId,
      timestamp: 20_000,
      settlement: 'normal',
      content: 'new text',
      metadata: {
        selectionAiRunId: admittedRequest.runId,
        surface: 'documents',
        executionSessionId: SESSION_IDS[1],
        selectionAiPersistedRunTerminal: {
          schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
          requestId: SESSION_IDS[0],
          runId: admittedRequest.runId,
          requestDigest: admission.requestDigest,
          status: 'completed',
          rawOutputSha256: 'a'.repeat(64),
          rawOutputBytes: 8,
          documentEditPlan: {
            version: 'hongbaoshu.document-edit-plan.v1',
            operations: [{
              id: 'replaceSelection-1',
              type: 'replaceSelection',
              target: { kind: 'selection', quote: selected.trim() },
              markdown: 'new text',
            }],
          },
        },
      },
    })
    const identity = { requestId: SESSION_IDS[0], executionSessionId: SESSION_IDS[1], runId: admittedRequest.runId }
    expect(readSelectionAiPersistedTerminal({ ...identity, request: admittedRequest })).toMatchObject({
      status: 'completed',
      documentEditPlan: { operations: [{ target: { quote: selected } }] },
    })
    expect(() => readSelectionAiPersistedTerminal({
      ...identity,
      request: { ...admittedRequest, modelInput: { userPrompt: 'Changed prompt.' } },
    })).toThrow('selection_ai_persisted_terminal_corrupt')

    const replay = settleSelectionAiPersistedProviderCompletion({
      request: admittedRequest,
      admission,
      outcome: { status: 'completed', normalizedResultText: 'divergent late text', rawOutputSha256: 'b'.repeat(64), rawOutputBytes: 456 },
      now: () => 30_000,
    })
    expect(replay.mutation).toBeUndefined()
    expect(replay.terminalResult).toMatchObject({ status: 'completed', normalizedResultText: 'new text' })
    expect(getMessages(SESSION_IDS[1])).toHaveLength(2)
  })

  it.each(['provider', 'interrupted'] as const)('persists a %s failure only as system metadata and rehydrates its terminal result', async (kind) => {
    const admittedRequest = persistedRequest()
    const admission = admitSelectionAiPersistedRun({ request: admittedRequest, createAuthority: freshAuthority() }, { now: () => 10_000 })
    const identity = { requestId: SESSION_IDS[0], executionSessionId: SESSION_IDS[1], runId: admittedRequest.runId }
    const settlement = kind === 'provider'
      ? settleSelectionAiPersistedProviderCompletion({
          request: admittedRequest,
          admission,
          outcome: {
            status: 'failed',
            errorCode: 'provider_unavailable',
            errorMessage: 'The selected provider could not complete this request.',
            retryable: true,
            rawOutputSha256: 'd'.repeat(64),
            rawOutputBytes: 0,
          },
          now: () => 20_000,
        })
      : settleInterruptedSelectionAiPersistedRun({ ...identity, now: () => 20_000 })
    expect(settlement.terminalResult.status).toBe('failed')
    if (settlement.terminalResult.status !== 'failed') throw new Error('expected a failed terminal result')
    const { errorCode, errorMessage, retryable } = settlement.terminalResult
    const messages = getMessages(SESSION_IDS[1])
    expect(messages).toHaveLength(2)
    expect(messages[1]).toMatchObject({ role: 'assistant', content: '', isComplete: 1 })
    expect(JSON.parse(messages[1]!.metadata!)).toMatchObject({
      selectionAiPersistedRunTerminal: { status: 'failed', errorCode, errorMessage, retryable },
      turnError: { code: errorCode, message: errorMessage, retryable },
    })

    await closeDatabase()
    expect(readSelectionAiPersistedTerminal({ ...identity, request: admittedRequest })).toEqual(settlement.terminalResult)
    expect(recoverInterruptedSelectionAiPersistedRuns()).toEqual([])
    const late = settleSelectionAiPersistedProviderCompletion({
      request: admittedRequest,
      admission,
      outcome: { status: 'completed', normalizedResultText: 'late model answer', rawOutputSha256: 'e'.repeat(64), rawOutputBytes: 17 },
      now: () => 30_000,
    })
    expect(late.mutation).toBeUndefined()
    expect(late.terminalResult).toEqual(settlement.terminalResult)
    expect(getMessages(SESSION_IDS[1])).toEqual(messages)
  })
})

describe('SelectionAiPersistedRunIdentityRegistry', () => {
  const reference = (identity: Readonly<{ requestId: string; newSessionId: string }>) => ({
    requestId: identity.requestId,
    newSessionId: identity.newSessionId,
  })

  it('issues an immutable Main UUID identity and turns it into exactly one create-authorizing claim', () => {
    let now = 1_000
    const registry = new SelectionAiPersistedRunIdentityRegistry({
      ttlMs: 5_000,
      now: () => now,
      randomId: entropy(SESSION_IDS[0], SESSION_IDS[1]),
    })
    const identity = registry.issue()
    expect(identity).toEqual({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: SESSION_IDS[0],
      newSessionId: SESSION_IDS[1],
    })
    expect(identity && Object.isFrozen(identity)).toBe(true)
    expect(identity && Object.keys(identity)).not.toContain('runId')

    now = 1_100
    const first = registry.consume(reference(identity!))
    expect(first).toEqual({
      status: 'claimed',
      claim: expect.objectContaining({
        requestId: SESSION_IDS[0],
        newSessionId: SESSION_IDS[1],
        issuedAtMs: 1_000,
        expiresAtMs: 6_000,
      }),
    })
    expect(first.status === 'claimed' && Object.isFrozen(first.claim)).toBe(true)

    now = 1_200
    const repeated = registry.consume(reference(identity!))
    expect(repeated).toEqual({
      status: 'consumed',
      requestId: SESSION_IDS[0],
      newSessionId: SESSION_IDS[1],
      consumedAtMs: 1_100,
      expiresAtMs: 6_000,
      claim: first.status === 'claimed' ? first.claim : expect.anything(),
    })
  })

  it('fails closed for forged, expired, clock-skewed, or accessor-backed references', () => {
    let now = 2_000
    const registry = new SelectionAiPersistedRunIdentityRegistry({
      ttlMs: 100,
      now: () => now,
      randomId: entropy(SESSION_IDS[0], SESSION_IDS[1], SESSION_IDS[2], SESSION_IDS[3]),
    })
    const identity = registry.issue()!
    expect(registry.consume({ requestId: FORGED_UUID, newSessionId: SESSION_IDS[1] })).toEqual({ status: 'unavailable' })

    const getter = vi.fn(() => SESSION_IDS[0])
    const accessorReference = { newSessionId: SESSION_IDS[1] } as Record<string, unknown>
    Object.defineProperty(accessorReference, 'requestId', { enumerable: true, get: getter })
    expect(registry.consume(accessorReference)).toEqual({ status: 'unavailable' })
    expect(getter).not.toHaveBeenCalled()
    expect(registry.consume({ ...reference(identity), role: 'assistant' })).toEqual({ status: 'unavailable' })

    now = 1_999
    expect(registry.consume(reference(identity))).toEqual({ status: 'unavailable' })

    now = 2_100
    expect(registry.consume(reference(identity))).toEqual({ status: 'unavailable' })
  })

  it('bounds outstanding identities, releases expired capacity without recycling live collisions, and survives invalid entropy/clock', () => {
    let now = 1_000
    const bounded = new SelectionAiPersistedRunIdentityRegistry({
      maxIdentities: 1,
      now: () => now,
      randomId: entropy(SESSION_IDS[0], SESSION_IDS[1]),
    })
    const first = bounded.issue()!
    expect(bounded.issue()).toBeNull()
    expect(bounded.consume(reference(first)).status).toBe('claimed')
    expect(bounded.issue()).toBeNull()

    const collision = new SelectionAiPersistedRunIdentityRegistry({
      ttlMs: 50,
      maxIdentities: 2,
      now: () => now,
      randomId: entropy(
        SESSION_IDS[0], SESSION_IDS[1],
        SESSION_IDS[0], SESSION_IDS[1],
        SESSION_IDS[2], SESSION_IDS[3],
        SESSION_IDS[2], SESSION_IDS[3],
      ),
    })
    expect(collision.issue()?.requestId).toBe(SESSION_IDS[0])
    expect(collision.issue()?.requestId).toBe(SESSION_IDS[2])
    now = 1_050
    expect(collision.issue()).toMatchObject({ requestId: SESSION_IDS[2], newSessionId: SESSION_IDS[3] })

    const malformed = new SelectionAiPersistedRunIdentityRegistry({ now: () => 1_000, randomId: () => 'renderer-chosen-id' })
    const invalidClock = new SelectionAiPersistedRunIdentityRegistry({ now: () => Number.NaN, randomId: entropy(SESSION_IDS[0], SESSION_IDS[1]) })
    const throwingClock = new SelectionAiPersistedRunIdentityRegistry({ now: () => { throw new Error('clock') }, randomId: entropy(SESSION_IDS[0], SESSION_IDS[1]) })
    const throwingEntropy = new SelectionAiPersistedRunIdentityRegistry({ now: () => 1_000, randomId: () => { throw new Error('entropy') } })
    expect(malformed.issue()).toBeNull()
    expect(invalidClock.issue()).toBeNull()
    expect(invalidClock.consume({ requestId: SESSION_IDS[0], newSessionId: SESSION_IDS[1] })).toEqual({ status: 'unavailable' })
    expect(throwingClock.issue()).toBeNull()
    expect(throwingClock.consume({ requestId: SESSION_IDS[0], newSessionId: SESSION_IDS[1] })).toEqual({ status: 'unavailable' })
    expect(throwingEntropy.issue()).toBeNull()
  })
})

describe('persisted Selection AI provider completion, prompt and output projection', () => {
  const completionRequest = () => ({
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    runId: 'run-1',
    requestId: 'request-1',
    newSessionId: 'request-1',
    surface: 'documents',
    outputMode: 'replacement',
    routeRequest: { backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-test', thinkingTier: 'off' },
    selection: { text: 'old text', blockIds: ['block-1'] },
    modelInput: { userPrompt: 'Rewrite the admitted selection.' },
    context: { kind: 'documents', documentPath: 'notes/a.md', documentTitle: 'A' },
  } as const)

  it('keeps an invariant cacheable system prompt prefix across surfaces without Renderer slots', () => {
    const documents = buildSelectionAiSystemPrompt({ surface: 'documents', outputMode: 'replacement' })
    const plan = buildSelectionAiSystemPrompt({ surface: 'plan', outputMode: 'answer' })
    const skill = buildSelectionAiSystemPrompt({ surface: 'skill', outputMode: 'replacement' })
    for (const prompt of [documents, plan, skill]) {
      expect(prompt.startsWith(SELECTION_AI_SYSTEM_PROMPT_PREFIX)).toBe(true)
    }
    expect(documents).toContain('Surface: Documents.')
    expect(plan).toContain('Output mode: answer.')
    expect(skill).toContain('Surface: Skill document.')
    expect(skill).not.toContain('targetSkillName')
    expect(skill).not.toContain('documentPath')
  })

  it('builds the Provider request entirely in Main, returns normalized output, and handles failure/omitted model/incomplete signals', async () => {
    const dispatch = vi.fn(async (_params: SelectionAiCompleteParams) => ({
      ok: true,
      completed: true,
      assistantResponseText: 'Suggested text: new text\n\nExplanation:\ninternal',
    }))

    const result = await completeSelectionAiPersistedProviderRun(completionRequest(), dispatch)
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'selection-ai-persisted-run:request-1',
      userPrompt: ['[User instruction]', 'Rewrite the admitted selection.', '', '[Admitted selection — literal source text]', 'old text'].join('\n'),
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'gpt-test',
      thinkingTier: 'off',
      systemPrompt: expect.stringMatching(/^\[HongBaoShu Selection AI Direct Request\]/u),
    }))
    expect(dispatch.mock.calls[0][0]).not.toHaveProperty('reasoningConfig')
    expect(dispatch.mock.calls[0][0]).not.toHaveProperty('externalAgentConfig')
    expect(dispatch.mock.calls[0][0]).not.toHaveProperty('cwd')
    expect(result).toMatchObject({
      status: 'completed',
      normalizedResultText: 'new text',
      documentEditPlan: { operations: [{ target: { kind: 'selection', quote: 'old text' }, markdown: 'new text' }] },
    })
    expect(result).not.toHaveProperty('rawOutput')

    const failed = await completeSelectionAiPersistedProviderRun(completionRequest(), async () => ({
      ok: false,
      errorCode: 'provider_error',
      errorMessage: 'untrusted Provider body with secrets',
      assistantResponseText: 'partial raw output',
    }))
    expect(failed).toMatchObject({
      status: 'failed',
      errorCode: 'selection_ai_provider_failed',
      errorMessage: 'Selection AI could not complete this request.',
      rawOutputBytes: 18,
    })
    expect(JSON.stringify(failed)).not.toContain('untrusted Provider body')

    const current = completionRequest()
    const { model: _model, ...routeWithoutModel } = current.routeRequest
    const omittedModelDispatch = vi.fn(async (_params: unknown) => ({ ok: true, completed: true, assistantResponseText: 'new text' }))
    await completeSelectionAiPersistedProviderRun({ ...current, routeRequest: { ...routeWithoutModel, thinkingTier: 'high' } }, omittedModelDispatch)
    expect(omittedModelDispatch.mock.calls[0]?.[0]).not.toHaveProperty('model')

    const incomplete = await completeSelectionAiPersistedProviderRun(completionRequest(), async () => ({
      ok: true,
      completed: false,
      assistantResponseText: 'partial text without done',
    }))
    expect(incomplete).toMatchObject({ status: 'failed', errorCode: 'selection_ai_provider_incomplete', retryable: true })
  })

  it('rebinds broad edit plans, preserves answer prose, rejects runtime trace/plans in answer mode, and retains large output', () => {
    const rawOutput = JSON.stringify({
      version: 'hongbaoshu.document-edit-plan.v1',
      operations: [{ id: 'unsafe', type: 'replaceSelection', target: { kind: 'document' }, markdown: 'safe replacement' }],
    })
    expect(projectSelectionAiPersistedProviderOutput({
      rawOutput,
      outputMode: 'replacement',
      selectionText: 'original selection',
      includeDocumentEditPlan: true,
    })).toMatchObject({
      status: 'accepted',
      normalizedResultText: 'safe replacement',
      documentEditPlan: { operations: [{ id: 'replaceSelection-1', type: 'replaceSelection', target: { kind: 'selection', quote: 'original selection' }, markdown: 'safe replacement' }] },
    })

    expect(projectSelectionAiPersistedProviderOutput({
      rawOutput: 'The entrance is visible from the north corridor.',
      outputMode: 'answer',
      selectionText: 'entrance',
    })).toMatchObject({ status: 'accepted', normalizedResultText: 'The entrance is visible from the north corridor.' })

    expect(projectSelectionAiPersistedProviderOutput({
      rawOutput: 'call_1|run_command|{"ok":true}',
      outputMode: 'answer',
      selectionText: 'question',
    })).toMatchObject({ status: 'rejected', errorCode: 'selection_ai_invalid_answer_output' })

    expect(projectSelectionAiPersistedProviderOutput({
      rawOutput,
      outputMode: 'answer',
      selectionText: 'question',
    })).toMatchObject({ status: 'rejected', errorCode: 'selection_ai_invalid_answer_output' })

    for (const outputMode of ['replacement', 'answer'] as const) {
      const text = '正文😀'.repeat(300_000)
      const projection = projectSelectionAiPersistedProviderOutput({ rawOutput: text, outputMode, selectionText: 'original' })
      expect(projection).toMatchObject({ status: 'accepted', normalizedResultText: text, rawOutputBytes: Buffer.byteLength(text, 'utf8') })
      expect(projection).not.toHaveProperty('rawOutput')
      expect(projection.rawOutputSha256).toMatch(/^[a-f0-9]{64}$/)
    }
  })
})

describe('Selection AI provider session identity', () => {
  it('creates unique Main-only provider session ids independent from renderer request ids', () => {
    const first = createSelectionAiProviderSessionId()
    const second = createSelectionAiProviderSessionId()
    expect(first).toMatch(/^selection-ai-provider:[0-9a-f-]{36}$/)
    expect(second).toMatch(/^selection-ai-provider:[0-9a-f-]{36}$/)
    expect(first).not.toBe(second)
    expect(first.startsWith(SELECTION_AI_PROVIDER_SESSION_PREFIX)).toBe(true)
    expect(first).not.toContain('existing-chat-session')
  })

  it('routes cancellation, rejects duplicate active external ids, and isolates persisted from transient stop-all', () => {
    const stop = vi.fn()
    const providerSessionId = createSelectionAiProviderSessionId()
    const registration = registerSelectionAiProviderSession({ externalRequestId: 'existing-chat-session', providerSessionId, stop })
    expect(registration).not.toBeNull()
    expect(registerSelectionAiProviderSession({ externalRequestId: 'existing-chat-session', providerSessionId: createSelectionAiProviderSessionId(), stop: vi.fn() })).toBeNull()
    expect(stopSelectionAiProviderSession('existing-chat-session')).toBe(true)
    expect(stop).toHaveBeenCalledExactlyOnceWith(providerSessionId)
    registration?.release()
    expect(stopSelectionAiProviderSession('existing-chat-session')).toBe(false)

    const transientStop = vi.fn()
    const anonymousStop = vi.fn()
    const persistedStop = vi.fn()
    const transient = registerSelectionAiProviderSession({ scope: 'transient', externalRequestId: 'shared-id', providerSessionId: 'transient-provider', stop: transientStop })
    const anonymous = registerSelectionAiProviderSession({ providerSessionId: 'anon-provider', stop: anonymousStop })
    const persisted = registerSelectionAiProviderSession({ scope: 'persisted', externalRequestId: 'shared-id', providerSessionId: 'persisted-provider', stop: persistedStop })
    expect(readAppShutdownActivity().ids).toHaveLength(3)
    expect(stopAllSelectionAiProviderSessions()).toBe(2)
    expect(transientStop).toHaveBeenCalledWith('transient-provider')
    expect(anonymousStop).toHaveBeenCalledWith('anon-provider')
    expect(persistedStop).not.toHaveBeenCalled()
    expect(stopPersistedSelectionAiProviderSession('shared-id')).toBe(true)
    expect(persistedStop).toHaveBeenCalledWith('persisted-provider')
    transient?.release()
    anonymous?.release()
    persisted?.release()
    expect(readAppShutdownActivity().ids).toHaveLength(0)
  })
})
