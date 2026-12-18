// SPDX-License-Identifier: MPL-2.0
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import * as adapterRegistry from '../../providers/adapters/provider-adapter-registry'
import { createChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { createHbsHarnessCoreUserMetadata } from '../../persistence/database/hbs-harness-core-presentation'
import { buildHbsUserTurnAttachmentManifest, readHbsUserFileAttachments } from '../../persistence/database/hbs-user-file-attachments'
import { readSessionAttachmentBytes, readSessionAttachments } from '../../persistence/database/session-file-attachments'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { createHarnessCore, type HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import type { PromptModuleAsset } from '@shared/assets/assetContracts'

const host = vi.hoisted(() => ({ root: '', userData: '', appPath: '', storageRoot: '' }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: () => host.userData || path.join(host.root, 'user-data'),
    getAppPath: () => host.appPath || path.join(host.root, 'app'),
    isPackaged: false,
  },
}).electronMock)
vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => host.storageRoot,
}))

import { writeAssetManifest } from '../../assets/file-asset-store'
import { readPromptModuleSource } from '../../assets/prompt-module-source'
import { loadAgentProfiles, updateConfig } from '../../config/config-store'
import { migratePersonaPromptModules } from '../../config/persona-prompt-module-migration'
import { applyProviderConfiguration } from '../../config/provider-configuration-store'
import { getExtensionManager } from '../../extensions/extension-manager-instance'
import { closeDatabase, createSession, getDb } from '../../persistence/database/app-database'
import { ensureAgentTaskSchema } from '../../persistence/database/agent-task-store'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { projectAgentTaskIdentityContext } from '../chat/agent-task-result-context'
import { createResponsesHarnessModelRequest } from '../../providers/openai-responses/harness-model'
import { providerAuthStoreTestHooks } from '../../providers/auth/provider-auth-store'
import { createTestHarnessModelRequest } from '../../providers/test-support'
import {
  clearSessionRuntimeAssetInventoryCacheForTest,
  resolveSessionRuntimeAssemblyForDispatch,
} from './agent-runtime-assembly'
import {
  buildPortableSnapshot,
  compareOutboundPrefixBytes,
  materializePlannedContextForkIntoChild,
  planAndPersistAgentTaskContextFork,
  resolveAgentRouteScopeIdentity,
} from './agent-task-context-fork'
import { loadSubagentProfiles, saveSubagentProfiles } from './subagent-configuration'

const ARTIFACT_PARENT = path.resolve('.tmp/test-artifacts/agent-fork-regressions')

function seedSessionRow(id: string): void {
  createSession({
    id,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
  })
}

