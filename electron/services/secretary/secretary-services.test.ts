// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Duplex } from 'node:stream'
import type { HbsAssistantProfile } from '@hongbaoshu/frontend-api/plugin'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({
  fetch: vi.fn(),
  open: vi.fn(),
  cookies: vi.fn(),
  removeCookie: vi.fn(),
  cli: vi.fn(),
  verify: vi.fn(),
  generate: vi.fn(),
  secrets: {} as Record<string, unknown>,
}))

vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  shell: { openExternal: mock.open },
  net: { fetch: mock.fetch },
  session: {
    fromPartition: () => ({
      cookies: { get: mock.cookies, remove: mock.removeCookie },
    }),
  },
}).electronMock)
vi.mock('../browser/browser-workbench-service', () => ({ BROWSER_PARTITION: 'test' }))
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (_file: string, args: string[], _options: unknown, callback: (err: null, output: unknown) => void) => (
    callback(null, { stdout: mock.cli(args) })
  ),
}))
vi.mock('./secretary-github-client', () => ({ verifyGithubAccount: mock.verify }))
vi.mock('../persistence/owner-only-secret-store', async (original) => ({
  ...await original<typeof import('../persistence/owner-only-secret-store')>(),
  assertOwnerSecretStoreEncrypted: vi.fn(),
  readOwnerOnlySecretStoreDocument: () => mock.secrets,
  updateOwnerOnlySecretStoreDocument: (f: (old: unknown) => Record<string, unknown>) => {
    mock.secrets = f(mock.secrets)
  },
}))
vi.mock('../tools/image-generation/runtime-image-generation-service', () => ({
  runRuntimeImageGeneration: mock.generate,
}))
vi.mock('../workspace/files/workspace-filesystem-authority-port', () => ({
  getWorkspaceFilesystemAuthorityPort: () => ({}),
}))

import { net } from 'electron'
import { readCalendar, readCalendarInstance, readDrive } from '../connections/calendar-drive'
import { searchRestMail } from '../connections/rest-mail'
import { sendRestMail } from '../connections/rest-mail-send'
import type { WorkspaceRest } from '../connections/workspace-rest'
import { inQuietHours } from '../notifications/workbench-notification-service'
import { ensureAgentUsageLedger } from '../persistence/agent-usage-ledger'
import { readAgentUsageInDatabase } from '../persistence/agent-usage-read-model'
import { ensureWorkbenchSchema } from '../persistence/database/workbench-schema'
import type { ImageGenerationToolExecutionInput } from '../tools/image-generation/runtime-image-generation-service'
import { FollowUpService } from './follow-up'
import { meetingStart, nextDigest, type Meeting } from './follow-up-records'
import { IncomingCallService } from './incoming-call-service'
import { sampleIntent } from './intent-sampling'
import { pollResearch, researchDecisions, researchFeedback, researchSnapshot } from './proactive-research'
import { researchConfig } from './research-config'
import { accountOAuthRequest, emailOAuthToken, oauthClientStatuses } from './secretary-account-oauth'
import { generateSecretaryAvatar } from './secretary-avatar'
import { extensionProposalRequest, proposeExtensionAction } from './secretary-extension-events'
import { secretaryRoute } from './secretary-routing'
import { browserSites, resolveEmailProvider } from './secretary-sites'
import { roleConfig, SecretaryStore } from './secretary-store'
import { allowedTaskTools, assertTaskRead, taskAuthority } from './task-authority'

describe('secretary conversation evidence', () => {
  it('keeps user images but never exposes tool screenshots or an empty spoken receipt', async () => {
    const { projectSecretaryBody } = await import('./secretary-message-body')
    const attachments = [{ type: 'image' as const, name: 'image-2.webp', mimeType: 'image/webp', content: 'YWJj' }]
    const row = { id: 'msg', timestamp: 1, role: 'assistant' as const, isComplete: true, attachments, content: '已看到' }
    for (const name of ['observe', 'inspect_visual', 'view_image']) {
      const message = { ...row, toolCalls: [{ id: name, arguments: {}, name, status: 'completed' as const }] }
      expect(projectSecretaryBody(message, true, false, false)).toBeNull()
      expect(projectSecretaryBody(message, false, false, false)).toEqual({ text: '已看到', attachments: [] })
      expect(projectSecretaryBody({ ...message, content: '' }, false, false, false)).toBeNull()
    }
    expect(projectSecretaryBody({ ...row, role: 'user' }, false, false, false)?.attachments).toMatchObject([{ name: 'image-2.webp' }])
    expect(projectSecretaryBody(row, true, true, false)).toEqual({ text: '已看到', attachments: [] })
    expect(projectSecretaryBody(row, true, false, true)).not.toBeNull()
  })
})

