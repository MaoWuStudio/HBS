// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import type { RendererSafeSessionMetadata } from '@shared/chat/sessionHostCommands'
import { generationOverride, generationScope, generationUpdate } from '@shared/contracts/generationScopes'
import { creationGenerationDefaults, scopedGenerationConfig } from './session-generation'
import { generationParameterState, readGenerationRecord } from '@shared/contracts/generationParameters'
import { generationSettingsSnapshot, prepareModalitySettingsUpdate } from '../config/modality-settings'
import type { AppConfig } from '../config/config-store'
import {
  PROVISIONAL_SESSION_METADATA_KEY,
  readProvisionalSessionMetadata,
} from '@shared/chat/provisionalSessionLifecycle'
import {
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'
import { GEMINI_RESPONSE_RECORDING_METADATA_KEY } from '@shared/providers/providerResponseRecording'
import { PROVIDER_RUNTIME_STATE_KEY } from '@shared/providers/providerSessionStateMetadata'
import {
  CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY,
} from '@shared/runtime/context/contextCompactionTriggerStateMetadata'
import { SESSION_EXECUTION_ROUTE_METADATA_KEY } from '@shared/runtime/sessionExecutionRoute'
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('./app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import { tryAcquireMainSessionOperation } from '../session-operations/main-session-operation-admission'
import {
  closeDatabase,
  createSession,
  getDb,
  getMessages,
  getSessionById,
  patchMainSessionMetadataFields,
  trashSession,
  updateSessionMeta,
} from './database/app-database'
import {
  HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from './database/harness-session-transcript-owner'
import {
  HBS_HARNESS_CORE_SESSION_PROFILE,
  HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY,
  isHbsHarnessCoreSessionProfile,
} from './database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from './database/hbs-harness-storage'
import { appendLegacySessionHistoryForTest } from './database/test-support/legacy-session-history-test-fixtures'
import {
  createMainOwnedSession,
  createMainOwnedSessionBranch,
} from './main-owned-session-service'
import {
  finalizeMainOwnedSessionDraft,
  patchMainOwnedSessionState,
  patchRendererSessionState,
  renameMainOwnedSession,
} from './main-owned-session-state-service'
import { branchHistory, editHistoryMessage, truncateHistory } from './session-history-commands'
import * as sqliteWorkers from './sqlite-worker'
import { inheritSessionWebSearchExecution, migrateSessionWebSearchPreferences } from './session-web-search-preferences'

describe('Main-owned session creation', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-main-session-create-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  it('snapshots Agent and global search defaults once, preserving unknown values and explicit overrides', () => {
    const profiles = normalizeAgentProfiles([{ id: 'research', name: 'Research', webSearchExecution: 'provider' }])
    createSession({ id: 'legacy-agent', title: 'Agent', createdAt: 1, updatedAt: 1, metadata: { agentConfig: { id: 'research' }, retained: true } })
    createSession({ id: 'legacy-global', title: 'Global', createdAt: 1, updatedAt: 1 })
    createSession({ id: 'legacy-future', title: 'Future', createdAt: 1, updatedAt: 1, metadata: { webSearchExecution: { futureMode: true } } })
    migrateSessionWebSearchPreferences(getDb(), profiles, 'host')
    expect(getSessionById('legacy-agent')?.metadata).toMatchObject({ webSearchExecution: 'provider', retained: true })
    expect(getSessionById('legacy-global')?.metadata?.webSearchExecution).toBe('host')
    profiles[0].webSearchExecution = 'off'
    migrateSessionWebSearchPreferences(getDb(), profiles, 'auto')
    expect(getSessionById('legacy-agent')?.metadata?.webSearchExecution).toBe('provider')
    expect(getSessionById('legacy-global')?.metadata?.webSearchExecution).toBe('host')
    expect(getSessionById('legacy-future')?.metadata?.webSearchExecution).toEqual({ futureMode: true })

    const initialMetadata = { agentConfig: { id: 'research' } }
    const created = createMainOwnedSession({ title: 'New Agent', provisional: false, initialMetadata }, {
      webSearchExecutionSeed: inheritSessionWebSearchExecution(initialMetadata, profiles, 'auto'),
    })
    expect(created.metadata?.webSearchExecution).toBe('off')
    const overridden = createMainOwnedSession({ title: 'Override', provisional: false, initialMetadata: { ...initialMetadata, webSearchExecution: 'host' } }, { webSearchExecutionSeed: 'provider' })
    expect(overridden.metadata?.webSearchExecution).toBe('host')
    patchMainOwnedSessionState({ sessionId: 'legacy-future', patch: { set: { retained: 'changed' } } })
    expect(getSessionById('legacy-future')?.metadata?.webSearchExecution).toEqual({ futureMode: true })
    expect(() => patchMainOwnedSessionState({ sessionId: 'legacy-future', patch: { set: { webSearchExecution: 'future' } } })).toThrow('web_search_execution_invalid')
    patchMainOwnedSessionState({ sessionId: 'legacy-future', patch: { set: { webSearchExecution: 'off' } } })
    expect(getSessionById('legacy-future')?.metadata?.webSearchExecution).toBe('off')
  })

  it('stores only matching defaults at creation and restores each field without changing the live parent', () => {
    const target = { channelId: 'volcengine', model: 'doubao-seedance-2-0' }
    const other = { ...target, channelId: 'api_other' }
    const params = [{ ...target, values: { durationSec: 8, generateAudio: true, resolution: '720p' } },
      { ...other, values: { durationSec: 14 } }]
    const profiles = normalizeAgentProfiles([{ id: 'clip', videoGenerationParameters: [
      { ...target, values: { generateAudio: false, resolution: null } },
    ] }])
    const settings = prepareModalitySettingsUpdate({ videoGeneration: { parameters: params } },
      { videoGenerationSettings: { execution: 'volcengine', ...target } }, {})
    const config = { ...settings, agentProfiles: profiles }
    const initialMetadata = { agentId: 'clip' }
    const seed = creationGenerationDefaults(config, initialMetadata)
    expect(seed.parameters?.video).toEqual([{ ...target, values: { durationSec: 8, generateAudio: false, resolution: null } }])
    const created = createMainOwnedSession({ title: 'Video', initialMetadata, provisional: false }, { generationDefaults: seed })
    const change = (value: unknown) => patchMainOwnedSessionState({ sessionId: created.id,
      patch: { set: { videoGenerationParameters: value } as RendererSafeSessionMetadata } })
    const changed = generationSettingsSnapshot(prepareModalitySettingsUpdate({ videoGeneration: {
      parameters: [{ ...target, values: { durationSec: 13 } }] } }, config, {}))
    const read = () => generationParameterState('video', target, changed, profiles[0],
      getSessionById(created.id)!.metadata as Record<string, unknown>, 'session')
    expect(read().values.durationSec).toBe(8)
    change([{ ...target, values: { durationSec: 6 } }])
    expect(read()).toMatchObject({ values: { durationSec: 6, generateAudio: false, resolution: null },
      sources: { durationSec: 'session', generateAudio: 'created' } })
    change([])
    expect(read().values.durationSec).toBe(8)
    expect(generationParameterState('video', target, changed, profiles[0], {}, 'session').values.durationSec).toBe(13)
    expect(() => change([{ ...target, values: { prompt: 'private' } }])).toThrow('generation_parameters_invalid')
    expect(() => prepareModalitySettingsUpdate({ videoGeneration: { parameters: [
      { ...target, values: { durationSec: 99 } }] } }, {}, {})).toThrow('generation_parameters_invalid')
  })

  it('keeps automatic matching open without inventing defaults for old conversations', () => {
    const target = { channelId: 'local-art', model: 'a' }
    const initial = creationGenerationDefaults({}, null)
    const config = generationSettingsSnapshot({ imageGenerationSettings: { execution: 'auto', parameters: [
      { ...target, values: { seed: 0, size: '1024x1024' } },
      { ...target, model: 'bad', values: { prompt: 'private' } },
    ] } })
    expect(config.imageGeneration.parameters).toHaveLength(1)
    expect(generationParameterState('image', target, config, null, { generationDefaults: initial }, 'session').values).toEqual({})
    expect(generationParameterState('image', target, config, null, { generationDefaults: { image: 'auto' } }, 'session').values.seed).toBe(0)
    expect(generationParameterState('image', { ...target, model: 'b' }, config, null, {}, 'session').values).toEqual({})
  })

  it('projects only reusable scalar fields and media roles from a saved receipt', () => {
    const projected = readGenerationRecord({ kind: 'video', channelId: 'video', model: 'https://provider/private?secret',
      modelSource: 'session', inputs: ['firstFrame', '/private'], parameters: { prompt: 'private', seed: 0, generateAudio: false,
        resolution: 'https://private', unknown: 'private' }, sources: { prompt: 'call', seed: 'local', generateAudio: 'call', resolution: 'call' },
      result: { durationSec: -1, width: 1280, mimeType: 'video/mp4', url: 'private' } })
    expect(projected).toEqual({ kind: 'video', channelId: 'video', modelSource: 'session', inputs: ['firstFrame'],
      parameters: { seed: 0, generateAudio: false }, sources: { seed: 'local', generateAudio: 'call' },
      result: { width: 1280, mimeType: 'video/mp4' } })
  })

  it('pins full targets without touching chat selection and restores the original choice after overrides', () => {
    const initialMetadata = { agentConfig: { id: 'studio' }, preferredModelId: 'api::existing' }
    const image = { channelId: 'local-photo', model: 'photo-xl' }
    const video = { channelId: 'api_movie', model: 'movie-v1' }
    const scene = { channelId: 'local-mesh', model: 'mesh-1' }
    const config: AppConfig = {
      activeMode: 'api', providers: {},
      agentProfiles: normalizeAgentProfiles([{ id: 'studio', ...generationOverride('video', video) }]),
      imageGenerationSettings: { execution: image.channelId, channelId: image.channelId, openaiModel: image.model },
      videoGenerationSettings: { execution: 'volcengine', channelId: 'volcengine', model: 'old' },
      model3dGenerationSettings: { execution: scene.channelId, ...scene },
    }
    const seed = creationGenerationDefaults(config, initialMetadata)
    expect(seed).toEqual({ image, video, model3d: scene, audio: 'auto',
      parameters: { image: [{ ...image, values: {} }], video: [{ ...video, values: {} }] } })
    const created = createMainOwnedSession({ title: 'Studio', initialMetadata, provisional: false }, { generationDefaults: seed })
    const read = () => getSessionById(created.id)!.metadata as Record<string, unknown>
    const patch = (set: RendererSafeSessionMetadata) => patchMainOwnedSessionState({ sessionId: created.id, patch: { set } })
    const effective = () => scopedGenerationConfig(config, read())
    config.imageGenerationSettings = { execution: 'google', channelId: 'google', googleModel: 'gemini-image' }
    config.model3dGenerationSettings = { execution: 'auto' }
    config.agentProfiles![0]!.videoGenerationRoute = null
    expect(effective().imageGenerationSettings).toMatchObject({ execution: 'local-photo', channelId: image.channelId, openaiModel: image.model })
    expect(effective().videoGenerationSettings).toEqual({ execution: video.channelId, ...video })
    expect(effective().model3dGenerationSettings).toEqual({ execution: scene.channelId, ...scene })
    expect(creationGenerationDefaults(config, initialMetadata)).toEqual({
      parameters: {
        image: [{ channelId: 'google', model: 'gemini-image', values: {} }],
        video: [{ channelId: 'volcengine', model: 'old', values: {} }],
      },
      image: { channelId: 'google', model: 'gemini-image' },
      video: { channelId: 'volcengine', model: 'old' }, model3d: 'auto', audio: 'auto',
    })
    patch({ ...generationOverride('video', 'auto'), ...generationOverride('model3d', 'off'),
      ...generationOverride('image', { channelId: 'custom-relay', model: 'manual' }) })
    expect(effective().videoGenerationSettings).toEqual({ execution: 'auto' })
    expect(effective().model3dGenerationSettings).toEqual({ execution: 'off' })
    expect(effective().imageGenerationSettings).toMatchObject({ execution: 'openai', channelId: 'custom-relay', openaiModel: 'manual' })
    patch({ ...generationOverride('model3d', null), ...generationOverride('video', null), ...generationOverride('image', null) })
    expect(read()).toMatchObject({ generationDefaults: seed, preferredModelId: initialMetadata.preferredModelId })
    expect(effective().videoGenerationSettings).toEqual({ execution: video.channelId, ...video })
    expect(effective().model3dGenerationSettings).toEqual({ execution: scene.channelId, ...scene })
    expect(read().imageGenerationRoute).toBeNull()
    config.videoGenerationSettings = { execution: 'off' }
    expect(effective().videoGenerationSettings).toEqual({ execution: 'off' })
    expect(read().generationDefaults).toEqual(seed)
    expect(() => patch({ generationDefaults: {} })).toThrow('session_metadata_reserved_field_rejected')
    expect(() => patch({ imageGenerationRoute: { channelId: 'api_x', model: 'm', apiKey: 'bad' } })).toThrow('generation_route_invalid')
    expect(() => patch({ model3dGenerationRoute: { channelId: 'openai', model: 'invalid' } })).toThrow('generation_route_invalid')
  })

  it('validates per-chat voice targets and keeps the initial execution mode when cleared', () => {
    const initialMetadata = { liveVoiceExecution: 'google' }
    const created = createMainOwnedSession({ title: 'Voice', initialMetadata, provisional: false })
    const patch = (set: RendererSafeSessionMetadata) => patchMainOwnedSessionState({ sessionId: created.id, patch: { set } })
    const liveVoiceRoute = { channelId: 'openai', model: 'gpt-realtime-2.1' }
    patch({ liveVoiceRoute, speechToTextRoute: 'off' })
    expect(getSessionById(created.id)?.metadata).toMatchObject({ ...initialMetadata, liveVoiceRoute, speechToTextRoute: 'off' })
    expect(() => patch({ liveVoiceRoute: { ...liveVoiceRoute, apiKey: 'bad' } })).toThrow('voice_route_invalid')
    expect(() => patch({ liveVoiceRoute: { ...liveVoiceRoute, channelId: 'deepseek' } })).toThrow('voice_route_invalid')
    expect(() => patch({ textToSpeechRoute: { model: 'bad' } })).toThrow('voice_route_invalid')
    patch({ liveVoiceRoute: null })
    expect(getSessionById(created.id)?.metadata).toMatchObject({ ...initialMetadata, liveVoiceRoute: null, speechToTextRoute: 'off' })
  })

  it('distinguishes saved legacy preferences from creation evidence and explicit dynamic inheritance', () => {
    const snapshot = generationSettingsSnapshot({
      imageGenerationSettings: { execution: 'local-photo', channelId: 'local-photo', openaiModel: 'photo' },
    })
    const old = { imageGenerationExecution: 'openai' }
    const scope = generationScope('image', snapshot, null, old)
    expect(scope.created).toBeUndefined()
    expect(scope).toMatchObject({ sessionSource: 'legacy', session: { channelId: 'openai' } })
    expect(generationScope('image', snapshot, null, { ...old, imageGenerationRoute: null }))
      .toMatchObject({ sessionSource: 'agent', session: { channelId: 'local-photo', model: 'photo' } })
    expect(generationUpdate('video', { channelId: 'google-vertex', model: 'veo' })).toEqual({
      videoGeneration: { execution: 'google', channelId: 'google-vertex', model: 'veo' },
    })
    expect(generationUpdate('model3d', 'auto')).toEqual({ model3dGeneration: { execution: 'auto', channelId: null } })
    const blocked = generationSettingsSnapshot({ imageGenerationSettings: { execution: 'off' } })
    expect(generationScope('image', blocked, old, { generationDefaults: { image: 'auto' } }).sessionBlocked).toBe(true)
    expect(generationScope('image', blocked, old, generationOverride('image', 'auto')).sessionBlocked).toBe(true)
  })

  it('mints canonical identity and time instead of accepting Renderer fields', () => {
    const persisted = vi.fn()
    expect(() => createMainOwnedSession({
      title: ' forged ',
      provisional: false,
      id: 'renderer-id',
      createdAt: 1,
      updatedAt: 2,
    } as never, { persist: persisted })).toThrow('create_session_request_fields_invalid')
    expect(persisted).not.toHaveBeenCalled()

    const result = createMainOwnedSession({
      title: ' Canonical title ',
      provisional: false,
      initialMetadata: { rendererOwned: true },
    }, {
      now: () => 1_234,
      randomUuid: () => 'main-issued-session-id',
    })

    expect(result).toEqual({
      id: 'main-issued-session-id',
      title: 'Canonical title',
      createdAt: 1_234,
      updatedAt: 1_234,
      metadata: { rendererOwned: true, webSearchExecution: 'auto' },
      provisional: false,
    })
    expect('provisionalOwnerToken' in result).toBe(false)
    expect(getSessionById(result.id)).toMatchObject({
      id: 'main-issued-session-id',
      title: 'Canonical title',
      createdAt: 1_234,
      updatedAt: 1_234,
      messageCount: 0,
    })
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), result.id)).toBe('unassigned_v1')
    expect(isHbsHarnessCoreSessionProfile(getSessionById(result.id)?.metadata)).toBe(true)
  })

  it('stores one Main-issued provisional token while projecting no reserved metadata', () => {
    const issued = ['main-session-id', 'main-owner-token']
    const result = createMainOwnedSession({
      title: 'Draft',
      provisional: true,
      initialMetadata: {
        rendererOwned: { nested: ['safe'] },
        [PROVISIONAL_SESSION_METADATA_KEY]: { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'forged-token', createdAt: 1 },
        [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'core_v1' },
        [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: 'forged',
        [HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY]: { forged: true },
        [HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY]: { forged: true },
        [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: { forged: true },
        [PROVIDER_RUNTIME_STATE_KEY]: { forged: true },
        [SESSION_EXECUTION_ROUTE_METADATA_KEY]: { forged: true },
        [CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY]: { forged: true },
      },
    }, {
      now: () => 4_321,
      randomUuid: () => issued.shift()!,
      permissionModeSeed: 'approve_for_me',
    })

    expect(result).toEqual({
      id: 'main-session-id',
      title: 'Draft',
      createdAt: 4_321,
      updatedAt: 4_321,
      metadata: { rendererOwned: { nested: ['safe'] }, webSearchExecution: 'auto' },
      provisional: true,
      provisionalOwnerToken: 'main-owner-token',
    })
    const stored = getSessionById(result.id)
    expect(readProvisionalSessionMetadata(stored?.metadata)).toEqual({
      schemaVersion: 1,
      kind: 'empty_chat_draft',
      ownerToken: 'main-owner-token',
      createdAt: 4_321,
    })
    expect(stored?.metadata?.rendererOwned).toEqual({ nested: ['safe'] })
    expect(stored?.metadata).not.toHaveProperty(PROVIDER_RUNTIME_STATE_KEY)
    expect(stored?.metadata).not.toHaveProperty(SESSION_EXECUTION_ROUTE_METADATA_KEY)
    expect(stored?.metadata).not.toHaveProperty(CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY)
    expect(stored?.metadata?.[HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY])
      .toEqual({ schemaVersion: 1, modeId: 'approve_for_me' })
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), result.id)).toBe('unassigned_v1')
    expect(isHbsHarnessCoreSessionProfile(stored?.metadata)).toBe(true)
  })

  it('fails closed on an issued ID collision and does not update the existing row', () => {
    const dependencies = { now: () => 10, randomUuid: () => 'same-main-id' }
    createMainOwnedSession({ title: 'Original', provisional: false }, dependencies)

    expect(() => createMainOwnedSession({
      title: 'Must not overwrite',
      provisional: false,
    }, { ...dependencies, now: () => 20 })).toThrow('session_already_exists')
    expect(getSessionById('same-main-id')).toMatchObject({ title: 'Original', createdAt: 10, updatedAt: 10 })
  })

  it('rejects non-JSON, getter accessors and non-finite metadata before persistence', () => {
    const persist = vi.fn()
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => createMainOwnedSession({ title: 'Cyclic', provisional: false, initialMetadata: cyclic as never }, { persist }))
      .toThrow('create_session_metadata_invalid')
    let getterInvoked = false
    const withGetter: Record<string, unknown> = {}
    Object.defineProperty(withGetter, 'accessor', {
      enumerable: true,
      get() { getterInvoked = true; return 'forged' },
    })
    expect(() => createMainOwnedSession({ title: 'Accessor', provisional: false, initialMetadata: withGetter as never }, { persist }))
      .toThrow('create_session_metadata_invalid')
    expect(getterInvoked).toBe(false)
    expect(() => createMainOwnedSession({ title: 'Non-finite', provisional: false, initialMetadata: { invalid: Number.POSITIVE_INFINITY } }, { persist }))
      .toThrow('create_session_metadata_invalid')
    expect(persist).not.toHaveBeenCalled()
  })

  it('accepts large metadata, long titles, and undefined optional fields in initialMetadata', () => {
    const longTitle = 'T'.repeat(1_500)
    const largeChunkA = 'a'.repeat(32_768)
    const largeChunkB = 'b'.repeat(32_768)
    const created = createMainOwnedSession({
      title: `  ${longTitle}  `,
      provisional: false,
      initialMetadata: {
        first: largeChunkA,
        second: largeChunkB,
        optionalField: undefined,
        nested: { kept: 'value', thinkingTier: undefined },
      } as never,
    }, { now: () => 55, randomUuid: () => 'large-metadata-session-id' })

    expect(created.title).toBe(longTitle)
    expect(created.metadata).toMatchObject({ first: largeChunkA, second: largeChunkB, nested: { kept: 'value' }, webSearchExecution: 'auto' })
    expect(created.metadata).not.toHaveProperty('optionalField')
    expect(created.metadata?.nested).not.toHaveProperty('thinkingTier')
    const stored = getSessionById(created.id)
    expect(stored?.title).toBe(longTitle)
    expect(stored?.metadata).toMatchObject({ first: largeChunkA, second: largeChunkB, nested: { kept: 'value' } })
    expect(stored?.metadata).not.toHaveProperty('optionalField')
  })

  it('mints branch identity and time while stripping Renderer authority fields', () => {
    const branchResult = {
      sessionId: 'main-branch-id',
      sourceSessionId: 'source-session',
      throughMessageId: 'message-1',
      messageCount: 1,
      historyRevision: 1,
      messagePage: { messages: [], hasMore: false, historyRevision: 1 },
      session: { id: 'main-branch-id', title: 'Branch', createdAt: 77, updatedAt: 77, messageCount: 1, metadata: null },
    } as never
    const persist = vi.fn(() => branchResult)

    expect(() => createMainOwnedSessionBranch({
      sourceSessionId: 'source-session',
      throughMessageId: 'message-1',
      title: 'Branch',
      targetSession: { id: 'renderer-id' },
    } as never, { persist })).toThrow('create_session_branch_request_fields_invalid')

    const result = createMainOwnedSessionBranch({
      sourceSessionId: 'source-session',
      throughMessageId: 'message-1',
      title: ' Branch ',
      initialMetadata: {
        rendererOwned: true,
        [PROVIDER_RUNTIME_STATE_KEY]: { forged: true },
        [SESSION_EXECUTION_ROUTE_METADATA_KEY]: { forged: true },
        [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: 'forged',
      },
    }, { now: () => 77, randomUuid: () => 'main-branch-id', persist, permissionModeSeed: 'approve_for_me' })

    expect(result).toBe(branchResult)
    expect(persist).toHaveBeenCalledWith({
      sourceSessionId: 'source-session',
      throughMessageId: 'message-1',
      timestamp: 77,
      permissionModeSeed: 'approve_for_me',
      targetSession: { id: 'main-branch-id', title: 'Branch', createdAt: 77, updatedAt: 77, metadata: { rendererOwned: true } },
    })
  })
})

