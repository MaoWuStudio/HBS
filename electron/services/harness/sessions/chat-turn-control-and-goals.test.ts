// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HarnessAbortError, type HarnessSessionSnapshot, type HarnessSteeringBoundary, type JsonObject } from '@hongbaoshu/harness-core'
import type { AgentExecutionStatus, AgentTask } from '@shared/agents/agentTasks'
import type { ChatGoalModelControl, ChatGoalModelCreate } from '@shared/chat/chatGoalTools'
import type { ChatQueuedMessage } from '@shared/chat/chatTurnControl'
import * as journal from '../runtime-events/diagnostic-journal'
import { diagnosticKey } from '../runtime-events/diagnostic-events'

const authority = vi.hoisted(() => ({ generation: 0 }))
vi.mock(import('../../persistence/session-runtime-authority-lifecycle'), async original => ({
  ...await original(),
  getMainSessionRuntimeAuthorityGeneration: () => authority.generation,
}))

import { normalizeQueuedChatSendRequest, normalizeRendererChatUserTurnDraft } from '../../chat/dispatch/chat-user-turn-admission'
import { ChatTurnControlStore, ensureChatTurnControlSchema } from '../../persistence/database/chat-turn-control-store'
import { AgentHookRuntime, installAgentHookRuntime, runAgentLifecycleHooks } from '../hooks/agent-hook-runtime'
import { ChatGoalController, type ChatGoalControllerPorts, type ChatGoalWorkRef } from './chat-goal-controller'
import { ChatTurnControlService, type ChatTurnControlPorts } from './chat-turn-control-service'
import { createHbsHarnessGoalToolResolver } from '../tool-bindings/goal-tools'