describe('persistent follow-up service', () => {
  const dbs: Database.Database[] = []
  const start = Date.parse('2030-01-10T06:00:00Z')
  const entry = (n: number, revision = String(n)): Meeting => ({
    state: 'verified',
    title: '例会',
    start: new Date(start + n * 60_000).toISOString(),
    end: new Date(start + (n + 10) * 60_000).toISOString(),
    timeZone: 'Asia/Tokyo',
    location: 'A',
    modified: n,
    revision,
  })

  function fixture() {
    let now = start - 86_400_000
    let owner = 'first'
    let account = 'google-me'
    let sequence = 0
    const db = new Database(':memory:')
    dbs.push(db)
    const instance = vi.fn(async (_id: string) => entry(0))
    const send = vi.fn(async (_id: string, _body: string, guard: () => void) => guard())
    const ringing = vi.fn(() => ({ status: 'busy' }))
    const plans = new Map<string, number>()
    const ports = {
      instance,
      owner: () => owner,
      account: () => account,
      now: () => now,
      send,
      ring: ringing,
      visible: (id: string) => id === 'visible',
      plan: (_key: string, at: number) => {
        const id = 'task-' + ++sequence
        plans.set(id, at)
        return id
      },
      unplan: (id: string) => plans.delete(id),
      quiet: () => ({ enabled: false, start: '22:00', end: '07:00' }),
      routine: (id: string) => id === 'shared',
    }
    const service = new FollowUpService(db, ports)
    const create = async () => (await service.request({
      action: 'create',
      title: '出差',
      calendarId: 'instance-A',
      minutesBefore: 30,
      dueAt: start - 3_600_000,
      next: '准备文稿',
      requestId: 'create',
    })).matters[0]!
    return {
      service,
      create,
      ports,
      send,
      plans,
      instance,
      ringing,
      db,
      time: (n: number) => { now = n },
      owner: (id: string) => { owner = id },
      account: (id: string) => { account = id },
    }
  }

  afterEach(() => {
    vi.restoreAllMocks()
    mock.fetch.mockReset()
    for (const db of dbs.splice(0)) db.close()
  })

  it('resolves system preferences after zone changes, leaving explicit and legacy names fixed', async () => {
    const { service, db, ports } = fixture()
    const actual = Intl.DateTimeFormat.prototype.resolvedOptions
    let local = 'Asia/Shanghai'
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...actual.call(this), timeZone: local }
    })
    expect(service.snapshot().policy).toMatchObject({ timeZoneMode: 'system', timeZone: local })
    await service.request({ action: 'policy', delivery: 'digest', digestTime: '09:30' })
    local = 'Asia/Kathmandu'
    const restored = new FollowUpService(db, ports).snapshot().policy
    expect(restored).toMatchObject({ timeZoneMode: 'system', timeZone: local })
    expect(nextDigest(restored, Date.parse('2026-12-01T00:00Z'))).toBe(Date.parse('2026-12-01T03:45Z'))
    await service.request({ action: 'policy', timeZone: local })
    local = 'UTC'
    expect(service.snapshot().policy).toMatchObject({ timeZoneMode: 'fixed', timeZone: 'Asia/Kathmandu' })
    db.prepare('UPDATE secretary_follow_policy SET data=?').run(JSON.stringify({ timeZone: 'Asia/Tokyo', digestTime: '10:45', delivery: 'digest' }))
    expect(service.snapshot().policy).toMatchObject({ timeZoneMode: 'fixed', timeZone: 'Asia/Tokyo' })
    await expect(service.request({ action: 'policy', timeZone: 'No/SuchZone' })).rejects.toThrow()
    await expect(service.request({ action: 'policy', timeZoneMode: 'typo' })).rejects.toThrow()
    expect(service.snapshot().policy.timeZone).toBe('Asia/Tokyo')
    await service.request({ action: 'policy', timeZoneMode: 'system', timeZone: 'Asia/Tokyo' })
    expect(service.snapshot().policy).toMatchObject({ timeZoneMode: 'system', timeZone: local, digestTime: '10:45' })
    const quiet = { enabled: true, start: '23:00', end: '08:00', timeZone: 'Asia/Tokyo' }
    const base = researchConfig(undefined)
    expect(researchConfig({ ...base, quietHours: quiet }).quietHours?.timeZone).toBe('Asia/Tokyo')
    expect(researchConfig({ ...base, quietHours: { ...quiet, timeZoneMode: 'system' } }).quietHours?.timeZone).toBe('UTC')
  })

  it('M1 M2 isolates deadlines from calendar rescheduling, old revisions, cancellation, and replay', async () => {
    const { service, create, instance, plans, send, db, ports } = fixture()
    const m = await create()
    await create()
    expect(service.rows.all()).toHaveLength(1)
    expect([...plans.values()]).toEqual([start - 3_600_000, start - 1_800_000])
    const stale = [...plans.keys()][1]!
    instance.mockResolvedValue(entry(90))
    await service.tick()
    await service.tick()
    expect(send).toHaveBeenCalledTimes(1)
    expect([...plans.values()]).toEqual([start - 3_600_000, start + 3_600_000])
    instance.mockResolvedValue(entry(5))
    await service.tick()
    await service.deliver(stale, start - 1_800_000)
    expect(send).toHaveBeenCalledTimes(1)
    instance.mockResolvedValue({ state: 'cancelled', revision: 'gone', modified: 120 })
    const restarted = new FollowUpService(db, ports)
    await restarted.tick()
    expect([...plans.values()]).toEqual([start - 3_600_000])
    expect(restarted.rows.find(m.id)).toMatchObject({ status: 'active', calendar: { state: 'cancelled' }, next: '准备文稿' })
    expect(send).toHaveBeenCalledTimes(2)
    await expect(service.request({ action: 'update', id: m.id, version: 1, title: '过期' })).rejects.toThrow('变化')
  })

  it('M3 retains baseline on lost account, offline read, and aborts late stale response', async () => {
    const { create, instance, service, send, account } = fixture()
    const m = await create()
    account('another')
    await service.tick()
    expect(instance).toHaveBeenCalledTimes(1)
    expect(service.rows.find(m.id)?.calendar).toMatchObject({ checkedAt: m.calendar?.checkedAt, state: 'unavailable' })
    account('google-me')
    instance.mockRejectedValueOnce(new Error('offline'))
    await service.tick()
    expect(send).not.toHaveBeenCalled()
    let finish: (m: Meeting) => void
    instance.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const inFlight = service.tick()
    await service.request({ action: 'cancel', id: m.id, version: m.version })
    finish!(entry(40))
    await inFlight
    expect(service.rows.find(m.id)?.status).toBe('cancelled')
    expect(send).not.toHaveBeenCalled()
    expect(meetingStart({ state: 'verified', start: '2026-03-09', end: '2026-03-10', timeZone: 'America/New_York', title: '全天' }))
      .toBe(Date.parse('2026-03-09T04:00Z'))
  })

  it.each(['google', 'microsoft'] as const)('M3 verifies %s by instance including missing start and changed window', async (provider) => {
    const client = {
      provider,
      token: async () => 'fixture',
      grantedScopes: provider === 'google' ? ['https://www.googleapis.com/auth/calendar.readonly'] : ['Calendars.Read'],
    }
    const fetchSpy = vi.spyOn(net, 'fetch')
    const result = (row: unknown) => fetchSpy.mockResolvedValueOnce(Response.json(row))
    result({ id: 'abc', ...(provider === 'google' ? { status: 'cancelled' } : { '@removed': { reason: 'deleted' } }) })
    expect((await readCalendarInstance(client, 'abc')).state).toBe(provider === 'google' ? 'cancelled' : 'removed')
    result({ id: 'abc', subject: '例会', start: { dateTime: '2030-05-05T10:00:00', timeZone: 'UTC' }, end: { dateTime: '2030-05-05T11:00:00', timeZone: 'UTC' } })
    expect(await readCalendarInstance(client, 'abc')).toMatchObject({ state: 'verified', start: '2030-05-05T10:00:00.000Z' })
    result({ id: 'wrong', summary: '例会' })
    await expect(readCalendarInstance(client, 'abc')).rejects.toThrow('身份')
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(readCalendarInstance(client, 'abc')).rejects.toThrow('404')
    await expect(readCalendarInstance({ ...client, grantedScopes: [] }, 'abc')).rejects.toThrow('权限')
    expect(fetchSpy).toHaveBeenCalledTimes(4)
  })

  it('M4 M5 M6 pauses queued delivery, quarantines forgotten work, and isolates installations', async () => {
    const { service, create, send, plans } = fixture()
    const m = await create()
    const linked = (await service.request({ action: 'associate', id: m.id, version: m.version, routineId: 'shared' })).matters[0]!
    service.linkWork(m.id, linked.version, 'run', 'visible', false)
    const [task, at] = [...plans.entries()][0]!
    const flushed = vi.fn()
    let next: () => void
    send.mockImplementationOnce(async (_id, _body, check) => {
      await new Promise<void>((r) => { next = r })
      check()
      flushed()
    })
    const delivering = service.deliver(task, at)
    await service.request({ action: 'pause', id: m.id, version: linked.version })
    next!()
    await delivering
    expect(service.finishWork('run', 'visible', '结果')).toBe(true)
    expect(plans.size).toBe(0)
    expect(flushed).not.toHaveBeenCalled()
    expect(service.snapshot().events.some((e) => e.body === '结果')).toBe(false)
    expect(service.rows.find(m.id)?.routineIds).toEqual(['shared'])
    await service.request({ action: 'resume', id: m.id, version: linked.version + 1 })
    await service.deliver(task, at)
    expect(send).toHaveBeenCalledTimes(1)

    // Forget clears content, quarantines linked work, and rejects cross-installation replay
    const f2 = fixture()
    const m2 = await f2.create()
    f2.service.linkWork(m2.id, 1, 'work', 'visible', false)
    await f2.service.request({ action: 'forget', id: m2.id, version: 1, requestId: 'forget' })
    expect(f2.service.finishWork('work', 'visible', '不应出现')).toBe(true)
    await f2.service.request({ action: 'create', requestId: 'create', title: m2.title })
    expect(f2.service.snapshot()).toMatchObject({ matters: [], events: [] })
    f2.owner('second')
    expect(() => f2.service.snapshot()).toThrow()
    expect(new FollowUpService(f2.db, f2.ports).snapshot().matters).toHaveLength(0)
    await expect(new FollowUpService(f2.db, f2.ports).request({ action: 'open', eventId: 'fabricated' })).rejects.toThrow()
  })

  it('M2 M4 D6 U4 handles independent reminders, snooze/restart expiry, mail observations, quiet hours, and digest', async () => {
    // Independent reminder without calendar monitoring
    const f1 = fixture()
    const noCal = new FollowUpService(f1.db, { ...f1.ports, account: () => undefined })
    const m1 = (await noCal.request({ action: 'create', title: '出差', calendarId: 'meeting', minutesBefore: 10, dueAt: start - 60_000 })).matters[0]!
    expect(m1.calendar?.reason).toContain('未开始监控')
    expect([...f1.plans.values()]).toEqual([start - 60_000])
    f1.time(start - 60_000)
    const resumed = new FollowUpService(f1.db, f1.ports)
    await resumed.tick()
    expect(f1.instance).not.toHaveBeenCalled()
    const task1 = [...f1.plans.keys()][0]!
    await resumed.deliver(task1, start - 60_000)
    await resumed.deliver(task1, start - 60_000)
    expect(f1.send).toHaveBeenCalledTimes(1)

    // Snooze + restart revalidation + lost call access
    const f2 = fixture()
    const m2 = await f2.create()
    const [task2, at2] = [...f2.plans.entries()][0]!
    f2.time(at2)
    await f2.service.request({ action: 'snooze', id: m2.id, version: 1, until: start })
    await f2.service.deliver(task2, at2)
    expect(f2.send).not.toHaveBeenCalled()
    const restarted = new FollowUpService(f2.db, f2.ports)
    await restarted.request({ action: 'update', id: m2.id, version: 1, dueAt: start + 60_000 })
    f2.time(start)
    await restarted.tick()
    expect(f2.send).not.toHaveBeenCalled()
    expect(restarted.rows.events().find((e) => e.source === 'reminder')?.state).toBe('expired')
    const pendingUsage = restarted.rows.record({ source: 'usage', usageId: 'test', body: '含历史时段', title: '用量' }, start)!
    await restarted.request({ action: 'policy', delivery: 'call' })
    expect(restarted.rows.event(pendingUsage.id)?.state).toBe('expired')
    expect(f2.ringing).not.toHaveBeenCalled()

    // Independent mail observations without disclosing stale accounts
    let mailAccount = 'mail-1'
    const f3 = fixture()
    const mailSvc = new FollowUpService(f3.db, { ...f3.ports, mailOwner: () => mailAccount })
    for (const key of ['收据', '升级', '用量预警']) {
      mailSvc.enqueueMail(key, key)
      mailSvc.receivedMail(key, key)
      mailSvc.receivedMail(key, key)
    }
    const obs = mailSvc.snapshot()
    expect(obs.matters).toEqual([])
    expect(obs.events).toHaveLength(3)
    const mailMatter = (await mailSvc.request({ action: 'create', eventId: obs.events[0]!.id, title: '核查云端用量' })).matters[0]!
    await mailSvc.request({ action: 'associate', eventId: obs.events[1]!.id, id: mailMatter.id, version: mailMatter.version })
    expect(mailSvc.snapshot().events.filter((e) => e.source === 'mail' && e.matterIds.includes(mailMatter.id))).toHaveLength(2)
    mailSvc.enqueueMail('late', 'late')
    mailAccount = 'mail-2'
    mailSvc.receivedMail('late', '旧收件箱')
    await expect(mailSvc.request({ action: 'open', eventId: obs.events[0]!.id })).rejects.toThrow()
    expect(mailSvc.snapshot().events.every((e) => e.source !== 'mail' || (!e.label && !e.sessionId))).toBe(true)
    expect(f3.send).toHaveBeenCalledTimes(3)

    // Quiet hours, pending expiry, busy phone, and digest batching
    const f4 = fixture()
    let now = new Date(2030, 0, 10, 23, 59).getTime()
    f4.time(now)
    f4.ports.quiet = () => ({ enabled: true, start: '22:00', end: '07:00' })
    const add = (id: string, expires?: number) => f4.service.rows.record({ title: id, body: id, source: 'user', expires }, now, id)
    add('old', now + 2000)
    add('same')
    add('same')
    await f4.service.tick()
    expect(f4.send).not.toHaveBeenCalled()
    const pending = f4.service.rows.events(true)
    expect(pending).toHaveLength(2)
    expect(new Date(pending[0]!.dueAt!).getHours()).toBe(7)
    now = pending[0]!.dueAt!
    f4.time(now)
    await f4.service.request({ action: 'policy', delivery: 'call' })
    expect(f4.send).toHaveBeenCalledTimes(1)
    expect(f4.ringing).toHaveBeenCalledOnce()
    expect(f4.service.rows.events().find((e) => e.body === 'same')).toMatchObject({ state: 'sent', callState: 'busy' })
    await f4.service.request({ action: 'policy', delivery: 'record' })
    add('silence')
    await f4.service.tick()
    await f4.service.request({ action: 'policy', delivery: 'digest', digestTime: '08:00' })
    add('one')
    add('two')
    await f4.service.tick()
    expect(f4.send).toHaveBeenCalledTimes(1)
    f4.time(now + 3_600_000)
    await f4.service.tick()
    expect(f4.send).toHaveBeenCalledTimes(2)
    expect(f4.send.mock.calls[1]![1]).toContain('one')
    expect(f4.send.mock.calls[1]![1]).toContain('two')
    expect(f4.ringing).toHaveBeenCalledOnce()
  })
})

