// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import {
  CONVERSATION_CONTEXT_METADATA_KEY,
  CONVERSATION_CONTEXT_VERSION,
} from '@shared/chat/conversationContext'
import type { SessionIndexCursor } from '@shared/chat/sessionDiscovery'
import { compactRendererSessionIndexEntry } from '@shared/chat/sessionIndexProjection'
import { PROVIDER_RUNTIME_STATE_KEY } from '@shared/providers/providerSessionStateMetadata'
import {
  CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY,
} from '@shared/runtime/context/contextCompactionTriggerStateMetadata'
import {
  buildToolCallDisplayJson,
  readToolCallDisplayJsonFromMetadata,
  readToolCallFileChange,
  readToolCallSourceIcons,
} from '@shared/runtime/readback/toolCallDisplay'

const mocks = vi.hoisted(() => ({
  listSessions: vi.fn(),
  activeSend: vi.fn(),
  failingSend: vi.fn(),
  destroyedSend: vi.fn(),
}))

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock({
  BrowserWindow: {
    getAllWindows: vi.fn(() => [{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: mocks.failingSend },
    }, {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: mocks.activeSend },
    }, {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => true, send: mocks.destroyedSend },
    }, {
      isDestroyed: () => true,
      webContents: { send: mocks.activeSend },
    }]),
  },
}).electronMock)

vi.mock('./database/app-database', () => ({
  listLiveSessionIndexCandidates: mocks.listSessions,
}))

import { safeRuntimeWebSearchCapabilityDataForModel } from '../providers/direct-api/runtime-tool-loop/runtime-capability-provider-projection'
import type { DbMessage, DbMessagePage } from './database/app-database'
import { MAIN_RESERVED_SESSION_METADATA_KEYS } from './database/main-session-renderer-metadata'
import { ensureWorkbenchSchema } from './database/workbench-schema'
import {
  projectRendererHistoryMessage,
  projectRendererMessagePage,
  projectRendererSessionHistoryMutationWithSession,
  projectRendererSessionHistoryTruncate,
} from './renderer-message-page-read-model'
import { readSessionIndexPage, searchSessionText } from './session-discovery'
import { projectRendererSessionHistoryCommit } from './session-history-commit-read-model'
import { broadcastRendererSessionIndexUpdate } from './session-index-broadcast'
import { projectRendererSessionInfo } from './session-index-projection'
import { listRendererSessionIndex, listRendererSessionIndexByIds } from './session-index-read-model'