describe('agent-task-context-fork portable sanitization & route scope compatibility (P1-8 & H3)', () => {
  let root = ''

  beforeEach(() => {
    mkdirSync(ARTIFACT_PARENT, { recursive: true })
    root = mkdtempSync(path.join(ARTIFACT_PARENT, 'run-'))
    host.root = root
    host.userData = path.join(root, 'user-data')
    host.appPath = path.join(root, 'app')
    host.storageRoot = path.join(root, 'storage')
    mkdirSync(path.join(root, 'app'), { recursive: true })
    mkdirSync(path.join(root, 'user-data/.config'), { recursive: true })
    mkdirSync(host.storageRoot, { recursive: true })
    providerAuthStoreTestHooks.setAuthStorePath(path.join(root, 'user-data/.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    const db = getDb()
    ensureAgentTaskSchema(db)
  })

  afterEach(async () => {
    await closeDatabase()
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    if (root && path.dirname(root) === ARTIFACT_PARENT) {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('keeps historical image and file addresses readable after a portable import and database reopen', async () => {
    seedSessionRow('parent')
    seedSessionRow('child')
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const file = { type: 'file' as const, name: 'notes.txt', mimeType: 'text/plain', content: Buffer.from('notes').toString('base64') }
    const metadata = createHbsHarnessCoreUserMetadata({ displayContent: 'Inspect', userMessageId: 'u', attachments: [file] })
    const picture = Buffer.from('retained image bytes')
    const manifest = buildHbsUserTurnAttachmentManifest('u', metadata, [{ name: 'p.png' }])!
    const filePath = createChatAttachmentReadAddress(readHbsUserFileAttachments(metadata)[0]!.attachmentId)
    const call = { id: 'call', name: 'read', arguments: { path: filePath }, argumentsJson: JSON.stringify({ path: filePath }) }
    const snapshot: HarnessSessionSnapshot = { schemaVersion: 1, revision: 0, id: 'parent', createdAt: 1, updatedAt: 2,
      messages: [{ id: 'u', role: 'user', createdAt: 1, metadata: { ...metadata, providerSecret: 'private-state' },
        content: [{ type: 'text', text: manifest }, { type: 'image', name: 'p.png',
          source: { type: 'base64', mediaType: 'image/png', data: picture.toString('base64') } }] },
      { id: 'call-message', role: 'assistant', createdAt: 1, content: [], toolCalls: [call] },
      { id: 'tool', role: 'tool', createdAt: 1, toolResult: { callId: 'call', toolName: 'read', status: 'completed', isError: false },
        content: [{ type: 'file', source: { type: 'url', url: filePath, mediaType: 'text/plain' }, name: 'notes.txt' }] },
      { id: 'a', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: 'ack' }] }],
      turns: [{ id: 't', status: 'completed', inputMessageId: 'u', assistantMessageId: 'a',
        outputMessageIds: ['call-message', 'tool', 'a'], startedAt: 1, completedAt: 2 }],
      contextCheckpoints: [] }
    await storage.save(snapshot, null)
    const portable = buildPortableSnapshot((await storage.load('parent'))!, 'child')
    expect(JSON.stringify(portable.snapshot)).not.toContain('private-state')
    await storage.importSession({ snapshot: portable.snapshot, expectedSource: { kind: 'absent' }, signal: new AbortController().signal })
    await closeDatabase()
    const reopened = (await storage.load('child'))!
    expect(reopened.messages.find(message => message.role === 'tool')?.content[0]).toMatchObject({ type: 'file', source: { url: filePath } })
    expect(reopened.messages.find(message => message.toolCalls?.length)?.toolCalls?.[0]?.arguments).toEqual({ path: filePath })
    // Reopen a previously persisted projection with the old ID scheme and no file envelope.
    const legacyUserId = 'portable:legacy:u'
    seedSessionRow('legacy')
    const oldUser = { id: legacyUserId, role: 'user' as const, createdAt: 1, content: snapshot.messages[0]!.content }
    await storage.importSession({ snapshot: { ...snapshot, id: 'legacy', messages: [oldUser], turns: [{
      id: 'legacy-turn', status: 'completed', inputMessageId: legacyUserId, outputMessageIds: [], startedAt: 1, completedAt: 2,
    }] }, expectedSource: { kind: 'absent' }, signal: new AbortController().signal })
    await closeDatabase()
    const originals = readSessionAttachments('parent')
    expect(originals).toHaveLength(2)
    for (const entry of originals) {
      const url = createChatAttachmentReadAddress(entry.attachmentId)
      expect(manifest).toContain(url)
      expect((await readSessionAttachmentBytes('child', url)).bytes).toEqual(entry.kind === 'image' ? picture : Buffer.from('notes'))
      if (entry.kind === 'image') expect((await readSessionAttachmentBytes('legacy', url)).bytes).toEqual(picture)
      else await expect(readSessionAttachmentBytes('legacy', url)).rejects.toThrow()
    }
  })

  it('uses the live provider protocol for Vertex partner models, MiniMax and installed adapters', () => {
    expect(resolveAgentRouteScopeIdentity({ provider: 'google-vertex', baseUrl: googleVertexBaseUrl('test'),
      model: 'anthropic/claude-sonnet-4-6' }).protocol).toBe('anthropic-messages')
    expect(resolveAgentRouteScopeIdentity({ provider: 'minimax', baseUrl: 'https://api.minimax.cn/anthropic' }).protocol).toBe('anthropic-messages')
    const registry = vi.spyOn(adapterRegistry, 'readInstalledProviderAdapterProtocolSync').mockReturnValue('anthropic-messages')
    try {
      applyProviderConfiguration({ provider: 'relay', model: 'm', baseUrl: 'https://relay.example/v1', protocolAdapterId: 'kit:relay' })
      const route = () => resolveAgentRouteScopeIdentity({ provider: 'relay', model: 'm' })
      expect(route().toolProtocol).toBe('anthropic-messages')
      registry.mockReturnValue('openai-compatible')
      expect(route().toolProtocol).toBe('openai-chat-completions')
    } finally { registry.mockRestore() }
  })

  it('filters history_only & empty assistant messages, projects finalOutput.canonicalJson, repairs orphaned tool pairs, and loads cleanly into HarnessCore (P1-8)', async () => {
    const db = getDb()
    seedSessionRow('parent-s')
    seedSessionRow('child-s')
    const storage = new HbsHarnessStorage({ resolveDatabase: () => db })

    const rawInMemorySnapshot: HarnessSessionSnapshot = {
      schemaVersion: 1,
      id: 'parent-s',
      revision: 0,
      createdAt: 1_000,
      updatedAt: 5_000,
      messages: [
        {
          id: 'u-1',
          role: 'user',
          createdAt: 1_000,
          content: [{ type: 'text', text: 'Analyze module A' }],
        },
        {
          id: 'a-nested',
          role: 'assistant',
          createdAt: 1_100,
          modelVisibility: 'history_only',
          content: [],
          toolCalls: [{ id: 'nested-1', name: 'file_read', arguments: { path: 'a.ts' }, argumentsJson: '{"path":"a.ts"}' }],
        },
        {
          id: 't-nested',
          role: 'tool',
          createdAt: 1_150,
          modelVisibility: 'history_only',
          content: [{ type: 'text', text: 'const a = 1' }],
          toolResult: { callId: 'nested-1', toolName: 'file_read', status: 'completed', isError: false },
        },
        {
          id: 'a-final-output',
          role: 'assistant',
          createdAt: 1_200,
          content: [],
          finalOutput: {
            contract: {
              name: 'analysis_result',
              jsonSchema: {
                type: 'object',
                properties: {
                  module: { type: 'string' },
                  ok: { type: 'boolean' },
                },
                required: ['module', 'ok'],
                additionalProperties: false,
              },
            },
            value: { module: 'A', ok: true },
            canonicalJson: '{"module":"A","ok":true}',
          },
        },
        {
          id: 'u-2',
          role: 'user',
          createdAt: 2_000,
          content: [{ type: 'text', text: 'Start second check' }],
        },
        {
          id: 'a-orphan-call',
          role: 'assistant',
          createdAt: 2_050,
          content: [],
          toolCalls: [{ id: 'orphan-tc', name: 'file_read', arguments: { path: 'b.ts' }, argumentsJson: '{"path":"b.ts"}' }],
        },
        {
          id: 'a-empty-interrupted',
          role: 'assistant',
          createdAt: 2_100,
          content: [{ type: 'text', text: '' }],
        },
      ],
      turns: [
        {
          id: 'turn-1',
          status: 'completed',
          inputMessageId: 'u-1',
          outputMessageIds: ['a-nested', 't-nested', 'a-final-output'],
          startedAt: 1_000,
          completedAt: 1_300,
        },
        {
          id: 'turn-2',
          status: 'cancelled',
          inputMessageId: 'u-2',
          outputMessageIds: ['a-orphan-call', 'a-empty-interrupted'],
          startedAt: 2_000,
          completedAt: 2_150,
        },
      ],
      contextCheckpoints: [
        {
          id: 'cp-1',
          createdAt: 1_500,
          sourceMessageCount: 4,
          sourceMessageIds: ['u-1', 'a-nested', 't-nested', 'a-final-output'],
          summary: [{ type: 'text', text: 'Module A analyzed.' }],
          estimatedTokensBefore: 200,
          estimatedTokensAfter: 40,
        },
      ],
    }

    // 1. Direct portable projection handles finalOutput.canonicalJson, history_only, orphaned tool calls, & empty assistants
    const directPortable = buildPortableSnapshot(rawInMemorySnapshot, 'child-s')
    expect(directPortable.omittedPrivateTypes).toContain('history_only')
    expect(directPortable.omittedPrivateTypes).toContain('empty_assistant')
    expect(directPortable.omittedPrivateTypes).toContain('unsettled_tool_call')
    const directAssistants = directPortable.snapshot.messages.filter((m) => m.role === 'assistant')
    expect(directAssistants).toHaveLength(1)
    expect(directAssistants[0]?.content).toEqual([{ type: 'text', text: '{"module":"A","ok":true}' }])
    expect(directPortable.snapshot.contextCheckpoints).toHaveLength(1)
    expect(directPortable.snapshot.contextCheckpoints[0]?.sourceMessageCount).toBe(2)

    // 2. End-to-end SQLite planAndPersistAgentTaskContextFork + HarnessCore import & child turn execution
    const durableParent: HarnessSessionSnapshot = {
      ...rawInMemorySnapshot,
      messages: [
        rawInMemorySnapshot.messages[0]!,
        rawInMemorySnapshot.messages[1]!,
        rawInMemorySnapshot.messages[2]!,
        {
          id: 'a-visible',
          role: 'assistant',
          createdAt: 1_200,
          content: [{ type: 'text', text: 'Module A analysis summary.' }],
        },
        rawInMemorySnapshot.messages[4]!,
        rawInMemorySnapshot.messages[6]!,
        {
          id: 'u-3-live',
          role: 'user',
          createdAt: 3_000,
          content: [{ type: 'text', text: 'Spawn portable child' }],
        },
      ],
      turns: [
        {
          id: 'turn-1',
          status: 'completed',
          inputMessageId: 'u-1',
          outputMessageIds: ['a-nested', 't-nested', 'a-visible'],
          startedAt: 1_000,
          completedAt: 1_300,
        },
        {
          id: 'turn-2',
          status: 'cancelled',
          inputMessageId: 'u-2',
          outputMessageIds: ['a-empty-interrupted'],
          startedAt: 2_000,
          completedAt: 2_150,
        },
        {
          id: 'turn-3-live',
          status: 'running',
          inputMessageId: 'u-3-live',
          outputMessageIds: [],
          startedAt: 3_000,
          runtimeId: 'rt-1',
        },
      ],
      contextCheckpoints: [
        {
          id: 'cp-1',
          createdAt: 1_500,
          sourceMessageCount: 4,
          sourceMessageIds: ['u-1', 'a-nested', 't-nested', 'a-visible'],
          summary: [{ type: 'text', text: 'Module A analyzed.' }],
          estimatedTokensBefore: 200,
          estimatedTokensAfter: 40,
        },
      ],
    }

    await storage.save(durableParent, null)

    const parentRoute = resolveAgentRouteScopeIdentity({ provider: 'anthropic', model: 'claude-sonnet-4-5' })
    const childRoute = resolveAgentRouteScopeIdentity({ provider: 'openai', model: 'gpt-5.4' })

    const outcome = planAndPersistAgentTaskContextFork(db, {
      taskId: 'task-portable-1',
      childSessionId: 'child-s',
      rootSessionId: 'parent-s',
      parentSessionId: 'parent-s',
      parentTurnId: 'turn-3-live',
      modeRequested: 'portable',
      parentRoute,
      childRoute,
    })

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const forked = outcome.plan.plannedSnapshot!
    expect(outcome.plan.omittedPrivateTypes).toContain('history_only')
    expect(outcome.plan.omittedPrivateTypes).toContain('empty_assistant')

    const assistants = forked.messages.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect(assistants[0]?.content).toEqual([{ type: 'text', text: 'Module A analysis summary.' }])

    expect(forked.contextCheckpoints).toHaveLength(1)
    expect(forked.contextCheckpoints[0]?.sourceMessageCount).toBe(2)

    await storage.importSession({
      snapshot: forked,
      expectedSource: { kind: 'absent' },
      signal: new AbortController().signal,
    })
    let sampledMessagesCount = 0
    const core = createHarnessCore({
      storage,
      compactor: null,
      model: {
        async *stream(req) {
          sampledMessagesCount = req.messages.length
          for (const msg of req.messages) {
            if (msg.role === 'assistant') {
              expect(msg.content.length > 0 || (msg.toolCalls?.length ?? 0) > 0).toBe(true)
            }
          }
          yield { type: 'text_delta', delta: 'Child completed.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })
    for await (const _ev of core.runTurn({
      sessionId: 'child-s',
      message: [{ type: 'text', text: 'Continue in child' }],
      signal: new AbortController().signal,
    })) { /* consume */ }
    expect(sampledMessagesCount).toBeGreaterThan(0)
  })

  it('canonicalizes vertex/google-vertex aliases, distinguishes openai-compatible endpoints, and resolves default models without false fork_route_incompatible (H3)', async () => {
    const db = getDb()
    seedSessionRow('root-h3')
    seedSessionRow('child-h3')
    const storage = new HbsHarnessStorage({ resolveDatabase: () => db })
    await storage.save({
      schemaVersion: 1,
      id: 'root-h3',
      revision: 0,
      createdAt: 100,
      updatedAt: 200,
      messages: [
        { id: 'u1', role: 'user', createdAt: 100, content: [{ type: 'text', text: 'Hi' }] },
        { id: 'a1', role: 'assistant', createdAt: 150, content: [{ type: 'text', text: 'Hello' }] },
      ],
      turns: [{ id: 't1', status: 'completed', inputMessageId: 'u1', outputMessageIds: ['a1'], startedAt: 100, completedAt: 200 }],
      contextCheckpoints: [],
    }, null)

    applyProviderConfiguration({
      provider: 'google-vertex',
      baseUrl: 'https://aiplatform.googleapis.com/v1/projects/p1/locations/global/endpoints/openapi',
      model: 'google/gemini-3.5-pro',
    })

    const vertexParent = resolveAgentRouteScopeIdentity({ provider: 'google-vertex', model: 'google/gemini-3.5-pro' })
    const vertexAliasChild = resolveAgentRouteScopeIdentity({ provider: 'vertex' })
    expect(vertexParent).toEqual(vertexAliasChild)

    const okVertex = planAndPersistAgentTaskContextFork(db, {
      taskId: 'task-vertex-ok',
      childSessionId: 'child-h3',
      rootSessionId: 'root-h3',
      parentSessionId: 'root-h3',
      parentTurnId: 't1',
      modeRequested: 'fork',
      parentRoute: vertexParent,
      childRoute: vertexAliasChild,
    })
    expect(okVertex.ok).toBe(true)
    for (const [index, childPrompt] of ['引号"🙂', '引号"🙁', '引号'].entries()) {
      const parentPrompt = '引号"🙂'
      const fork = planAndPersistAgentTaskContextFork(db, {
        taskId: 'fork-bytes-' + index, childSessionId: 'child-h3', rootSessionId: 'root-h3',
        parentSessionId: 'root-h3', parentTurnId: 'next', modeRequested: 'fork',
        parentRoute: vertexParent, childRoute: vertexAliasChild, parentSystemPrompt: parentPrompt, childSystemPrompt: childPrompt,
      })
      if (!fork.ok) throw new Error(fork.code)
      const messages = fork.plan.plannedSnapshot!.messages
      const expected = compareOutboundPrefixBytes(Buffer.from(JSON.stringify([parentPrompt, messages])), Buffer.from(JSON.stringify([childPrompt, messages])))
      expect(fork.plan.matchedPrefixBytes).toBe(expected.matchedBytes)
      expect(fork.plan.firstDivergence).toBe(expected.firstDivergenceByteOffset === null
        ? 'post_cut_assignment' : 'system_or_prefix_byte_' + expected.firstDivergenceByteOffset)
    }

    const compatA = resolveAgentRouteScopeIdentity({
      provider: 'openai-compatible',
      baseUrl: 'https://gw-a.example/v1',
      model: 'qwen-max',
      credentialKey: 'same-key',
    })
    const compatB = resolveAgentRouteScopeIdentity({
      provider: 'openai-compatible',
      baseUrl: 'https://gw-b.example/v1',
      model: 'qwen-max',
      credentialKey: 'same-key',
    })
    const mismatchCompat = planAndPersistAgentTaskContextFork(db, {
      taskId: 'task-compat-mismatch',
      childSessionId: 'child-h3',
      rootSessionId: 'root-h3',
      parentSessionId: 'root-h3',
      parentTurnId: 't1',
      modeRequested: 'fork',
      parentRoute: compatA,
      childRoute: compatB,
    })
    expect(mismatchCompat).toMatchObject({ ok: false, code: 'fork_route_incompatible' })
  })

  it('forks intra-turn closed tool-round prefix from a running Turn 1 parent via source_revision CAS so mid-turn subagents inherit already-read files', async () => {
    applyProviderConfiguration({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
    })
    const db = getDb()
    seedSessionRow('turn1-live-parent')
    seedSessionRow('turn1-live-child')
    const storage = new HbsHarnessStorage({ resolveDatabase: () => db })

    const liveTurn1Parent: HarnessSessionSnapshot = {
      schemaVersion: 1,
      id: 'turn1-live-parent',
      revision: 0,
      createdAt: 1_000,
      updatedAt: 2_000,
      modelId: 'gpt-6.2-sol',
      systemPrompt: 'Audit repository carefully.',
      messages: [
        { id: 'u-root-1', role: 'user', content: [{ type: 'text', text: 'Audit Mobile reader' }], createdAt: 1_000 },
        {
          id: 'a-step-1',
          role: 'assistant',
          content: [],
          toolCalls: [{ id: 'c-read-1', name: 'read', arguments: {}, argumentsJson: '{}' }],
          createdAt: 1_100,
        },
        {
          id: 't-step-1',
          role: 'tool',
          content: [{ type: 'text', text: 'ReaderScreen.tsx full source...' }],
          toolResult: { callId: 'c-read-1', toolName: 'read', status: 'completed', isError: false },
          createdAt: 1_200,
        },
        {
          id: 'a-step-2-open-spawn',
          role: 'assistant',
          content: [],
          toolCalls: [{ id: 'c-spawn-a', name: 'spawn_agent', arguments: {}, argumentsJson: '{}' }],
          createdAt: 1_300,
        },
      ],
      turns: [{
        id: 'turn-root-1',
        status: 'running',
        startedAt: 1_000,
        inputMessageId: 'u-root-1',
        outputMessageIds: ['a-step-1', 't-step-1', 'a-step-2-open-spawn'],
        runtimeId: 'rt-live',
      }],
      contextCheckpoints: [],
    }
    await storage.save(liveTurn1Parent, null)

    const route = resolveAgentRouteScopeIdentity({ provider: 'openai-codex', model: 'gpt-6.2-sol' })
    const forkRes = planAndPersistAgentTaskContextFork(db, {
      taskId: 'task-intra-turn-fork',
      childSessionId: 'turn1-live-child',
      rootSessionId: 'turn1-live-parent',
      parentSessionId: 'turn1-live-parent',
      parentTurnId: 'turn-root-1',
      modeRequested: 'fork',
      parentRoute: route,
      childRoute: route,
      parentSystemPrompt: 'Audit repository carefully.',
      childSystemPrompt: 'Audit repository carefully.',
    })
    expect(forkRes.ok).toBe(true)
    if (!forkRes.ok) return
    expect(forkRes.plan.cut).toEqual({
      empty: false,
      retainedTurnCount: 1,
      retainedMessageCount: 3,
      boundaryMessageId: 't-step-1',
      stopReason: 'intra_turn_closed_prefix',
    })
    expect(forkRes.plan.firstDivergence).toBe('post_cut_assignment')
    expect(typeof forkRes.plan.matchedPrefixBytes).toBe('number')
    expect(Number(forkRes.plan.matchedPrefixBytes)).toBeGreaterThan(0)

    await materializePlannedContextForkIntoChild(db, forkRes.plan, new AbortController().signal)
    const childLoaded = await storage.load('turn1-live-child')
    expect(childLoaded?.messages.map(m => m.id)).toEqual(['u-root-1', 'a-step-1', 't-step-1'])
    const identity = projectAgentTaskIdentityContext({ rawDatabase: () => db }, {
      id: 'task-intra-turn-fork', parentSessionId: liveTurn1Parent.id, childSessionId: 'turn1-live-child', rootSessionId: liveTurn1Parent.id,
    }, { provider: 'openai-codex', model: 'gpt-6.2-sol' })
    expect(identity[0]?.metadata).toMatchObject({ placement: 'fork_prefix', forkMessageIndex: 3 })
    const config = { provider: 'openai-codex', model: 'gpt-6.2-sol' }
    const shared = { id: 'shared-instructions', metadata: { placement: 'session_prefix' }, content: [{ type: 'text' as const, text: 'Shared context' }] }
    const declarations = [{ name: 'read', inputSchema: { type: 'object' as const, properties: {} } }]
    const project = (messages: HarnessSessionSnapshot['messages'], child: boolean) => createResponsesHarnessModelRequest(config, createTestHarnessModelRequest({
      sessionId: child ? 'turn1-live-child' : liveTurn1Parent.id,
      turnId: child ? 'child' : 'turn-root-1',
      modelId: undefined,
      systemPrompt: liveTurn1Parent.systemPrompt,
      messages,
      tools: declarations,
      context: child ? [shared, ...identity] : [shared],
      cacheHint: { key: 'fork-regression', stablePrefixMessageCount: 3 },
    }))
    const parent = project(liveTurn1Parent.messages.slice(0, 3), false)
    const child = project(childLoaded!.messages, true)
    expect(child.tools).toEqual(parent.tools)
    expect(child.instructions).toBe(parent.instructions)
    expect(child.input.slice(0, parent.input.length)).toEqual(parent.input)
    expect(JSON.stringify(child.input[parent.input.length])).toContain('unavailable in this delegated task')
  })
})

describe('subagent configuration persistence', () => {
  let owned = ''
  let settings = ''

  beforeEach(() => {
    const base = path.resolve('.tmp/test-artifacts/subagent-configuration-20261021')
    mkdirSync(base, { recursive: true })
    owned = mkdtempSync(path.join(base, 'run-'))
    host.userData = owned
    host.appPath = path.resolve('src')
    host.storageRoot = owned
    mkdirSync(path.join(owned, '.config'))
    settings = path.join(owned, '.config/settings.json')
    providerAuthStoreTestHooks.setAuthStorePath(path.join(owned, '.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    writeFileSync(settings, JSON.stringify({
      activeMode: 'api',
      providers: {},
      futureRoot: { retained: true },
      localSpace: { profileAssetRoot: path.join(owned, 'assets') },
      agentProfiles: [{
        id: 'reviewer',
        name: 'Review persona',
        active: true,
        backendType: 'native_agent',
        model: 'persona-model',
        apiProvider: 'anthropic',
        systemPrompt: '',
        promptModuleRefs: [],
        futurePersona: { keep: true },
      }],
    }))
  })

  afterEach(async () => {
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    await rm(owned, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })

  it('projects active extension roles read-only and removes them on disable and safe mode without changing stored profiles', async () => {
    const source = path.join(owned, 'roles')
    mkdirSync(path.join(source, 'agents'), { recursive: true })
    writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({ name: 'sample.roles', version: '1.0.0' }))
    writeFileSync(path.join(source, 'agents/editor.md'), '---\nname: Editor\ndescription: Edit drafts\npermissionMode: approve_for_me\n---\nEdit the draft.')
    const manager = getExtensionManager(), installed = await manager.installDirectory(source)
    const original = loadSubagentProfiles()
    const id = `plugin:${installed.packageId}:editor`
    const role = original.profiles.find(profile => profile.id === id)
    expect(role).toMatchObject({ name: 'Editor', enabled: true, personaId: 'reviewer', extensionAgent: { packageId: installed.packageId, agentId: 'editor' } })
    expect(role).not.toHaveProperty('permissionMode')
    const saved = saveSubagentProfiles({ expectedRevision: original.revision, profiles: original.profiles })
    expect(JSON.parse(readFileSync(settings, 'utf8')).subagentProfiles.profiles.map((profile: { id: string }) => profile.id)).toEqual(['reviewer'])
    expect(() => saveSubagentProfiles({ expectedRevision: saved.revision, profiles: [{ ...role, extensionAgent: undefined }] })).toThrow('read_only')
    updateConfig({ appearance: { themePreset: 'light', fontScale: 100, customizationSafeMode: true } })
    expect(loadSubagentProfiles().profiles.some(profile => profile.id === id)).toBe(false)
    updateConfig({ appearance: { themePreset: 'light', fontScale: 100, customizationSafeMode: false } })
    expect(loadSubagentProfiles().profiles).toContainEqual(role)
    await manager.setEnabled(installed.id, false)
    expect(loadSubagentProfiles().profiles.map(profile => profile.id)).toEqual(['reviewer'])
  })

  it('seeds inherited behavior and saves independent routing without changing personas or other preferences', () => {
    const initial = loadSubagentProfiles(), personas = loadAgentProfiles()
    expect(initial.profiles[0]).toMatchObject({ id: 'reviewer', personaId: 'reviewer', enabled: true })
    expect(initial.profiles[0]).not.toHaveProperty('model')
    const saved = saveSubagentProfiles({
      expectedRevision: 0,
      profiles: [{ ...initial.profiles[0], name: 'Independent review', model: { provider: 'xai', model: 'grok' }, thinkingTier: 'high', contextTurns: 2, inputBudgetTokens: 123456 }],
    })
    expect(loadSubagentProfiles()).toEqual(saved)
    expect(loadAgentProfiles()).toEqual(personas)
    const disk = JSON.parse(readFileSync(settings, 'utf8'))
    expect(disk).toMatchObject({ futureRoot: { retained: true }, agentProfiles: [{ model: 'persona-model', futurePersona: { keep: true } }], subagentProfiles: saved })
    expect(() => saveSubagentProfiles({ expectedRevision: 0, profiles: [] })).toThrow('revision_conflict')
    expect(loadSubagentProfiles()).toEqual(saved)
    saveSubagentProfiles({ expectedRevision: saved.revision, profiles: [] })
    expect(loadSubagentProfiles().profiles).toEqual([])
    expect(loadAgentProfiles()).toEqual(personas)
  })

  it('retains an unknown version byte for byte and refuses to overwrite it', () => {
    loadSubagentProfiles()
    const source = JSON.parse(readFileSync(settings, 'utf8'))
    source.subagentProfiles = { version: 9, revision: 8, future: ['retained'] }
    const original = JSON.stringify(source); writeFileSync(settings, original)
    expect(() => loadSubagentProfiles()).toThrow('storage_unsupported')
    expect(() => saveSubagentProfiles({ expectedRevision: 8, profiles: [] })).toThrow('storage_unsupported')
    expect(readFileSync(settings, 'utf8')).toBe(original)
  })

  it('rejects malformed and duplicate configurations without changing the saved data', () => {
    const initial = loadSubagentProfiles(), profile = initial.profiles[0]
    for (const profiles of [[profile, profile], [{ ...profile, inputBudgetTokens: -1 }], [{ ...profile, model: { provider: '', model: 'any' } }], [{ ...profile, permissionMode: 'full_access' }]]) {
      expect(() => saveSubagentProfiles({ expectedRevision: 0, profiles })).toThrow('storage_unsupported')
    }
    expect(loadSubagentProfiles()).toEqual(initial)
  })
})

describe('explicit prompt resolution independent of discovery budgets', () => {
  const parentDir = path.resolve('.tmp/test-artifacts/explicit-prompt-resolution')
  let root = ''
  let profileRoot = ''
  let settingsPath = ''

  beforeEach(() => {
    mkdirSync(parentDir, { recursive: true })
    root = mkdtempSync(path.join(parentDir, 'run-'))
    profileRoot = path.join(root, 'assets')
    mkdirSync(profileRoot, { recursive: true })
    mkdirSync(path.join(root, '.config'), { recursive: true })
    host.userData = root
    host.appPath = path.resolve('src')
    host.storageRoot = root
    providerAuthStoreTestHooks.setAuthStorePath(path.join(root, '.config/auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
    settingsPath = path.join(root, '.config/settings.json')
    writeFileSync(settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: {},
      localSpace: { profileAssetRoot: profileRoot },
      agentProfiles: [],
    }))
    vi.stubEnv('HBS_PROFILE_ASSET_ROOT', profileRoot)
    clearSessionRuntimeAssetInventoryCacheForTest()
  })

  afterEach(async () => {
    await closeDatabase()
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    clearSessionRuntimeAssetInventoryCacheForTest()
    if (root && path.dirname(root) === parentDir) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  function seedProfile(body: string) {
    const migrated = migratePersonaPromptModules(
      normalizeAgentProfiles([{ id: 'persona', name: 'Persona', kind: 'implementer', active: true, defaultForChat: true, tools: {}, systemPrompt: body }]),
      profileRoot,
    )
    writeFileSync(settingsPath, JSON.stringify({
      activeMode: 'api',
      providers: {},
      localSpace: { profileAssetRoot: profileRoot },
      agentProfiles: migrated.profiles,
    }))
    return migrated.profiles[0].promptModuleRefs![0].id
  }

  function readOriginal(id: string) {
    const first = readPromptModuleSource({ id, scope: 'profile' })
    let content = first.content, offset = first.nextOffset
    while (offset !== null) {
      const page = readPromptModuleSource({ id, scope: 'profile', offset, expectedRevision: first.revision })
      content += page.content
      offset = page.nextOffset
    }
    return content
  }

  it('preserves a migrated large inline prompt through actual dispatch and paged source reads', async () => {
    const body = 'a'.repeat(270000) + ' USER_REQUIRED_TAIL'
    const id = seedProfile(body)
    const assembly = await resolveSessionRuntimeAssemblyForDispatch('explicit-large', { metadata: {}, persistMetadata: false })
    expect(assembly?.systemPromptAppend).toContain(body)
    expect(assembly?.promptAssemblySnapshot?.unresolvedPromptModuleIds).not.toContain(id)
    expect(readOriginal(id)).toBe(body)
  })

  it('resolves an explicit prompt despite unrelated assets exhausting background discovery', async () => {
    const id = seedProfile('KEEP_THIS_USER_INSTRUCTION')
    for (let index = 0; index < 513; index += 1) {
      writeAssetManifest(path.join(profileRoot, 'tool-presets', `${index}.json`), {
        id: `${index}`, kind: 'tool-preset', schemaVersion: 1, version: '1', name: `${index}`, source: 'local', scope: 'global', enabled: true, builtinTools: [],
      })
    }
    const assembly = await resolveSessionRuntimeAssemblyForDispatch('explicit-small', { metadata: {}, persistMetadata: false })
    expect(assembly?.systemPromptAppend).toContain('KEEP_THIS_USER_INSTRUCTION')
    expect(readOriginal(id)).toBe('KEEP_THIS_USER_INSTRUCTION')
  }, 20_000)

  it('rereads the selected manifest after a hot inventory is cached and supports arbitrary manifest filenames', async () => {
    const id = seedProfile('OLD_INSTRUCTION')
    await resolveSessionRuntimeAssemblyForDispatch('explicit-fresh', { metadata: {}, persistMetadata: false })
    const filename = path.join(profileRoot, 'prompt-modules', id, 'module.json')
    const asset = JSON.parse(readFileSync(filename, 'utf8')) as PromptModuleAsset
    unlinkSync(filename)
    writeAssetManifest(path.join(profileRoot, 'prompt-modules', 'arbitrary.json'), { ...asset, inlineContent: 'NEW_INSTRUCTION' })
    const assembly = await resolveSessionRuntimeAssemblyForDispatch('explicit-fresh', { metadata: {}, persistMetadata: false })
    expect(assembly?.systemPromptAppend).toContain('NEW_INSTRUCTION')
    expect(assembly?.systemPromptAppend).not.toContain('OLD_INSTRUCTION')
    expect(readOriginal(id)).toBe('NEW_INSTRUCTION')
    writeFileSync(path.join(profileRoot, 'prompt-modules', 'arbitrary.json'), '{broken manifest')
    const degraded = await resolveSessionRuntimeAssemblyForDispatch('explicit-fresh', { metadata: {}, persistMetadata: false })
    expect(degraded?.promptAssemblySnapshot?.promptModuleReadErrors).toContainEqual(expect.objectContaining({ id }))
    expect(degraded?.systemPromptAppend).not.toContain('NEW_INSTRUCTION')
  })
})