describe('work observation, task authority, extension proposals, and proactive research', () => {
  const root = path.resolve('.tmp/test-artifacts')
  let store: SecretaryStore
  let temp: string

  beforeEach(() => {
    fs.mkdirSync(root, { recursive: true })
    temp = fs.mkdtempSync(path.join(root, 'observation-'))
    const db = new Database(':memory:')
    ensureWorkbenchSchema(db)
    ensureAgentUsageLedger(db)
    store = new SecretaryStore(db, temp)
  })

  afterEach(() => {
    if (store?.db.open) store.db.close()
    if (path.dirname(temp) === root) fs.rmSync(temp, { recursive: true, force: true })
  })

  it('intersects task tool surfaces, rejects writes/out-of-scope targets, and keeps dry-run unavailable read-only', async () => {
    const authority = taskAuthority({ allowedConnections: ['git'], allowedRepos: ['my/project'], allowedDomains: ['api.github.com'] }, true)
    expect(allowedTaskTools(['secretary_github', 'run_command', 'act', 'file_write', 'secretary_work_accounts'], authority)).toEqual(['secretary_github'])
    expect(() => assertTaskRead(authority, 'secretary_github', 'get_pr', 'git', ['api.github.com'], 'my/project')).not.toThrow()
    for (const [action, id, repo, domain] of [
      ['decide_pr', 'git', 'my/project', 'api.github.com'],
      ['get_pr', 'other', 'my/project', 'api.github.com'],
      ['get_pr', 'git', 'foreign/repo', 'api.github.com'],
      ['get_pr', 'git', 'my/project', 'other.org'],
    ]) {
      expect(() => assertTaskRead(authority, 'secretary_github', action, id!, [domain!], repo)).toThrow('授权')
    }

    const reads = ['web_fetch', 'web_search', 'file_read', 'glob_files', 'search_files', 'view_image', 'media_read', 'extract_keyframes', 'inspect_runtime', 'secretary_history', 'get_goal', 'observe', 'inspect_visual']
    const admitted = [...reads, 'browser', 'window_manage', 'task_output', 'act', 'run_command', 'secretary_memory', 'file_write']
    expect(allowedTaskTools(admitted, { readOnly: true })).toEqual(reads)
    expect(allowedTaskTools(admitted, { readOnly: true, allowedTools: ['web_fetch', 'file_write'] })).toEqual(['web_fetch'])
    expect(allowedTaskTools([], { readOnly: true, allowedTools: reads })).toEqual([])
    for (const scope of [{ allowedDomains: ['example.org'] }, { allowedConnections: [] }, { allowedRepos: ['org/repo'] }]) {
      expect(allowedTaskTools(admitted, { readOnly: true, ...scope })).toEqual([])
    }

    const before = store.db.prepare('SELECT total_changes()').pluck().get()
    const { preview } = await sampleIntent(store, { source: 'calendar' }, { readOnly: true }, { installationId: 'fixture', providers: [], assertCurrent: () => {} })
    expect(preview).toMatchObject({ status: 'unavailable', totalSampled: 0, wouldNotify: [], unavailableReason: expect.any(String) })
    expect(store.db.prepare('SELECT total_changes()').pluck().get()).toBe(before)
  })

  it('persists offline editable extension proposals per installation until acknowledged', () => {
    const { proposal } = proposeExtensionAction(store.db, 'pkg', 'owner', 'chief', {
      type: 'action-proposals:create',
      title: '确认',
      summary: '选取',
      actionLabel: '执行',
      payload: { key: 1 },
      editableDraft: { body: 'first', fields: [{ key: 'x', label: '字段', value: 'a' }] },
      batchItems: [{ id: '1', label: '第一项' }, { id: '2', label: '第二项' }],
    })
    const resolve = { type: 'action-proposals:resolve', proposalId: proposal.id, action: 'confirm', selectedItemIds: ['2'], draftPatch: { body: 'edited' } }
    const call = (installation: string, input: Record<string, unknown>) => extensionProposalRequest(store.db, installation, input)
    expect(() => call('foreign', resolve)).toThrow()
    expect(() => call('owner', { ...resolve, selectedItemIds: ['unknown'] })).toThrow()
    const receipt = call('owner', resolve)
    expect(call('owner', { ...resolve, action: 'dismiss' })).toEqual(receipt)
    expect(call('foreign', { type: 'action-proposals:decisions' })).toEqual({ decisions: [] })
    expect(call('owner', { type: 'action-proposals:decisions' })).toMatchObject({
      decisions: [{ proposalId: proposal.id, selectedItemIds: ['2'], editableDraft: { body: 'edited' } }],
    })
    call('owner', { type: 'action-proposals:ack', proposalId: proposal.id })
    expect(call('owner', { type: 'action-proposals:decisions' })).toEqual({ decisions: [] })
    expect(call('owner', resolve)).toMatchObject({ status: 'executed', id: proposal.id })
  })

  it('skips unchanged/muted candidates, stops sources, enforces 3 relevance gates, and defers through quiet hours', async () => {
    let now = 40_000
    const candidate = { matterKey: 'PR-1', revision: 'r1', title: '审查', summary: '项目 PR', why: '今天需要审查' }
    const preview = { status: 'verified' as const, checkedScope: 'repo', wouldNotify: [], totalSampled: 1, skipped: { count: 0, categories: [] } }
    const sample = vi.fn<typeof sampleIntent>().mockResolvedValue({ preview, candidates: [], cursor: { github: 'etag' } })
    const assess = vi.fn(async () => [{ candidate, why: candidate.why, evidence: [candidate.summary] }])
    const deliver = vi.fn(async () => {})
    const tick = async () => { now += 2000; await pollResearch(store, deliver, { assess, sample, now: () => now }) }

    const config = { enabled: true, sources: { github: { enabled: true } }, pollIntervalSec: 1, mutedMatterCount: 0 }
    store.saveProfile({ proactiveResearch: config })
    await tick()
    expect(assess).not.toHaveBeenCalled()
    sample.mockResolvedValue({ preview, candidates: [candidate], cursor: { github: 'next' } })
    await tick()
    await tick()
    expect(assess).toHaveBeenCalledTimes(1)
    expect(deliver).toHaveBeenCalledTimes(1)
    researchFeedback(store, { action: 'mute_matter', matterKey: candidate.matterKey, label: 'PR' })
    await tick()
    expect(assess).toHaveBeenCalledTimes(1)
    expect(researchSnapshot(store).mutedMatterCount).toBe(1)
    researchFeedback(store, { action: 'stop_source', sourceId: 'github' })
    const callsBeforeStop = sample.mock.calls.length
    await tick()
    expect(sample.mock.calls.length).toBe(callsBeforeStop)

    store.saveProfile({ proactiveResearch: config })
    sample.mockRejectedValue(new Error('offline'))
    await tick()
    await tick()
    expect(deliver).toHaveBeenCalledTimes(1)
    await tick()
    await tick()
    expect(deliver).toHaveBeenCalledTimes(2)
    expect(store.db.prepare("SELECT COUNT(*) FROM secretary_activity_receipts WHERE verificationStatus='unavailable'").pluck().get()).toBe(4)

    // Relevance gates
    const item = { matterKey: 'x', revision: 'r', title: '讨论', summary: '已改期', why: '近期会议' }
    const approved = { matterKey: 'x', credibleChange: true, directRelevance: true, timelyDecision: true, memoryEvidence: '近期会议', whyYouSeeThis: '需安排参会' }
    const decide = (patch: Record<string, unknown>) => researchDecisions([{ ...approved, ...patch }], '近期会议', [item])
    expect(decide({})).toHaveLength(1)
    for (const patch of [{ credibleChange: false }, { directRelevance: false }, { timelyDecision: false }, { matterKey: 'unknown' }, { memoryEvidence: '虚构的记忆' }]) {
      expect(decide(patch)).toEqual([])
    }

    // Quiet hours deferral + usage fact tracking
    const qDb = new Database(':memory:')
    ensureWorkbenchSchema(qDb)
    ensureAgentUsageLedger(qDb)
    const qStore = new SecretaryStore(qDb, temp)
    try {
      let qNow = Date.parse('2026-12-09T23:00:00Z')
      const meetingCandidate = { matterKey: 'meeting', revision: '1', title: '新议题', summary: '会前讨论', why: '准备资料' }
      qStore.saveProfile({
        proactiveResearch: {
          enabled: true,
          pollIntervalSec: 1,
          sources: { calendar: { enabled: true } },
          quietHours: { enabled: true, start: '22:00', end: '07:00', timeZone: 'UTC' },
          mutedMatterCount: 0,
        },
      })
      const qSample = vi.fn<typeof sampleIntent>().mockResolvedValue({ preview: { ...preview, checkedScope: 'calendar' }, candidates: [meetingCandidate], cursor: {} })
      const qAssess = vi.fn(async () => [{ candidate: meetingCandidate, why: meetingCandidate.why, evidence: [meetingCandidate.summary] }])
      const qDeliver = vi.fn(async () => {})
      const qTick = () => pollResearch(qStore, qDeliver, { sample: qSample, assess: qAssess, now: () => qNow })
      await qTick()
      expect(qAssess).toHaveBeenCalledOnce()
      expect(qDeliver).not.toHaveBeenCalled()
      qNow = Date.parse('2026-12-10T07:00:00Z')
      await qTick()
      await qTick()
      expect(qDeliver).toHaveBeenCalledOnce()
      expect(qAssess).toHaveBeenCalledOnce()
      expect(readAgentUsageInDatabase(qStore.db, { trigger: 'research', mode: 'background' })).toMatchObject({ operations: 2, measuredRequests: 0, unmeasuredRequests: 0 })
    } finally {
      qDb.close()
    }
  })
})