describe('Renderer message page read model and commit projection', () => {
  const capturedContext = {
    version: CONVERSATION_CONTEXT_VERSION,
    channel: 'general.chat',
    surface: 'full-chat',
    lifecycle: { kind: 'session' },
    createdAt: '2026-08-29T00:00:00.000Z',
    updatedAt: '2026-08-29T00:00:00.000Z',
  } as const

  function row(overrides: Partial<DbMessage> = {}): DbMessage {
    return {
      id: 'message-1',
      sessionId: 'session-1',
      role: 'user',
      content: 'hello',
      timestamp: 10,
      historySequence: 1,
      isComplete: true,
      ...overrides,
    }
  }

  function page(messages: DbMessage[]): DbMessagePage {
    return {
      messages,
      hasMore: false,
      historyRevision: 3,
      firstHistorySequence: messages[0]?.historySequence ?? null,
      lastHistorySequence: messages.at(-1)?.historySequence ?? null,
    }
  }

  it('decodes durable JSON once in Main and removes transient or unsafe fields', () => {
    const message = projectRendererHistoryMessage('session-1', row({
      backendType: 'native_agent',
      modelId: 'model-1',
      segments: JSON.stringify([{ type: 'text', content: 'hello' }]),
      toolCalls: JSON.stringify([{ id: 'call-1', name: 'read', arguments: {}, status: 'completed' }]),
      metadata: JSON.stringify({
        runtimeActivity: { status: 'running' },
        continuation: { messageId: 'assistant-next' },
        [CONVERSATION_CONTEXT_METADATA_KEY]: capturedContext,
        explicitRefs: [{ kind: 'file', ref: 'file:a.ts', path: 'a.ts' }],
        durable: true,
      }),
      attachments: JSON.stringify([{
        type: 'image', name: 'map.png', mimeType: 'image/png', content: 'aGVsbG8=',
        preview: 'file:///secret/map.png', token: 'main-only',
      }]),
    }))

    expect(message).toMatchObject({
      id: 'message-1',
      role: 'user',
      backendType: 'native_agent',
      modelId: 'model-1',
      isComplete: true,
      capturedContext,
      explicitRefs: [{ kind: 'file', ref: 'file:a.ts', path: 'a.ts' }],
      segments: [{ type: 'text', content: 'hello' }],
      toolCalls: [{ id: 'call-1', name: 'read' }],
      attachments: [{ type: 'image', name: 'map.png', mimeType: 'image/png', content: 'aGVsbG8=' }],
      meta: { durable: true },
    })
    expect(JSON.stringify(message)).not.toContain('runtimeActivity')
    expect(JSON.stringify(message)).not.toContain('continuation')
    expect(JSON.stringify(message)).not.toContain('file:///secret')
    expect(JSON.stringify(message)).not.toContain('main-only')
  })

  it('drops captured context from non-user rows and rejects malformed durable arrays', () => {
    const message = projectRendererHistoryMessage('session-1', row({
      role: 'assistant',
      segments: '{}',
      toolCalls: 'not-json',
      attachments: JSON.stringify({ type: 'file' }),
      metadata: JSON.stringify({
        capturedContext,
        conversationContextSnapshot: capturedContext,
        [CONVERSATION_CONTEXT_METADATA_KEY]: capturedContext,
      }),
    }))

    expect(message.capturedContext).toBeUndefined()
    expect(message.meta).toBeUndefined()
    expect(message.segments).toBeUndefined()
    expect(message.toolCalls).toBeUndefined()
    expect(message.attachments).toBeUndefined()
  })

  it('validates every durable segment and tool call before it crosses IPC', () => {
    const message = projectRendererHistoryMessage('session-1', row({
      role: 'assistant',
      segments: JSON.stringify([
        { type: 'bogus', content: 'must not cross' },
        { type: 'text', content: 42 },
        { type: 'thinking', content: 'kept', private: true },
        { type: 'runtime-capability', itemId: 'runtime-1', private: true },
      ]),
      toolCalls: JSON.stringify([
        { id: 1, name: 'bad', arguments: {}, status: 'completed' },
        { id: 'bad-status', name: 'bad', arguments: {}, status: 'unknown' },
        { id: 'call-1', name: 'read', arguments: { path: 'a.ts' }, status: 'completed', result: 'done', private: true },
      ]),
    }))

    expect(message.segments).toEqual([
      { type: 'thinking', content: 'kept' },
      { type: 'runtime-capability', itemId: 'runtime-1' },
    ])
    expect(message.toolCalls).toEqual([{
      id: 'call-1', name: 'read', arguments: { path: 'a.ts' }, status: 'completed', result: 'done',
    }])
    expect(JSON.stringify(message)).not.toContain('must not cross')
    expect(JSON.stringify(message)).not.toContain('private')
  })

  it('bounds persisted tool results and removes inline media on history reload', () => {
    const mediaBody = `media-secret-${'A'.repeat(256 * 1024)}`
    const textBody = `text-start-${'B'.repeat(256 * 1024)}-text-end`
    const message = projectRendererHistoryMessage('session-1', row({
      role: 'assistant',
      toolCalls: JSON.stringify([{
        id: 'call-large',
        name: 'mcp_media',
        arguments: {},
        status: 'completed',
        result: JSON.stringify({
          content: [
            { type: 'image', mimeType: 'image/png', data: mediaBody },
            { type: 'text', text: textBody },
          ],
        }),
      }]),
    }))

    const projectedResult = message.toolCalls?.[0]?.result ?? ''
    expect(Buffer.byteLength(projectedResult, 'utf8')).toBeLessThanOrEqual(64 * 1024)
    expect(projectedResult).not.toContain('media-secret-')
    expect(projectedResult).toContain('mediaBodyOmitted')
    expect(projectedResult).toContain('renderer projection truncated')
  })

  it('returns a typed page and fails closed on cross-session, invalid-role or revision mismatches', () => {
    expect(projectRendererMessagePage('session-1', page([row()]))).toEqual({
      messages: [expect.objectContaining({ id: 'message-1', isComplete: true })],
      hasMore: false,
      historyRevision: 3,
      firstHistorySequence: 1,
      lastHistorySequence: 1,
    })
    expect(() => projectRendererHistoryMessage('other-session', row())).toThrow('renderer_history_message_session_mismatch')
    expect(() => projectRendererHistoryMessage('session-1', row({ role: 'tool' }))).toThrow('renderer_history_message_role_invalid')
    expect(() => projectRendererMessagePage('session-1', { ...page([row()]), historyRevision: -1 }))
      .toThrow('renderer_message_page_history_revision_invalid')

    const mutation = {
      sessionId: 'session-1',
      messageCount: 1,
      historyRevision: 3,
      messagePage: page([row()]),
      session: { id: 'session-1', title: 'Session', createdAt: 1, updatedAt: 2, messageCount: 1 },
    }
    expect(() => projectRendererSessionHistoryMutationWithSession({ ...mutation, historyRevision: 4 }))
      .toThrow('renderer_history_mutation_page_revision_mismatch')
    expect(() => projectRendererSessionHistoryMutationWithSession({ ...mutation, session: { ...mutation.session, id: 'other-session' } }))
      .toThrow('renderer_history_mutation_session_projection_mismatch')

    const commitEvent = projectRendererSessionHistoryCommit('chat_user_admission', {
      ...mutation,
      session: {
        ...mutation.session,
        metadata: {
          preferredBackendType: 'native_agent',
          rendererOwned: 'visible',
          [PROVIDER_RUNTIME_STATE_KEY]: { resumeToken: 'main-only' },
          [CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY]: { version: 1, projectionKey: 'main-only' },
        },
      },
    })
    expect(commitEvent).toMatchObject({
      type: 'session_history_commit',
      source: 'chat_user_admission',
      sessionId: 'session-1',
      session: { id: 'session-1', backendType: 'native_agent', metadata: { rendererOwned: 'visible' } },
    })
    expect(commitEvent.session.metadata).not.toHaveProperty(PROVIDER_RUNTIME_STATE_KEY)
    expect(commitEvent.session.metadata).not.toHaveProperty(CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY)
  })

  it('projects truncate replay attachments and preserves valid storedFile originals while ignoring malformed ones', () => {
    const result = projectRendererSessionHistoryTruncate({
      sessionId: 'session-1',
      messageCount: 1,
      historyRevision: 3,
      messagePage: page([row()]),
      replayUser: {
        id: 'message-1',
        content: 'hello',
        modelContent: 'model hello',
        attachments: JSON.stringify([{
          type: 'file', name: 'note.txt', content: 'bm90ZQ==', preview: 'https://private.example/note.txt',
        }]),
      },
    })
    expect(result.replayUser).toEqual({
      id: 'message-1', content: 'hello', modelContent: 'model hello',
      attachments: [{ type: 'file', name: 'note.txt', content: 'bm90ZQ==' }],
    })

    const storedFile = {
      id: 'f560871a813b47d786e261fa2dcb42bf',
      byteLength: 16_426,
      sha256: 'sha256:48c75025e69a4a4e0a7fbd8d496f6452455a4e932644d5715a7d912f207ff34b' as const,
    }
    const serializedAttachments = JSON.stringify([
      { type: 'file', name: 'Wombo CoT Hijack.txt', mimeType: 'text/plain', content: '', storedFile },
      { type: 'file', name: 'inline-with-forged-stored.txt', mimeType: 'text/plain', content: 'bm90ZQ==', storedFile },
      { type: 'file', name: 'malformed-stored.txt', mimeType: 'text/plain', content: '', storedFile: { id: 'not-hex', byteLength: -1, sha256: 'bad' } },
      { type: 'image', name: 'photo.png', mimeType: 'image/png', content: '', storedFile },
    ])

    const message = projectRendererHistoryMessage('session-1', row({ attachments: serializedAttachments }))
    expect(message.attachments).toEqual([
      { type: 'file', name: 'Wombo CoT Hijack.txt', mimeType: 'text/plain', content: '', storedFile },
      { type: 'file', name: 'inline-with-forged-stored.txt', mimeType: 'text/plain', content: 'bm90ZQ==' },
      { type: 'file', name: 'malformed-stored.txt', mimeType: 'text/plain', content: '' },
      { type: 'image', name: 'photo.png', mimeType: 'image/png', content: '' },
    ])
    const truncated = projectRendererSessionHistoryTruncate({
      sessionId: 'session-1',
      messageCount: 1,
      historyRevision: 3,
      messagePage: page([row()]),
      replayUser: { id: 'message-1', content: 'hello', attachments: serializedAttachments },
    })
    expect(truncated.replayUser?.attachments?.[0]).toEqual({
      type: 'file', name: 'Wombo CoT Hijack.txt', mimeType: 'text/plain', content: '', storedFile,
    })
  })

  it('会话重载时放行工具调用的展示数据，并挡住畸形载荷', () => {
    const icon = 'data:image/png;base64,AAAA'
    const message = projectRendererHistoryMessage('session-1', row({
      toolCalls: JSON.stringify([
        {
          id: 'call-icons', name: 'web_search', arguments: { query: 'x' }, status: 'completed',
          result: 'done',
          displayJson: JSON.stringify({ sourceIcons: {
            'web-search-source:aaaa1111': icon,
            'web-search-source:bbbb2222': 'https://cdn.example.com/b.png',
          } }),
        },
        { id: 'call-broken', name: 'web_search', arguments: { query: 'y' }, status: 'completed', result: 'done', displayJson: 'not json' },
      ]),
    }))

    expect(message.toolCalls?.[0]?.displayJson)
      .toBe(JSON.stringify({ sourceIcons: { 'web-search-source:aaaa1111': icon } }))
    expect(message.toolCalls?.[1]?.displayJson).toBeUndefined()
  })
})

