// SPDX-License-Identifier: MPL-2.0
import {
  createPcmWavBuffer,
  createSecretaryLoopbackHarness,
  createWebSpecialist,
  installSecretaryIntegrationLifecycle,
} from './test-support/secretary-integration-harness'
import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { dreamDue, dreamPolicy } from '../harness/memory/dream-policy'
import { commitDream } from '../harness/memory/dream-learning'
import path from 'node:path'
import { setImmediate as nextImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import type { HbsAssistantHistory, HbsAssistantThread } from '@hongbaoshu/frontend-api/plugin'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { parseAuxiliarySettings } from '@shared/providers/auxiliaryRouting'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { createSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { ProviderManager } from '../ai/provider-manager'
import { resolveApiProviderConfig } from '../routing/api-provider-config'
import { runAuxiliaryInference } from '../chat/selection-ai/auxiliary-inference'
import { recheckAuxiliaryRuns } from '../config/auxiliary-routing-settings'
import { loadConfig, updateConfig } from '../config/config-store'
import { currentScheduledTaskService, installScheduledTaskService, type ScheduledTask } from '../harness/schedules/scheduled-task-service'
import { manageUsage } from '../persistence/agent-usage-governance'
import { parseCommand } from '../persistence/agent-usage-policy'
import { readAgentUsageInDatabase } from '../persistence/agent-usage-read-model'
import { closeDatabase, getDb, getMessages, getSessionMetadata } from '../persistence/database/app-database'
import { replaceLatestSessionUserTurn } from '../persistence/database/session-history-rewind'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { auxiliaryPlan } from '../providers/auxiliary-models'
import { deleteSessionCompletely } from '../session-operations/session-deletion'
import { resolveSessionPermissionProfileSelection } from '../tools/permissions/session-permission-profile-state'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../tools/permissions/trusted-permission-profile-catalog'
import { discoveryRequest } from './discovery'
import { discoveryWithinWindow, readDiscoverySettings } from './discovery-sources'
import { captureDiscoveryTurn } from './discovery-turn'
import type { sampleIntent } from './intent-sampling'
import { pollResearch } from './proactive-research'
import {
  bindSecretaryCalls,
  bindSecretaryQueue,
  chiefSession,
  deliverSecretaryRoutine,
  finishSecretaryTurn,
  followUp,
  missedSecretaryCall,
  receiveSecretaryVoiceAttention,
  secretaryAdmissionRoute,
  secretaryAssembly,
  secretaryRequest,
  secretaryRoutine,
  secretaryStore,
  secretaryTurnAttention,
  settleSecretaryInvitation,
  stopSecretaryServices,
  updateSecretaryPreferences,
} from './secretary-runtime'
import { createSecretaryTools } from './secretary-tools'

describe('secretary voice calls, invitations, and dream memory', () => {
  installSecretaryIntegrationLifecycle({ prefix: 'secretary-calls-', installScheduler: true })

  it.each(['plugin', 'missing-window', 'quit'] as const)('settles incoming calls during %s without leaving a timer or line', async mode => {
    const { installSecretaryHandler } = await import('../../ipc/extensions/secretary-handler')
    const { SecretaryDesktopCallWindow } = await import('../../main/secretary-desktop-call')
    const { secretaryLineBusy, releaseSecretaryLine } = await import('./secretary-calls')
    const { livePerception } = await import('../voice/live-perception-coordinator')
    const config = await import('../config/config-store')
    const runtime = await import('./secretary-runtime')
    const preferences = await import('../notifications/workbench-notification-service')
    const read = preferences.readWorkbenchNotificationPreferences
    const prefs = vi.spyOn(preferences, 'readWorkbenchNotificationPreferences').mockImplementation(input => ({ ...read(input), system: false }))
    const locale = vi.spyOn(config, 'loadLocalePreference').mockReturnValue('zh-CN')
    const ring = vi.spyOn(SecretaryDesktopCallWindow.prototype, 'ring').mockImplementation(() => {})
    const close = vi.spyOn(SecretaryDesktopCallWindow.prototype, 'close').mockImplementation(() => {})
    const settle = vi.spyOn(runtime, 'settleSecretaryInvitation')
    let finish!: () => void
    const delivery = new Promise<void>(resolve => { finish = resolve })
    const voicemail = vi.spyOn(runtime, 'missedSecretaryCall').mockReturnValue(delivery)
    const session = chiefSession()
    const intent = installSecretaryHandler(() => null)
    const owner = { actorKind: 'plugin' as const, actorLabel: 'plugin', sessionId: 'plugin', rootSessionId: 'plugin' }
    const callId = mode === 'plugin'
      ? (await livePerception.start(owner, true, async id => ({ ok: true, callId: id }), async () => true)).callId
      : undefined
    try {
      const incoming = await secretaryRequest('callUser', { reason: '提醒', openingMessage: '会议。' })
      if (mode === 'plugin') {
        expect(incoming).toMatchObject({ status: 'busy' })
        expect(ring).not.toHaveBeenCalled()
        return
      }
      const [invite, answer] = ring.mock.calls[0]!
      expect(secretaryLineBusy(session)).toBe(true)
      if (mode === 'missing-window') {
        answer(true)
        expect(settle).toHaveBeenCalledExactlyOnceWith(invite.id, 'missed')
      }
      const drained = vi.fn()
      const shutdown = intent.shutdown().then(drained)
      await nextImmediate()
      expect(drained).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledWith(invite.id)
      expect(secretaryLineBusy(session)).toBe(false)
      expect(await intent({ action: 'current-call' })).toBeNull()
      answer(true)
      finish()
      await shutdown
      expect(settle).toHaveBeenCalledExactlyOnceWith(invite.id, 'missed')
      expect(voicemail).toHaveBeenCalledOnce()
      expect(drained).toHaveBeenCalledOnce()
    } finally {
      finish()
      if (callId) livePerception.end(callId)
      for (const [invite, answer] of ring.mock.calls) { answer(false); releaseSecretaryLine(session, invite.id) }
      for (const mock of [locale, ring, close, settle, voicemail, prefs]) mock.mockRestore()
    }
  })

  it('releases accepted calls and desktop mirrors on document replacement without disturbing a later call', async () => {
    const { installSecretaryHandler } = await import('../../ipc/extensions/secretary-handler')
    const { bindLiveMediaWindow } = await import('../../ipc/runtime/live-video-grant')
    const { SecretaryDesktopCallWindow } = await import('../../main/secretary-desktop-call')
    const { secretaryLineBusy, releaseSecretaryLine } = await import('./secretary-calls')
    const config = await import('../config/config-store')
    const host = () => Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), {
        send: vi.fn(), isDestroyed: () => false, getBackgroundThrottling: () => true, setBackgroundThrottling: vi.fn(),
      }),
    })
    let win = host()
    const contents = win.webContents
    bindLiveMediaWindow(contents as unknown as Electron.WebContents, vi.fn())
    const navigate = (isMainFrame: boolean, isSameDocument: boolean) =>
      contents.emit('did-start-navigation', { isMainFrame, isSameDocument })
    const locale = vi.spyOn(config, 'loadLocalePreference').mockReturnValue('zh-CN')
    const ring = vi.spyOn(SecretaryDesktopCallWindow.prototype, 'ring').mockImplementation(() => {})
    const update = vi.spyOn(SecretaryDesktopCallWindow.prototype, 'update').mockImplementation(() => {})
    const close = vi.spyOn(SecretaryDesktopCallWindow.prototype, 'close').mockImplementation(() => {})
    const session = chiefSession()
    const intent = installSecretaryHandler(() => win as unknown as Electron.BrowserWindow)
    const incoming = async () => {
      const result = await secretaryRequest('callUser', { reason: '提醒', openingMessage: '今天有会议。' })
      expect(result).toMatchObject({ status: 'ringing', id: expect.any(String) })
      return ring.mock.calls.at(-1)![0].id
    }
    const mirror = (id: string) => intent({ action: 'desktop-call', id, patch: { name: '秘书' } })
    try {
      const first = await incoming()
      navigate(true, false)
      expect(await intent({ action: 'current-call' })).toMatchObject({ id: first, state: 'ringing' })
      expect(await intent({ action: 'accept', id: first })).toBe(true)
      await mirror(first)
      navigate(false, false)
      navigate(true, true)
      expect(await intent({ action: 'current-call' })).toMatchObject({ id: first, state: 'connected' })
      expect(contents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(false)
      navigate(true, false)
      expect(await intent({ action: 'current-call' })).toBeNull()
      expect(secretaryLineBusy(session)).toBe(false)
      expect(contents.setBackgroundThrottling).toHaveBeenLastCalledWith(true)
      expect(close).toHaveBeenCalledWith(first)

      const second = await incoming()
      ring.mock.calls.at(-1)![1](true)
      await mirror(second)
      await intent({ action: 'release', id: first })
      await intent({ action: 'desktop-call', id: first, patch: null })
      ring.mock.calls[0]![1](false)
      expect(await intent({ action: 'current-call' })).toMatchObject({ id: second, state: 'connected' })
      expect(secretaryLineBusy(session)).toBe(true)
      expect(contents.setBackgroundThrottling).toHaveBeenLastCalledWith(false)
      expect(close).not.toHaveBeenCalledWith(second)
      contents.emit('render-process-gone')
      expect(await intent({ action: 'current-call' })).toBeNull()
      expect(secretaryLineBusy(session)).toBe(false)
      expect(contents.setBackgroundThrottling).toHaveBeenLastCalledWith(true)
      expect(close).toHaveBeenCalledWith(second)

      // Reload between accepting the invitation and mounting the call surface.
      const third = await incoming()
      await intent({ action: 'accept', id: third })
      navigate(true, false)
      expect(secretaryLineBusy(session)).toBe(false)
      expect(await intent({ action: 'current-call' })).toBeNull()
      expect(close).toHaveBeenCalledWith(third)

      await mirror('outgoing')
      win = host()
      bindLiveMediaWindow(win.webContents as unknown as Electron.WebContents, vi.fn())
      await mirror('replacement')
      contents.emit('destroyed')
      expect(contents.setBackgroundThrottling).toHaveBeenLastCalledWith(true)
      expect(win.webContents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(false)
      expect(close).not.toHaveBeenCalledWith('replacement')
      win.webContents.emit('destroyed')
      expect(close).toHaveBeenCalledWith('replacement')
    } finally {
      contents.emit('destroyed')
      win.webContents.emit('destroyed')
      for (const [call] of ring.mock.calls) releaseSecretaryLine(session, call.id)
      close.mockRestore()
      update.mockRestore()
      ring.mockRestore()
      locale.mockRestore()
    }
  })

  it.each(['busy', 'quiet'] as const)('records %s without inventing an invitation or a delivered report', async status => {
    const task = secretaryRoutine({ action: 'create', title: '提醒', prompt: '行程', at: '2099-01-01T00:00:00Z', callOnTrigger: true }, 'alarm') as ScheduledTask
    const ring = vi.fn(() => ({ status }))
    bindSecretaryCalls(ring)
    const runId = 'schedule:' + task.id + ':100'
    expect(deliverSecretaryRoutine(task, runId)).toBe(true)
    expect(deliverSecretaryRoutine(task, runId)).toBe(true)
    expect(ring).toHaveBeenCalledOnce()
    const receipt = { triggerReason: '例程到期', delivery: { runId, call: { state: status, attemptedAt: expect.any(Number) } } }
    const runs = await secretaryRequest('routine', { action: 'runs', id: task.id })
    expect(runs).toMatchObject({ items: [{ id: runId, outcome: 'triggered', verificationStatus: 'triggered', receipt }] })
    expect(runs).not.toHaveProperty('items.0.receipt.delivery.text')
    expect(runs).not.toHaveProperty('items.0.receipt.delivery.call.id')
    expect(await secretaryRequest('listActivities', {})).toMatchObject({ items: [{ id: 'routine:' + runId, receipt }] })
    expect(getMessages(chiefSession())).toHaveLength(0)
  })

  it.each(['busy', 'quiet', 'connected', 'declined', 'missed'] as const)('keeps the monitor report and %s invitation independently idempotent', async state => {
    const enqueue = vi.fn()
    bindSecretaryQueue(enqueue)
    const rings = state !== 'busy' && state !== 'quiet'
    const ring = vi.fn(() => (rings ? { status: 'ringing', id: 'invite' } : { status: state }))
    bindSecretaryCalls(ring)
    const task = secretaryRoutine({ action: 'create', title: '监控', prompt: '核对', at: '2099-01-01T00:00:00Z', watchMode: true, callOnTrigger: true }, 'watch') as ScheduledTask
    await finishSecretaryTurn(task.sessionId, '查', '{"observation":"A","summary":"基线"}', 'first')
    secretaryRoutine({ action: 'run', id: task.id }, 'trial')
    const [sessionId, runId] = enqueue.mock.calls[0]!
    getDb().prepare('INSERT INTO secretary_source_observations VALUES(?,?,?,?,?)').run(sessionId,'read','web_fetch',null,null)
    const complete = () => finishSecretaryTurn(sessionId, '查', '{"observation":"B","summary":"新进展"}', 'assistant-msg', runId)
    await Promise.all([complete(), complete()])
    await complete()
    expect(ring).toHaveBeenCalledExactlyOnceWith('监控', '新进展', false)
    if (rings) {
      expect(await secretaryRequest('routine', { action: 'runs', id: task.id, limit: 1 })).toMatchObject({
        items: [{ receipt: { delivery: { call: { id: 'invite', state: 'ringing' } } } }],
      })
      settleSecretaryInvitation('invite', state)
      settleSecretaryInvitation('invite', state === 'connected' ? 'missed' : 'connected')
    }
    const voicemail = state === 'declined' || state === 'missed'
    if (voicemail) {
      await missedSecretaryCall('监控', '新进展', 'invite')
      await missedSecretaryCall('监控', '新进展', 'invite')
    }
    const receipt = {
      triggerReason: '手动试跑',
      delivery: {
        runId,
        text: { id: 'assistant-msg', state: 'sent' },
        call: {
          state,
          attemptedAt: expect.any(Number),
          ...(rings && { id: 'invite', resolvedAt: expect.any(Number) }),
          ...(voicemail && { voicemail: 'sent' }),
        },
      },
    }
    expect(getMessages(chiefSession())).toHaveLength(voicemail ? 2 : 1)
    expect(await secretaryRequest('routine', { action: 'runs', id: task.id, limit: 1 })).toMatchObject({
      items: [{ id: runId, outcome: 'reported', verificationStatus: 'verified_changed', receipt }],
    })
    expect(await secretaryRequest('listActivities', {})).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id: 'assistant-msg', receipt: expect.objectContaining(receipt) })]),
    })
    expect(secretaryStore().db.prepare('SELECT count(*) FROM secretary_activity WHERE id=?').pluck().get('routine:' + runId)).toBe(0)
  })

  it('persists a ringing attempt across restart without inferring an answer or redialling', async () => {
    const task = secretaryRoutine({ action: 'create', title: '提醒', prompt: '起床', at: '2099-01-01T00:00:00Z', callOnTrigger: true, urgent: true }, 'alarm') as ScheduledTask
    const ring = vi.fn(() => ({ status: 'ringing', id: 'morning' }))
    bindSecretaryCalls(ring)
    deliverSecretaryRoutine(task, 'run')
    currentScheduledTaskService()?.shutdown()
    await closeDatabase()
    installScheduledTaskService({ database: getDb, deliver: vi.fn(), onError: error => { throw error } })
    deliverSecretaryRoutine(task, 'run')
    expect(ring).toHaveBeenCalledExactlyOnceWith('提醒', '起床', true)
    const read = () => secretaryRequest('routine', { action: 'runs', id: task.id })
    expect(await read()).toMatchObject({ items: [{ receipt: { delivery: { call: { state: 'ringing' } } } }] })
    settleSecretaryInvitation('morning', 'connected')
    settleSecretaryInvitation('morning', 'declined')
    expect(await read()).toMatchObject({ items: [{ receipt: { delivery: { call: { state: 'connected', resolvedAt: expect.any(Number) } } } }] })
    await secretaryRequest('clearActivities', { mode: 'all' })
    expect(await read()).toMatchObject({ items: [{ receipt: { delivery: { call: { state: 'connected' } } } }] })
    expect(getMessages(chiefSession())).toHaveLength(0)
  })

  it('keeps failed catch-up delivery distinct from sent and only recovers its original text', async () => {
    const transcript = await import('./secretary-transcript')
    const task = secretaryRoutine({ action: 'create', title: '提醒', prompt: '检查文件', at: '2099-01-01T00:00:00Z', callOnTrigger: true }, 'alarm') as ScheduledTask
    const spy = vi.spyOn(transcript, 'persistSecretaryReport').mockRejectedValueOnce(new Error('mock unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ring = vi.fn()
    bindSecretaryCalls(ring)
    try {
      deliverSecretaryRoutine(task, 'late', { scheduledAt: 1000, deliveredAt: 1_201_001, catchUp: true })
      await nextImmediate()
      const read = () => secretaryRequest('routine', { action: 'runs', id: task.id })
      expect(await read()).toMatchObject({
        items: [{ outcome: 'missed_call_downgraded', receipt: { delivery: { text: { state: 'failed' }, call: { state: 'not_attempted' } } } }],
      })
      expect(getMessages(chiefSession())).toHaveLength(0)
      bindSecretaryQueue(vi.fn())
      await vi.waitFor(async () => expect(await read()).toMatchObject({ items: [{ receipt: { delivery: { text: { state: 'sent' } } } }] }))
      expect(getMessages(chiefSession())).toHaveLength(1)
      expect(ring).not.toHaveBeenCalled()
    } finally { spy.mockRestore(); warn.mockRestore() }
  })

  it('downgrades a missed call to a durable chief report and retains the latest 30 runs', async () => {
    const ring = vi.fn()
    bindSecretaryCalls(ring)
    const task = secretaryRoutine({ action: 'create', title: '提醒', prompt: '检查文件', at: '2099-01-01T00:00:00Z', callOnTrigger: true }, 'alarm') as ScheduledTask
    for (let i = 0; i < 31; i++) deliverSecretaryRoutine(task, 'missed-' + i, { scheduledAt: 1000 + i, deliveredAt: 1_202_000 + i, catchUp: true })
    const runs = await secretaryRequest('routine', { action: 'runs', id: task.id }) as { items: { outcome: string; summary: string }[] }
    expect(runs.items).toHaveLength(30)
    expect(runs.items[0]).toMatchObject({ outcome: 'missed_call_downgraded', summary: expect.stringContaining('[离线错过提醒]') })
    expect(ring).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(secretaryStore().activities()).toHaveLength(31))
    await secretaryRequest('clearActivities', { mode: 'all' })
    expect(secretaryStore().activities()).toHaveLength(0)
    expect(getMessages(chiefSession()).length).toBeGreaterThan(0)
  })

  it('shares the configured Live default with read-aloud and applies only the saved speech override', async () => {
    const session = chiefSession()
    const { resolveCallVoice } = await import('../voice/runtime-voice-service')
    const config = {
      activeMode: 'api' as const,
      providers: {
        google: { apiKey: 'test-google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
        openai: { apiKey: 'test-openai', baseUrl: 'https://api.openai.com/v1' },
      },
      voiceSettings: {
        live: { channelId: 'google', googleVoice: 'Leda' },
        textToSpeech: { channelId: 'openai', googleVoice: 'Kore', openaiVoice: 'ash' },
      },
    }
    const resolve = (mode: 'live' | 'speech') => resolveCallVoice('', config, getSessionMetadata(session), mode)
    expect((await resolve('speech')).forProvider('google')).toBe('Leda')
    expect((await resolve('live')).commonChannel).toBe('google')
    await secretaryRequest('updateProfile', { voice: 'hbs-voice/google/Kore', ttsVoice: 'hbs-voice/openai/ash' })
    expect((await resolve('live')).forProvider('google')).toBe('Kore')
    expect((await resolve('speech')).forProvider('openai')).toBe('ash')
    await secretaryRequest('updateProfile', { ttsVoice: '' })
    expect((await resolve('speech')).forProvider('google')).toBe('Kore')
    await expect(secretaryRequest('updateProfile', { ttsVoice: 3 })).rejects.toThrow()
  })

  it('recalls visible secretary voice notes, call summaries and transcript lines without retrieving hidden messages', async () => {
    const session = chiefSession(), db = getDb()
    const { recallVoiceHistory } = await import('../voice/live-voice-history')
    const put = db.prepare('INSERT INTO secretary_rich VALUES(?,?,?,?,?,?)')
    put.run('note', session, 'assistant', 100, 'voice', JSON.stringify({ transcript: '周五出发' }))
    put.run('call', session, 'user', 200, 'call', JSON.stringify({
      summary: '周五行程',
      transcript: [{ role: 'user', text: '周五几点？' }, { role: 'assistant', text: '周五九点。' }, { role: 'user', text: '（实时语音播报）' }],
    }))
    put.run('hidden', session, 'assistant', 300, 'voice', JSON.stringify({ transcript: '周五隐藏' }))
    db.prepare("INSERT INTO secretary_message_flags(session,id,hidden) VALUES(?,'hidden',1)").run(session)
    const matches = recallVoiceHistory(session, { query: '周五' })
    expect(matches.map(row => row.text)).toEqual(expect.arrayContaining(['周五出发', '周五行程', '周五几点？', '周五九点。']))
    expect(matches).toHaveLength(4)
    expect(recallVoiceHistory(session, { beforeTimestamp: 200 })).toEqual([{ at: 100, role: 'assistant', text: '周五出发' }])
    expect(recallVoiceHistory(session, { query: '语音播报' })).toEqual([])
  })

  it('persists voice and sticker bubbles independently of generated text and reads media on demand', async () => {
    const voice = await import('../voice/runtime-voice-service')
    const { saveVoice } = await import('./secretary-media')
    const sessionId = chiefSession(), store = secretaryStore()
    const buffer = createPcmWavBuffer(16000)
    const synth = vi.spyOn(voice, 'synthesizeSpeech').mockResolvedValue({ ok: true, mimeType: 'audio/wav', audioBase64: buffer.toString('base64') })
    try {
      expect(secretaryAssembly(sessionId, getSessionMetadata(sessionId)!).tools).not.toContain('send_voice_message')
      await secretaryRequest('updateProfile', { replyHabit: 'custom', customReplyHabitPrompt: '用两句短话', voiceReplyMode: 'smart', enabledSkills: ['office'] })
      const current = secretaryAssembly(sessionId, getSessionMetadata(sessionId)!)
      expect(current.persona).toContain('用两句短话')
      expect(current.tools).toEqual(expect.arrayContaining(['skills_read', 'send_sticker', 'send_voice_message']))
      await saveVoice(store, sessionId, 'voice-1', '早安')
      await saveVoice(store, sessionId, 'voice-1', '早安')
      const data = await secretaryRequest('readMessages', { sessionId })
      expect(data).toMatchObject({ messages: [{ voice: { played: false, durationMs: 1000, transcript: '早安' } }] })
      expect(JSON.stringify(data)).not.toContain('base64')
      expect(await secretaryRequest('media', { sessionId, id: 'voice-1' })).toMatch(/^hbs-media:/u)
      await secretaryRequest('played', { sessionId, id: 'voice-1' })
      expect(await secretaryRequest('readMessages', { sessionId })).toMatchObject({ messages: [{ voice: { played: true } }] })
      expect(synth).toHaveBeenCalledTimes(1)
      await secretaryRequest('updateProfile', { voiceReplyMode: 'always' })
      await finishSecretaryTurn(sessionId, '问候', '早安', 'auto-voice')
      expect(await secretaryRequest('readMessages', { sessionId })).toMatchObject({
        messages: expect.arrayContaining([expect.objectContaining({ id: 'auto-voice', voice: expect.objectContaining({ transcript: '早安' }) })]),
      })
      await finishSecretaryTurn(sessionId, '清单', '1. 买菜\\n2. 泡茶', 'list-only')
      expect(synth).toHaveBeenCalledTimes(2)
      await secretaryRequest('updateProfile', { voiceReplyMode: 'smart' })
      await secretaryRequest('sendVoice', { sessionId, text: '测试声音是否清晰。' }, 'hbs-core-turn:voice-turn:call')
      const announcement = '刚给你发了一条语音测试'
      getDb().prepare('INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence) VALUES(?,?,?,?,?,?,?)').run('voice-turn', sessionId, 'assistant', announcement, Date.now(), 1, 1)
      await finishSecretaryTurn(sessionId, '试一下', announcement, 'voice-turn')
      expect(JSON.stringify(await secretaryRequest('readMessages', { sessionId }))).not.toContain(announcement)
      const run = vi.fn()
      bindSecretaryQueue(run)
      await secretaryRequest('sendSticker', { sessionId, id: 'happy', requestId: 'first' })
      await secretaryRequest('sendAssistantSticker', { sessionId, id: 'ok' }, 'second')
      const sticker = await secretaryRequest('importSticker', { name: '收藏', data: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' }) as { id: string }
      expect(await secretaryRequest('media', { sessionId, id: sticker.id, sticker: true })).toMatch(/^hbs-media:/u)
      expect(run).toHaveBeenCalledWith(sessionId, 'first', '[表情：开心]', undefined)
      expect(await secretaryRequest('readMessages', { sessionId })).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'user', sticker: { id: 'happy', name: '开心' } }),
          expect.objectContaining({ role: 'assistant', sticker: { id: 'ok', name: '收到' } }),
        ]),
      })
    } finally { synth.mockRestore() }
  })

  it('stores custom call audio privately and rejects a mismatched file type', async () => {
    const store = secretaryStore(), { importSecretaryTone, secretaryTone } = await import('./secretary-tone-media')
    const bytes = createPcmWavBuffer(320)
    expect(() => importSecretaryTone(store, 'ringtone', bytes, '.ogg')).toThrow('音频')
    importSecretaryTone(store, 'ringtone', bytes, '.wav')
    expect(secretaryTone(store, 'ringtone')).toMatchObject({ preset: 'custom', url: expect.stringMatching(/^hbs-media:/u) })
    await secretaryRequest('updateProfile', { ringtone: 'mute' })
    expect(secretaryTone(store, 'ringtone')).toEqual({ preset: 'mute', hasUpload: true })
  })

  it('groups canonical nested voice rows and hides internal dispatch inputs while preserving requested chat output', async () => {
    const sessionId = chiefSession()
    const { defaultPersistLiveVoiceTurn } = await import('../voice/live-voice-session-service')
    const voice = { schemaVersion: 1 as const, callId: 'actual-call', turnIndex: 0, syntheticUserPlaceholder: true }
    expect(await defaultPersistLiveVoiceTurn({ sessionId, userText: '', assistantText: '提醒已安排。', modelId: 'voice', providerLabel: 'live', liveVoiceCallTurn: voice })).toBe(true)
    const store = secretaryStore()
    const raw = store.db.prepare('SELECT metadata FROM messages WHERE session_id=? LIMIT 1').pluck().get(sessionId)
    expect(String(raw)).toContain('harnessCoreMessageV1')
    const { readStoredLiveVoiceTurnMetadata } = await import('@shared/contracts/voiceRouting')
    for (const metadata of [raw, { hbsHarnessCoreMessageV1: { metadata: { hbsLiveVoiceCallTurnV1: voice } } }, { hbsLiveVoiceCallTurnV1: voice }]) {
      expect(readStoredLiveVoiceTurnMetadata(metadata)?.callId).toBe(voice.callId)
    }
    const historic = await secretaryRequest('readMessages', { sessionId }) as HbsAssistantHistory
    expect(historic.messages).toHaveLength(1)
    expect(historic.messages[0]).toMatchObject({ text: '', call: { id: 'actual-call' } })
    const { putRich } = await import('./secretary-media')
    putRich(store, sessionId, 'record', 'assistant', 'call', { startedAt: 1, endedAt: 2, durationMs: 1, outcome: 'completed', liveId: voice.callId })
    const insert = store.db.prepare('INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence,metadata) VALUES(?,?,?,?,?,1,?,?)')
    for (const [i, role, deliverToChat] of [[3, 'user', false], [4, 'assistant', false], [5, 'assistant', true]] as const) {
      insert.run('delegate-' + i, sessionId, role, '消息' + i, Date.now() + i, i, JSON.stringify({
        harnessCoreMessageV1: { metadata: { hbsVoiceDelegatedTurnV1: { schemaVersion: 1, internal: true, deliverToChat } } },
      }))
    }
    const history = await secretaryRequest('readMessages', { sessionId }) as HbsAssistantHistory
    expect(history.messages.map(m => m.id)).toEqual(['record', 'delegate-5'])
    expect(history.messages[1]?.role).toBe('assistant')
    expect(await secretaryRequest('callDetails', { sessionId, id: 'record' })).toMatchObject({ transcript: [{ role: 'assistant', text: '提醒已安排。' }] })
  })

  it('orders resumed, autonomous and unrecorded lines on one timeline for playback and read-aloud', async () => {
    const sessionId = chiefSession(), liveId = 'resumed-audio'
    const { putRich } = await import('./secretary-media')
    const { secretaryCallDetails } = await import('./secretary-calls')
    const { getDefaultLiveVoiceRecordingStore } = await import('../voice/live-voice-recording-store')
    const transcript = [
      { role: 'assistant', turnIndex: 0, text: '再见' },
      { role: 'assistant', turnIndex: 0, text: '早上好' },
      { role: 'assistant', turnIndex: 2, text: '已办好' },
      { role: 'user', turnIndex: 1, text: '请帮忙' },
    ]
    putRich(secretaryStore(), sessionId, 'timeline', 'user', 'call', { startedAt: 1000, outcome: 'completed', liveId, transcript })
    const insert = getDb().prepare('INSERT INTO messages(id,session_id,role,content,timestamp,is_complete,history_sequence,metadata) VALUES(?,?,?,?,?,1,?,?)')
    for (const [i, line] of transcript.slice(0, 2).entries()) {
      insert.run('transcript-' + i, sessionId, line.role, line.text, 2000 + i, i + 1, JSON.stringify({ hbsLiveVoiceCallTurnV1: { schemaVersion: 1, callId: liveId, turnIndex: 0 } }))
    }
    const spans = [
      { role: 'assistant', turnIndex: 0, text: '早上好', startMs: 100, endMs: 200 },
      { role: 'assistant', turnIndex: 0, text: '再见', startMs: 900, endMs: 950 },
      { role: 'assistant', turnIndex: 2, text: '已办好', startMs: 600, endMs: 700 },
      { role: 'assistant', turnIndex: 3, text: '补充一句', startMs: 800, endMs: 850 },
    ]
    const recordings = getDefaultLiveVoiceRecordingStore()
    expect(await recordings.save({ sessionId, callId: liveId, mode: 'memory', mimeType: 'audio/webm', audioBase64: 'AQI=', durationMs: 1000, recordingScope: 'assistant', spans })).toMatchObject({ ok: true })
    try {
      const recorded = await secretaryCallDetails(sessionId, 'timeline')
      expect(recorded.transcript.filter(line => line.startMs !== undefined).map(line => [line.text, line.startMs, line.endMs]))
        .toEqual([['早上好', 100, 200], ['已办好', 600, 700], ['补充一句', 800, 850], ['再见', 900, 950]])
      expect(recorded.transcript.filter(line => line.startMs === undefined)).toMatchObject([{ text: '请帮忙', role: 'user' }])
      expect(recorded.transcript.map(line => line.text)).toEqual(['早上好', '请帮忙', '已办好', '补充一句', '再见'])
      const speech = await secretaryCallDetails(sessionId, 'timeline', false)
      expect(speech.transcript).toEqual(recorded.transcript)
      expect(speech.audio).toBeNull()
    } finally { await recordings.delete({ sessionId, callId: liveId }) }
    putRich(secretaryStore(), sessionId, 'text-only', 'user', 'call', { liveId: 'old-call', transcript: [{ role: 'user', turnIndex: 1, text: '好' }] })
    insert.run('another-yes', sessionId, 'user', '好', 3000, 3, JSON.stringify({ hbsLiveVoiceCallTurnV1: { schemaVersion: 1, callId: 'old-call', turnIndex: 2 } }))
    expect((await secretaryCallDetails(sessionId, 'text-only')).transcript).toMatchObject([{ turnIndex: 1, text: '好' }, { turnIndex: 2, text: '好' }])
  })

  it('settles secretary calls once including empty calls, presence decisions and cancelled ringing', async () => {
    const { withSecretaryCall } = await import('./secretary-calls')
    const sessionId = chiefSession()
    let observe: ((value: LiveVoiceEventDto) => void) | undefined
    const start = vi.fn(async (onEvent: NonNullable<typeof observe>) => { observe = onEvent; return { ok: true, callId: 'live-test' } })
    const dial = (id: string) => withSecretaryCall({ sessionId, secretaryAttemptId: id }, () => false, start, async () => true)
    await dial('connected')
    observe!({ type: 'turn_sealed', callId: 'live-test', turnIndex: 0, userText: '明天见面吗？', assistantText: '上午九点见。' })
    observe!({ type: 'status', callId: 'live-test', status: 'ended', detail: 'assistant_hangup' })
    observe!({ type: 'status', callId: 'live-test', status: 'ended' })
    observe!({ type: 'status', callId: 'live-test', status: 'ended' })
    const history = await secretaryRequest('readMessages', { sessionId }) as HbsAssistantHistory
    expect(history.messages).toHaveLength(1)
    expect(history.messages[0].call).toMatchObject({ outcome: 'completed', endedBy: 'assistant' })
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('applies the saved voice habit and delivers only action receipts from the completed turn to the call', async () => {
    const sessionId = chiefSession()
    const { createHostLiveVoiceSessionAgentBridge } = await import('../../ipc/runtime/voice-session-agent-bridge')
    const { publishWorkbenchAttention } = await import('../notifications/workbench-notification-events')
    const bridge = createHostLiveVoiceSessionAgentBridge(), received = vi.fn()
    expect(bridge.readVoicePersona!(sessionId)).toContain('继续自然聊天')
    expect(bridge.allowPhaseNarration!(sessionId)).toBe(true)
    await secretaryRequest('updateProfile', { nickname: '青禾', voiceTaskHabit: 'focused' })
    expect(bridge.allowPhaseNarration!(sessionId)).toBe(false)
    expect(bridge.readVoicePersona!(sessionId)).toContain('保持专注')
    expect(bridge.readVoicePersona!(sessionId)).toContain('青禾')
    const turnId = 'hbs-core-turn:answer'
    const tools = createSecretaryTools(sessionId, null, getMainSessionRuntimeAuthorityGeneration(sessionId))
    const invoke = (name: string, callId: string, args: Record<string, string>) => {
      const tool = tools.find(item => item.name === name)!
      return tool.execute({ sessionId, turnId, callId, signal: new AbortController().signal, arguments: args } as Parameters<typeof tool.execute>[0])
    }
    await invoke('secretary_presence', 'status', { statusLabel: '整理中' })
    await invoke('secretary_stickers', 'image', { action: 'send', id: 'happy' })
    const release = bridge.subscribeSessionUpdates!(sessionId, received)
    try {
      publishWorkbenchAttention({ window: {} as import('electron').BrowserWindow, sessionId, id: 'voice-request', assistantMessageId: 'answer', kind: 'completed' })
      expect(received.mock.calls.at(-1)?.[0].summary).toContain('整理中')
      expect(received.mock.calls.at(-1)?.[0].summary).toContain('已发送表情：开心')
      publishWorkbenchAttention({ window: {} as import('electron').BrowserWindow, sessionId, id: 'next-request', assistantMessageId: 'different', kind: 'completed' })
      expect(received.mock.calls.at(-1)?.[0].summary).not.toContain('整理中')
    } finally { release() }
  })

  it('rings once for a phone reminder and keeps manual line occupancy isolated by contact', async () => {
    await createWebSpecialist()
    const { secretaryLineBusy, setSecretaryBusy, releaseSecretaryLine, withSecretaryCall } = await import('./secretary-calls')
    const ring = vi.fn(), enqueue = vi.fn(), sessionId = chiefSession()
    bindSecretaryQueue(enqueue)
    bindSecretaryCalls(ring)
    const task = secretaryRoutine({ action: 'create', title: '行程', prompt: '核对行程', callOnTrigger: true, at: '2099-01-01T08:30:00Z' }, 'alarm') as ScheduledTask
    expect(deliverSecretaryRoutine(task, 'due')).toBe(true)
    expect(ring).toHaveBeenCalledExactlyOnceWith('行程', '核对行程', false)
    expect(enqueue).not.toHaveBeenCalled()
    expect(secretaryStore().db.prepare('SELECT checkedAt FROM secretary_routines WHERE id=?').pluck().get(task.id)).toEqual(expect.any(Number))
    const threads = await secretaryRequest('listThreads', {}) as HbsAssistantThread[]
    const web = threads.find(t => t.id === 'web')!.sessionId
    setSecretaryBusy(web, 60000)
    try {
      expect(secretaryLineBusy(web)).toBe(true)
      expect(secretaryLineBusy(sessionId)).toBe(false)
      const start = vi.fn()
      const result = await withSecretaryCall({ sessionId: web, secretaryAttemptId: 'blocked' }, () => false, start, vi.fn())
      expect(result.reasonCode).toBe('secretary_busy')
      expect(start).not.toHaveBeenCalled()
      expect(secretaryStore().db.prepare('SELECT actor,kind FROM secretary_attention_queue WHERE eventId=?').get('blocked')).toEqual({ actor: 'specialist:web', kind: 'call_while_busy' })
    } finally { releaseSecretaryLine(web, 'manual') }
  })

  it('retains in-call IM and social events until the next speech boundary without scheduling a text turn', async () => {
    const { liveVoiceSessionManager } = await import('../voice/live-voice-session-service')
    const mock = vi.spyOn(liveVoiceSessionManager, 'hasSessionCall').mockReturnValue(true)
    const sessionId = chiefSession(), enqueue = vi.fn(), delivered = vi.fn()
    bindSecretaryQueue(enqueue)
    try {
      await secretaryRequest('sendMessage', { sessionId, requestId: 'during', text: '看这里' })
      await secretaryRequest('sendSticker', { sessionId, requestId: 'pic', id: 'ok' })
      expect(enqueue).not.toHaveBeenCalled()
      expect(await secretaryRequest('readMessages', { sessionId })).toMatchObject({ messages: [{ text: '看这里' }, { sticker: { id: 'ok' } }] })
      expect(secretaryTurnAttention(sessionId, 'working')).toBeUndefined()
      receiveSecretaryVoiceAttention(sessionId, delivered)
      for (const event of ['chat', '看这里', 'sticker']) expect(delivered.mock.calls[0][0]).toContain(event)
      receiveSecretaryVoiceAttention(sessionId, delivered)
      expect(delivered).toHaveBeenCalledTimes(1)
    } finally { mock.mockRestore() }
  })

  it('retains memory recency on a no-op and uses the current dream policy', async () => {
    const store = secretaryStore()
    store.saveMemory({ id: 'old', topic: 'about', text: '旧事实' })
    store.db.prepare("UPDATE memory_entries SET updatedAt=1 WHERE id='old'").run()
    store.saveMemory({ id: 'new', topic: 'routines', text: '新事实' })
    store.saveMemory({ id: 'old', topic: 'about', text: '旧事实' })
    expect(store.index().indexOf('新事实')).toBeLessThan(store.index().indexOf('旧事实'))
    await secretaryRequest('updateProfile', { dreamPrompt: '自定义准则', approvalMode: 'approve_for_me', onboardingDismissed: true })
    expect(await secretaryRequest('settings', {})).toMatchObject({
      dreamPrompt: '自定义准则',
      defaultDreamPrompt: expect.stringContaining('prune'),
      profile: { onboardingDismissed: true },
    })
    await expect(secretaryRequest('updateProfile', { onboardingDismissed: 'yes' })).rejects.toThrow('引导状态无效')
    expect(resolveSessionPermissionProfileSelection(chiefSession(), { catalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT }))
      .toMatchObject({ selection: { approvalReviewer: 'reviewer', approvalPolicy: 'on-request' } })
  })

  it('waits for role idle, honors the schedule and coalesces missed local windows', () => {
    const now = Date.parse('2026-12-17T05:00:00+08:00')
    const timing = { now, lastAt:now - 60000, idleAt:now + 60000, firstAt:now - 1000, count:1 }
    const policy = dreamPolicy(undefined)
    expect(dreamDue(policy,timing)).toBe(timing.lastAt + 86_400_000)
    expect(dreamDue({ ...policy,schedule:'idle' },timing)).toBe(timing.idleAt)
    expect(dreamDue({ ...policy,schedule:'manual' },timing)).toBeUndefined()
    expect(dreamDue({ ...policy,schedule:'threshold' },timing)).toBeUndefined()
    const clock = { ...policy,schedule:'clock' as const,timeZone:'Asia/Shanghai' }
    expect(dreamDue(clock,timing)).toBe(Date.parse('2026-12-18T03:00:00+08:00'))
    expect(dreamDue(clock,{ ...timing,firstAt:now-3*86_400_000,lastAt:0,idleAt:0 })).toBe(now)
    expect(dreamDue(clock,{ ...timing,count:0 })).toBeUndefined()
  })

  it('consolidates only eligible new turns and blocks deleted facts even under a new id', async () => {
    const store = secretaryStore(), enqueue = vi.fn()
    bindSecretaryQueue(enqueue)
    store.saveMemory({ topic: 'about', id: 'city', text: '住在杭州' })
    expect(store.memory('杭州')).toHaveLength(1)
    store.deleteMemory('city')
    expect(store.saveMemory({ topic: 'about', id: 'other', text: '住在杭州' }, true)).toBe(false)
    expect(store.saveMemory({ topic: 'about', id: 'city', text: '新城市' }, true)).toBe(false)
    const chief = chiefSession()
    for (let i = 0; i < 4; i++) await finishSecretaryTurn(chief, 'Hi', 'Hello', String(i))
    expect(enqueue).not.toHaveBeenCalled()
    await finishSecretaryTurn(chief, '记住我喜欢茶', '好', '4')
    expect(enqueue).not.toHaveBeenCalled()
    const pending = store.dreams.pending(store.subject(),false)
    expect(pending.turns.map(row => row.id)).toEqual(['4'])
    const job = store.dreams.freeze(pending,'manual')
    commitDream(store.dreams,job,{ save:[{kind:'fact',topic:'preferences',id:'tea',text:'喜欢茶',refs:[pending.turns[0].seq]}],prune:[] },false)
    store.materialize()
    expect(await secretaryRequest('snapshot', {})).toMatchObject({ dream: { running: false, rounds: 0, history: [{ added: 1, updated: 0, removed: 0 }] } })
    expect(store.memory('茶')).toHaveLength(1)
    expect(store.dreams.pending(store.subject(),false).turns).toEqual([])
    expect(fs.readFileSync(path.join(store.root, 'memory/MEMORY.md'), 'utf8')).toContain('喜欢茶')
  })
})