describe('Main-owned session state commands', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-main-session-state-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  it('preserves unrecognized legacy routing when another session field changes', async () => {
    const legacy = { decisionExecution: { future: true }, tools: { evaluate_decisions: true }, imageGenerationExecution: 'google' }
    const session = createMainOwnedSession({ title: 'Legacy session', provisional: false, initialMetadata: legacy })
    patchMainOwnedSessionState({ sessionId: session.id, patch: { set: { preferredThinkingTier: 'high' } } })
    await closeDatabase()
    expect(getSessionById(session.id)?.metadata).toMatchObject({ ...legacy, preferredThinkingTier: 'high' })
  })

  it('keeps Main responsive under a write lock and merges against the latest committed session', async () => {
    const { id } = createMainOwnedSession({ title: 'Session', provisional: false }, { now: () => 1 })
    const db = getDb()
    // Warm the worker, then prevent it from taking the write lock. An inline
    // patch on Main would enter a nested savepoint and acknowledge prematurely.
    await patchRendererSessionState({ sessionId: id, patch: { set: { removeMe: true } } })
    const committed = vi.fn()
    db.exec('BEGIN IMMEDIATE')
    try {
      const fields = { preferredActiveView: 'agent' }
      const patch = patchRendererSessionState({ sessionId: id, patch: { set: fields, remove: ['removeMe'] }, touchUpdatedAt: true })
      fields.preferredActiveView = 'mutated'
      void patch.then(committed, committed)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(committed).not.toHaveBeenCalled()
      expect(getSessionById(id)?.metadata).toMatchObject({ removeMe: true })
      patchMainSessionMetadataFields(id, {
        set: { retained: true, [PROVIDER_RUNTIME_STATE_KEY]: { private: true } },
      })
      db.exec('COMMIT')
      const result = await patch
      expect(result.updatedAt).toBeGreaterThan(1)
      expect(result.metadata).toMatchObject({ preferredActiveView: 'agent', retained: true })
      expect(result.metadata).not.toHaveProperty(PROVIDER_RUNTIME_STATE_KEY)
      expect(result.metadata).not.toHaveProperty('removeMe')
      expect(getSessionById(id)?.metadata).toMatchObject({ [PROVIDER_RUNTIME_STATE_KEY]: { private: true } })
    } finally {
      if (db.inTransaction) db.exec('ROLLBACK')
    }
  })

  it('drains accepted patches in order on close, isolates failures and reopens a fresh writer', async () => {
    const { id } = createMainOwnedSession({ title: 'Session', provisional: false }, { now: () => 10 })
    expect(() => patchRendererSessionState({ sessionId: id, patch: { set: { [PROVIDER_RUNTIME_STATE_KEY]: {} } } }))
      .toThrow('session_metadata_reserved_field_rejected')
    const write = (value: string) => patchRendererSessionState({
      sessionId: id, patch: { set: { preferredActiveView: value } }, returnMetadata: false,
    })
    const first = write('agent')
    const missing = patchRendererSessionState({ sessionId: 'missing', patch: { set: { test: true } } })
    const last = write('settings')
    const closing = closeDatabase()
    expect(() => write('late')).toThrow('database_closing')
    await Promise.all([
      expect(first).resolves.toMatchObject({ metadata: null, updatedAt: 10 }),
      expect(missing).rejects.toThrow('session_not_found'),
      expect(last).resolves.toMatchObject({ metadata: null, updatedAt: 10 }),
      closing,
    ])
    expect(getSessionById(id)?.metadata?.preferredActiveView).toBe('settings')
    await write('chat')
    expect(getSessionById(id)?.metadata?.preferredActiveView).toBe('chat')
    expect(getDb().pragma('integrity_check', { simple: true })).toBe('ok')
  })

  it('rejects interrupted and queued patches without replaying them, then accepts new writes', async () => {
    const { id } = createMainOwnedSession({ title: 'Session', provisional: false })
    const write = (value: string) => patchRendererSessionState({ sessionId: id, patch: { set: { label: value } } })
    const start = vi.spyOn(sqliteWorkers, 'startSqliteWorker')
    try {
      await write('committed')
      const writer = start.mock.results[start.mock.calls.findIndex(([, entry]) => entry === 'session-state-worker')]!.value
      vi.spyOn(writer, 'postMessage').mockImplementationOnce(() => { void writer.terminate() })
      const interrupted = write('interrupted')
      const queued = write('queued')
      await Promise.all([interrupted, queued].map(result => expect(result).rejects.toThrow('session_state_worker_exited')))
      expect(getSessionById(id)?.metadata?.label).toBe('committed')
      await write('next')
      expect(getSessionById(id)?.metadata?.label).toBe('next')
    } finally {
      start.mockRestore()
    }
  })

  it('merges a field patch into current Main state and preserves hidden authority', () => {
    const created = createMainOwnedSession({
      title: 'Session',
      provisional: false,
      initialMetadata: { keep: 'current', removeMe: true },
    }, { now: () => 10, randomUuid: () => 'main-session' })
    const staleSessionSnapshot = getSessionById(created.id)!
    const staleSessionReader = vi.fn(() => staleSessionSnapshot)
    const route = {
      version: 1,
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      model: 'deepseek-chat',
      selectionId: 'api_deepseek::deepseek-chat',
    }
    patchMainSessionMetadataFields(created.id, {
      set: {
        [SESSION_EXECUTION_ROUTE_METADATA_KEY]: route,
        [PROVIDER_RUNTIME_STATE_KEY]: { mainOnly: true },
        concurrentRendererField: 'must-survive',
      },
    })

    const result = patchMainOwnedSessionState({
      sessionId: created.id,
      patch: { set: { keep: 'updated', added: { value: 1 } }, remove: ['removeMe'] },
      touchUpdatedAt: true,
    }, { now: () => 20, getSession: staleSessionReader })

    expect(result).toEqual({
      sessionId: created.id,
      updatedAt: 20,
      metadata: { keep: 'updated', webSearchExecution: 'auto', added: { value: 1 }, concurrentRendererField: 'must-survive' },
    })
    expect(getSessionById(created.id)).toMatchObject({
      updatedAt: 20,
      metadata: expect.objectContaining({
        keep: 'updated',
        added: { value: 1 },
        concurrentRendererField: 'must-survive',
        [SESSION_EXECUTION_ROUTE_METADATA_KEY]: route,
        [PROVIDER_RUNTIME_STATE_KEY]: { mainOnly: true },
      }),
    })
    expect(getSessionById(created.id)?.metadata).not.toHaveProperty('removeMe')
    expect(staleSessionReader).not.toHaveBeenCalled()

    updateSessionMeta(created.id, { metadata: { rendererReplacement: true } })
    expect(getSessionById(created.id)?.metadata).toMatchObject({
      rendererReplacement: true,
      [SESSION_EXECUTION_ROUTE_METADATA_KEY]: route,
      [PROVIDER_RUNTIME_STATE_KEY]: { mainOnly: true },
    })
  })

  it('rejects protected fields, accessors, and conflicting patch operations', () => {
    const persistPatch = vi.fn()
    const getSession = vi.fn(() => ({ id: 'session-1', title: 'Session', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: null }))

    const reservedPatches: Array<{ set?: Record<string, { forged?: boolean; schemaVersion?: number; sessionId?: string; enabled?: boolean }>; remove?: string[] }> = [
      { set: { [SESSION_EXECUTION_ROUTE_METADATA_KEY]: { forged: true } } },
      { remove: [PROVISIONAL_SESSION_METADATA_KEY] },
      { set: { [CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY]: { forged: true } } },
      { remove: [CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY] },
      { set: { [GEMINI_RESPONSE_RECORDING_METADATA_KEY]: { schemaVersion: 1, sessionId: 'session-1', enabled: true } } },
    ]
    for (const patch of reservedPatches) {
      expect(() => patchMainOwnedSessionState({ sessionId: 'session-1', patch }, { getSession, persistPatch }))
        .toThrow('session_metadata_reserved_field_rejected')
    }
    expect(() => patchMainOwnedSessionState({
      sessionId: 'session-1',
      patch: { set: { same: true }, remove: ['same'] },
    }, { getSession, persistPatch })).toThrow('session_metadata_patch_conflict')
    let getterInvoked = false
    const withGetter: Record<string, unknown> = {}
    Object.defineProperty(withGetter, 'accessor', {
      enumerable: true,
      get() { getterInvoked = true; return 'forged' },
    })
    expect(() => patchMainOwnedSessionState({ sessionId: 'session-1', patch: { set: withGetter as never } }, { getSession, persistPatch }))
      .toThrow('create_session_metadata_invalid')
    expect(getterInvoked).toBe(false)
    expect(() => patchMainOwnedSessionState({ sessionId: 'session-1', patch: { unknownField: true } } as never, { getSession, persistPatch }))
      .toThrow('session_metadata_patch_invalid')
    expect(persistPatch).not.toHaveBeenCalled()
  })

  it('revalidates Selection AI against the canonical row before patching', async () => {
    const created = createMainOwnedSession({ title: 'Session', provisional: false }, { now: () => 1, randomUuid: () => 'selection-patch-session' })
    const staleSessionSnapshot = getSessionById(created.id)!
    const staleSessionReader = vi.fn(() => staleSessionSnapshot)
    patchMainSessionMetadataFields(created.id, {
      set: { [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: { schemaVersion: '2026-08-28.selection-ai-persisted-run.v1' } },
    })

    expect(() => patchMainOwnedSessionState({
      sessionId: created.id,
      patch: { set: { forgedRendererField: true } },
    }, { getSession: staleSessionReader })).toThrow('selection_ai_persisted_run_renderer_mutation_forbidden')
    await expect(patchRendererSessionState({ sessionId: created.id, patch: { set: { forgedRendererField: true } } }))
      .rejects.toThrow('selection_ai_persisted_run_renderer_mutation_forbidden')
    expect(staleSessionReader).not.toHaveBeenCalled()
    expect(getSessionById(created.id)?.metadata).not.toHaveProperty('forgedRendererField')
  })

  it('keeps Host-grown metadata while applying small and large patches and omitting undefined keys', () => {
    const created = createMainOwnedSession({ title: 'Session', provisional: false }, { now: () => 1, randomUuid: () => 'budget-session' })
    patchMainSessionMetadataFields(created.id, {
      set: {
        agentConfig: { instructions: 'a'.repeat(32_768) },
        agentCapabilityRegistry: { tools: 'b'.repeat(32_768) },
      },
    })

    const result = patchMainOwnedSessionState({ sessionId: created.id, patch: { set: { preferredThinkingTier: 'high' } } })
    expect(result.metadata).toMatchObject({
      preferredThinkingTier: 'high',
      agentConfig: { instructions: 'a'.repeat(32_768) },
      agentCapabilityRegistry: { tools: 'b'.repeat(32_768) },
    })
    const largePatch = patchMainOwnedSessionState({
      sessionId: created.id,
      patch: { set: { first: 'a'.repeat(32_768), second: 'b'.repeat(32_768), optionalField: undefined as never } },
    })
    expect(largePatch.metadata).toMatchObject({ first: 'a'.repeat(32_768), second: 'b'.repeat(32_768) })
    expect(largePatch.metadata).not.toHaveProperty('optionalField')
    expect(getSessionById(created.id)?.metadata).toMatchObject({ first: 'a'.repeat(32_768), second: 'b'.repeat(32_768) })
    expect(getSessionById(created.id)?.metadata).not.toHaveProperty('optionalField')
  })

  it('finalizes only the exact provisional draft using Main time', () => {
    const issued = ['draft-session', 'draft-owner']
    const created = createMainOwnedSession({
      title: 'Draft',
      provisional: true,
      initialMetadata: { keep: true },
    }, { now: () => 100, randomUuid: () => issued.shift()! })
    expect(created.provisional).toBe(true)
    if (!created.provisional) return
    const staleSessionSnapshot = getSessionById(created.id)!
    const staleSessionReader = vi.fn(() => staleSessionSnapshot)
    patchMainSessionMetadataFields(created.id, {
      set: {
        concurrentRendererField: 'must-survive',
        [SESSION_EXECUTION_ROUTE_METADATA_KEY]: {
          version: 1, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat', selectionId: 'api_deepseek::deepseek-chat',
        },
      },
    })

    expect(() => finalizeMainOwnedSessionDraft({
      sessionId: created.id,
      provisionalOwnerToken: 'wrong-owner',
      title: 'Final',
      taskDescription: 'task',
    }, { now: () => 200, getSession: staleSessionReader })).toThrow('finalize_session_draft_owner_mismatch')

    const longDescription = 'describe the full task without silent 80-char truncation: ' + 'detail '.repeat(25).trim()
    const result = finalizeMainOwnedSessionDraft({
      sessionId: created.id,
      provisionalOwnerToken: created.provisionalOwnerToken,
      title: ' Final ',
      taskDescription: ` ${longDescription} `,
    }, { now: () => 200, getSession: staleSessionReader })

    expect(longDescription.length).toBeGreaterThan(80)
    expect(result).toEqual({
      sessionId: created.id,
      title: 'Final',
      updatedAt: 200,
      taskDescription: longDescription,
      metadata: { keep: true, webSearchExecution: 'auto', concurrentRendererField: 'must-survive', taskDescription: longDescription },
    })
    expect(getSessionById(created.id)).toMatchObject({
      title: 'Final',
      updatedAt: 200,
      metadata: expect.objectContaining({
        keep: true,
        concurrentRendererField: 'must-survive',
        taskDescription: longDescription,
        [SESSION_EXECUTION_ROUTE_METADATA_KEY]: expect.any(Object),
      }),
    })
    expect(getSessionById(created.id)?.metadata).not.toHaveProperty(PROVISIONAL_SESSION_METADATA_KEY)
    expect(staleSessionReader).not.toHaveBeenCalled()
  })

  it('revalidates Selection AI and durable adoption instead of trusting a stale draft snapshot', () => {
    const selectionIssued = ['selection-draft', 'selection-owner']
    const selectionDraft = createMainOwnedSession({ title: 'Selection draft', provisional: true }, { now: () => 100, randomUuid: () => selectionIssued.shift()! })
    if (!selectionDraft.provisional) return
    const staleSelectionSnapshot = getSessionById(selectionDraft.id)!
    const staleSelectionReader = vi.fn(() => staleSelectionSnapshot)
    patchMainSessionMetadataFields(selectionDraft.id, {
      set: { [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: { schemaVersion: '2026-08-28.selection-ai-persisted-run.v1' } },
    })
    expect(() => finalizeMainOwnedSessionDraft({
      sessionId: selectionDraft.id, provisionalOwnerToken: selectionDraft.provisionalOwnerToken, title: 'Must not finalize', taskDescription: 'selection task',
    }, { now: () => 200, getSession: staleSelectionReader })).toThrow('selection_ai_persisted_run_renderer_mutation_forbidden')
    expect(staleSelectionReader).not.toHaveBeenCalled()

    const providerIssued = ['provider-draft', 'provider-owner']
    const providerDraft = createMainOwnedSession({ title: 'Provider draft', provisional: true }, { now: () => 100, randomUuid: () => providerIssued.shift()! })
    if (!providerDraft.provisional) return
    const staleProviderSnapshot = getSessionById(providerDraft.id)!
    const staleProviderReader = vi.fn(() => staleProviderSnapshot)
    patchMainSessionMetadataFields(providerDraft.id, {
      set: { [PROVIDER_RUNTIME_STATE_KEY]: { provider: 'claude', resumeToken: 'adopted' } },
    })
    expect(() => finalizeMainOwnedSessionDraft({
      sessionId: providerDraft.id, provisionalOwnerToken: providerDraft.provisionalOwnerToken, title: 'Must not finalize', taskDescription: 'provider task',
    }, { now: () => 200, getSession: staleProviderReader })).toThrow('finalize_session_draft_adopted')
    expect(staleProviderReader).not.toHaveBeenCalled()
  })

  it('normalizes rename intent and returns Main-owned time', () => {
    const persistRename = vi.fn()
    const getSession = vi.fn(() => ({ id: 'session-1', title: 'Before', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: null }))

    expect(renameMainOwnedSession({ sessionId: 'session-1', title: ' Renamed ' }, { getSession, persistRename, now: () => 44 }))
      .toEqual({ sessionId: 'session-1', title: 'Renamed', updatedAt: 44 })
    expect(persistRename).toHaveBeenCalledWith('session-1', 'Renamed', 44)
    const longTitle = 'x'.repeat(1_001)
    expect(renameMainOwnedSession({ sessionId: 'session-1', title: ` ${longTitle} ` }, { getSession, persistRename, now: () => 45 }))
      .toEqual({ sessionId: 'session-1', title: longTitle, updatedAt: 45 })
    expect(() => renameMainOwnedSession({ sessionId: 'session-1', title: '   ' }, { getSession, persistRename })).toThrow('rename_session_title_invalid')
    expect(() => renameMainOwnedSession({ sessionId: 'session-1', title: 'bad\0title' }, { getSession, persistRename })).toThrow('rename_session_title_invalid')
  })
})

describe('session history command ownership and lease gating', () => {
  beforeEach(() => {
    storage.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-session-history-commands-'))
  })

  afterEach(async () => {
    await closeDatabase()
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  it('protects missing, trashed, Selection AI, and unassigned drafts across edit, truncate and branch without leaking leases', async () => {
    await expect(editHistoryMessage({ sessionId: ' missing ', messageId: 'm1', content: 'no' })).rejects.toThrow('session_not_found')
    await expect(truncateHistory({ sessionId: ' missing ', messageId: 'm1' })).rejects.toThrow('session_not_found')
    expect(() => branchHistory({ sourceSessionId: ' missing ', title: 'Fork' })).toThrow('session_not_found')

    createSession({ id: 'trashed-session', title: 'Trashed', createdAt: 1, updatedAt: 1 })
    trashSession('trashed-session')
    await expect(truncateHistory({ sessionId: ' trashed-session ', messageId: 'm1' })).rejects.toThrow('session_trashed')
    expect(() => branchHistory({ sourceSessionId: ' trashed-session ', title: 'Fork' })).toThrow('session_trashed')

    createSession({ id: 'selection-session', title: 'Selection', createdAt: 1, updatedAt: 1 })
    getDb().prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(
      JSON.stringify({ [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: { schemaVersion: '2026-08-28.selection-ai-persisted-run.v1' } }),
      'selection-session',
    )
    await expect(truncateHistory({ sessionId: 'selection-session', messageId: 'm1' }))
      .rejects.toThrow('selection_ai_persisted_run_renderer_mutation_forbidden')

    createSession({ id: 'unassigned-draft', title: 'Draft', createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    await expect(truncateHistory({ sessionId: 'unassigned-draft', messageId: 'm1' }))
      .rejects.toThrow('session_history_mutation_requires_initialized_transcript')
    expect(resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), 'unassigned-draft')).toBe('unassigned_v1')
  })

  it('routes legacy and Core writers under the exclusive history mutation lease and releases the lease on failure', async () => {
    createSession({ id: 'legacy-history', title: 'Legacy', createdAt: 1, updatedAt: 1 })
    appendLegacySessionHistoryForTest('legacy-history', [
      { id: 'u1', sessionId: 'legacy-history', role: 'user', content: 'first', timestamp: 1, isComplete: true },
      { id: 'a1', sessionId: 'legacy-history', role: 'assistant', content: 'reply', timestamp: 2, isComplete: true },
    ])
    const held = tryAcquireMainSessionOperation({ sessionId: 'legacy-history', owner: 'history_mutation' })
    if (!held.ok) throw new Error('Expected lease')
    try {
      await expect(truncateHistory({ sessionId: 'legacy-history', messageId: 'a1' })).rejects.toThrow('session_operation_in_progress')
    } finally {
      held.lease.release()
    }
    await truncateHistory({ sessionId: ' legacy-history ', messageId: 'a1' })
    expect(getMessages('legacy-history').map((row) => row.id)).toEqual(['u1'])

    createSession({
      id: 'core-history',
      title: 'Core',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save({
      schemaVersion: 1,
      id: 'core-history',
      revision: 0,
      createdAt: 1,
      updatedAt: 2,
      messages: [
        { id: 'u1', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'before' }] },
        { id: 'a1', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: 'answer' }] },
      ],
      turns: [{ id: 't1', status: 'completed', startedAt: 1, completedAt: 2, inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'] }],
      contextCheckpoints: [],
    }, null)
    await expect(editHistoryMessage({ sessionId: 'core-history', messageId: 'missing-id', content: 'new' })).rejects.toThrow()
    await truncateHistory({ sessionId: 'core-history', messageId: 'a1' })
    expect((await new HbsHarnessStorage({ resolveDatabase: getDb }).load('core-history'))?.messages.map((row) => row.id)).toEqual(['u1'])
  })
})