describe('secretary GitHub transport', () => {
  const client = () => vi.importActual<typeof import('./secretary-github-client')>('./secretary-github-client')
  const connection = { apiBaseUrl:'https://api.github.com', token:'fixture-token' }

  it('keeps the same URL, ETag, account and signal when retrying a GET',async()=>{
    const { pollRepoOpenPulls } = await client()
    const transport = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('temporary lookup failure'), { code:'EAI_AGAIN' }))
      .mockResolvedValueOnce({status:304,headers:{},text:''})
    const signal = new AbortController().signal
    await expect(pollRepoOpenPulls({...connection,transport},'org/one','"prior"',signal))
      .resolves.toEqual({modified:false,etag:'"prior"',pulls:[]})
    expect(transport).toHaveBeenCalledTimes(2)
    for (const [request] of transport.mock.calls) expect(request).toMatchObject({
      method:'GET',url:expect.stringContaining('https://api.github.com/repos/org/one/pulls?'),
      headers:{authorization:'Bearer fixture-token','if-none-match':'"prior"'},signal,
    })
  })

  it('aborts during backoff without sending another request', async()=>{
    const { githubRequest } = await client()
    const transport = vi.fn().mockRejectedValue(Object.assign(new Error('reset'),{code:'ECONNRESET'}))
    const controller = new AbortController()
    const request = githubRequest({...connection,transport},'GET','/user',{signal:controller.signal})
    await new Promise<void>(resolve=>setImmediate(resolve))
    controller.abort()
    await expect(request).rejects.toMatchObject({name:'AbortError'})
    expect(transport).toHaveBeenCalledOnce()
  })

  it.each(['POST','PUT','PATCH'] as const)('never replays %s on a disconnect or a transient HTTP response',async method=>{
    const { githubRequest } = await client()
    const transport = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('socket hang up'),{code:'ECONNRESET'}))
      .mockResolvedValueOnce({status:502,headers:{},text:'{}'})
    const send = () => githubRequest({...connection,transport},method,'/repos/org/one/pulls/3',{body:{state:'closed'}})
    await expect(send()).rejects.toThrow('网络连接中断')
    expect(transport).toHaveBeenCalledOnce()
    await expect(send()).rejects.toThrow('502')
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('keeps access, quota, certificate and server-directed waits out of the retry path and hides upstream text',async()=>{
    const { verifyGithubAccount } = await client()
    const text = JSON.stringify({message:'sensitive fixture-token 192.0.2.3'})
    for (const [status,headers,reason] of [
      [401,{},'身份验证失败'],[403,{},'拒绝访问'],[404,{},'资源不存在或不可见'],
      [403,{'x-ratelimit-remaining':'0'},'已限流'],[429,{},'已限流'],[503,{'retry-after':'5'},'服务暂时不可用'],
    ] as const) {
      const transport = vi.fn().mockResolvedValue({status,headers,text})
      const result = verifyGithubAccount({...connection,transport})
      await expect(result).rejects.toThrow(reason)
      await expect(result).rejects.not.toThrow(/sensitive|fixture-token|192\.0\.2/u)
      expect(transport).toHaveBeenCalledOnce()
    }
    const transport = vi.fn().mockRejectedValue(Object.assign(new Error(text),{code:'CERT_HAS_EXPIRED'}))
    await expect(verifyGithubAccount({...connection,transport})).rejects.toThrow('TLS 证书')
    expect(transport).toHaveBeenCalledOnce()
  })
})