describe('Host pending-message owner', () => {
  const databases: Database.Database[] = []
  afterEach(() => databases.splice(0).forEach((database) => database.close()))

  function fixture() {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    database.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('s'), ('side')")
    ensureChatTurnControlSchema(database)
    const store = new ChatTurnControlStore(() => database)
    const state = { busy: true }
    const committed = new Set<string>()
    const sent: string[] = []
    const errors: unknown[] = []
    const finishers: Array<(ok: boolean) => void> = []
    const ports: ChatTurnControlPorts = {
      store, isBusy: () => state.busy, assertSession: () => {},
      normalizeSend: (value) => structuredClone(value) as ChatQueuedMessage['send'],
      normalizeDraft: (value) => structuredClone(value) as ChatQueuedMessage['send']['userTurn'],
      hasMessage: (_sessionId, messageId) => committed.has(messageId),
      changed: vi.fn(), inputAccepted: vi.fn(), onError: (error) => errors.push(error),
      dispatch: (send) => {
        state.busy = true
        sent.push(send.requestId)
        committed.add(send.userTurn.messageId)
        return {
          admission: Promise.resolve({ ok: true }),
          completion: new Promise((resolve) => {
            finishers.push((ok) => { state.busy = false; resolve({ ok, completed: ok }) })
          }),
        }
      },
      prepareSteering: async (send) => ({ id: send.userTurn.messageId, message: [{ type: 'text', text: send.content }] }),
    }
    const service = new ChatTurnControlService(ports)
    const send = (id: string): ChatQueuedMessage['send'] => ({
      sessionId: 's', requestId: id, backendType: 'native_agent', content: id,
      thinkingTier: 'off', userTurn: { version: 1, messageId: `user-${id}`, displayContent: id },
    })
    const enqueue = (id: string, mode: 'queue' | 'steer' = 'queue') => service.enqueue({ type: 'enqueue', sessionId: 's', mode, send: send(id) })
    const act = (type: 'cancel' | 'steer' | 'queue' | 'send_now' | 'begin_edit', id: string) => service.act({ type, sessionId: 's', itemId: id, expectedRevision: service.read('s').revision })
    const boundary: HarnessSteeringBoundary = {
      sessionId: 's', turnId: 'turn', signal: new AbortController().signal,
      session: { schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], turns: [], contextCheckpoints: [] },
    }
    return { database, service, ports, store, state, committed, sent, finishers, errors, send, enqueue, act, boundary }
  }
  it('does not let scheduled delivery force its way past a user pause', async () => {
    const f = fixture()
    f.state.busy = false
    f.service.act({ type: 'pause', sessionId: 's', expectedRevision: f.service.read('s').revision })
    const snapshot = f.service.enqueue({ type: 'enqueue', mode: 'queue', sessionId: 's', send: f.send('timer') }, { scheduledDelivery: true })
    await Promise.resolve()
    expect(f.sent).toEqual([])
    expect(snapshot.queue[0]?.force).toBeUndefined()
    f.service.act({ type: 'resume', sessionId: 's', expectedRevision: snapshot.revision })
    await vi.waitFor(() => expect(f.sent).toEqual(['timer']))
    f.finishers.shift()!(true)
  })

  it('continues draining if the timer expires between dequeue and admission', async () => {
    const f = fixture()
    let current = true
    const service = new ChatTurnControlService({ ...f.ports, isScheduledDeliveryCurrent: () => current,
      dispatch: send => {
        if (send.requestId !== 'timer') return f.ports.dispatch(send)
        current = false
        const cancelled = Promise.resolve({ ok: false as const, errorCode: 'chat_session_dispatch_cancelled' as const })
        return { admission: cancelled, completion: cancelled }
      } })
    try {
      service.enqueue({ type: 'enqueue', mode: 'queue', sessionId: 's', send: f.send('timer') }, { scheduledDelivery: true })
      service.enqueue({ type: 'enqueue', mode: 'queue', sessionId: 's', send: f.send('next') })
      f.state.busy = false
      service.wake('s')
      await vi.waitFor(() => expect(f.sent).toEqual(['next']))
      f.finishers.shift()!(true)
      await vi.waitFor(() => expect(service.read('s')).toMatchObject({ pausedReason: null, queue: [] }))
      expect(f.committed.has('user-timer')).toBe(false)
    } finally { service.shutdown() }
  })

  it('keeps scheduler provenance across restarts even if another delivery has superseded the timer', async () => {
    const f = fixture()
    const send = f.send('schedule:timer:10')
    f.service.enqueue({ type: 'enqueue', mode: 'queue', sessionId: 's', send }, { scheduledDelivery: true })
    f.enqueue('schedule:timer:11')
    f.service.shutdown()
    const dispatch = vi.fn(f.ports.dispatch)
    const restored = new ChatTurnControlService({ ...f.ports, dispatch })
    try {
      expect(restored.read('s').queue.map(item => item.scheduledDelivery)).toEqual([true, undefined])
      f.state.busy = false
      const snapshot = restored.read('s')
      expect(snapshot.pausedReason).toBe('restarted')
      restored.act({ type: 'resume', sessionId: 's', expectedRevision: snapshot.revision })
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(send, true))
      f.finishers.shift()!(true)
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(f.send('schedule:timer:11')))
      f.finishers.shift()!(true)
    } finally { restored.shutdown() }
  })

  it.each([{ media: { kind: 'video', name: 'clip.mp4', index: 0, intervals: [{ start: 1, end: 2 }] } },
    { persistent: 'start' }] as const)('keeps Astra options on an independent turn %j', async astra => {
    const f = fixture()
    const service = new ChatTurnControlService({ ...f.ports, normalizeSend: normalizeQueuedChatSendRequest })
    const base = f.send('review')
    const send = { ...base, model: 'gpt-6.3-astra', apiProvider: 'openai', astra,
      userTurn: { ...base.userTurn, attachments: [{ type: 'file' as const, name: 'clip.mp4', mimeType: 'video/mp4', content: 'YWJj' }] } }
    const snapshot = service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'steer', send })
    expect(snapshot.queue[0]).toMatchObject({ mode: 'queue', send: { astra } })
    const act = (type: 'steer' | 'send_now') => service.act({ type, sessionId: 's', itemId: 'review', expectedRevision: snapshot.revision })
    expect(() => act('steer')).toThrow('chat_turn_control_item_unavailable')
    expect(() => act('send_now')).toThrow('chat_turn_control_item_unavailable')
    expect(await service.receiveSteering(f.boundary)).toEqual([])
    f.state.busy = false
    expect(act('send_now').queue[0]).toMatchObject({ mode: 'queue', send: { astra } })
    await vi.waitFor(() => expect(f.sent).toEqual(['review']))
    f.finishers.shift()!(true)
    service.shutdown()
  })

  it('arbitrates a direct compact against the live lease, paused queue and durable receipts', async () => {
    const f = fixture()
    const compact = vi.fn(async () => ({ status: 'not_viable' as const, sourceTokens: 0, replacementTokens: 0, savedTokens: 0 }))
    const service = new ChatTurnControlService({ ...f.ports, compact, normalizeSend: normalizeQueuedChatSendRequest })
    const intent = (id: string) => {
      const base = f.send(id)
      return { type: 'enqueue' as const, sessionId: 's', mode: 'queue' as const,
        send: { ...base, commandAction: 'compact' as const, content: '/compact API', userTurn: { ...base.userTurn, displayContent: '/compact API' } } }
    }
    f.state.busy = false
    expect(service.enqueue(intent('first'), { compactIfIdle: 'API' })).toBeNull()
    expect(() => service.enqueue(intent('first'), { compactIfIdle: 'changed' })).toThrow('chat_turn_control_invalid_send')
    f.state.busy = true
    expect(service.enqueue(intent('first'), { compactIfIdle: 'API' })).not.toBeNull()
    service.pause('s', 'user_paused')
    f.state.busy = false
    expect(service.enqueue(intent('second'), { compactIfIdle: 'API' })).not.toBeNull()
    expect(service.read('s').queue.map(item => item.id)).toEqual(['first', 'second'])
    service.act({ type: 'resume', sessionId: 's', expectedRevision: service.read('s').revision })
    await vi.waitFor(() => expect(service.read('s').queue).toHaveLength(0))
    expect(service.enqueue(intent('first'), { compactIfIdle: 'API' })).not.toBeNull()
    expect(compact).toHaveBeenCalledTimes(2)
    expect(f.sent).toEqual([])
    service.shutdown()
  })
  it.each(['compacted', 'not_viable', 'failed'] as const)('settles a queued compact with %s without a user message', async status => {
    const f = fixture()
    const compact = vi.fn(async () => ({ status, sourceTokens: 10, replacementTokens: 4, savedTokens: 6 }))
    const service = new ChatTurnControlService({ ...f.ports, normalizeSend: normalizeQueuedChatSendRequest, compact })
    const base = f.send('shrink')
    const send = { ...base, commandAction: 'compact' as const, content: '/compact API', userTurn: { ...base.userTurn, displayContent: '/compact API' } }
    const request = { type: 'enqueue' as const, sessionId: 's', mode: 'steer' as const, send }
    const snapshot = service.enqueue(request)
    expect(snapshot.queue[0].mode).toBe('queue')
    for (const type of ['steer', 'send_now'] as const) expect(() => service.act({ type, sessionId: 's', expectedRevision: snapshot.revision, itemId: 'shrink' })).toThrow()
    service.enqueue({ ...request, mode: 'steer', send: f.send('next') })
    expect(await service.receiveSteering(f.boundary)).toEqual([])
    f.state.busy = false
    service.activityChanged('s')
    await vi.waitFor(() => expect(compact).toHaveBeenCalledExactlyOnceWith('s', 'API'))
    if (status === 'failed') {
      expect(service.read('s')).toMatchObject({ pausedReason: 'send_failed', queue: [{ id: 'shrink', status: 'queued' }, { id: 'next' }] })
      expect(f.sent).toEqual([])
    } else {
      expect(f.sent).toEqual(['next'])
      expect(f.store.read('s').receipts).toContainEqual(expect.objectContaining({ id: 'shrink', status: 'accepted' }))
      expect(() => service.enqueue(request)).not.toThrow()
      f.finishers.shift()!(true)
      await Promise.resolve()
    }
    service.shutdown()
  })
  it('keeps ordinary conversation independent of unreadable Goal records without replacing them', async () => {
    const f = fixture(), rawGoal = { currentId: 'broken', records: [{ id: 'broken', future: 'Keep original state' }] }
    const original = f.store.read('s')
    f.database.prepare('INSERT INTO chat_turn_control VALUES (?, ?, ?)').run('s', 0, JSON.stringify({ ...original, goals: rawGoal }))
    expect(f.service.read('s')).toMatchObject({ queue: [], goalsUnavailable: true })
    const goals = new ChatGoalController({ store: f.store, assertSession: () => {}, normalizeSend: f.ports.normalizeSend,
      readUser: () => ({ id: 'source', content: 'New goal', timestamp: 1 }), isBusy: () => true, userMessagesPending: () => false,
      dispatch: () => { throw new Error('must not dispatch a goal') }, changed: () => {}, onError: error => { throw error } })
    expect(() => goals.create({ type: 'goal_create', sessionId: 's', goalId: 'new', sourceMessageId: 'source' })).toThrow('chat_goal_storage_unsupported')
    f.state.busy = false; f.enqueue('healthy')
    await vi.waitFor(() => expect(f.sent).toEqual(['healthy']))
    f.finishers.shift()!(true)
    expect(f.store.read('s').goalStorageIssue?.raw).toEqual(rawGoal)
    goals.shutdown(); f.service.shutdown()
  })
  it.each(['storage', 'send', 'draft'] as const)('isolates a bad %s row across restart, cancellation and healthy dispatch', async reason => {
    const f = fixture()
    f.enqueue('one'); f.enqueue('bad'); f.enqueue('two')
    f.service.shutdown()
    const original = f.store.read('s')
    const bad = { ...original.queue[1], ...(reason === 'storage' ? { mode: 'future-mode' } : {}),
      ...(reason === 'send' ? { send: { ...original.queue[1].send, thinkingTier: 'unsupported' } } : {}),
      ...(reason === 'draft' ? { savedDraft: { version: 9, displayContent: 'Keep this draft' } } : {}) }
    const raw = JSON.stringify({ ...original, queue: [original.queue[0], bad, original.queue[2]] })
    f.database.prepare('UPDATE chat_turn_control SET document_json = ? WHERE session_id = ?').run(raw, 's')
    const restored = new ChatTurnControlService({ ...f.ports, normalizeSend: normalizeQueuedChatSendRequest, normalizeDraft: value => {
      const result = normalizeRendererChatUserTurnDraft(value)
      if (!result.ok) throw new Error('invalid saved draft')
      return value as ChatQueuedMessage['send']['userTurn']
    } })
    try {
      const snapshot = restored.read('s')
      expect(snapshot.queue.map(item => item.id)).toEqual(['one', 'two'])
      expect(snapshot.isolatedQueue).toMatchObject([{ reason, content: 'bad' }])
      expect(snapshot.isolatedQueue?.[0]).not.toHaveProperty('raw')
      expect(f.store.read('s').isolatedQueue?.[0].raw).toEqual(bad)
      expect(() => restored.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send('bad') })).toThrow('item_unavailable')
      expect(() => restored.act({ type: 'send_now', sessionId: 's', itemId: snapshot.isolatedQueue![0].id, expectedRevision: snapshot.revision })).toThrow('item_unavailable')
      restored.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send('three') })
      const fresh = restored.read('s')
      restored.act({ type: 'cancel', sessionId: 's', itemId: fresh.isolatedQueue![0].id, expectedRevision: fresh.revision })
      expect(restored.read('s').isolatedQueue).toEqual([])
      expect(f.store.read('s').isolatedQueue?.[0]).toMatchObject({ raw: bad, cancelled: true })
      expect(() => restored.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send('bad') })).toThrow('request_cancelled')
      expect(() => restored.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: { ...f.send('different'), userTurn: f.send('bad').userTurn } })).toThrow('request_cancelled')
      f.state.busy = false
      restored.act({ type: 'resume', sessionId: 's', expectedRevision: restored.read('s').revision })
      for (const expected of [['one'], ['one', 'two'], ['one', 'two', 'three']]) {
        await vi.waitFor(() => expect(f.sent).toEqual(expected))
        f.finishers.shift()!(true)
      }
      await vi.waitFor(() => expect(restored.read('s').queue).toEqual([]))
      expect(new ChatTurnControlStore(() => f.database).read('s').isolatedQueue?.[0]).toMatchObject({ raw: bad, cancelled: true })
    } finally { restored.shutdown() }
  })

  it('keeps healthy steering and new idle sends available beside an isolated record', async () => {
    const f = fixture(), service = new ChatTurnControlService({ ...f.ports, normalizeSend: normalizeQueuedChatSendRequest })
    service.read('s')
    const original = f.store.read('s')
    f.store.write({ ...original, queue: [{ id: 'bad', mode: 'steer', status: 'queued', createdAt: 1,
      send: { ...f.send('bad'), thinkingTier: 'unsupported' as never } }] }, original.revision)
    service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'steer', send: f.send('guide') })
    expect(await service.receiveSteering(f.boundary)).toMatchObject([{ id: 'user-guide' }])
    f.committed.add('user-guide'); service.accepted('s', 'user-guide')
    expect(service.hasPendingUserWork('s')).toBe(false)
    f.state.busy = false
    service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send('new') })
    await vi.waitFor(() => expect(f.sent).toEqual(['new']))
    f.finishers.shift()!(true)
    service.shutdown()
  })
  it('retains long accepted text exactly when the durable queue owner is restored', () => {
    const f = fixture()
    const ports = { ...f.ports, normalizeSend: normalizeQueuedChatSendRequest }
    const service = new ChatTurnControlService(ports)
    const displayContent = '中'.repeat(1_048_577) + '\nLast line 😀'
    const send = f.send('long-content')
    service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: {
      ...send, content: displayContent, userTurn: { ...send.userTurn, displayContent },
    } })
    service.shutdown()
    const restored = new ChatTurnControlService(ports)
    try {
      const item = restored.read('s').queue[0]
      expect(item?.send.content === displayContent).toBe(true)
      expect(item?.send.userTurn.displayContent === displayContent).toBe(true)
    } finally { restored.shutdown() }
  })
  it('retains and releases a queued steering message rejected by a submission hook', async () => {
    const f = fixture()
    const release = installAgentHookRuntime(new AgentHookRuntime({ read: () => [{ id: 'input-gate', name: 'Input gate', event: 'UserPromptSubmit', command: 'gate', enabled: true }],
      execute: vi.fn().mockResolvedValue({ exitCode: 2, stdout: '', stderr: 'Input rejected by the hook' }), completed: vi.fn() }))
    try {
      await runAgentLifecycleHooks({ event: 'SessionStart', sessionId: 's', cwd: 'F:/fixture' })
      f.enqueue('held', 'steer')
      expect(await f.service.receiveSteering(f.boundary)).toEqual([])
      expect(f.service.read('s')).toMatchObject({ pausedReason: 'send_failed', queue: [{ status: 'queued', send: { content: 'held', userTurn: { messageId: 'user-held' } } }] })
      expect(f.errors.map(String).join(' ')).toContain('Input rejected by the hook')
      expect(f.sent).toEqual([])
    } finally { release() }
  })
  it('keeps a rejected live steer claimed until Core commits it and leaves other queued work runnable', async () => {
    const f = fixture()
    f.enqueue('guide', 'steer')
    f.enqueue('later')
    expect(await f.service.receiveSteering(f.boundary)).toMatchObject([{ id: 'user-guide' }])
    const event = { sessionId: 's', turnId: 'turn', sequence: 1, timestamp: 1, type: 'steering' as const, inputIds: ['user-guide'] }
    f.service.observeSteering({ ...event, status: 'failed' })
    expect(f.service.read('s')).toMatchObject({ pausedReason: null, queue: [{ status: 'receiving' }, { status: 'queued' }] })
    expect(await f.service.receiveSteering(f.boundary)).toEqual([])
    f.committed.add('user-guide')
    f.service.accepted('s', 'user-guide')
    expect(f.service.read('s').steering).toBeUndefined()
    f.service.observeSteering({ ...event, status: 'unknown' })
    expect(f.service.read('s').pausedReason).toBeNull()
    f.state.busy = false
    f.service.settled('s', true)
    await vi.waitFor(() => expect(f.sent).toEqual(['later']))
    f.finishers.shift()!(true)
  })

  it('records voice queue admission, recovery and durable acceptance without recording the message', async () => {
    const f = fixture()
    const log = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    try {
      f.service.enqueue({ type: 'enqueue', mode: 'steer', sessionId: 's', send: f.send('PRIVATE') }, { voiceDelegated: true })
      await f.service.receiveSteering(f.boundary)
      f.service.observeSteering({ sessionId: 's', turnId: 'turn', sequence: 1, timestamp: 1, type: 'steering',
        inputIds: ['user-PRIVATE'], status: 'unknown' })
      expect(f.sent).toEqual([])
      f.act('send_now', 'PRIVATE')
      await f.service.receiveSteering(f.boundary)
      f.committed.add('user-PRIVATE')
      f.service.accepted('s', 'user-PRIVATE', 'turn')
      const rows = log.mock.calls.map(([row]) => row).filter(row => row.kind === 'steering')
      expect(rows.map(row => row.steerState)).toEqual(['queued', 'preparing', 'prepared', 'requeued', 'queued', 'preparing', 'prepared', 'retained'])
      expect(rows.every(row => row.steerInput === diagnosticKey('s', 'user-PRIVATE') && row.voiceDelegated)).toBe(true)
      expect(JSON.stringify(rows)).not.toContain('PRIVATE')
    } finally { log.mockRestore() }
  })

  it('wakes native steering during sampling and retains uncertain input without replay', async () => {
    const f = fixture(), notified = vi.fn()
    const unsubscribe = f.service.subscribeSteering('s', notified)
    f.enqueue('native', 'steer')
    f.service.pause('s', 'user_paused')
    notified.mockClear()
    f.act('send_now', 'native')
    expect(notified).toHaveBeenCalled()
    expect(await f.service.receiveSteering(f.boundary)).toMatchObject([{ id: 'user-native' }])
    const base = { sessionId: 's', turnId: 'turn', sequence: 1, timestamp: 1, type: 'steering' as const, inputIds: ['user-native'] }
    f.service.observeSteering({ ...base, status: 'accepted' })
    expect(f.service.read('s').steering?.status).toBe('accepted')
    f.service.observeSteering({ ...base, status: 'unknown', message: 'Connection closed' })
    expect(f.service.read('s')).toMatchObject({ pausedReason: 'send_failed', steering: { status: 'unknown' }, queue: [{ status: 'queued', send: { content: 'native' } }] })
    expect(f.service.read('s').queue[0]).not.toHaveProperty('force')
    expect(await f.service.receiveSteering(f.boundary)).toEqual([])
    expect(f.sent).toEqual([])
    f.state.busy = false
    f.service.settled('s', false)
    expect(f.service.read('s').steering?.status).toBe('unknown')
    f.service.act({ type: 'resume', sessionId: 's', expectedRevision: f.service.read('s').revision })
    expect(f.service.read('s').steering).toBeUndefined()
    await vi.waitFor(() => expect(f.sent).toEqual(['native']))
    f.finishers.shift()!(true)
    unsubscribe()
  })

  it('clears in-turn steering receipts on settle and avoids pausing an already-empty queue on late unknown steering', () => {
    const f = fixture()
    const base = { sessionId: 's', turnId: 'turn', sequence: 1, timestamp: 1, type: 'steering' as const, inputIds: ['user-committed'] }
    f.committed.add('user-committed')
    f.service.observeSteering({ ...base, status: 'applied' })
    expect(f.service.read('s').steering?.status).toBe('applied')
    f.state.busy = false
    f.service.settled('s', true)
    expect(f.service.read('s').steering).toBeUndefined()

    f.state.busy = true
    f.service.observeSteering({ ...base, status: 'unknown', message: 'Socket ended after commit' })
    expect(f.service.read('s')).toMatchObject({ pausedReason: null, steering: { status: 'unknown' }, queue: [] })
    f.state.busy = false
    f.service.settled('s', false)
    expect(f.service.read('s').steering?.status).toBe('unknown')
    f.service.settled('s', true)
    expect(f.service.read('s').steering).toBeUndefined()
  })
  it('broadcasts immediate image contents once while full queue reads and editing retain the attachment', () => {
    const f = fixture()
    f.state.busy = false
    const send = f.send('picture')
    const content = Buffer.alloc(1024 * 1024, 0x44).toString('base64')
    const userTurn = { ...send.userTurn, attachments: [{ type: 'image' as const, name: 'sample.png', mimeType: 'image/png', content }] }
    f.service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: { ...send, userTurn } })
    f.state.busy = true
    expect(f.service.read('s').queue[0]?.send.userTurn.attachments).toEqual(userTurn.attachments)
    const events = vi.mocked(f.ports.changed).mock.calls.map(([change]) => change)
    expect(events[0]?.queue[0]?.send.userTurn.attachments).toEqual(userTurn.attachments)
    expect(events.at(-1)?.reusedImageContents).toEqual(['picture'])
    expect(JSON.stringify(events.at(-1)).length).toBeLessThan(4096)
    expect(f.act('begin_edit', 'picture').queue[0]?.send.userTurn.attachments).toEqual(userTurn.attachments)
  })

  it('starts idle submissions once without presenting a waiting or steering item', async () => {
    const f = fixture(); f.state.busy = false
    const snapshot = f.enqueue('idle', 'steer')
    expect(snapshot.queue[0]).toMatchObject({ delivery: 'immediate', mode: 'queue' })
    expect(await f.service.receiveSteering(f.boundary)).toEqual([])
    await vi.waitFor(() => expect(f.sent).toEqual(['idle']))
    f.enqueue('idle', 'steer')
    expect(f.sent).toEqual(['idle'])
    const snapshots = vi.mocked(f.ports.changed).mock.calls.map(([value]) => value)
    expect(snapshots.flatMap(value => value.queue.filter(item => item.delivery !== 'immediate'))).toEqual([])
    f.finishers.shift()!(true)
  })
  it('reveals an idle submission when another operation takes the session before startup', async () => {
    const f = fixture(); f.state.busy = false
    f.enqueue('contended', 'steer'); f.state.busy = true
    await Promise.resolve()
    expect(f.service.read('s').queue[0]).toMatchObject({ mode: 'queue', status: 'queued' })
    expect(f.service.read('s').queue[0]).not.toHaveProperty('delivery')
    expect(await f.service.receiveSteering(f.boundary)).toEqual([])
    expect(f.sent).toEqual([])
    f.state.busy = false; f.service.wake('s')
    await vi.waitFor(() => expect(f.sent).toEqual(['contended']))
    f.finishers.shift()!(true)
  })
  it('retains a failed startup as a visible paused message and reveals it after restart', async () => {
    const f = fixture(); f.state.busy = false
    const service = new ChatTurnControlService({ ...f.ports,
      dispatch: () => ({ admission: Promise.resolve({ ok: false }), completion: Promise.resolve({ ok: false }) }),
    })
    service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send('failed-start') })
    await vi.waitFor(() => expect(service.read('s').pausedReason).toBe('send_failed'))
    expect(service.read('s').queue[0]).not.toHaveProperty('delivery')
    expect(service.read('s').queue[0]?.send.userTurn.displayContent).toBe('failed-start')
    service.shutdown()
    const document = f.store.read('s')
    f.store.write({ ...document, queue: document.queue.map(item => ({ ...item, delivery: 'immediate' })) }, document.revision)
    const restored = new ChatTurnControlService(f.ports)
    expect(restored.read('s')).toMatchObject({ pausedReason: 'restarted', queue: [{ status: 'queued' }] })
    expect(restored.read('s').queue[0]).not.toHaveProperty('delivery')
    restored.shutdown()
  })
  it.each(['new send', 'send now'] as const)('does not automatically retry a failed %s while the restored queue is paused', async action => {
    const f = fixture()
    f.enqueue('held')
    f.service.shutdown()
    f.state.busy = false
    const attempted = action === 'new send' ? 'new' : 'held'
    const dispatch = vi.fn<ChatTurnControlPorts['dispatch']>().mockImplementationOnce(() => {
      const rejected = { ok: false, errorCode: 'chat_session_core_route_unsupported' }
      // The Host wakes the queue after a dispatch settles even when the user message was never admitted.
      return { admission: Promise.resolve(rejected), completion: Promise.resolve().then(() => {
        restored.settled('s', false)
        return rejected
      }) }
    }).mockImplementation(() => ({ admission: Promise.resolve({ ok: false }), completion: Promise.resolve({ ok: false }) }))
    const restored = new ChatTurnControlService({ ...f.ports, dispatch })
    try {
      const snapshot = restored.read('s')
      expect(snapshot.pausedReason).toBe('restarted')
      if (action === 'new send') restored.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send(attempted) })
      else restored.act({ type: 'send_now', sessionId: 's', itemId: attempted, expectedRevision: snapshot.revision })

      await new Promise<void>(resolve => setImmediate(resolve))
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch.mock.calls[0]?.[0].requestId).toBe(attempted)
      expect(restored.hasPendingUserWork('s')).toBe(false)
      expect(restored.read('s').pausedReason).toBe('restarted')
      const pending = restored.read('s').queue.find(item => item.id === attempted)
      expect(pending).toMatchObject({ status: 'queued', send: { userTurn: { displayContent: attempted } } })
      expect(pending).not.toHaveProperty('force')
      expect(pending).not.toHaveProperty('delivery')

      restored.act({ type: 'send_now', sessionId: 's', itemId: attempted, expectedRevision: restored.read('s').revision })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(dispatch).toHaveBeenCalledTimes(2)
    } finally { restored.shutdown() }
  })
  it('accepts a queue action across Goal usage updates without resuming a paused Goal', () => {
    const f = fixture()
    const queueSnapshot = f.enqueue('pending')
    const goals = new ChatGoalController({ store: f.store, assertSession: () => {}, normalizeSend: f.ports.normalizeSend,
      readUser: () => ({ id: 'source', content: 'Goal objective', timestamp: 1 }), isBusy: () => true, userMessagesPending: () => true,
      dispatch: () => { throw new Error('not used') }, changed: () => {}, onError: error => { throw error } })
    goals.create({ type: 'goal_create', sessionId: 's', goalId: 'g', sourceMessageId: 'source' })
    const work = goals.bindWork('s')!
    goals.observe(work, { requestId: 'sample', kind: 'answer', phase: 'finished', usage: { totalTokens: 30 } })
    goals.act({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'pause' })
    const paused = f.service.act({ type: 'pause', sessionId: 's', expectedRevision: queueSnapshot.revision })
    f.service.act({ type: 'resume', sessionId: 's', expectedRevision: paused.revision })
    expect(goals.readCurrent('s')).toMatchObject({ status: 'paused', knownTokens: 30 })
    expect(() => f.service.act({ type: 'cancel', sessionId: 's', itemId: 'pending', expectedRevision: queueSnapshot.revision })).toThrow('conflict')
    goals.shutdown()
  })
  it('sends FIFO once, preserving an independent side conversation and cancellation', async () => {
    const f = fixture()
    f.enqueue('one'); f.enqueue('two'); f.enqueue('three'); f.enqueue('one')
    f.act('cancel', 'two')
    expect(() => f.enqueue('two')).toThrow('request_cancelled')
    expect(f.service.read('side').queue).toEqual([])
    expect(f.sent).toEqual([])
    f.state.busy = false; f.service.wake('s')
    await vi.waitFor(() => expect(f.sent).toEqual(['one']))
    f.finishers.shift()!(true)
    await vi.waitFor(() => expect(f.sent).toEqual(['one', 'three']))
    f.finishers.shift()!(true)
    await vi.waitFor(() => expect(f.service.read('s').queue).toEqual([]))
    f.enqueue('one')
    expect(f.sent).toEqual(['one', 'three'])
    expect(() => f.service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: { ...f.send('one'), content: 'changed' } })).toThrow('replay_diverged')
    f.committed.delete('user-one')
    expect(() => f.enqueue('one')).toThrow('history_changed')
  })
  it('stops and resumes the queue independently, and send-now selects just one paused item', async () => {
    const f = fixture()
    f.enqueue('one'); f.enqueue('two')
    f.service.pause('s', 'user_stopped')
    f.state.busy = false; f.service.settled('s', false)
    await Promise.resolve()
    expect(f.sent).toEqual([])
    expect(f.service.read('s').pausedReason).toBe('user_stopped')
    f.act('send_now', 'two')
    await vi.waitFor(() => expect(f.sent).toEqual(['two']))
    f.finishers.shift()!(true)
    await Promise.resolve(); await Promise.resolve()
    expect(f.service.read('s').pausedReason).toBe('user_stopped')
    f.service.act({ type: 'resume', sessionId: 's', expectedRevision: f.service.read('s').revision })
    await vi.waitFor(() => expect(f.sent).toEqual(['two', 'one']))
    f.finishers.shift()!(true)
  })
  it('honors a new pause before a forced message is claimed', async () => {
    const f = fixture()
    f.enqueue('pending')
    f.service.pause('s', 'user_paused')
    f.act('send_now', 'pending')
    f.service.act({ type: 'pause', sessionId: 's', expectedRevision: f.service.read('s').revision })

    f.state.busy = false
    f.service.activityChanged('s')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.sent).toEqual([])
    const paused = f.service.read('s')
    expect(paused).toMatchObject({ pausedReason: 'user_paused', queue: [{ id: 'pending', status: 'queued' }] })
    expect(paused.queue[0]).not.toHaveProperty('force')
    f.service.act({ type: 'resume', sessionId: 's', expectedRevision: paused.revision })
    await vi.waitFor(() => expect(f.sent).toEqual(['pending']))
    f.finishers.shift()!(true)
  })
  it('claims steering only at a Core boundary and requires the durable user before its receipt', async () => {
    const f = fixture()
    f.enqueue('later'); f.enqueue('guide', 'steer')
    const inputs = await f.service.receiveSteering(f.boundary)
    expect(inputs.map(input => input.id)).toEqual(['user-guide'])
    expect(f.sent).toEqual([])
    expect(() => f.act('cancel', 'guide')).toThrow('already_receiving')
    expect(() => f.service.accepted('s', 'user-guide')).toThrow('receipt_without_commit')
    f.committed.add('user-guide'); f.service.accepted('s', 'user-guide')
    expect(f.service.read('s').queue.map(item => item.id)).toEqual(['later'])
  })
  it('recovers unaccepted claims paused and reconciles committed inputs without resending', async () => {
    const f = fixture()
    f.enqueue('a', 'steer'); f.enqueue('b', 'steer')
    await f.service.receiveSteering(f.boundary)
    f.committed.add('user-a')
    const restored = new ChatTurnControlService(f.ports)
    const snapshot = restored.read('s')
    expect(snapshot.pausedReason).toBe('restarted')
    expect(snapshot.queue.map(item => [item.id, item.status])).toEqual([['b', 'queued']])
    f.state.busy = false; restored.wake('s'); await Promise.resolve()
    expect(f.sent).toEqual([])
  })
  it('retains both editor drafts and never promotes an item being edited', async () => {
    const f = fixture()
    const snapshot = f.enqueue('a')
    const savedDraft = { version: 1 as const, messageId: 'draft', displayContent: 'unsent idea' }
    f.service.act({ type: 'begin_edit', sessionId: 's', itemId: 'a', expectedRevision: snapshot.revision, savedDraft })
    f.state.busy = false; f.service.wake('s'); await Promise.resolve()
    expect(f.sent).toEqual([])
    expect(new ChatTurnControlService(f.ports).read('s').queue[0]).toMatchObject({ status: 'editing', savedDraft,
      send: { userTurn: { displayContent: 'a' } } })
  })

  it('keeps queue edits exclusive and restores the original item when editing is cancelled', () => {
    const f = fixture()
    f.enqueue('a'); f.enqueue('b')
    f.act('begin_edit', 'a')
    expect(() => f.act('begin_edit', 'b')).toThrow('chat_turn_control_item_editing')
    expect(f.act('queue', 'a').queue).toMatchObject([
      { id: 'a', status: 'queued', send: { userTurn: { displayContent: 'a' } } },
      { id: 'b', status: 'queued', send: { userTurn: { displayContent: 'b' } } },
    ])
    expect(f.act('begin_edit', 'b').queue[1]?.status).toBe('editing')
  })
  it('acknowledges an accepted returned edit on retry after the old queue item is gone, without dispatching twice', async () => {
    const f = fixture()
    f.enqueue('old')
    f.act('begin_edit', 'old')
    f.state.busy = false
    const request = { type: 'enqueue' as const, sessionId: 's', mode: 'queue' as const, send: f.send('corrected'), editId: 'old' }
    f.service.enqueue(request)
    await vi.waitFor(() => expect(f.service.read('s').queue).toEqual([]))
    expect(f.sent).toEqual(['corrected'])
    expect(f.store.read('s').receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'old', status: 'cancelled' }),
      expect.objectContaining({ id: 'corrected', status: 'accepted' }),
    ]))
    f.service.enqueue(request)
    expect(f.sent).toEqual(['corrected'])
    f.finishers.shift()!(true)
  })

  it('archives a replaced turn only when its replacement starts, restores it if never admitted, and never steers it', async () => {
    const f = fixture(); f.state.busy = false
    const order: string[] = []
    let admit = false
    const replaceHistory = vi.fn((_sessionId: string, messageId: string) => { order.push(`replace:${messageId}`) })
    const restoreHistory = vi.fn()
    const service = new ChatTurnControlService({ ...f.ports, replaceHistory, restoreHistory, dispatch: send => {
      order.push(`dispatch:${send.requestId}`)
      if (admit) f.committed.add(send.userTurn.messageId)
      return { admission: Promise.resolve({ ok: admit }), completion: Promise.resolve({ ok: admit }) }
    } })
    f.committed.add('user-old')
    expect(() => service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send('lost'), replaces: 'missing' })).toThrow('replace_missing')
    const snapshot = service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'steer', send: f.send('first'), replaces: 'user-old' })
    expect(snapshot.queue[0]).toMatchObject({ mode: 'queue', replaces: 'user-old' })
    expect(replaceHistory).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(order).toEqual(['replace:user-old', 'dispatch:first']))
    await vi.waitFor(() => expect(restoreHistory).toHaveBeenCalledWith('s', 'user-old'))
    expect(service.read('s')).toMatchObject({ pausedReason: 'send_failed', queue: [{ id: 'first', replaces: 'user-old' }] })
    expect(() => service.act({ type: 'steer', sessionId: 's', itemId: 'first', expectedRevision: service.read('s').revision })).toThrow('not_steerable')
    // 取消没发出去的替换 = 这次编辑没发生
    restoreHistory.mockClear()
    service.act({ type: 'cancel', sessionId: 's', itemId: 'first', expectedRevision: service.read('s').revision })
    expect(restoreHistory).toHaveBeenCalledWith('s', 'user-old')
    admit = true; restoreHistory.mockClear(); order.length = 0
    service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send('second'), replaces: 'user-old' })
    await vi.waitFor(() => expect(order).toEqual(['replace:user-old', 'dispatch:second']))
    await vi.waitFor(() => expect(service.read('s').queue).toEqual([]))
    expect(restoreHistory).not.toHaveBeenCalled()
    service.shutdown()
  })
  it('keeps what a failed replacement replaces when it returns to the editor and is sent again', () => {
    const f = fixture()
    const service = new ChatTurnControlService({ ...f.ports, replaceHistory: vi.fn(), restoreHistory: vi.fn() })
    f.committed.add('user-old')
    const first = service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send('first'), replaces: 'user-old' })
    service.act({ type: 'begin_edit', sessionId: 's', itemId: 'first', expectedRevision: first.revision })
    const next = service.enqueue({ type: 'enqueue', sessionId: 's', mode: 'steer', send: f.send('again'), editId: 'first' })
    expect(next.queue).toEqual([expect.objectContaining({ id: 'again', mode: 'queue', replaces: 'user-old' })])
    expect(() => new ChatTurnControlService(f.ports).enqueue({ type: 'enqueue', sessionId: 's', mode: 'queue', send: f.send('third'), replaces: 'user-old' })).toThrow('replace_unavailable')
    service.shutdown()
  })
  it('pauses later messages after a failed turn and leaves preference changes out of existing items', async () => {
    const f = fixture()
    f.enqueue('one'); f.enqueue('two')
    f.service.preferences('steer')
    expect(f.service.read('s').queue.every(item => item.mode === 'queue')).toBe(true)
    f.state.busy = false; f.service.wake('s')
    await vi.waitFor(() => expect(f.sent).toEqual(['one']))
    f.finishers.shift()!(false)
    await vi.waitFor(() => expect(f.service.read('s').pausedReason).toBe('send_failed'))
    expect(f.service.read('s').queue.map(item => item.id)).toEqual(['two'])
  })
})