describe('secretary auxiliary routing and proactive discovery', () => {
  const loopback = createSecretaryLoopbackHarness()
  const { requests, modelId, a, b, c, workspace, discoveryConfig, read, retry, suggest, reply, configure, discoveryHost, seedChat, setResponder } = loopback
  loopback.installLifecycle()

  it('keeps A on the chief, commits exactly one Dream on B, then assesses only new candidates on C', async () => {
    const store = secretaryStore()
    store.saveProfile({
      defaultModel: 'api_primary-a::deepseek-chat',
      autoDreamEnabled: false,
      dreamPrompt: 'fixture-dream',
      proactiveResearch: { enabled: true, pollIntervalSec: 5, sources: { calendar: { enabled: true } } },
    })
    const chief = chiefSession()
    configure([b, c])
    expect(getSessionMetadata(chief)?.preferredApiProvider).toBe(a.provider)
    const { preferredModelId } = secretaryAdmissionRoute(chief)
    const route = resolveExecutionRoute(createSessionExecutionRoute({ model: preferredModelId })!)
    if (route?.kind !== 'direct_model') throw new Error('Expected the original direct channel')
    const manager = new ProviderManager()
    setResponder((res) => reply(res, 'Hello'))
    manager.configureForExecutionRoute(route, {
      sessionId: chief,
      providerConfig: resolveApiProviderConfig(route.providerId, route.modelId, loadConfig(), chief)!,
    })
    const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: chief, executionRoute: route, model: route.modelId })
    try {
      for await (const event of lease.model!.stream({
        sessionId: chief,
        turnId: 'turn1',
        modelId: route.modelId,
        cacheHint: { key: 'synthetic-primary', stablePrefixMessageCount: 0 },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        context: [],
        tools: [],
        signal: new AbortController().signal,
      })) {
        if (event.type === 'error') throw new Error(event.code)
      }
    } finally {
      lease.release()
      manager.destroyAll()
    }
    expect(requests.map((r) => r.path)).toEqual(['/primary-a/v1/chat/completions'])
    store.saveMemory({ id: 'tea', text: 'before', topic: 'preferences' })
    await finishSecretaryTurn(chief, 'fixture-user', 'fixture-assistant', 'turn1')
    setResponder((res) => {
      store.saveMemory({ id: 'tea', text: 'edited', topic: 'preferences' })
      reply(res, JSON.stringify({ save: [{ kind:'fact',id: 'coffee', text: 'added', topic: 'preferences',refs:[1] }], prune: ['tea'] }))
    })
    expect(await secretaryRequest('dream', {})).toEqual({ started: true })
    expect(await secretaryRequest('dream', {})).toEqual({ started: false })
    await vi.waitFor(() => expect(store.dreams.history(store.subject())).toMatchObject([{ added: 1, error: null, skipped:[expect.stringContaining('版本已变化')] }]), { timeout: 5000 })
    expect(store.memory().map((item) => item.text).sort()).toEqual(['added', 'edited'])
    expect(store.dreams.pending(store.subject(),false).turns).toEqual([])
    expect(requests[1]).toMatchObject({ model: modelId, path: '/deepseek/v1/chat/completions', body: expect.stringContaining('fixture-dream') })
    expect(JSON.parse(requests[1].body).tools ?? []).toEqual([])
    expect(getSessionMetadata(chief)?.preferredApiProvider).toBe(a.provider)
    const sample = vi.fn<typeof sampleIntent>().mockResolvedValue({
      preview: { status: 'verified', checkedScope: 'calendar', wouldNotify: [], totalSampled: 1, skipped: { count: 0, categories: [] } },
      candidates: [{ matterKey: 'meeting', revision: '1', title: 'meeting', summary: 'details', why: 'prepare' }],
      cursor: {},
    })
    const deliver = vi.fn(async () => {})
    setResponder((res) => reply(res, '[]'))
    let now = Date.now()
    const poll = () => pollResearch(store, deliver, { now: () => now, sample })
    await poll()
    now += 6000
    await poll()
    expect(sample).toHaveBeenCalledTimes(2)
    expect(requests.map((request) => request.path)).toEqual(['/primary-a/v1/chat/completions', '/deepseek/v1/chat/completions', '/research-c/v1/chat/completions'])
    expect(deliver).not.toHaveBeenCalled()
    expect(readAgentUsageInDatabase(store.db, { executor: 'secretary' })).toMatchObject({ measuredRequests: 2, totalTokens: 20 })
  })

  it('binds the role model, actual evidence and counters independently from plugin defaults and the chief', async () => {
    const store = secretaryStore()
    requests.length = 0
    configure([b])
    const role = 'specialist:writer'
    const call = (action:string,fields={}) => secretaryRequest('learning',{ action,role,...fields })
    await secretaryRequest('saveSpecialist',{ id:'writer',name:'Writer',description:'write',allowedTools:[] })
    const { sessionId } = await secretaryRequest('openSpecialist',{ id:'writer' }) as {sessionId:string}
    await call('defaults',{ model:'api_primary-a::deepseek-chat',localOnly:false,expectedRevision:0 })
    const initial = await call('inspect') as { policy:ReturnType<typeof dreamPolicy> }
    expect(initial).toMatchObject({route:{source:'plugin',localOnly:true}})
    await call('configure',{ policy:{ ...initial.policy,model:'api_research-c::deepseek-chat',mountNew:true,prompt:'writer-only' },expectedRevision:0 })
    const chief = store.dreams.progress(store.subject())
    await finishSecretaryTurn(sessionId,'writer material','assistant sample','writer-turn')
    const subject = store.subject(role)
    const seq = store.dreams.pending(subject,false).turns[0].seq
    setResponder(res => reply(res,JSON.stringify({save:[
      { kind:'module',id:'format',title:'格式',text:'一句话',refs:[seq] },
    ],prune:[]})))
    expect(await call('run')).toEqual({started:true})
    await vi.waitFor(() => expect(store.dreams.history(subject)).toMatchObject([{ added:1,error:null }]),{ timeout:5000 })
    expect(requests).toHaveLength(1)
    expect(requests[0].path).toContain('/research-c/')
    expect(requests[0].body).toContain('writer-only')
    expect(requests[0].body).not.toMatch(/assistant sample|fixture-user|fixture-dream/u)
    expect(store.dreams.progress(store.subject())).toEqual(chief)
    expect(await call('inspect')).toMatchObject({route:{source:'role'},history:[{usage:{totalTokens:10}}],
      entries:[{learning:{enabled:true}}]})
    expect(await call('run')).toEqual({started:false})
    await call('defaults',{ model:'',localOnly:false,expectedRevision:1 })
  })

  it('hands off exhausted routes once, aborts disabled auto-Dream, and handles missing groups and exhausted research groups', async () => {
    requests.length = 0
    configure([b, c])
    setResponder((res, url) => {
      if (url.startsWith('/deepseek/')) {
        res.writeHead(402, { 'Content-Type': 'application/json' })
        res.end('{"error":{"message":"fixture-billing","code":"insufficient_quota"}}')
      } else reply(res, 'result')
    })
    const db = getDb()
    const operation = 'handoff-test'
    const result = await runAuxiliaryInference({
      task: 'dream',
      plan: auxiliaryPlan(loadConfig(), 'dream')!,
      systemPrompt: 'Check',
      userPrompt: 'synthetic',
      usage: { database: db, executor: 'secretary', origin: 'secretary', trigger: 'manual', mode: 'background', operation, rootRunId: 'root', runId: 'run', workspacePath: null },
      consume: (text) => text,
    })
    expect(result).toBe('result')
    expect(requests.map((r) => r.path)).toEqual(['/deepseek/v1/chat/completions', '/research-c/v1/chat/completions'])
    expect(readAgentUsageInDatabase(db, { operation })).toMatchObject({ measuredRequests: 1, unmeasuredRequests: 1, operations: 1, totalTokens: 10 })
    const rootId = db.prepare('SELECT rootRunId FROM agent_usage_facts WHERE operation=?').pluck().get(operation) as string
    const details = readAgentUsageInDatabase(db, { rootRunId: rootId }).details
    expect(details.find((item) => item.provider === b.provider)?.status).toBe('failed')
    expect(details.find((item) => item.kind === 'operation')?.routeTrace).toEqual([
      { provider: b.provider, model: modelId, reason: 'billing', attempts: 1 },
      { provider: c.provider, model: modelId, attempts: 1 },
    ])
    expect(JSON.stringify(details)).not.toMatch(/fixture-billing|synthetic/)

    // Abort late automatic Dream on disable without advancing cursor
    requests.length = 0
    const store = secretaryStore()
    const previous = store.dreams.progress(store.subject()).cursor
    db.prepare('UPDATE dream_progress SET lastAt=0 WHERE subject=?').run(store.subject())
    const session = chiefSession()
    store.dreams.record(store.subject(),session,'turn','extra','以后给我列出差异','好',Date.now() - 86_400_000)
    setResponder((res) => {
      updateSecretaryPreferences({ autoDreamEnabled: false })
      reply(res, '{"save":[],"prune":["tea"]}')
    })
    updateSecretaryPreferences({ autoDreamEnabled: true })
    await vi.waitFor(() => expect(db.prepare('SELECT error FROM dream_runs ORDER BY rowid DESC LIMIT 1').pluck().get()).toContain('取消'), { timeout: 5000 })
    expect(store.dreams.progress(store.subject()).cursor).toBe(previous)
    expect(requests).toHaveLength(1)

    // Missing referenced group fails fast with zero upstream requests
    requests.length = 0
    updateConfig({ auxiliaryRouting: parseAuxiliarySettings({ groups: [], tasks: { dream: { mode: 'group', groupId: 'removed' } } }) })
    await expect(runAuxiliaryInference({
      task: 'dream',
      plan: auxiliaryPlan(loadConfig(), 'dream')!,
      systemPrompt: '',
      userPrompt: 'never send',
      usage: { database: db, executor: 'secretary', origin: 'secretary', trigger: 'manual', mode: 'background', operation: 'missing-group', rootRunId: 'broken', runId: 'broken' },
      consume: vi.fn(),
    })).rejects.toMatchObject({ reason: 'missing_model' })
    expect(requests).toHaveLength(0)
    expect(readAgentUsageInDatabase(db, { operation: 'missing-group' })).toMatchObject({ measuredRequests: 0, unmeasuredRequests: 0, operations: 1 })

    // Exhausted research group, invalid JSON, and revoked source
    store.saveProfile({ proactiveResearch: { enabled: true, pollIntervalSec: 1, sources: { github: { enabled: true } } } })
    updateConfig({
      auxiliaryRouting: parseAuxiliarySettings({
        groups: [{ id: 'research', name: 'Local', targets: [b, c, a] }],
        tasks: { research: { mode: 'group', groupId: 'research', localOnly: true } },
      }),
    })
    requests.length = 0
    let now = Date.now()
    let identity = 'first'
    const deliver = vi.fn(async () => {})
    const sample = vi.fn<typeof sampleIntent>().mockResolvedValue({
      preview: { status: 'verified', checkedScope: 'github', wouldNotify: [], totalSampled: 1, skipped: { count: 0, categories: [] } },
      candidates: [{ matterKey: 'issue', revision: 'v1', title: 'issue', summary: 'one sample', why: 'update' }],
      cursor: { next: 1 },
    })
    const poll = () => pollResearch(store, deliver, { sample, now: () => now, identity: () => identity })
    const state = () => store.db.prepare("SELECT failures, cursor, error FROM secretary_research_state WHERE source='github'").get()
    setResponder((res) => { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"untrusted-upstream-text"}}') })
    await poll()
    expect(sample).toHaveBeenCalledOnce()
    expect(requests.map((r) => r.path)).toEqual(['/deepseek/v1/chat/completions', '/research-c/v1/chat/completions', '/primary-a/v1/chat/completions'])
    expect(new Set(requests.map((r) => JSON.stringify(JSON.parse(r.body).messages))).size).toBe(1)
    expect(state()).toMatchObject({ failures: 1, cursor: '{}', error: expect.stringContaining('认证失败') })
    now += 2000
    setResponder((res) => reply(res, '{bad JSON'))
    await poll()
    expect(state()).toMatchObject({ failures: 2, error: expect.stringContaining('格式无效') })
    now += 2000
    setResponder((res) => { identity = 'revoked'; recheckAuxiliaryRuns(); reply(res, '[]') })
    await poll()
    expect(state()).toMatchObject({ failures: 2, cursor: '{}' })
    expect(requests).toHaveLength(5)
    expect(deliver).not.toHaveBeenCalled()
    expect(store.db.prepare("SELECT count(*) FROM secretary_research_matters WHERE source='github'").pluck().get()).toBe(0)
  })

  it('discovers authorized messages, coalesces inputs, reopens from disk, and accepts exactly once', async () => {
    requests.length = 0
    updateConfig({ workspaces: [{ id: 'workspace', name: 'Test', branch: 'test', path: workspace }] })
    configure([b, c])
    const host = discoveryHost()
    try {
      expect(read().settings.mode).toBe('on_demand')
      expect(captureDiscoveryTurn()).toBeUndefined()
      host.configureDiscovery({ ...discoveryConfig, mode: 'independent' })
      expect(captureDiscoveryTurn()).toBeUndefined()
      await seedChat('pre-grant', ['private old message'], Date.now() - 1000)
      host.configureDiscovery()
      await seedChat('unselected', ['private other workspace'], Date.now(), workspace + '-other')
      await seedChat('travel', ['最近有点想去日本', '也许可以看樱花'])
      const done = captureDiscoveryTurn()!
      done('pre-grant', 'turn-0')
      done('unselected', 'turn-0')
      done('travel', 'turn-0')
      done('travel', 'turn-0')
      done('travel', 'turn-1')
      expect(read().pending).toBe(2)
      expect(requests).toHaveLength(0)
      await host.restart()
      expect(read().pending).toBe(2)
      setResponder((res, url) => {
        if (url.startsWith('/deepseek/')) {
          res.writeHead(402, { 'Content-Type': 'application/json' })
          res.end('{"error":{"code":"insufficient_quota"}}')
        } else reply(res, JSON.stringify([suggest('想去日本'), { ...suggest('樱花'), source: 1 }]))
      })
      retry()
      await vi.waitFor(() => expect(read().lastRun).toMatchObject({ status: 'completed', calls: 2, suggestions: 1 }), { timeout: 5000 })
      expect(requests.map((x) => x.path)).toEqual(['/deepseek/v1/chat/completions', '/research-c/v1/chat/completions'])
      for (const req of requests) {
        expect(req.body).not.toContain('private')
        expect(req.body).toContain('想去日本')
        expect(JSON.parse(req.body).tools ?? []).toEqual([])
      }
      expect(readAgentUsageInDatabase(getDb(), { operation: 'discovery' })).toMatchObject({ measuredRequests: 1, unmeasuredRequests: 1, operations: 1 })
      const item = read().candidates[0]
      expect(item).toMatchObject({ status: 'pending', evidenceCount: 2, sessionId: 'travel' })
      const decision = { id: item.id, revision: item.revision }
      expect(discoveryRequest({ action: 'open', ...decision }).opened).toEqual({ sessionId: 'travel', messageId: 'user-1' })
      expect(() => discoveryRequest({ action: 'accept', ...decision, matterId: 'forged' })).toThrow()
      discoveryRequest({ action: 'accept', ...decision })
      discoveryRequest({ action: 'accept', ...decision })
      expect(host.accept).toHaveBeenCalledOnce()
      await host.restart()
      captureDiscoveryTurn()!('travel', 'turn-0')
      expect(read()).toMatchObject({ pending: 0, candidates: [{ status: 'accepted', matterId: 'travel' }] })
      host.changeOwner('another')
      expect(read()).toMatchObject({ pending: 0, candidates: [], settings: { mode: 'on_demand' } })
    } finally {
      host.stop()
    }
  })

  it('supports cancellable history, rejects fabricated evidence, enforces budgets, and respects local hours and revocations', async () => {
    requests.length = 0
    configure([b])
    const host = discoveryHost()
    try {
      const start = Date.now() - 100_000
      await seedChat('history', ['not selected', '想去日本'], start)
      host.configureDiscovery({ ...discoveryConfig, sessionIds: ['history'], workspacePaths: [] })
      const action = { action: 'history', from: start + 2, until: start + 3 }
      expect(discoveryRequest(action).history?.pending).toBe(1)
      expect(discoveryRequest({ action: 'cancelHistory' }).pending).toBe(0)
      expect(requests).toHaveLength(0)
      setResponder((res) => reply(res, JSON.stringify([{ ...suggest('想去日本'), goal: 812, action: 'execute' }])))
      discoveryRequest(action)
      await vi.waitFor(() => expect(read().reason).toBe('invalid_output'), { timeout: 5000 })
      expect(requests[0].body).not.toContain('not selected')
      expect(read()).toMatchObject({ pending: 1, candidates: [] })
      setResponder((res) => reply(res, JSON.stringify([suggest('想去日本')])))
      retry()
      await vi.waitFor(() => expect(read().pending).toBe(0), { timeout: 5000 })
      const item = read().candidates[0]
      replaceLatestSessionUserTurn({ sessionId: 'history', userMessageId: 'user-1' })
      expect(read().candidates).toEqual([])
      expect(() => discoveryRequest({ action: 'open', id: item.id, revision: item.revision })).toThrow()
      await deleteSessionCompletely('history')
    } finally {
      host.stop()
    }

    // Missing model, duplicate evidence, and late revocation
    requests.length = 0
    updateConfig({ auxiliaryRouting: parseAuxiliarySettings() })
    const host2 = discoveryHost()
    try {
      const ids = ['quiet', 'repeated', 'late', 'empty']
      for (const id of ids) await seedChat(id, ['想去日本'], Date.now() + 1000)
      host2.configureDiscovery({ ...discoveryConfig, sessionIds: ids, workspacePaths: [], userOnly: false })
      const done = captureDiscoveryTurn()!
      done('quiet', 'turn-0')
      expect(retry().reason).toBe('missing_model')
      await vi.waitFor(() => expect(read().lastRun?.status).toBe('missing_model'))
      expect(requests).toHaveLength(0)
      setResponder((res) => reply(res, JSON.stringify([suggest('想去日本')])))
      configure([b])
      recheckAuxiliaryRuns()
      await vi.waitFor(() => expect(read().pending).toBe(0), { timeout: 5000 })
      expect(requests[0].body).toContain('private assistant reply')
      const item = read().candidates.find((x) => x.sessionId === 'quiet')!
      discoveryRequest({ action: 'ignore', id: item.id, revision: item.revision })
      done('repeated', 'turn-0')
      retry()
      await vi.waitFor(() => expect(read().pending).toBe(0), { timeout: 5000 })
      expect(read().candidates).toMatchObject([{ status: 'ignored' }])
      setResponder((res) => reply(res, '[]'))
      done('empty', 'turn-0')
      retry()
      await vi.waitFor(() => expect(read().pending).toBe(0), { timeout: 5000 })
      done('empty', 'turn-0')
      expect(read().pending).toBe(0)
      setResponder((res) => { host2.configureDiscovery({ ...discoveryConfig, mode: 'on_demand' }); reply(res, JSON.stringify([suggest('想去日本')])) })
      done('late', 'turn-0')
      retry()
      await vi.waitFor(() => expect(read()).toMatchObject({ running: false, settings: { mode: 'on_demand' } }), { timeout: 5000 })
      expect(read()).toMatchObject({ pending: 0, candidates: [] })
      expect(host2.accept).not.toHaveBeenCalled()
    } finally {
      host2.stop()
    }

    // Scoped usage budget stops fallback
    configure([b, c])
    requests.length = 0
    const host3 = discoveryHost()
    try {
      const budgetPath = workspace + '-budget'
      await seedChat('limited', ['帮我留意这个项目'], Date.now() + 1000, budgetPath)
      host3.configureDiscovery({ ...discoveryConfig, sessionIds: ['limited'], workspacePaths: [] })
      manageUsage(getDb(), parseCommand({
        action: 'save',
        policy: {
          scope: { executor: 'secretary', mode: 'background', operation: 'discovery', workspacePath: budgetPath },
          indicator: 'requests',
          threshold: 1,
          minutes: 10,
          cooldownMinutes: 0,
          delivery: 'desktop',
          action: 'limit',
          enabled: true,
        },
      }), Date.now())
      setResponder((res) => { res.writeHead(402, { 'Content-Type': 'application/json' }); res.end('{"error":{"code":"insufficient_quota"}}') })
      captureDiscoveryTurn()!('limited', 'turn-0')
      retry()
      await vi.waitFor(() => expect(read().reason).toBe('usage_budget'), { timeout: 5000 })
      expect(requests.map((x) => x.path)).toEqual(['/deepseek/v1/chat/completions'])
      await host3.restart()
      expect(read()).toMatchObject({ pending: 1, reason: 'usage_budget' })
      retry()
      await vi.waitFor(() => expect(read().lastRun).toMatchObject({ status: 'usage_budget', calls: 0 }))
      expect(requests).toHaveLength(1)
    } finally {
      host3.stop()
    }

    // Local analysis hours, scope shrink, cloud-only block, and merged suggestion permission revocation
    requests.length = 0
    const night = readDiscoverySettings({ ...discoveryConfig, start: '22:00', end: '06:30' })
    const time = (hour: number, minute: number) => new Date(2026, 11, 13, hour, minute).getTime()
    expect([time(21, 59), time(22, 0), time(6, 29), time(6, 30)].map((at) => discoveryWithinWindow(night, at))).toEqual([false, true, true, false])
    const remote = { provider: 'remote', modelId }
    updateConfig({ providers: { ...loadConfig().providers, remote: { baseUrl: 'https://unreachable.invalid/v1', apiKey: 'synthetic', modelAllowlist: [modelId], defaultModel: modelId } } })
    configure([remote])
    const host4 = discoveryHost()
    try {
      const ids = ['visible', 'revoked']
      const at = Date.now() + 1000
      for (const id of ids) await seedChat(id, ['想去日本'], at)
      const settings = { ...discoveryConfig, workspacePaths: [], sessionIds: ids }
      host4.configureDiscovery(settings)
      const previous = captureDiscoveryTurn()!
      ids.forEach((id) => previous(id, 'turn-0'))
      expect(read().pending).toBe(2)
      host4.configureDiscovery({ ...settings, sessionIds: ['visible'] })
      previous('revoked', 'turn-0')
      expect(retry()).toMatchObject({ pending: 1, reason: 'local_only' })
      await vi.waitFor(() => expect(read().lastRun?.status).toBe('local_only'))
      host4.configureDiscovery({ ...settings, mode: 'independent' })
      host4.configureDiscovery(settings)
      expect(read().pending).toBe(0)
      expect(requests).toHaveLength(0)

      configure([b])
      const mergeIds = ['before-change', 'after-change']
      for (const [index, id] of mergeIds.entries()) await seedChat(id, ['日本行程' + index], at + index * 10)
      const mergeSettings = { ...discoveryConfig, workspacePaths: [], sessionIds: mergeIds }
      host4.configureDiscovery(mergeSettings)
      setResponder((res) => reply(res, JSON.stringify([suggest('日本行程' + (requests.length - 1))])))
      for (const id of mergeIds) captureDiscoveryTurn()!(id, 'turn-0')
      retry()
      await vi.waitFor(() => expect(read().pending).toBe(0), { timeout: 5000 })
      expect(read().candidates).toMatchObject([{ evidenceCount: 2, sessionId: mergeIds[1] }])
      const mergedItem = read().candidates[0]
      host4.configureDiscovery({ ...mergeSettings, sessionIds: [mergeIds[1]] })
      expect(read().candidates).toHaveLength(0)
      expect(() => discoveryRequest({ action: 'accept', id: mergedItem.id, revision: mergedItem.revision })).toThrow()
      await deleteSessionCompletely(mergeIds[0])
      expect(read()).toMatchObject({ pending: 0, candidates: [] })
    } finally {
      host4.stop()
    }
  })

  it('links a later uncertain change to an accepted matter via live secretary and forgets without replay', async () => {
    requests.length = 0
    configure([b])
    const id = 'accepted-follow-up'
    const start = Date.now() - 1000
    await seedChat(id, ['最近有点想去日本', '可能延期'], start)
    try {
      await secretaryRequest('discovery', { action: 'configure', settings: { ...discoveryConfig, sessionIds: [id], workspacePaths: [] } })
      const hist = (from: number) => secretaryRequest('discovery', { action: 'history', from, until: from + 1 })
      setResponder((res) => reply(res, JSON.stringify([suggest('想去日本')])))
      await hist(start)
      await vi.waitFor(() => expect(read().candidates).toHaveLength(1), { timeout: 5000 })
      const item = read().candidates[0]
      const accept = { action: 'accept', id: item.id, revision: item.revision }
      expect(followUp().rows.all()).toHaveLength(0)
      await secretaryRequest('discovery', accept)
      await secretaryRequest('discovery', accept)
      expect(followUp().rows.all()).toHaveLength(1)
      const matter = followUp().rows.all()[0]
      expect(matter).toMatchObject({ title: '日本出行', status: 'active', sessionIds: [id] })
      setResponder((res) => reply(res, JSON.stringify([{ ...suggest('可能延期'), reason: '出发日期待确认', goal: 0 }])))
      await hist(start + 2)
      await vi.waitFor(() => expect(read().candidates[0]).toMatchObject({ status: 'pending', matterId: matter.id }), { timeout: 5000 })
      expect(requests[1].body).not.toContain('最近有点想去日本')
      expect(followUp().rows.all()[0]).toMatchObject({ status: 'active', version: matter.version })
      await secretaryRequest('discovery', { ...accept, revision: read().candidates[0].revision })
      expect(followUp().rows.all()).toHaveLength(1)
      expect(followUp().rows.events().filter((event) => event.source === 'discovery')).toHaveLength(2)
      await secretaryRequest('followUp', { action: 'forget', id: matter.id, version: matter.version })
      await hist(start)
      expect(read()).toMatchObject({ candidates: [], pending: 0 })
      expect(requests).toHaveLength(2)
    } finally {
      stopSecretaryServices()
    }
  })
})