describe('secretary account OAuth, browser sites, XOAUTH2, and secret redaction', () => {
  let db: Database.Database
  const request = (args: Record<string, unknown>) => accountOAuthRequest(db, args, mock.open, vi.fn())

  beforeEach(() => {
    mock.fetch.mockReset()
    mock.open.mockReset()
    mock.cookies.mockReset()
    mock.removeCookie.mockReset()
    mock.cli.mockReset()
    mock.verify.mockReset()
    mock.secrets = {}
    db = new Database(':memory:')
    db.exec('CREATE TABLE secretary_work_accounts(kind TEXT PRIMARY KEY,document TEXT)')
  })

  afterEach(() => {
    db.close()
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('requires explicit confirmation for gh and Google CLIs and honors GitHub device polling intervals', async () => {
    mock.cli.mockImplementation((args: string[]) => args.includes('token') ? 'test-credential' : '[{"host":"github.com","login":"test"}]')
    mock.verify.mockResolvedValue({ login: 'test' })
    expect(await request({ action: 'probe_github_cli' })).toEqual({ available: true, loggedIn: true, login: 'test', host: 'github.com' })
    await expect(request({ action: 'connect_github_cli' })).rejects.toThrow('确认')
    expect(mock.cli.mock.calls.flat(2)).not.toContain('token')
    expect(await request({ action: 'connect_github_cli', confirmed: true })).toEqual({ ok: true, login: 'test' })
    expect(mock.verify).toHaveBeenCalledWith({
      apiBaseUrl: 'https://api.github.com', token: 'test-credential', checkAccess: expect.any(Function),
    }, undefined)

    mock.cli.mockReset().mockReturnValue(JSON.stringify({ token_valid: true, user: 'user@example.org', private: 'secret' }))
    expect(await request({ action: 'probe_cli', provider: 'google' })).toEqual({ available: true, loggedIn: true, login: 'user@example.org' })
    await expect(request({ action: 'connect_cli', provider: 'google', confirmed: false })).rejects.toThrow('确认')
    expect(mock.cli).toHaveBeenCalledTimes(1)
    expect(mock.open).not.toHaveBeenCalled()
    await expect(request({ action: 'connect_cli', provider: 'google', confirmed: true })).resolves.toMatchObject({ ok: true, login: 'user@example.org' })
    expect(mock.cli.mock.calls.every(([args]) => (args as string[]).join(' ') === 'auth status')).toBe(true)

    vi.useFakeTimers()
    vi.stubEnv('HBS_GITHUB_OAUTH_CLIENT_ID', 'client')
    mock.fetch
      .mockResolvedValueOnce(Response.json({ device_code: 'private-code', user_code: 'USER', verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 5 }))
      .mockResolvedValueOnce(Response.json({ error: 'slow_down' }))
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token' }))
    const startRes = await request({ action: 'start_github_oauth', openIn: 'external' })
    if (!('deviceFlowId' in startRes)) throw new Error('Missing device receipt')
    expect(JSON.stringify(startRes)).not.toContain('private-code')
    const poll = () => request({ action: 'poll_github_oauth', deviceFlowId: startRes.deviceFlowId })
    expect(await poll()).toMatchObject({ status: 'pending' })
    vi.advanceTimersByTime(5000)
    expect(await poll()).toMatchObject({ intervalSeconds: 10 })
    vi.advanceTimersByTime(10_000)
    expect(await poll()).toMatchObject({ status: 'connected' })
  })

  it.each(['google', 'microsoft'] as const)('binds %s loopback PKCE, rejects foreign state, and shares token refresh', async (provider) => {
    await request({ action: 'save_email_oauth_client', provider, clientId: 'client', clientSecret: 'private', tenant: 'common' })
    let authorize!: URL
    mock.open.mockImplementation(async (url: string) => { authorize = new URL(url) })
    await request({ action: 'start_email_oauth', provider })
    expect(JSON.stringify(oauthClientStatuses())).not.toContain('private')
    const scopes = authorize.searchParams.get('scope')!.split(' ')
    expect(scopes).toEqual(expect.arrayContaining(provider === 'google'
      ? ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/calendar.readonly', 'https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/contacts.readonly']
      : ['Mail.Read', 'Calendars.Read', 'Files.Read', 'Contacts.Read', 'offline_access']))
    expect(scopes.join(' ')).not.toMatch(/gmail\.send|Mail\.Send|SMTP\.Send|mail\.google\.com/u)
    const callback = new URL(authorize.searchParams.get('redirect_uri')!)
    expect(callback.hostname).toBe('127.0.0.1')
    callback.search = new URLSearchParams({ state: 'other', code: 'test-code' }).toString()
    expect((await fetch(callback)).status).toBe(400)
    expect(mock.fetch).not.toHaveBeenCalled()
    mock.fetch.mockImplementationOnce(async (_url: string, init: { body: string }) => {
      const verifier = new URLSearchParams(init.body).get('code_verifier')!
      expect(createHash('sha256').update(verifier).digest('base64url')).toBe(authorize.searchParams.get('code_challenge'))
      const identity = {
        aud: 'client',
        nonce: authorize.searchParams.get('nonce'),
        email: 'user@example.com',
        exp: Date.now() / 1000 + 600,
        iss: provider === 'google' ? 'https://accounts.google.com' : 'https://login.microsoftonline.com/abcd/v2.0',
      }
      return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 1, id_token: 'header.' + Buffer.from(JSON.stringify(identity)).toString('base64url') + '.signature' })
    })
    callback.searchParams.set('state', authorize.searchParams.get('state')!)
    expect((await fetch(callback)).status).toBe(200)
    const document = db.prepare("SELECT document FROM secretary_work_accounts WHERE kind='email'").pluck().get()
    expect(JSON.parse(String(document))).toMatchObject({ authType: 'oauth2', emailAddress: 'user@example.com' })
    expect(String(document)).not.toContain('refresh')
    mock.fetch.mockResolvedValueOnce(Response.json({ access_token: 'fresh', expires_in: 3600 }))
    const token = () => emailOAuthToken('user@example.com', provider === 'google' ? 'gmail' : 'outlook')
    expect(await Promise.all([token(), token()])).toEqual(['fresh', 'fresh'])
    expect(mock.fetch).toHaveBeenCalledTimes(2)
  })

  it('completes GitHub loopback, incremental Google scope upgrade, and GitHub repo paging', async () => {
    await request({ action: 'save_github_oauth_client', clientId: 'client', clientSecret: 'private' })
    await request({ action: 'start_github_oauth', flow: 'loopback' })
    const authorize = new URL(mock.open.mock.calls[0]![0])
    const callback = new URL(authorize.searchParams.get('redirect_uri')!)
    callback.searchParams.set('code', 'test-code')
    callback.searchParams.set('state', authorize.searchParams.get('state')!)
    mock.fetch.mockImplementationOnce(async (url: string, init: { body: string }) => {
      expect(url).toBe('https://github.com/login/oauth/access_token')
      const form = new URLSearchParams(init.body)
      expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(authorize.searchParams.get('code_challenge'))
      return Response.json({ access_token: 'github-test-token' })
    })
    mock.verify.mockResolvedValue({ login: 'test' })
    expect((await fetch(callback)).status).toBe(200)
    expect(db.prepare("SELECT json_extract(document,'$.accountLogin') FROM secretary_work_accounts WHERE kind='github'").pluck().get()).toBe('test')

    const { listGithubRepos } = await vi.importActual<typeof import('./secretary-github-client')>('./secretary-github-client')
    const rows = Array.from({ length: 100 }, (_, i) => ({ full_name: 'owner/project-' + i }))
    const transport = vi.fn().mockResolvedValue({ status: 200, headers: {}, text: JSON.stringify(rows) })
    expect(await listGithubRepos({ apiBaseUrl: 'https://api.github.com', token: 'fixture', transport }, 2, 'PROJECT-99')).toEqual({ items: ['owner/project-99'], nextPage: 3 })
    expect(transport.mock.calls[0]?.[0].url).toContain('sort=pushed&direction=desc&per_page=100&page=2')

    const { configureDesktopClients, connectionEntry, openAccountAuthorization } = await import('../connections/account-oauth')
    configureDesktopClients({ google: 'desktop-client' })
    try {
      expect(oauthClientStatuses().google.source).toBe('builtin')
      await request({ action: 'save_email_oauth_client', provider: 'google', clientId: 'custom-client' })
      expect(oauthClientStatuses().google.source).toBe('custom')
      for (const action of ['start_email_oauth', 'upgrade_scopes']) {
        await accountOAuthRequest(db, { action, provider: 'google', capabilities: [action === 'upgrade_scopes' ? 'mail.send' : 'mail.read'] }, (url) => openAccountAuthorization(url, undefined), vi.fn())
        const url = new URL(mock.open.mock.calls.at(-1)![0])
        expect(url.searchParams.get('include_granted_scopes')).toBe('true')
        if (action === 'upgrade_scopes') expect(url.searchParams.get('login_hint')).toBe('user@example.com')
        const before = connectionEntry('google')
        const identity = { nonce: url.searchParams.get('nonce'), aud: 'custom-client', iss: 'accounts.google.com', exp: Date.now() / 1000 + 60, email: 'user@example.com' }
        mock.fetch.mockResolvedValueOnce(Response.json({
          access_token: 'private',
          ...(action === 'start_email_oauth' && { refresh_token: 'refresh' }),
          scope: url.searchParams.get('scope'),
          expires_in: 3600,
          id_token: 'x.' + Buffer.from(JSON.stringify(identity)).toString('base64url') + '.x',
        }))
        const cb = new URL(url.searchParams.get('redirect_uri')!)
        cb.search = new URLSearchParams({ state: url.searchParams.get('state')!, code: 'code' }).toString()
        expect((await fetch(cb)).status).toBe(200)
        if (action === 'upgrade_scopes') {
          expect(connectionEntry('google')).toMatchObject({
            connectionId: before.connectionId,
            refresh: 'refresh',
            grantedScopes: expect.arrayContaining(['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send']),
          })
        }
      }
    } finally {
      configureDesktopClients({ google: undefined })
    }
  })

  it('re-authenticates IMAP/SMTP once on XOAUTH2 challenge, manages browser sites/cookies safely, and redacts encoded secrets', async () => {
    const { verifyEmailAccount } = await import('./secretary-email-client')
    const oauthToken = vi.fn(async (rejected?: string) => (rejected ? 'renewed' : 'initial'))
    const attempts = { imap: 0, smtp: 0 }
    await expect(verifyEmailAccount({
      emailAddress: 'user@example.com', password: '', oauthToken,
      imapHost: 'imap.example.com', imapPort: 993, imapTls: true, smtpHost: 'smtp.example.com', smtpPort: 465, smtpTls: true,
      connectSocket: async ({ protocol }) => {
        const attempt = ++attempts[protocol]
        let authTag = ''
        const socket = new Duplex({
          read() {},
          write(chunk, _enc, done) {
            const line = String(chunk).trim()
            const [tag, cmd] = line.split(' ')
            let reply = ''
            if (protocol === 'imap') {
              if (cmd === 'CAPABILITY') reply = '* CAPABILITY IMAP4rev1 AUTH=XOAUTH2\r\n' + tag + ' OK'
              else if (cmd === 'AUTHENTICATE') { authTag = tag!; reply = '+ ' }
              else if (authTag) {
                expect(Buffer.from(line, 'base64').toString()).toContain('auth=Bearer ' + (attempt === 1 ? 'initial' : 'renewed'))
                reply = authTag + (attempt === 1 ? ' NO authentication failed' : ' OK')
                authTag = ''
              } else reply = tag + ' OK'
            } else if (line.startsWith('EHLO')) reply = '250 AUTH XOAUTH2'
            else if (line.startsWith('AUTH XOAUTH2')) reply = attempt === 1 ? '334 challenge' : '235 OK'
            else reply = line === 'QUIT' ? '221 Bye' : '535 authentication failed'
            this.push(Buffer.from(reply + '\r\n'))
            done()
          },
        })
        socket.push(Buffer.from(protocol === 'imap' ? '* OK ready\r\n' : '220 ready\r\n'))
        return socket
      },
    })).resolves.toMatchObject({ imapOk: true, smtpOk: true })
    expect(attempts).toEqual({ imap: 2, smtp: 2 })
    expect(oauthToken.mock.calls.filter(([rejected]) => rejected === 'initial')).toHaveLength(2)

    expect(resolveEmailProvider('test@foxmail.com')).toMatchObject({ imapHost: 'imap.qq.com', recommendedAuth: 'app_password' })
    expect(resolveEmailProvider('test@126.com')).toMatchObject({ smtpHost: 'smtp.126.com' })

    const store = { db } as SecretaryStore
    mock.cookies.mockResolvedValue([{ domain: '.github.com', name: 'user_session', get value() { throw new Error('Cookie value accessed') } }])
    expect(await browserSites(store, { action: 'list' }, mock.open)).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id: 'github', hasSessionCookies: true }), expect.objectContaining({ id: 'x', hasSessionCookies: false })]),
    })

    const added = await browserSites(store, { action: 'add_custom', name: '笔记', url: 'https://notes.example.org/login' }, mock.open)
    if (!('id' in added)) throw new Error('Missing site id')
    await browserSites(store, { action: 'open_login', id: added.id }, mock.open)
    expect(mock.open).toHaveBeenCalledWith('https://notes.example.org/login')
    mock.cookies.mockResolvedValue([{ domain: '.example.org', name: 'auth', secure: true, path: '/' }, { domain: '.foreign.example', name: 'auth', path: '/' }])
    await browserSites(store, { action: 'clear_site', id: added.id }, mock.open)
    expect(mock.removeCookie).toHaveBeenCalledExactlyOnceWith('https://example.org/', 'auth')
    await browserSites(store, { action: 'remove_custom', id: added.id }, mock.open)
    await expect(browserSites(store, { action: 'open_login', id: added.id }, mock.open)).rejects.toThrow('站点不存在')

    const { inspectSiteSession } = await import('./secretary-sites')
    mock.cookies.mockReset()
    await expect(inspectSiteSession(store, 'github', ['example.org'])).rejects.toThrow('未授权')
    expect(mock.cookies).not.toHaveBeenCalled()
    mock.cookies.mockResolvedValue([{ domain: '.github.com', name: 'user_session', get value() { throw new Error('private') } }])
    await expect(inspectSiteSession(store, 'github', ['github.com'])).resolves.toMatchObject({ id: 'github', hasSessionCookies: true })
    expect(mock.cookies).toHaveBeenCalledExactlyOnceWith({ domain: 'github.com' })

    const { redactConnectionText } = await import('../connections/connection-redaction')
    const secret = 'x+/ "\\'
    const variants = [
      secret,
      encodeURIComponent(secret),
      JSON.stringify(secret).slice(1, -1),
      new URLSearchParams({ v: secret }).toString().slice(2),
      encodeURIComponent(JSON.stringify(secret).slice(1, -1)),
      Array.from(secret).map((char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join(''),
    ]
    for (const variant of variants) expect(redactConnectionText('value=' + variant, [secret])).toBe('value=[REDACTED]')
  })
})