describe('explicit conversation goals', () => {
  const fixtures: Array<{ database: Database.Database; controller: ChatGoalController }> = []
  afterEach(() => { for (const f of fixtures.splice(0)) { f.controller.shutdown(); f.database.close() } })

  function goalFixture(hasActiveAgentTasks?: ChatGoalControllerPorts['hasActiveAgentTasks']) {
    const database = new Database(':memory:')
    database.pragma('foreign_keys = ON')
    database.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('s'), ('side')")
    ensureChatTurnControlSchema(database)
    const store = new ChatTurnControlStore(() => database)
    const state = { busy: true, userPending: false, now: 1000 }
    const users = new Map([['s/u', { id: 'u', content: 'Complete the tests.', timestamp: 1 }], ['side/u', { id: 'u', content: 'Side objective.', timestamp: 1 }]])
    const completions: Array<(ok: boolean, achieve?: boolean) => void> = []
    let controller!: ChatGoalController
    const ports: ChatGoalControllerPorts = {
      ...(hasActiveAgentTasks ? { hasActiveAgentTasks } : {}),
      store, now: () => state.now, assertSession: () => {},
      normalizeSend: (value) => structuredClone(value) as ChatQueuedMessage['send'],
      readUser: (sessionId, id) => users.get(`${sessionId}/${id}`) ?? null,
      isBusy: () => state.busy, userMessagesPending: () => state.userPending, changed: vi.fn(), onError: vi.fn(),
      dispatch: vi.fn<ChatGoalControllerPorts['dispatch']>((_goal, work) => {
        state.busy = true
        return {
          admission: Promise.resolve({ ok: true }),
          completion: new Promise<{ ok: boolean; completed: boolean }>((resolve) => {
            completions.push((ok, achieve) => {
              if (achieve) controller.report(work, { status: 'achieved', summary: 'All selected tests passed.' })
              state.busy = false
              resolve({ ok, completed: ok })
            })
          }),
        }
      }),
    }
    controller = new ChatGoalController(ports)
    fixtures.push({ database, controller })
    const create = (goalId = 'g', sessionId = 's') => controller.create({ type: 'goal_create', sessionId, goalId, sourceMessageId: 'u' })
    const action = (action: 'pause' | 'resume' | 'end' | 'achieved' | 'dismiss') => controller.act({ type: 'goal_action', sessionId: 's', goalId: 'g', action })
    return { database, controller, store, ports, state, users, completions, create, action }
  }

  const child = (status: AgentExecutionStatus, tokens = 14): AgentTask => ({
    id: 'task', rootSessionId: 's', parentSessionId: 's', parentTurnId: 'parent-turn', spawnCallId: 'spawn',
    childSessionId: 'child', title: 'Review', prompt: 'Review the files', provider: 'deepseek', createdAt: 1, updatedAt: 3, revision: 1,
    executions: [{ id: 'execution', goalId: 'g', requestId: 'spawn', prompt: 'Review the files', status, createdAt: 1, usage: { totalTokens: tokens }, usageIncomplete: false }],
  })

  it('restores a completed scheduled handoff after restart and settles it only on a successful turn', () => {
    const f = goalFixture()
    f.create()
    const source = f.controller.bindWork('s')!
    f.controller.started(source, 'first')
    f.controller.report(source, { status: 'waiting', summary: 'Pending check' })
    expect(f.controller.bindScheduledWork('s', source)).toBeUndefined()
    f.controller.finish(source, { succeeded: true })
    f.controller.shutdown()
    const restored = new ChatGoalController(f.ports)
    try {
      expect(restored.bindWork('s')).toBeUndefined()
      const work = restored.bindScheduledWork('s', source)!
      expect(restored.readCurrent('s')).toMatchObject({ status: 'running', workCount: 2, intentRevision: 0 })
      expect(work.workId).not.toBe(source.workId)
      expect(restored.approvalSource(work, { id: 'schedule:task:1000:input', timestamp: 2000 })?.id).toBe('u')
      expect(restored.bindScheduledWork('s', source)).toBeUndefined()
      restored.started(work, 'second')
      restored.report(work, { status: 'achieved', summary: 'Checked' })
      expect(restored.readBound(work).status).toBe('running')
      restored.finish(work, { succeeded: false })
      expect(restored.readCurrent('s')).toMatchObject({ status: 'waiting', waitReason: 'turn_failed' })
      expect(restored.bindScheduledWork('s', source)).toBeUndefined()
    } finally { restored.shutdown() }
  })

  it('can correct a self-reported wait before settlement, without reviving stopped or settled work', () => {
    const f = goalFixture()
    f.create()
    const work = f.controller.bindWork('s')!
    f.controller.started(work, 'first')
    f.controller.report(work, { status: 'waiting', summary: 'Pending' })
    expect(f.controller.report(work, { status: 'progress', summary: 'Another way is available' })).toMatchObject({
      status: 'running', intentRevision: 0, workCount: 1,
    })
    expect(f.controller.readCurrent('s')?.waitReason).toBeUndefined()
    f.controller.report(work, { status: 'waiting', summary: 'Waiting on the user' })
    f.controller.finish(work, { succeeded: true })
    expect(() => f.controller.report(work, { status: 'progress', summary: 'Late' })).toThrow('chat_goal_not_running')
    expect(f.controller.bindWork('s')).toBeUndefined()
    f.action('resume')
    const next = f.controller.bindWork('s')!
    f.controller.report(next, { status: 'waiting', summary: 'Pending' })
    f.controller.pause('s', 'user_stopped')
    expect(() => f.controller.report(next, { status: 'progress', summary: 'Late' })).toThrow('chat_goal_not_running')
  })

  it('keeps checkpoint time across later usage, settlement, criteria edits and a fresh reader', () => {
    const f = goalFixture()
    f.create()
    const work = f.controller.bindWork('s')!
    f.controller.started(work, 'first')
    f.state.now = 2000
    f.controller.report(work, { status: 'waiting', summary: 'Two checked.' })
    f.state.now = 3500
    f.controller.observe(work, { kind: 'answer', requestId: 'last', phase: 'finished' })
    f.controller.finish(work, { succeeded: true })
    f.state.now = 5400
    f.controller.edit({ sessionId: 's', goalId: 'g', expectedIntentRevision: 0, completionCriteria: 'Check all.' })
    const restored = new ChatGoalController(f.ports)
    try {
      expect(restored.readCurrent('s')).toMatchObject({
        progress: 'Two checked.', progressAt: 2000, updatedAt: 5400, intentRevision: 1, waitReason: 'model_blocked',
      })
    } finally { restored.shutdown() }
  })

  it('preserves a reminder set up by a successfully achieved goal without attaching it to a newer goal', () => {
    const f = goalFixture()
    f.create()
    const source = f.controller.bindWork('s')!
    f.controller.started(source, 'setup')
    f.controller.report(source, { status: 'achieved', summary: 'Reminder created.' })
    f.controller.finish(source, { succeeded: true })
    f.create('new-goal')
    expect(f.controller.allowsScheduledDelivery('s', source)).toBe(true)
    expect(f.controller.allowsScheduledDelivery('s', { ...source, scope: 'goal_check' })).toBe(false)
    expect(f.controller.allowsScheduledDelivery('s', { ...source, scope: 'goal_check' }, 'dispatch')).toBe(false)
    expect(f.controller.bindScheduledWork('s', source)).toBeUndefined()
    expect(f.controller.readCurrent('s')?.id).toBe('new-goal')
  })

  it('offers only schedule provenance on a settled external wait, never a new work capability', () => {
    const f = goalFixture()
    f.create()
    const work = f.controller.bindWork('s')!
    f.controller.started(work, 'first')
    f.controller.report(work, { status: 'waiting', summary: 'Pending.' })
    expect(f.controller.waitingCheckSource('s')).toBeUndefined()
    f.controller.finish(work, { succeeded: true })
    const source = f.controller.waitingCheckSource('s')!
    expect(source).toEqual(work)
    expect(() => f.controller.readBound(source)).toThrow('chat_goal_work_invalid')
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'waiting', workCount: 1 })
    f.controller.pause('s', 'user_stopped')
    expect(f.controller.waitingCheckSource('s')).toBeUndefined()
  })

  it.each(['foreign', 'edited', 'stopped', 'paused', 'ended', 'resumed', 'rewound', 'missing', 'approval', 'question', 'children', 'failed'])(
    'does not grant stale scheduled work or resume a protected wait (%s)', reason => {
      const f = goalFixture()
      f.create()
      const source = f.controller.bindWork('s')!
      f.controller.started(source, 'first')
      f.controller.report(source, { status: 'waiting', summary: 'Pending' })
      f.controller.finish(source, { succeeded: reason !== 'failed' })
      if (reason === 'edited') f.controller.edit({ sessionId: 's', goalId: 'g', expectedIntentRevision: 0, objective: 'New' })
      if (reason === 'stopped') f.controller.pause('s', 'user_stopped')
      if (reason === 'paused') f.action('pause')
      if (reason === 'ended') { f.action('end'); f.create('replacement') }
      if (reason === 'resumed') f.action('resume')
      if (reason === 'rewound') f.controller.pause('s', 'session_changed')
      if (reason === 'missing') f.users.clear()
      if (reason === 'approval' || reason === 'question' || reason === 'children') f.controller.pause('s', reason)
      const before = f.controller.readCurrent('s')
      if (['edited', 'stopped', 'paused', 'ended', 'resumed', 'rewound', 'missing'].includes(reason)) {
        expect(f.controller.allowsScheduledDelivery('s', source)).toBe(false)
      }
      if (reason !== 'foreign' && reason !== 'edited') expect(f.controller.waitingCheckSource('s')).toBeUndefined()
      expect(f.controller.bindScheduledWork('s', reason === 'foreign' ? { ...source, workId: 'other' } : source)).toBeUndefined()
      expect(f.controller.readCurrent('s')).toEqual(before)
    },
  )

  it('shares resources only across successful automatic work and retires them on pause or failure', async () => {
    const f = goalFixture()
    f.create()
    const first = f.controller.bindWork('s')!
    f.controller.started(first, 'one')
    const life = f.controller.resourceSignal('s', 'one')!
    expect(life.aborted).toBe(false)
    expect(f.controller.resourceSignal('side', 'one')).toBeUndefined()
    f.controller.beginInteraction(first, 'approval')
    f.controller.finishInteraction(first, 'approval', true)
    f.controller.finish(first, { succeeded: true })
    expect(f.controller.resourceSignal('s', 'one')).toBeUndefined()
    f.state.busy = false
    f.controller.wake('s')
    await vi.waitFor(() => expect(f.ports.dispatch).toHaveBeenCalledOnce())
    const second = vi.mocked(f.ports.dispatch).mock.calls[0]![1]
    expect(f.controller.continuationSources(second)).toEqual(new Set(['one']))
    expect(f.controller.continuationSources(first)).toBeUndefined()
    expect(f.controller.continuingWork('s')).toBe(true)
    f.controller.started(second, 'two')
    expect(f.controller.resourceSignal('s', 'two')).toBe(life)
    f.action('pause')
    expect(life.aborted).toBe(true)
    f.action('resume')
    const next = f.controller.bindWork('s')!
    f.controller.started(next, 'three')
    const fresh = f.controller.resourceSignal('s', 'three')!
    expect(fresh).not.toBe(life)
    f.controller.finish(next, { succeeded: false })
    expect(fresh.aborted).toBe(true)
    f.completions[0]!(false)
  })

  it('keeps remaining interactions visible and continues after a denied approval or skipped answer', () => {
    const f = goalFixture(); f.create()
    const work = f.controller.bindWork('s')!
    expect(f.controller.beginInteraction(work, 'approval')).toBe(true)
    expect(f.controller.beginInteraction(work, 'question')).toBe(true)
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'waiting', waitReason: 'approval' })
    f.controller.finishInteraction(work, 'approval', false)
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'waiting', waitReason: 'question' })
    f.controller.finishInteraction(work, 'question', false)
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'running' })
    expect(f.controller.readCurrent('s')?.waitReason).toBeUndefined()
    f.controller.beginInteraction(work, 'approval'); f.action('pause')
    f.controller.finishInteraction(work, 'approval', true)
    expect(f.controller.readCurrent('s')?.status).toBe('paused')
  })

  it('reports unconfirmed execution stops without deleting the ended objective or its history', async () => {
    const f = goalFixture(); f.create()
    const controller = new ChatGoalController({ ...f.ports, interrupt: async () => { throw new Error('command_stop_unknown') } })
    await expect(controller.actAndInterrupt({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'end' })).rejects.toThrow('chat_goal_stop_unconfirmed')
    expect(controller.project(f.store.read('s'))).toMatchObject({ goal: null, goalHistory: [expect.objectContaining({ status: 'ended', text: 'Complete the tests.' })] })
    controller.shutdown()
  })

  it('adopts a model objective without resending its human source and retains that source across edits and restart', () => {
    const f = goalFixture()
    const work = f.controller.createFromModel({ sessionId: 's', goalId: 'model', sourceMessageId: 'u', objective: 'Verify the feature' })
    f.controller.started(work, 'turn')
    expect(f.controller.createFromModel({ sessionId: 's', goalId: 'model', sourceMessageId: 'u', objective: 'Verify the feature' }, work)).toBe(work)
    expect(() => f.controller.createFromModel({ sessionId: 's', goalId: 'model', sourceMessageId: 'u', objective: 'Changed replay' }, work)).toThrow('chat_goal_replay_diverged')
    expect(f.ports.dispatch).not.toHaveBeenCalled()
    expect(f.controller.readBound(work)).toMatchObject({ text: 'Verify the feature', sourceMessageId: 'u', workCount: 1 })
    f.controller.edit({ sessionId: 's', goalId: 'model', expectedIntentRevision: 0, objective: 'Verify the whole feature' })
    expect(() => f.controller.report(work, { status: 'achieved', summary: 'Old objective' })).toThrow('chat_goal_not_running')
    expect(f.store.read('s').goals?.records[0]?.sourceContent).toBe('Complete the tests.')
    const restarted = new ChatGoalController(f.ports)
    expect(restarted.readCurrent('s')).toMatchObject({ text: 'Verify the whole feature', status: 'paused', waitReason: 'restarted' })
    restarted.act({ type: 'goal_action', sessionId: 's', goalId: 'model', action: 'resume', expectedIntentRevision: 1 })
    expect(restarted.readCurrent('s')?.status).toBe('running')
    restarted.shutdown()
  })

  it('checks control revisions and keeps late cancelled work from undoing a fresh resume', () => {
    const f = goalFixture(); f.create()
    const old = f.controller.bindWork('s')!
    f.action('pause'); f.action('resume')
    const current = f.controller.bindWork('s')!
    f.controller.started(current, 'resumed-turn')
    f.controller.finish(old, { succeeded: false, status: 'cancelled' })
    expect(f.controller.readCurrent('s')?.status).toBe('running')
    expect(() => f.controller.act({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'end', expectedIntentRevision: 0 })).toThrow('chat_goal_changed')
    expect(f.controller.readCurrent('s')?.status).toBe('running')
  })

  it('awaits the scoped interrupt owner and never schedules automatic work before it settles', async () => {
    const f = goalFixture(); f.create()
    const work = f.controller.bindWork('s')!
    f.controller.started(work, 'current-turn')
    let release!: () => void
    const stopped = new Promise<void>((resolve) => { release = resolve })
    const interrupt = vi.fn(() => stopped)
    const controller = new ChatGoalController({ ...f.ports, interrupt })
    controller.ensure('s')
    controller.act({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'resume' })
    const pending = controller.actAndInterrupt({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'pause' })
    expect(interrupt).toHaveBeenCalledWith('s', 'g', ['current-turn'])
    controller.act({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'resume' })
    expect(controller.bindWork('s')).toBeUndefined()
    release(); await pending
    expect(controller.bindWork('s')).toBeDefined()
    controller.act({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'end' })
    expect(controller.project(f.store.read('s'))).toMatchObject({ goal: null, goalHistory: [expect.objectContaining({ status: 'ended' })] })
    controller.shutdown()
  })

  it('projects declarations after restart without pausing or recovering the goal', () => {
    const f = goalFixture(); f.create()
    const before = f.store.read('s')
    const restarted = new ChatGoalController(f.ports)
    expect(restarted.peekCurrent('s')).toMatchObject({ status: 'running' })
    expect(f.store.read('s')).toEqual(before)
    expect(f.ports.dispatch).not.toHaveBeenCalled()
    restarted.shutdown()
  })

  it('waits for live child work, deduplicates its usage, and resumes only the still-waiting goal', () => {
    let active = true
    const f = goalFixture(() => active); f.create()
    const work = f.controller.bindWork('s')!
    f.controller.observeAgentTask(child('running'))
    f.controller.report(work, { status: 'achieved', summary: 'Reported before child completion' })
    f.controller.finish(work, { succeeded: true })
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'waiting', waitReason: 'children', knownTokens: 14 })
    active = false
    f.controller.observeAgentTask(child('completed', 19))
    f.controller.observeAgentTask(child('completed', 19))
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'running', knownTokens: 19 })
    expect(f.ports.dispatch).not.toHaveBeenCalled()
  })

  it('does not let child completion undo a user pause or a restart pause', () => {
    let active = true
    const f = goalFixture(() => active); f.create()
    const work = f.controller.bindWork('s')!; f.controller.finish(work, { succeeded: true })
    f.action('pause'); active = false; f.controller.observeAgentTask(child('completed'))
    expect(f.controller.readCurrent('s')?.status).toBe('paused')
    expect(f.ports.dispatch).not.toHaveBeenCalled()
    const restarted = new ChatGoalController(f.ports)
    expect(restarted.readCurrent('s')?.status).toBe('paused')
    restarted.shutdown()
  })

  it('stays waiting between workflow stages until the graph owner reports no remaining work', () => {
    let graphPending = true
    const f = goalFixture(() => graphPending); f.create()
    const work = f.controller.bindWork('s')!; f.controller.finish(work, { succeeded: true })
    f.controller.delegatedWorkChanged('s', 'g')
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'waiting', waitReason: 'children' })
    expect(f.ports.dispatch).not.toHaveBeenCalled()
    graphPending = false; f.controller.delegatedWorkChanged('s', 'g')
    expect(f.controller.readCurrent('s')?.status).toBe('running')
    f.action('pause'); f.controller.delegatedWorkChanged('s', 'g')
    expect(f.controller.readCurrent('s')?.status).toBe('paused')
  })

  it('waits after three empty automatic continuations and starts a fresh count on explicit resume', async () => {
    const f = goalFixture(); f.create()
    let calls = 0
    vi.mocked(f.ports.dispatch).mockImplementation((_goal, work) => {
      if (++calls > 8) throw new Error('unexpected continuation')
      f.controller.started(work, `turn-${calls}`)
      f.controller.observe(work, { requestId: `answer-${calls}`, kind: 'answer', phase: 'finished', hasActivity: false })
      return { admission: Promise.resolve({ ok: true }), completion: Promise.resolve({ ok: true }) }
    })
    f.state.busy = false; f.controller.wake('s')
    await vi.waitFor(() => expect(f.controller.readCurrent('s')).toMatchObject({ status: 'waiting', waitReason: 'empty_response', workCount: 4 }))
    expect(calls).toBe(4)
    expect(new ChatTurnControlStore(() => f.database).read('s').goals?.records[0]?.works.at(-1)?.requests[0]).toMatchObject({ hasActivity: false })
    f.action('resume')
    await vi.waitFor(() => expect(f.controller.readCurrent('s')).toMatchObject({ status: 'waiting', waitReason: 'empty_response', workCount: 8 }))
    expect(calls).toBe(8)
    expect(f.ports.onError).not.toHaveBeenCalled()
  })

  it.each(['activity', 'steering', 'unknown'] as const)('resets the empty continuation count for %s', async (reset) => {
    const f = goalFixture(); f.create()
    let calls = 0
    vi.mocked(f.ports.dispatch).mockImplementation((_goal, work) => {
      if (++calls > 7) throw new Error('unexpected continuation')
      f.controller.started(work, `turn-${calls}`)
      if (calls === 4 && reset === 'steering') f.controller.acceptSteering(work)
      f.controller.observe(work, {
        requestId: `answer-${calls}`, kind: 'answer', phase: 'finished',
        ...(calls === 4 && reset === 'unknown' ? {} : { hasActivity: calls === 4 && reset === 'activity' }),
      })
      return { admission: Promise.resolve({ ok: true }), completion: Promise.resolve({ ok: true }) }
    })
    f.state.busy = false; f.controller.wake('s')
    await vi.waitFor(() => expect(f.controller.readCurrent('s')).toMatchObject({ status: 'waiting', waitReason: 'empty_response', workCount: 7 }))
    expect(calls).toBe(7)
    expect(f.ports.onError).not.toHaveBeenCalled()
  })

  it('atomically converts a returned queue draft to a Goal and retains replay identity', () => {
    const f = goalFixture()
    const send: ChatQueuedMessage['send'] = {
      sessionId: 's', requestId: 'draft-request', content: 'Draft goal', backendType: 'native_agent', thinkingTier: 'off',
      userTurn: { version: 1, messageId: 'draft-user', displayContent: 'Draft goal', attachments: [{ type: 'file', name: 'a.txt', content: 'YWJj' }] },
    }
    f.store.write({ ...f.store.read('s'), pausedReason: 'user_stopped', queue: [{ id: 'editing', mode: 'queue', status: 'editing', createdAt: 1, send: { ...send, requestId: 'editing' } }] }, 0)
    const request = { type: 'goal_create' as const, sessionId: 's', goalId: 'g', send, editId: 'editing' }
    f.controller.create(request); f.controller.create(request)
    expect(f.store.read('s')).toMatchObject({
      queue: [], pausedReason: 'user_stopped', receipts: [{ id: 'editing', status: 'cancelled' }],
      goals: { currentId: 'g', records: [{ initialSend: send }] },
    })
    expect(f.store.read('s').goals?.records).toHaveLength(1)
  })

  it('retains Goal extension fields and isolates a future status without replacing the record', () => {
    const f = goalFixture(); f.create()
    const stored = f.store.read('s')
    const future = { ...stored, goals: { ...stored.goals, records: stored.goals!.records.map((goal) => ({ ...goal, futureBudgetUnit: 'credits' })) } }
    f.database.prepare('UPDATE chat_turn_control SET document_json = ? WHERE session_id = ?').run(JSON.stringify(future), 's')
    expect(f.store.read('s').goals?.records[0]).toMatchObject({ futureBudgetUnit: 'credits' })
    const raw = JSON.stringify({ ...future, goals: { ...future.goals, records: future.goals.records.map((goal) => ({ ...goal, status: 'future_state' })) } })
    f.database.prepare('UPDATE chat_turn_control SET document_json = ? WHERE session_id = ?').run(raw, 's')
    const loaded = new ChatTurnControlStore(() => f.database).read('s')
    expect(loaded.goals).toBeUndefined()
    expect(loaded.goalStorageIssue?.raw).toEqual(JSON.parse(raw).goals)
    expect(f.controller.bindWork('s')).toBeUndefined()
    expect(() => f.create('replacement')).toThrow('chat_goal_storage_unsupported')
    expect(f.database.prepare('SELECT document_json FROM chat_turn_control WHERE session_id = ?').pluck().get('s')).toBe(raw)
    f.database.prepare('UPDATE chat_turn_control SET document_json = ? WHERE session_id = ?').run(JSON.stringify(stored), 's')
  })

  it('does not create goals from ordinary work or replace an unfinished goal, and keeps sessions independent', () => {
    const f = goalFixture()
    expect(f.controller.bindWork('s')).toBeUndefined()
    f.create(); f.create()
    expect(() => f.create('another')).toThrow('already_active')
    f.create('side-goal', 'side')
    expect(f.controller.readCurrent('s')).toMatchObject({ id: 'g', knownTokens: null, workCount: 0 })
    expect(f.controller.readCurrent('s')).not.toHaveProperty('tokenBudget')
    expect(f.controller.readCurrent('side')?.text).toBe('Side objective.')
  })

  it('commits achievement only after the reporting turn finishes successfully', () => {
    const f = goalFixture(); f.create()
    const first = f.controller.bindWork('s')!
    f.controller.report(first, { status: 'achieved', summary: 'Reported result.' })
    expect(f.controller.readCurrent('s')?.status).toBe('running')
    f.controller.finish(first, { succeeded: false, status: 'failed', assistantMessageId: 'failed-result' })
    expect(f.controller.readCurrent('s')?.status).toBe('waiting')
    expect(f.controller.project(f.store.read('s')).goalHistory).toEqual([])
    f.action('resume')
    const second = f.controller.bindWork('s')!
    f.controller.report(second, { status: 'achieved', summary: 'Verified all results.' })
    f.controller.finish(second, { succeeded: true, assistantMessageId: 'final-result' })
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'achieved', result: 'Verified all results.', anchorMessageId: 'final-result' })
    f.action('dismiss')
    expect(f.controller.project(f.store.read('s'))).toMatchObject({ goal: null, goalHistory: [{ status: 'achieved' }] })
  })

  it('preserves user pause/end decisions against late model updates while retaining in-flight usage', () => {
    const f = goalFixture(); f.create()
    const work = f.controller.bindWork('s')!
    f.action('pause')
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'paused', activeWorkCount: 1 })
    expect(() => f.controller.report(work, { status: 'achieved', summary: 'late success' })).toThrow('not_running')
    f.controller.observe(work, { requestId: 'r', kind: 'answer', phase: 'finished', usage: { totalTokens: 20 } })
    f.action('end'); f.controller.finish(work, { succeeded: true })
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'ended', knownTokens: 20 })
    expect(() => f.controller.report(work, { status: 'progress', summary: 'restart' })).toThrow('not_running')
    f.create('next')
    expect(f.controller.readCurrent('s')?.id).toBe('next')
    expect(f.controller.readBound(work).id).toBe('g')
  })

  it.each(['model', 'child'] as const)('counts %s usage with cache and scope fields without treating cache as extra tokens', (source) => {
    const f = goalFixture(); f.create()
    const work = f.controller.bindWork('s')!
    const usage = { inputTokens: 10, outputTokens: 4, totalTokens: 14, cachedInputTokens: 8, inputTokensScope: 'billing' as const }
    if (source === 'model') f.controller.observe(work, { requestId: 'cached', kind: 'answer', phase: 'finished', usage })
    else { const task = child('completed'); f.controller.observeAgentTask({ ...task, executions: [{ ...task.executions[0], usage }] }) }
    expect(f.controller.readCurrent('s')).toMatchObject({ knownTokens: 14, usageIncomplete: false, status: 'running' })
    expect(f.ports.onError).not.toHaveBeenCalled()
  })

  it('deduplicates usage snapshots, includes summary sampling, and leaves unknown usage unknown', () => {
    const f = goalFixture(); f.create()
    const work = f.controller.bindWork('s')!
    const sample = { requestId: 'r', kind: 'answer' as const, phase: 'usage' as const, usage: { totalTokens: 15 } }
    f.controller.observe(work, sample); f.controller.observe(work, sample)
    f.controller.observe(work, { ...sample, phase: 'finished' })
    expect(f.controller.readCurrent('s')).toMatchObject({ knownTokens: 15, usageIncomplete: false })
    f.controller.observe(work, { requestId: 'summary', kind: 'summary', phase: 'finished', usage: { inputTokens: 4, outputTokens: 2 } })
    expect(f.controller.readCurrent('s')).toMatchObject({ knownTokens: 21, status: 'running' })
    expect(() => f.controller.assertRequest(work)).not.toThrow()
    f.controller.observe(work, { requestId: 'unknown', kind: 'answer', phase: 'finished' })
    expect(f.controller.readCurrent('s')).toMatchObject({ knownTokens: 21, usageIncomplete: true, status: 'running' })
  })

  it('restores interrupted goals paused, retains usage, and excludes time while the app was closed', () => {
    const f = goalFixture(); f.create()
    const work = f.controller.bindWork('s')!
    f.controller.started(work, 'core-turn')
    f.state.now = 1100
    f.controller.observe(work, { requestId: 'r', kind: 'answer', phase: 'finished', usage: { totalTokens: 30 } })
    f.state.now = 9000
    const restarted = new ChatGoalController(f.ports)
    expect(restarted.readCurrent('s')).toMatchObject({ status: 'paused', waitReason: 'restarted', knownTokens: 30, elapsedMs: 100, durationIncomplete: true })
    expect(restarted.readCurrent('s')).not.toHaveProperty('tokenBudget')
    expect(restarted.ownsTurn('s', 'core-turn')).toBe(true)
    expect(restarted.ownsTurn('s', 'core-turn', work.goalId)).toBe(true)
    expect(restarted.ownsTurn('s', 'core-turn', 'another')).toBe(false)
    expect(restarted.ownsTurn('side', 'core-turn')).toBe(false)
  })

  it('preserves creation replay identity and child usage', () => {
    const f = goalFixture(); f.create(); f.create()
    const work = f.controller.bindWork('s')!
    f.controller.observeAgentTask(child('completed', 100_000))
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'running', knownTokens: 100_000 })
    expect(f.controller.readCurrent('s')).not.toHaveProperty('tokenBudget')
    expect(() => f.controller.assertRequest(work)).not.toThrow()
    f.controller.report(work, { status: 'achieved', summary: 'Verified after all work completed.' })
    f.controller.finish(work, { succeeded: true })
    expect(f.controller.readCurrent('s')?.status).toBe('achieved')
  })

  it('recovers a legacy budget stop with its objective and usage, then resumes without changing a budget', () => {
    const f = goalFixture(); f.create()
    const work = f.controller.bindWork('s')!
    f.controller.observe(work, { requestId: 'r', kind: 'answer', phase: 'finished', usage: { totalTokens: 20 } })
    f.controller.finish(work, { succeeded: true })
    const document = f.store.read('s')
    const legacy = { ...document, goals: { ...document.goals, records: document.goals!.records.map((goal) => ({ ...goal, status: 'budget' })) } }
    f.database.prepare('UPDATE chat_turn_control SET document_json = ? WHERE session_id = ?').run(JSON.stringify(legacy), 's')
    const restarted = new ChatGoalController(f.ports)
    expect(restarted.readCurrent('s')).toMatchObject({ text: 'Complete the tests.', status: 'paused', knownTokens: 20, waitReason: 'restarted' })
    restarted.act({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'resume' })
    expect(restarted.readCurrent('s')?.status).toBe('running')
    expect(() => restarted.assertRequest(restarted.bindWork('s')!)).not.toThrow()
    restarted.shutdown()
  })

  it('waits for user messages, continues after an ordinary answer, and stops outer progression when paused', async () => {
    const f = goalFixture(); f.create()
    f.state.busy = false; f.state.userPending = true; f.controller.wake('s')
    await Promise.resolve(); expect(f.ports.dispatch).not.toHaveBeenCalled()
    f.state.userPending = false; f.controller.wake('s')
    await vi.waitFor(() => expect(f.ports.dispatch).toHaveBeenCalledTimes(1))
    f.completions.shift()!(true)
    await vi.waitFor(() => expect(f.ports.dispatch).toHaveBeenCalledTimes(2))
    f.action('pause'); f.completions.shift()!(true)
    await vi.waitFor(() => expect(f.controller.readCurrent('s')?.activeWorkCount).toBe(0))
    expect(f.ports.dispatch).toHaveBeenCalledTimes(2)
    expect(f.controller.readCurrent('s')?.status).toBe('paused')
  })

  it('keeps a user resume requested while a stopped response is still settling', () => {
    const f = goalFixture(); f.create()
    const work = f.controller.bindWork('s')!
    f.controller.started(work, 'stopped-core-turn')
    f.controller.pause('s', 'user_stopped')
    f.action('resume')
    f.controller.finish(work, { succeeded: false, status: 'cancelled' })
    expect(f.controller.readCurrent('s')?.status).toBe('running')
  })

  it('blocks automatic requests after bookkeeping fails and allows an explicit recovery', () => {
    const f = goalFixture(); f.create()
    const work = f.controller.bindWork('s')!
    const write = vi.spyOn(f.store, 'write').mockImplementationOnce(() => { throw new Error('disk failed') })
    f.controller.observe(work, { requestId: 'r', kind: 'answer', phase: 'started' })
    expect(f.controller.readCurrent('s')?.status).toBe('waiting')
    expect(() => f.controller.assertRequest(work)).toThrow(HarnessAbortError)
    expect(f.controller.bindWork('s')).toBeUndefined()
    write.mockRestore(); f.action('resume')
    expect(f.controller.readCurrent('s')?.status).toBe('running')
  })

  it('fences a waiting Goal on history rewind so late child settlement cannot revive it, and marks non-final usage incomplete', () => {
    let active = true
    const f = goalFixture(() => active); f.create()
    const work = f.controller.bindWork('s')!
    f.controller.observeAgentTask(child('running'))
    f.controller.observe(work, {
      requestId: 'stream-partial',
      kind: 'answer',
      phase: 'finished',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      usageFinal: false,
    })
    f.controller.finish(work, { succeeded: true })
    const beforeRewind = f.controller.readCurrent('s')!
    expect(beforeRewind).toMatchObject({ status: 'waiting', waitReason: 'children', usageIncomplete: true })

    f.controller.handleHistoryRewound('s')
    const fenced = f.controller.readCurrent('s')!
    expect(fenced).toMatchObject({ status: 'waiting', waitReason: 'session_changed' })
    expect(fenced.intentRevision).toBeGreaterThan(beforeRewind.intentRevision)

    active = false
    f.controller.observeAgentTask(child('completed', 20))
    f.controller.delegatedWorkChanged('s', 'g')
    expect(f.controller.readCurrent('s')).toMatchObject({ status: 'waiting', waitReason: 'session_changed' })
    expect(f.ports.dispatch).not.toHaveBeenCalled()
  })
})