describe('站点图标与工具展示数据从 Host 到界面的完整链路', () => {
  const icon = 'data:image/png;base64,iVBORw0KGgo='
  const sourceId = 'web-search-source:aaaa1111'
  const rawOutput = {
    ok: true,
    toolName: 'web_search',
    data: {
      status: 'completed',
      resultCount: 1,
      results: [{ sourceId, title: 'DeepSeek 基准', url: 'https://a.example.com/post', snippet: '一段摘要', providerRank: 1, favicon: icon }],
    },
  }
  const row = (toolCalls: unknown): DbMessage => ({
    id: 'message-1', sessionId: 'session-1', role: 'assistant', content: '',
    timestamp: 1, isComplete: 1, toolCalls: JSON.stringify(toolCalls),
  } as unknown as DbMessage)

  it('retains frozen file changes through reload outside the compact model receipt, including large lines', () => {
    const change = { path: 'notes.txt', frozenDiff: { lines: [{ id: 'new-1', type: 'add', content: '中文'.repeat(40000), newLineNumber: 1 }], additions: 1, deletions: 0, truncated: false } }
    const displayJson = buildToolCallDisplayJson({ ok: true, toolName: 'file_edit', data: change })
    expect(displayJson).toBeTruthy()
    const reloaded = projectRendererHistoryMessage('session-1', row([{
      id: 'edit-1', name: 'edit', arguments: { path: 'notes.txt' }, status: 'completed',
      result: JSON.stringify({ ok: true, data: { ok: true, toolName: 'edit', data: { path: 'notes.txt', verified: true } } }),
      displayJson: readToolCallDisplayJsonFromMetadata({ hbsToolCallDisplay: displayJson }),
    }]))
    expect(readToolCallFileChange(reloaded.toolCalls?.[0]?.displayJson)).toEqual(change)
    expect(reloaded.toolCalls?.[0]?.result).not.toContain('frozenDiff')
  })

  it('图标进得了界面，进不了模型；没有展示数据时整条链照常走', () => {
    const displayJson = buildToolCallDisplayJson(rawOutput)
    expect(displayJson).toBeTruthy()
    const forModel = safeRuntimeWebSearchCapabilityDataForModel(rawOutput)
    const modelRows = (forModel?.results ?? []) as Record<string, unknown>[]
    expect(modelRows[0]?.favicon).toBeUndefined()
    expect(modelRows[0]?.sourceId).toBe(sourceId)

    const metadata = { reasonCode: 'ok', hbsToolCallDisplay: displayJson }
    expect(readToolCallDisplayJsonFromMetadata(metadata)).toBe(displayJson)
    const reloaded = projectRendererHistoryMessage('session-1', row([{
      id: 'call-1', name: 'web_search', arguments: { query: 'deepseek' }, status: 'completed',
      result: JSON.stringify({ ok: true, status: 'completed', capabilityName: 'web_search', data: forModel }),
      displayJson: readToolCallDisplayJsonFromMetadata(metadata),
    }]))
    const call = reloaded.toolCalls?.[0]
    expect(call?.displayJson).toBe(displayJson)
    expect(call?.result).not.toContain('base64')
    expect(readToolCallSourceIcons(call?.displayJson).get(sourceId)).toBe(icon)

    const withoutIcon = { ...rawOutput, data: { ...rawOutput.data, results: [{ ...rawOutput.data.results[0], favicon: undefined }] } }
    expect(buildToolCallDisplayJson(withoutIcon)).toBeUndefined()
    const fallback = projectRendererHistoryMessage('session-1', row([{
      id: 'call-1', name: 'web_search', arguments: { query: 'deepseek' }, status: 'completed',
      result: JSON.stringify({ ok: true, status: 'completed', capabilityName: 'web_search', data: safeRuntimeWebSearchCapabilityDataForModel(withoutIcon) }),
    }])).toolCalls?.[0]
    expect(fallback?.displayJson).toBeUndefined()
    expect(readToolCallSourceIcons(fallback?.displayJson).size).toBe(0)
    expect(fallback?.result).toContain(sourceId)
  })
})