describe('secretary routing, incoming calls, and avatar generation', () => {
  afterEach(() => {
    vi.useRealTimers()
    mock.generate.mockReset()
  })

  it('routes Gemini 4 reasoning tiers safely across profile and specialist configs', () => {
    const baseProfile: HbsAssistantProfile = {
      activityIdleMinutes: null, activityDefaultMinutes: 30, recentActivityCount: 6, recentMessageCount: 12, historyTokenBudget: 4096,
      nickname: '秘书', avatar: 'preset:frog', salutation: '', style: '自然', voice: '',
      executionTarget: 'local', autoDreamEnabled: true, defaultModel: 'api_google::gemini-4-hydrogen', defaultThinkingTier: 'off',
    }
    const catalog = {
      appDefault: 'api_google::gemini-4-hydrogen',
      models: [
        { id: 'api_google::gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', modelId: 'gemini-4-hydrogen', provider: 'google', channel: 'Google', supportedTiers: ['low', 'mid', 'high', 'xhigh'] },
        { id: 'api_openai::gpt-4o', name: 'GPT-4o', modelId: 'gpt-4o', provider: 'openai', channel: 'OpenAI', supportedTiers: ['off', 'low', 'mid', 'high'] },
      ],
    }

    expect(secretaryRoute(baseProfile, undefined, catalog)).toMatchObject({ preferredModelId: 'api_google::gemini-4-hydrogen', preferredThinkingTier: 'low' })
    expect(secretaryRoute(baseProfile, { model: 'api_google::gemini-4-hydrogen', preferredThinkingTier: 'xhigh' }, catalog)).toMatchObject({ preferredModelId: 'api_google::gemini-4-hydrogen', preferredThinkingTier: 'xhigh' })
    expect(secretaryRoute({ ...baseProfile, defaultModel: 'api_openai::gpt-4o' }, undefined, catalog)).toMatchObject({ preferredModelId: 'api_openai::gpt-4o', preferredThinkingTier: 'off' })
    expect(roleConfig({ preferredThinkingTier: 'xhigh' }).preferredThinkingTier).toBe('xhigh')
    const specialist = { model: 'api_google::gemini-4-hydrogen', ...roleConfig({ preferredThinkingTier: 'max' }) }
    expect(secretaryRoute(baseProfile, specialist, catalog).preferredThinkingTier).toBe('low')
    catalog.models[0].supportedTiers.push('max')
    expect(secretaryRoute(baseProfile, specialist, catalog).preferredThinkingTier).toBe('max')
  })

  it('enforces quiet hours, busy calls, voicemail timeout, and single accept/decline settlement', () => {
    vi.useFakeTimers()
    const input = { id: 'one', sessionId: 'chief', name: '秘书', avatar: '', voice: '', reason: '行程', openingMessage: '早安', desktop: true, sound: false }
    const changed = vi.fn()
    const message = vi.fn()
    const isBusy = vi.fn(() => false)
    const service = new IncomingCallService({ changed, message, isBusy, isQuiet: () => true })
    expect(inQuietHours({ enabled: true, start: '22:00', end: '07:00' }, new Date(2026, 0, 1, 1))).toBe(true)
    expect(service.ring(input)).toEqual({ status: 'quiet' })
    isBusy.mockReturnValueOnce(true)
    expect(service.ring(input, true)).toEqual({ status: 'busy' })
    expect(service.ring(input, true)).toMatchObject({ status: 'ringing' })
    expect(service.ring(input, true)).toEqual({ status: 'busy' })
    vi.advanceTimersByTime(59_999)
    expect(message).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(message).toHaveBeenCalledExactlyOnceWith({ ...input, state: 'missed' })
    expect(service.resolve(input.id, 'connected')).toBe(false)
    expect(changed.mock.calls.map(([value]) => value.state)).toEqual(['ringing', 'missed'])

    const msg2 = vi.fn()
    const svc2 = new IncomingCallService({ changed: vi.fn(), message: msg2, isBusy: () => false, isQuiet: () => false })
    svc2.ring(input)
    expect(svc2.resolve('one', 'connected')).toBe(true)
    expect(svc2.ring(input).status).toBe('busy')
    svc2.release('one')
    svc2.ring({ ...input, id: 'two' })
    expect(svc2.resolve('one', 'declined')).toBe(false)
    expect(svc2.resolve('two', 'declined')).toBe(true)
    vi.advanceTimersByTime(60_000)
    expect(msg2).toHaveBeenCalledTimes(1)
  })

  it('generates secretary avatars without a workspace output path and falls back cleanly when unconfigured', async () => {
    const dispose = vi.fn()
    mock.generate.mockImplementationOnce((req: ImageGenerationToolExecutionInput) => {
      expect(req.args).toMatchObject({ size: '1024x1024', outputFormat: 'png' })
      expect(req.args.outputPath).toBeUndefined()
      expect(req.executionContext.workspaceRoot).toBeUndefined()
      req.onProviderMediaReady?.({
        mediaType: 'image/png', byteLength: 3, width: 1, height: 1,
        takeBase64: () => 'YWJj', dispose, toJSON() { throw new Error() },
      })
      return { status: 'completed' }
    })
    expect(await generateSecretaryAvatar('chief', '小青蛙')).toEqual({ avatar: 'data:image/png;base64,YWJj' })
    expect(dispose).toHaveBeenCalledOnce()

    mock.generate.mockResolvedValueOnce({ status: 'blocked', reasonCode: 'image_generation_provider_unconfigured' })
    await expect(generateSecretaryAvatar('chief', 'test')).rejects.toThrow('上传本地图片')
  })
})