describe('turn-bound Goal tools', () => {
  const cleanup: Array<() => void> = []
  afterEach(() => { cleanup.splice(0).forEach((close) => close()) })

  async function toolFixture(options: { goal?: boolean; directHuman?: boolean } = {}) {
    authority.generation = 0
    const database = new Database(':memory:')
    database.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('s')")
    ensureChatTurnControlSchema(database)
    const controller = new ChatGoalController({
      store: new ChatTurnControlStore(() => database), assertSession: () => {},
      normalizeSend: () => { throw new Error('not used') }, readUser: () => ({ id: 'u', content: 'Check the result.', timestamp: 1 }),
      isBusy: () => true, userMessagesPending: () => false, dispatch: () => { throw new Error('not used') }, changed: () => {}, onError: (error) => { throw error },
    })
    cleanup.push(() => { controller.shutdown(); database.close() })
    if (options.goal !== false) controller.create({ type: 'goal_create', sessionId: 's', goalId: 'g', sourceMessageId: 'u' })
    let work: ChatGoalWorkRef | undefined = options.goal !== false ? controller.bindWork('s') : undefined
    const human = { accepted: options.directHuman === true }
    const signal = new AbortController().signal
    const create = vi.fn((request: ChatGoalModelCreate, invocationId: string) => {
      work = controller.createFromModel({ sessionId: 's', goalId: `created-${invocationId}`, sourceMessageId: 'u', ...request })
      controller.started(work, 't')
      return work
    })
    const control = vi.fn((request: ChatGoalModelControl) => {
      if (request.status === 'edit') {
        controller.edit({
          sessionId: 's', goalId: request.goalId, expectedIntentRevision: request.intentRevision,
          objective: request.objective, completionCriteria: request.completionCriteria,
        })
      } else {
        controller.act({ type: 'goal_action', sessionId: 's', goalId: request.goalId, action: request.status, expectedIntentRevision: request.intentRevision })
      }
      if (request.status === 'resume' && !work) work = controller.bindWork('s')
      return controller.readCurrent('s')!
    })
    const resolver = createHbsHarnessGoalToolResolver({
      controller, sessionId: 's', getWork: () => work,
      hasDirectUserAuthority: () => human.accepted, create, control, turnId: 't', runtimeAuthorityGeneration: 0,
    })
    const session: HarnessSessionSnapshot = {
      schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [],
      turns: [{ id: 't', status: 'running', inputMessageId: 'u', outputMessageIds: [], startedAt: 1 }],
    }
    const tools = await resolver({ sessionId: 's', turnId: 't', session, signal })
    let call = 0
    const run = (name: string, args: JsonObject, sessionId = 's') => tools.find((tool) => tool.name === name)!.execute({ sessionId, turnId: 't', modelTurn: 1, callId: `call-${++call}`, arguments: args, signal })
    return { controller, tools, run, human, create, control }
  }

  it('reports the current wait without binding a follow-up turn or claiming its progress was saved', async () => {
    const f = await toolFixture({ goal: false })
    f.controller.create({ type: 'goal_create', sessionId: 's', goalId: 'g', sourceMessageId: 'u' })
    f.controller.pause('s', 'model_blocked')
    const before = f.controller.readCurrent('s')
    const reply = await f.run('update_goal', { status: 'achieved', summary: 'Not verified' })
    const result = { status: 'failed', code: 'chat_goal_work_missing', reportSaved: false,
      goal: { status: 'waiting', waitReason: 'model_blocked' } }
    expect(reply).toMatchObject({ status: 'failed', retryable: false, metadata: { hbsProgramData: result } })
    expect(reply.content).toContainEqual({ type: 'text', text: JSON.stringify(result) })
    expect(f.controller.readCurrent('s')).toEqual(before)
    expect(f.control).not.toHaveBeenCalled()
    f.human.accepted = true
    const direct = await f.run('update_goal', { status: 'progress', summary: 'Still not authorized' })
    expect(direct).toMatchObject({ status: 'failed', metadata: { hbsProgramData: {
      reportSaved: false, resumeIfUserRequested: { status: 'resume', goalId: 'g', intentRevision: 0 },
    } } })
    expect(f.controller.readCurrent('s')).toEqual(before)
    expect(f.control).not.toHaveBeenCalled()
  })

  it('exposes a manual wait and a same-turn correction without inventing a timer or a permission', async () => {
    const f = await toolFixture()
    const wait = await f.run('update_goal', { status: 'waiting', summary: 'Awaiting input.' })
    expect(wait).toMatchObject({ status: 'completed', metadata: { hbsProgramData: {
      wakeSource: 'manual', automaticContinuation: false, scheduledWakeAt: null,
      instruction: expect.stringContaining('progress'),
    } } })
    expect(JSON.stringify(wait.content)).not.toContain('after_ms')
    expect(await f.run('get_goal', {})).toMatchObject({ metadata: { hbsProgramData: { wakeSource: 'manual' } } })
    expect(f.controller.continues('s')).toBe(false)
    expect(await f.run('update_goal', { status: 'progress', summary: 'Checking another source.' })).toMatchObject({
      status: 'completed', metadata: { hbsProgramData: { goal: { status: 'running' } } },
    })
    expect(f.control).not.toHaveBeenCalled()
  })

  it('reads the full objective and accepts evidence while denying autonomous controls and budgets', async () => {
    const f = await toolFixture()
    expect(f.tools).toHaveLength(3)
    expect(JSON.stringify((await f.run('get_goal', {})).content)).toContain('Check the result.')
    expect(await f.run('update_goal', { status: 'progress', summary: 'Checked the source.' })).toMatchObject({
      status: 'completed', content: [{ text: expect.stringContaining('Continue unfinished work') }],
    })
    const denied: JsonObject[] = [{ status: 'resume', summary: 'resume' }, { status: 'progress', summary: 'progress', tokenBudget: 999 }]
    for (const args of denied) {
      expect(await f.run('update_goal', args)).toMatchObject({ status: 'failed' })
    }
    expect(() => f.run('get_goal', {}, 'other')).toThrow('exact HBS turn')
    f.controller.act({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'pause' })
    expect(await f.run('update_goal', { status: 'achieved', summary: 'late completion' })).toMatchObject({ status: 'failed' })
    expect(f.controller.readCurrent('s')?.status).toBe('paused')
  })

  it('rejects revoked authority and prevents an old binding from affecting a replacement goal', async () => {
    const f = await toolFixture()
    authority.generation += 1
    expect(await f.run('get_goal', {})).toMatchObject({ status: 'failed' })
    authority.generation = 0
    f.controller.act({ type: 'goal_action', sessionId: 's', goalId: 'g', action: 'end' })
    f.controller.create({ type: 'goal_create', sessionId: 's', goalId: 'new', sourceMessageId: 'u' })
    expect(await f.run('update_goal', { status: 'achieved', summary: 'stale work' })).toMatchObject({ status: 'failed' })
    expect(f.controller.readCurrent('s')).toMatchObject({ id: 'new', status: 'running' })
  })

  it('exposes creation before a goal exists and adopts it in the same turn', async () => {
    const f = await toolFixture({ goal: false, directHuman: true })
    expect((await f.run('get_goal', {})).content).toContainEqual({ type: 'text', text: '{"goal":null}' })
    expect(await f.run('create_goal', { objective: '完成这个功能并验证结果' })).toMatchObject({ status: 'completed' })
    expect(f.create).toHaveBeenCalledOnce()
    expect(f.controller.readCurrent('s')).toMatchObject({ text: '完成这个功能并验证结果', status: 'running', workCount: 1 })
    expect(await f.run('update_goal', { status: 'achieved', summary: 'Verified the whole result.' })).toMatchObject({ status: 'completed' })
    expect(f.controller.readCurrent('s')?.status).toBe('running')
  })

  it('denies autonomous creation and requires a fresh human control with the exact intent revision', async () => {
    const f = await toolFixture({ goal: false })
    expect(await f.run('create_goal', { objective: 'Invent a task.' })).toMatchObject({ status: 'failed' })
    expect(f.create).not.toHaveBeenCalled()
    f.human.accepted = true
    await f.run('create_goal', { objective: 'Complete the human task.' })
    const goal = f.controller.readCurrent('s')!
    f.controller.act({ type: 'goal_action', sessionId: 's', goalId: goal.id, action: 'pause' })
    f.human.accepted = false
    expect(await f.run('update_goal', { status: 'resume', goalId: goal.id, intentRevision: goal.intentRevision + 1 })).toMatchObject({ status: 'failed' })
    f.human.accepted = true
    expect(await f.run('update_goal', { status: 'resume', goalId: goal.id, intentRevision: goal.intentRevision })).toMatchObject({ status: 'failed' })
    expect(f.control).not.toHaveBeenCalled()
    expect(await f.run('update_goal', { status: 'resume', goalId: goal.id, intentRevision: goal.intentRevision + 1 })).toMatchObject({ status: 'completed' })
    expect(f.controller.readCurrent('s')?.status).toBe('running')
  })

  it('accepts provider placeholders while applying only the selected action', async () => {
    const f = await toolFixture({ goal: false, directHuman: true })
    expect(await f.run('create_goal', { objective: 'Keep the authorized objective.', completionCriteria: null })).toMatchObject({ status: 'completed' })
    expect(await f.run('update_goal', { status: 'progress', summary: 'Checked the result.', goalId: '', intentRevision: null, objective: null, completionCriteria: '' }))
      .toMatchObject({ status: 'completed' })
    const goal = f.controller.readCurrent('s')!
    expect(await f.run('update_goal', {
      status: 'pause', goalId: goal.id, intentRevision: goal.intentRevision, summary: null,
      objective: 'Unused replacement', completionCriteria: '',
    })).toMatchObject({ status: 'completed' })
    expect(f.controller.readCurrent('s')).toMatchObject({ text: 'Keep the authorized objective.', status: 'paused' })
  })

  it('passes full invocation identity so a provider call id reused in another sample cannot alias a goal', async () => {
    const f = await toolFixture({ goal: false, directHuman: true })
    const tool = f.tools.find((value) => value.name === 'create_goal')!
    const context = { sessionId: 's', turnId: 't', callId: 'reused-call', signal: new AbortController().signal }
    expect(await tool.execute({ ...context, modelTurn: 1, arguments: { objective: 'First task.' } })).toMatchObject({ status: 'completed' })
    const first = f.controller.readCurrent('s')!
    f.controller.act({ type: 'goal_action', sessionId: 's', goalId: first.id, action: 'end' })
    expect(await tool.execute({ ...context, modelTurn: 2, arguments: { objective: 'Second authorized task.' } })).toMatchObject({ status: 'completed' })
    expect(f.create.mock.calls[0]![1]).not.toBe(f.create.mock.calls[1]![1])
    expect(f.controller.readCurrent('s')?.id).not.toBe(first.id)
    expect(f.controller.readCurrent('s')?.text).toBe('Second authorized task.')
  })
})