describe('session index read model and broadcast', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    mocks.listSessions.mockReset()
    mocks.listSessions.mockReturnValue([])
    mocks.activeSend.mockReset()
    mocks.failingSend.mockReset()
    mocks.failingSend.mockImplementation(() => { throw new Error('window_send_failed') })
    mocks.destroyedSend.mockReset()
  })

  afterEach(() => vi.restoreAllMocks())

  it('uses explicit session fields without reviving retired derived summaries', () => {
    const session = { id: 'session', title: 'Conversation', createdAt: 1, updatedAt: 2, messageCount: 0, metadata: {
      sessionContextProjection: { version: 1, updatedAt: 1, summary: 'Retired storage summary', taskDescription: 'Retired task', status: 'completed', highlights: [] },
      sessionContextAiProjection: { version: 1, updatedAt: 1, summary: 'Retired AI summary', notes: [] },
    } }
    const result = projectRendererSessionInfo(session)
    expect(result).not.toHaveProperty('summary')
    expect(result).not.toHaveProperty('taskDescription')
    expect(result).not.toHaveProperty('status')
    expect(projectRendererSessionInfo({ ...session, metadata: { ...session.metadata,
      summary: 'Explicit summary', taskDescription: 'Explicit task', status: 'active',
    } })).toMatchObject({ summary: 'Explicit summary', taskDescription: 'Explicit task', status: 'active' })
  })

  it('keeps native child sessions out of navigation and keeps the startup index compact', () => {
    const child = { id: 'child', title: 'Inspect source', createdAt: 1, updatedAt: 2, messageCount: 0, metadata: {
      [AGENT_TASK_METADATA_KEY]: { version: 1, taskId: 'task', rootSessionId: 'root', parentSessionId: 'root' },
    } }
    mocks.listSessions.mockReturnValue([child])
    expect(listRendererSessionIndex()).toEqual([])
    expect(listRendererSessionIndexByIds(['child'])).toEqual([])
    const streamed = projectRendererSessionInfo(child)
    expect(streamed).toMatchObject({ sessionKind: 'agent_task', parentSessionId: 'root' })
    expect(streamed.metadata).not.toHaveProperty(AGENT_TASK_METADATA_KEY)
    expect(compactRendererSessionIndexEntry(streamed).sessionKind).toBe('agent_task')

    mocks.listSessions.mockReturnValue([{
      id: 'session-compact', title: 'Compact session', createdAt: 10, updatedAt: 20, messageCount: 1,
      metadata: {
        preferredWorkspacePath: 'D:/workspace/compact', summary: 'Searchable summary', localToolSession: true, pinned: true,
        agentConfig: { id: 'agent-a', systemPrompt: 'large prompt' }, runtimePayload: { large: 'metadata' },
      },
    }])
    const index = listRendererSessionIndex()
    expect(index).toEqual([expect.objectContaining({
      id: 'session-compact', summary: 'Searchable summary', workspacePath: 'D:/workspace/compact', sessionKind: 'local_tool', pinned: true,
    })])
    expect(index[0]).not.toHaveProperty('metadata')
    expect(index[0]).not.toHaveProperty('agentConfig')
  })

  it('projects typed Renderer fields without exposing or mutating Main metadata and drops invalid fields', () => {
    const reservedMetadata = Object.fromEntries(MAIN_RESERVED_SESSION_METADATA_KEYS.map((key) => [key, { secret: key }]))
    const metadata = {
      rendererOwned: 'visible', preferredBackendType: 'native_agent', preferredModelId: 'api_openai::gpt-5.2',
      status: 'active', summary: 'Session summary', taskDescription: 'Session task', archivedAt: '1234',
      archiveReason: 'auto', archiveExcluded: true, sdkSessionId: 'sdk-session', parentSessionId: 'parent-session',
      dependsOn: ['parent-session', 42], agentConfig: { backendType: 'codex', model: 'fallback-model' },
      workContext: { runPosture: 'normal-task', projectRef: { projectId: 'project-1', kind: 'user-project', name: 'Project 1', rootPath: 'D:/workspace' } },
      ...reservedMetadata,
    }
    const projected = projectRendererSessionInfo({ id: 'session-1', title: 'Session 1', createdAt: 10, updatedAt: 20, lastMessageAt: 30, messageCount: 4, metadata })
    expect(projected).toMatchObject({
      id: 'session-1', title: 'Session 1', createdAt: 10, updatedAt: 20, lastMessageAt: 30, messageCount: 4,
      backendType: 'native_agent', model: 'api_openai::gpt-5.2', status: 'active', summary: 'Session summary',
      taskDescription: 'Session task', archivedAt: 1234, archiveReason: 'auto', archiveExcluded: true,
      sdkSessionId: 'sdk-session', parentSessionId: 'parent-session', dependsOn: ['parent-session'],
      metadata: { rendererOwned: 'visible' },
    })
    for (const key of MAIN_RESERVED_SESSION_METADATA_KEYS) {
      expect(projected.metadata).not.toHaveProperty(key)
      expect(metadata).toHaveProperty(key)
    }

    const invalid = projectRendererSessionInfo({
      id: 'session-2', title: 'Session 2', createdAt: 10, updatedAt: 20, lastMessageAt: null, messageCount: 0,
      metadata: { preferredBackendType: 'unknown_backend', status: 'unknown_status', archivedAt: -1, archiveReason: 'unknown_reason', agentConfig: [], workContext: { runPosture: 'unknown_posture' } },
    })
    for (const field of ['backendType', 'status', 'archivedAt', 'archiveReason', 'lastMessageAt', 'agentConfig', 'workContext']) {
      expect(invalid).not.toHaveProperty(field)
    }
    expect(invalid.metadata).toMatchObject({ preferredBackendType: 'unknown_backend', status: 'unknown_status' })
  })

  it('loads only named live-update rows and broadcasts normalized changed ids while skipping empty sets', () => {
    mocks.listSessions.mockReturnValue([{ id: 'session-1', title: 'Session 1', createdAt: 10, updatedAt: 20, messageCount: 1, metadata: { summary: 'Changed' } }])
    expect(listRendererSessionIndexByIds(['session-1', 'missing', 'trashed'])).toEqual([
      expect.objectContaining({ id: 'session-1', summary: 'Changed' }),
    ])
    expect(mocks.listSessions).toHaveBeenCalledExactlyOnceWith(['session-1', 'missing', 'trashed'])

    mocks.listSessions.mockClear()
    broadcastRendererSessionIndexUpdate({ source: 'Test', reason: 'test_update', changedSessionIds: [' session-1 ', 'session-1', ''] })
    expect(mocks.listSessions).toHaveBeenCalledExactlyOnceWith(['session-1'])
    expect(mocks.activeSend).toHaveBeenCalledWith('bridge:message', expect.objectContaining({
      type: 'session_index_update',
      reason: 'test_update',
      sessions: [expect.objectContaining({ id: 'session-1', summary: 'Changed' })],
      changedSessionIds: ['session-1'],
      messagesChanged: false,
      timestamp: expect.any(Number),
    }))
    expect(mocks.failingSend).toHaveBeenCalledOnce()
    expect(mocks.destroyedSend).not.toHaveBeenCalled()

    mocks.listSessions.mockClear()
    mocks.activeSend.mockClear()
    broadcastRendererSessionIndexUpdate({ source: 'Test', reason: 'empty', changedSessionIds: ['  '] })
    expect(mocks.listSessions).not.toHaveBeenCalled()
    expect(mocks.activeSend).not.toHaveBeenCalled()
  })
})