describe('workspace REST clients (mail, calendar, drive)', () => {
  const google: WorkspaceRest = {
    provider: 'google',
    grantedScopes: [
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/calendar.readonly',
    ],
    token: async () => 'fixture',
  }
  const microsoft: WorkspaceRest = {
    ...google,
    provider: 'microsoft',
    grantedScopes: ['Calendars.Read', 'Files.Read'],
  }
  const windowRange = { timeMin: '2026-01-01T00:00:00Z', timeMax: '2026-01-01T03:00:00Z' }

  beforeEach(() => mock.fetch.mockReset())

  it('rechecks a plugin after credential lookup and forwards the cancellation signal to a read in progress', async () => {
    let allowed = true
    const controller = new AbortController()
    const client = { ...google, signal: controller.signal, assertCurrent: () => { if (!allowed) throw new Error('revoked') } }
    const pending = searchRestMail(client, { query: 'subject' })
    allowed = false
    await expect(pending).rejects.toThrow('revoked')
    expect(mock.fetch).not.toHaveBeenCalled()
    allowed = true
    mock.fetch.mockImplementationOnce(async (_url, init) => {
      expect(init.signal).toBe(controller.signal)
      controller.abort()
      init.signal.throwIfAborted()
    })
    await expect(searchRestMail(client, { query: 'subject' })).rejects.toMatchObject({ name: 'AbortError' })
    expect(mock.fetch).toHaveBeenCalledOnce()
  })

  it('searches Gmail headers and omits security subjects and bodies during background reads', async () => {
    const header = {
      payload: {
        headers: [
          { name: 'From', value: 'security@example.net' },
          { name: 'Subject', value: 'verification code 123456' },
        ],
      },
    }
    mock.fetch
      .mockResolvedValueOnce(Response.json({ messages: [{ id: 'abc' }] }))
      .mockResolvedValueOnce(Response.json(header))
      .mockResolvedValueOnce(Response.json(header))
    const found = await searchRestMail(google, { query: 'login', since: '2025-01-01', unseenOnly: true })
    expect(found[0]?.uid).toBe('abc')
    expect(new URL(mock.fetch.mock.calls[0]![0]).searchParams.get('q')).toContain('is:unread')
    expect(found[0]?.bodyText).toBe('')
    expect(
      mock.fetch.mock.calls.slice(1).every(([url]) => new URL(url).searchParams.get('format') === 'metadata'),
    ).toBe(true)
  })

  it('sends edited Graph mail to the chosen to and cc addresses', async () => {
    mock.fetch.mockResolvedValue(new Response(null, { status: 202 }))
    await sendRestMail(microsoft, {
      to: 'one@example.net',
      cc: 'copy@example.net',
      subject: '修改后的主题',
      body: '确认稿',
    })
    const [url, init] = mock.fetch.mock.calls[0]!
    expect(url).toBe('https://graph.microsoft.com/v1.0/me/sendMail')
    expect(JSON.parse(init.body).message).toMatchObject({
      subject: '修改后的主题',
      body: { content: '确认稿' },
      ccRecipients: [{ emailAddress: { address: 'copy@example.net' } }],
    })
  })

  it('returns unavailable for missing access, provider errors and incomplete free/busy responses', async () => {
    const args = { ...windowRange, action: 'find_free_slots', durationMinutes: 30 }
    expect(await readCalendar(undefined, args)).toMatchObject({ status: 'unavailable' })
    mock.fetch
      .mockResolvedValueOnce(
        Response.json({ calendars: { primary: { errors: [{ reason: 'forbidden' }], busy: [] } } }),
      )
      .mockRejectedValueOnce(new Error('offline'))
    expect(await readCalendar(google, args)).toMatchObject({ status: 'unavailable' })
    expect(await readCalendar(google, args)).toMatchObject({ status: 'unavailable' })
  })

  it('merges overlapping busy periods and reads continuation pages before declaring time free', async () => {
    const event = (start: string, end: string) => ({
      subject: '会议',
      start: { dateTime: '2026-01-01T' + start, timeZone: 'UTC' },
      end: { dateTime: '2026-01-01T' + end, timeZone: 'UTC' },
      showAs: 'busy',
    })
    mock.fetch
      .mockResolvedValueOnce(
        Response.json({
          value: [event('00:30:00', '01:00:00')],
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView?next=2',
        }),
      )
      .mockResolvedValueOnce(Response.json({ value: [event('00:50:00', '02:30:00')] }))
    expect(await readCalendar(microsoft, { ...windowRange, action: 'find_free_slots', durationMinutes: 30 })).toEqual({
      status: 'verified',
      slots: [
        { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:30:00.000Z' },
        { start: '2026-01-01T02:30:00.000Z', end: '2026-01-01T03:00:00.000Z' },
      ],
    })
  })

  it('exports a Google document with the existing text budget', async () => {
    mock.fetch
      .mockResolvedValueOnce(Response.json({ mimeType: 'application/vnd.google-apps.document' }))
      .mockResolvedValueOnce(new Response('a'.repeat(10000)))
    expect(await readDrive(google, { action: 'read_file_text', fileId: 'article' })).toEqual({
      text: 'a'.repeat(8000),
    })
    expect(mock.fetch.mock.calls[1]![0]).toContain('/article/export?')
  })
})