describe('session discovery', () => {
  let db: Database.Database
  beforeEach(() => { db = new Database(':memory:'); ensureWorkbenchSchema(db) })
  afterEach(() => { db.close() })

  it('seeks through 10,000 tied sessions, including an off-page selection and its parent', () => {
    db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<10000)
      INSERT INTO sessions(id,created_at,updated_at) SELECT printf('s%05d',n),1,2 FROM ids;
      UPDATE sessions SET metadata='{"parentSessionId":"s00001"}' WHERE id='s00002';
      UPDATE sessions SET metadata='{"trashKind":"session","trashedAt":"now"}' WHERE id='s09999';`)
    const expected = db.prepare("SELECT id FROM sessions WHERE id <> 's09999' ORDER BY id DESC").pluck().all()
    const first = readSessionIndexPage(db, { includeSessionIds: ['s00002', 's09999'] })
    expect(first.included.map(item => item.id)).toEqual(['s00002', 's00001'])
    const seen = first.sessions.map(item => item.id)
    let cursor: SessionIndexCursor | null = first.nextCursor
    expect(cursor).not.toBeNull()
    db.prepare('DELETE FROM sessions WHERE id=?').run(cursor!.sessionId)
    db.exec("INSERT INTO sessions(id,created_at,updated_at) VALUES ('new',3,4)")
    while (cursor) {
      const page = readSessionIndexPage(db, { cursor })
      seen.push(...page.sessions.map(item => item.id))
      cursor = page.nextCursor
    }
    expect(seen).toEqual(expected)
  })

  it('follows the last message timestamp across backfills, moves, edits, rollback and deletion', () => {
    db.exec(`INSERT INTO sessions(id,created_at,updated_at) VALUES ('a',1,20),('b',1,30);
      INSERT INTO messages(id,session_id,role,timestamp,history_sequence)
        VALUES ('x','a','user',7,1), ('y','a','assistant',4,2);`)
    const order = () => db.prepare('SELECT activity_at FROM session_activity ORDER BY session_id').pluck().all()
    expect(order()).toEqual([7, 30])
    db.exec("UPDATE sessions SET updated_at=40; UPDATE messages SET timestamp=9 WHERE id='y'")
    expect(order()).toEqual([9, 40])
    db.exec("UPDATE messages SET session_id='b' WHERE id='y'")
    expect(order()).toEqual([7, 9])
    db.exec('BEGIN; DELETE FROM messages; ROLLBACK')
    expect(order()).toEqual([7, 9])
    db.exec("DELETE FROM sessions WHERE id='a'; DELETE FROM messages")
    expect(order()).toEqual([40])
  })

  it('scans through empty result pages and excludes internal sessions, hidden fields, tools and trashed rows', () => {
    const seed = db.prepare('INSERT INTO sessions(id,created_at,updated_at,metadata) VALUES (?,1,2,?)')
    const insert = db.prepare(`INSERT INTO messages(id,session_id,role,timestamp,history_sequence,content,thinking,metadata)
      VALUES (?, ?, ?, 1, ?, ?, '目标', '{"hidden":"目标"}')`)
    const hidden = {
      trash: { trashKind: 'session', trashedAt: 'now' }, agent: { [AGENT_TASK_METADATA_KEY]: {} },
      tool: { localToolSession: true }, selection: { selectionAiRun: {} },
      temp: { conversationContext: { interactionKind: 'local-temporary' } },
    }
    for (const [id, metadata] of Object.entries(hidden)) {
      seed.run(id, JSON.stringify(metadata))
      insert.run('secret', id, 'user', 1, '目标')
    }
    seed.run('chat', '{"archivedAt":10}')
    for (let sequence = 1; sequence <= 300; sequence++) insert.run(String(sequence), 'chat', 'user', sequence, 'x')
    insert.run('internal', 'chat', 'tool', 301, '目标')
    insert.run('system', 'chat', 'system', 302, '目标')
    insert.run('answer', 'chat', 'assistant', 303, '开头 目标 SQL_% 结尾')
    const request = { sessionIds: ['chat', ...Object.keys(hidden)], query: '目标' }
    const first = searchSessionText(db, request)
    expect(first.hits).toEqual([])
    expect(first.nextCursor).not.toBeNull()
    const second = searchSessionText(db, { ...request, cursor: first.nextCursor! })
    expect(second).toEqual({ nextCursor: null, unreadable: 0, hits: [
      { sessionId: 'chat', messageId: 'answer', excerpt: '开头 目标 SQL_% 结尾' },
    ] })
    expect(searchSessionText(db, { ...request, query: 'sQl_%', cursor: first.nextCursor! })).toEqual(second)
  })
})
