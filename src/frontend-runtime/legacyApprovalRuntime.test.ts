// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { createTranslator } from '@shared/i18n/core'
import type {
  HbsToolApprovalRequestedEvent,
  HbsToolApprovalResolvedEvent,
  RespondHbsToolApprovalInput,
  RespondHbsToolApprovalResult,
} from '@shared/permissions/toolApprovals'
import {
  createLegacyApprovalController,
  type LegacyApprovalHostPort,
} from './legacyApprovalController'
import {
  createLegacyApprovalProjection,
  decodeLegacyApprovalRequestedEvent,
  presentLegacyApprovalProjection,
  resolveLegacyApprovalResponse,
  type LegacyApprovalTranslator,
} from './legacyApprovalProjection'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => { resolve = complete })
  return { promise, resolve }
}

function ids(prefix = 'opaque') {
  let next = 0
  return () => `${prefix}-${++next}`
}

const translator = (prefix: string): LegacyApprovalTranslator => (key) => `${prefix}:${key}`

function common(sessionId: string, requestId: string) {
  return {
    schemaVersion: 2 as const,
    requestId,
    sessionId,
    turnId: `turn-${sessionId}`,
    principalKind: 'root-agent' as const,
    principalId: 'root-agent:main' as const,
    expiresAt: '2026-09-02T12:00:00.000Z',
  }
}

function fullAccess(
  sessionId = 'session-a',
  requestId = 'host-request-secret',
  command = `Write-Output ${requestId}`,
): HbsToolApprovalRequestedEvent {
  return Object.freeze({
    ...common(sessionId, requestId),
    toolName: 'run_command' as const,
    requestKind: 'full_access' as const,
    command,
    canonicalWorkdir: String.raw`D:\workspace`,
    workdirOutsideWorkspace: true,
    justification: 'Run the exact command.',
    activeProfileId: ':workspace' as const,
    requestedProfileId: ':danger-full-access' as const,
  })
}

function resolution(
  sessionId: string,
  requestId: string,
  status: HbsToolApprovalResolvedEvent['status'] = 'approved',
): HbsToolApprovalResolvedEvent {
  return Object.freeze({
    schemaVersion: 1,
    sessionId,
    requestId,
    status,
    reasonCode: 'host_terminal',
  })
}

describe('legacy approval controller', () => {
  function controllerHarness() {
    const requestedListeners = new Set<(event: HbsToolApprovalRequestedEvent) => void>()
    const resolvedListeners = new Set<(event: HbsToolApprovalResolvedEvent) => void>()
    const staleRequestedListeners: Array<(event: HbsToolApprovalRequestedEvent) => void> = []
    const respond = vi.fn(async (
      _input: RespondHbsToolApprovalInput,
    ): Promise<RespondHbsToolApprovalResult> => ({ ok: true, status: 'accepted' }))
    const removeRequested = vi.fn()
    const removeResolved = vi.fn()
    const host: LegacyApprovalHostPort = {
      onHbsToolApprovalRequested(listener) {
        requestedListeners.add(listener)
        staleRequestedListeners.push(listener)
        return () => { requestedListeners.delete(listener); removeRequested() }
      },
      onHbsToolApprovalResolved(listener) {
        resolvedListeners.add(listener)
        return () => { resolvedListeners.delete(listener); removeResolved() }
      },
      respondHbsToolApproval: respond,
    }
    let activePublicSessionId: string | null = 'session-a'
    const diagnostic = vi.fn()
    const controller = createLegacyApprovalController({
      host,
      getActivePublicSessionId: () => activePublicSessionId,
      translator: translator('first'),
      createOpaqueId: ids(),
      diagnostic,
    })

    return {
      controller,
      diagnostic,
      respond,
      removeRequested,
      removeResolved,
      staleRequestedListeners,
      requestedListenerCount: () => requestedListeners.size,
      resolvedListenerCount: () => resolvedListeners.size,
      emitRequested(event: HbsToolApprovalRequestedEvent) {
        for (const listener of requestedListeners) listener(event)
      },
      emitMalformedRequested(value: unknown) {
        for (const listener of requestedListeners) (listener as (event: unknown) => void)(value)
      },
      emitResolved(event: HbsToolApprovalResolvedEvent) {
        for (const listener of resolvedListeners) listener(event)
      },
      setActivePublicSessionId(value: string | null) {
        activePublicSessionId = value
        controller.refreshContext()
      },
    }
  }

  function primaryChoice(input: ReturnType<typeof controllerHarness>) {
    const current = input.controller.capability.getSnapshot().current
    if (!current) throw new Error('missing current approval')
    const choice = current.choices.find((candidate) => candidate.tone === 'primary')
    if (!choice) throw new Error('missing primary choice')
    return { current, choice }
  }

  it('owns one StrictMode-safe Host observation and ignores released callbacks', () => {
    const input = controllerHarness()
    const releaseFirst = input.controller.attach()
    const releaseSecond = input.controller.attach()

    expect(input.requestedListenerCount()).toBe(1)
    expect(input.resolvedListenerCount()).toBe(1)
    releaseFirst()
    expect(input.requestedListenerCount()).toBe(1)
    releaseFirst()
    expect(input.removeRequested).not.toHaveBeenCalled()
    releaseSecond()
    expect(input.requestedListenerCount()).toBe(0)
    expect(input.resolvedListenerCount()).toBe(0)
    expect(input.removeRequested).toHaveBeenCalledOnce()
    expect(input.removeResolved).toHaveBeenCalledOnce()

    input.staleRequestedListeners[0]?.(fullAccess('session-a', 'stale-event'))
    expect(input.controller.capability.getSnapshot()).toEqual({ current: null })

    const releaseThird = input.controller.attach()
    expect(input.requestedListenerCount()).toBe(1)
    releaseThird()
    expect(input.removeRequested).toHaveBeenCalledTimes(2)
  })

  it('preserves per-session FIFO, deduplicates requests, advances on resolve, and gates by public session', () => {
    const input = controllerHarness()
    input.controller.attach()
    const listener = vi.fn()
    input.controller.capability.subscribe(listener)
    input.emitRequested(fullAccess('session-b', 'request-b'))
    input.emitRequested(fullAccess('session-a', 'request-a-first'))
    input.emitRequested(fullAccess('session-a', 'request-a-first'))
    input.emitRequested(fullAccess('session-a', 'request-a-second'))
    listener.mockClear()

    expect(input.controller.capability.getSnapshot().current?.subject.text).toContain('request-a-first')
    input.emitResolved(resolution('session-a', 'request-a-first'))
    expect(input.controller.capability.getSnapshot().current?.subject.text).toContain('request-a-second')
    expect(listener).toHaveBeenCalledOnce()

    input.setActivePublicSessionId('session-b')
    expect(input.controller.capability.getSnapshot().current?.subject.text).toContain('request-b')
    input.setActivePublicSessionId(null)
    expect(input.controller.capability.getSnapshot()).toEqual({ current: null })
    input.setActivePublicSessionId('session-a')
    input.emitResolved(resolution('session-a', 'request-a-second'))
    expect(input.controller.capability.getSnapshot()).toEqual({ current: null })
  })

  it('does not resurrect a request resolved before Host acceptance returns', async () => {
    const input = controllerHarness()
    input.controller.attach()
    const event = fullAccess('session-a', 'synchronous-terminal')
    input.emitRequested(event)
    const { current, choice } = primaryChoice(input)
    input.respond.mockImplementationOnce(async () => {
      input.emitResolved(resolution(event.sessionId, event.requestId))
      return { ok: true, status: 'accepted' }
    })

    await expect(input.controller.capability.choose({
      approvalId: current.id,
      choiceId: choice.id,
    })).resolves.toEqual({ ok: true, value: undefined })
    expect(input.controller.capability.getSnapshot()).toEqual({ current: null })
  })

  it.each(['approved', 'rejected', 'expired', 'aborted', 'unavailable'] as const)(
    'removes a pending request for terminal status %s',
    (status) => {
      const input = controllerHarness()
      input.controller.attach()
      const event = fullAccess('session-a', `terminal-${status}`)
      input.emitRequested(event)
      input.emitResolved(resolution(event.sessionId, event.requestId, status))
      expect(input.controller.capability.getSnapshot()).toEqual({ current: null })
    },
  )

  it('locks duplicate choices, exposes applying until matching resolution, and rejects stale/unreadable inputs', async () => {
    const input = controllerHarness()
    input.controller.attach()
    const event = fullAccess('session-a', 'async-approval')
    input.emitRequested(event)
    const { current, choice } = primaryChoice(input)
    const pending = deferred<RespondHbsToolApprovalResult>()
    input.respond.mockReturnValueOnce(pending.promise)

    const choosing = input.controller.capability.choose({ approvalId: current.id, choiceId: choice.id })
    await expect(input.controller.capability.choose({ approvalId: current.id, choiceId: choice.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_ready' } })
    expect(input.respond).toHaveBeenCalledOnce()
    expect(input.controller.capability.getSnapshot().current?.phase).toBe('awaiting')

    pending.resolve({ ok: true, status: 'accepted' })
    await expect(choosing).resolves.toEqual({ ok: true, value: undefined })
    expect(input.controller.capability.getSnapshot().current?.phase).toBe('applying')
    await expect(input.controller.capability.choose({ approvalId: current.id, choiceId: choice.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_ready' } })

    input.emitResolved(resolution(event.sessionId, event.requestId))
    input.emitRequested(fullAccess('session-a', 'request-a'))
    const unreadable = Object.defineProperty({}, 'approvalId', {
      get: () => { throw new Error('private getter failure') },
    })
    await expect(input.controller.capability.choose(
      unreadable as unknown as Parameters<typeof input.controller.capability.choose>[0],
    )).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })

    const stale = primaryChoice(input)
    input.emitRequested(fullAccess('session-b', 'request-b'))
    input.setActivePublicSessionId('session-b')
    await expect(input.controller.capability.choose({ approvalId: stale.current.id, choiceId: stale.choice.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(input.respond).toHaveBeenCalledOnce()
  })

  it('keeps ignored and failed responses retryable without leaking Host reasons', async () => {
    const input = controllerHarness()
    input.controller.attach()
    input.emitRequested(fullAccess('session-a', 'request-a'))
    const { current, choice } = primaryChoice(input)
    input.respond.mockResolvedValueOnce({ ok: false, status: 'ignored', reasonCode: 'internal_secret_reason' })

    const ignored = await input.controller.capability.choose({ approvalId: current.id, choiceId: choice.id })
    expect(ignored).toMatchObject({ ok: false, error: { code: 'unavailable', retryable: true } })
    expect(JSON.stringify(ignored)).not.toContain('internal_secret_reason')
    expect(input.controller.capability.getSnapshot().current?.phase).toBe('awaiting')
    expect(input.diagnostic).toHaveBeenCalledWith('Approval choice response', 'internal_secret_reason')

    input.respond.mockRejectedValueOnce(new Error('private bridge failure'))
    const failed = await input.controller.capability.choose({ approvalId: current.id, choiceId: choice.id })
    expect(failed).toMatchObject({ ok: false, error: { code: 'unavailable', retryable: true } })
    expect(JSON.stringify(failed)).not.toContain('private bridge failure')
    expect(input.controller.capability.getSnapshot().current?.phase).toBe('awaiting')
  })

  it('refreshes translated presentation without changing opaque handles and ignores malformed events', () => {
    const input = controllerHarness()
    input.controller.attach()
    input.emitRequested(fullAccess('session-a', 'request-a'))
    const listener = vi.fn()
    input.controller.capability.subscribe(listener)
    const before = input.controller.capability.getSnapshot().current!

    input.controller.setTranslator(translator('second'))
    const after = input.controller.capability.getSnapshot().current!
    expect(after.id).toBe(before.id)
    expect(after.details.map((detail) => detail.id)).toEqual(before.details.map((detail) => detail.id))
    expect(after.choices.map((choice) => choice.id)).toEqual(before.choices.map((choice) => choice.id))
    expect(after.title).toMatch(/^second:/)
    expect(listener).toHaveBeenCalledOnce()

    input.emitMalformedRequested({
      schemaVersion: 2,
      requestId: 'bad',
      sessionId: 'session-a',
      requestKind: 'future_authority',
    })
    expect(input.diagnostic).toHaveBeenCalledWith('Approval requested event', 'invalid_event')
  })
})

describe('legacy approval projection', () => {
  it('narrows media transfers and offers independent action, task and persistent choices', () => {
    const event = { ...common('source','decision'), toolName: 'transfer_image' as const, requestKind: 'image_transfer' as const,
      source: 'poster.png · 123', destination: 'google', purpose: 'upscale' }
    expect(decodeLegacyApprovalRequestedEvent({ ...event, destination: {} })).toBeNull()
    expect(decodeLegacyApprovalRequestedEvent(event)).toEqual(event)
    const projected = createLegacyApprovalProjection({ event, translator: translator('zh'), createOpaqueId: ids() })
    expect(projected.choices.map(item => item.decision)).toEqual(['reject','allow_always','grant_for_session','allow_once'])
  })

  function execPolicy(proposedExecPolicyAmendment?: readonly string[]): HbsToolApprovalRequestedEvent {
    return Object.freeze({
      ...common('session-a', 'exec-policy-host-secret'),
      toolName: 'run_command' as const,
      requestKind: 'exec_policy' as const,
      command: 'git status --short',
      canonicalWorkdir: String.raw`D:\workspace`,
      workdirOutsideWorkspace: false,
      justification: 'Inspect repository state.',
      activeProfileId: ':workspace' as const,
      ...(proposedExecPolicyAmendment === undefined ? {} : { proposedExecPolicyAmendment }),
    })
  }

  function mcpApproval(allowSessionRemember = true, allowPersistentApproval = true): HbsToolApprovalRequestedEvent {
    return Object.freeze({
      ...common('session-a', 'mcp-host-secret'),
      toolName: 'mcp_tool_call' as const,
      requestKind: 'mcp_tool_call' as const,
      serverId: 'calendar',
      serverName: 'Calendar',
      mcpToolName: 'create_event',
      toolDescription: 'Create one event.',
      arguments: Object.freeze({ title: 'Review' }),
      annotations: Object.freeze({ openWorldHint: true }),
      approvalMode: 'writes' as const,
      allowSessionRemember,
      allowPersistentApproval,
    })
  }

  it('projects builtin file, desktop window, and out-of-bounds remember choices without leaking raw fields', () => {
    const fileEvent = decodeLegacyApprovalRequestedEvent({
      ...common('s', 'read-request'),
      requestKind: 'builtin_tool',
      toolName: 'file_read',
      arguments: { path: 'notes.md' },
      providerRaw: 'do not project',
    })!
    expect(fileEvent).not.toBeNull()
    expect(fileEvent).not.toHaveProperty('providerRaw')
    const fileProj = createLegacyApprovalProjection({ event: fileEvent, translator: createTranslator('zh-CN'), createOpaqueId: ids() })
    expect(presentLegacyApprovalProjection(fileProj, createTranslator('zh-CN'), 'awaiting')).toMatchObject({
      title: '批准操作',
      subject: { text: 'file_read' },
    })
    expect(fileProj.details[0].text).toContain('notes.md')
    expect(fileProj.choices.map((choice) => choice.decision)).toEqual(['reject', 'allow_once'])
    expect(decodeLegacyApprovalRequestedEvent({ ...fileEvent, toolName: 'mcp_tool_call' })).toBeNull()

    const domainEvent = decodeLegacyApprovalRequestedEvent({
      ...common('s', 'fetch-request'),
      requestKind: 'builtin_tool',
      toolName: 'web_fetch',
      arguments: { url: 'https://docs.example.com/guide' },
      allowSessionRemember: true,
      sessionRememberKind: 'domain',
      sessionRememberTarget: 'docs.example.com',
    })!
    const domainProj = createLegacyApprovalProjection({ event: domainEvent, translator: createTranslator('zh-CN'), createOpaqueId: ids('dom') })
    const domainView = presentLegacyApprovalProjection(domainProj, createTranslator('zh-CN'), 'awaiting')
    expect(domainProj.choices.map((choice) => choice.decision)).toEqual(['grant_for_session', 'reject', 'allow_once'])
    expect(domainView.choices.map((choice) => choice.label)).toEqual(['本对话允许访问该网站', '拒绝', '允许一次'])
    expect(domainView.details[0]).toMatchObject({ label: '目标网站', text: 'docs.example.com', format: 'code' })
    expect(resolveLegacyApprovalResponse(domainProj, { approvalId: domainView.id, choiceId: domainView.choices[0]!.id })).toEqual({
      ok: true,
      input: { requestId: 'fetch-request', decision: 'grant_for_session' },
    })

    const folderEvent = decodeLegacyApprovalRequestedEvent({
      ...common('s', 'folder-request'),
      requestKind: 'builtin_tool',
      toolName: 'file_read',
      arguments: { path: 'D:\\docs\\spec.md' },
      allowSessionRemember: true,
      sessionRememberKind: 'directory',
      sessionRememberTarget: 'D:\\docs',
    })!
    const folderView = presentLegacyApprovalProjection(
      createLegacyApprovalProjection({ event: folderEvent, translator: createTranslator('zh-CN'), createOpaqueId: ids('dir') }),
      createTranslator('zh-CN'),
      'awaiting',
    )
    expect(folderView.choices.map((choice) => choice.label)).toEqual(['本对话允许访问此文件夹', '拒绝', '允许一次'])
    expect(folderView.details[0]).toMatchObject({ label: '所在文件夹', text: 'D:\\docs', format: 'code' })

    const windowEvent = decodeLegacyApprovalRequestedEvent({
      ...common('sess-1', 'req-cu-win'),
      toolName: 'act',
      requestKind: 'builtin_tool',
      arguments: { window_id: 'hwnd:0x300', action: 'click' },
      allowSessionRemember: true,
      sessionRememberKind: 'window',
      sessionRememberTarget: '计算器 (CalculatorApp.exe)',
    })!
    const windowView = presentLegacyApprovalProjection(
      createLegacyApprovalProjection({ event: windowEvent, translator: translator('t'), createOpaqueId: ids() }),
      translator('t'),
      'awaiting',
    )
    expect(windowView.details[0]).toMatchObject({
      label: 't:permissions.operation.targetWindow',
      text: '计算器 (CalculatorApp.exe)',
    })
    expect(windowView.choices.map((c) => c.label)).toEqual([
      't:permissions.operation.allowWindowForSession',
      't:permissions.approval.reject',
      't:permissions.approval.allowOnce',
    ])

    const uacEvent = decodeLegacyApprovalRequestedEvent({
      ...common('sess-1', 'req-cu-uac'),
      toolName: 'act',
      requestKind: 'builtin_tool',
      arguments: { window_id: 'hwnd:0x400', action: 'click', uacElevationPrompt: true },
      allowSessionRemember: true,
      sessionRememberKind: 'window',
      sessionRememberTarget: 'Antigravity (Antigravity.exe)',
    })!
    const uacView = presentLegacyApprovalProjection(
      createLegacyApprovalProjection({ event: uacEvent, translator: translator('t'), createOpaqueId: ids() }),
      translator('t'),
      'awaiting',
    )
    expect(uacView.title).toBe('t:permissions.operation.uacElevationTitle')
    expect(uacView.description).toBe('t:permissions.operation.uacElevationDescription')
    expect(uacView.choices.map((c) => ({ label: c.label, tone: c.tone }))).toEqual([
      { label: 't:permissions.operation.allowUacElevationForSession', tone: 'primary' },
      { label: 't:permissions.operation.allowUacElevationOnce', tone: 'neutral' },
      { label: 't:permissions.approval.reject', tone: 'danger' },
    ])
  })

  it('projects exact settings changes with one-shot choices and translates their presentation', () => {
    const event = decodeLegacyApprovalRequestedEvent({
      ...common('s', 'settings-request'),
      toolName: 'update_settings',
      requestKind: 'settings_change',
      changes: [
        { key: 'appearance.themePreset', label: '主题', before: 'light', after: 'dark', beforeLabel: '标准白色', afterLabel: '深色科技' },
        { key: 'userProfile.name', label: '称呼', before: '', after: '老周' },
      ],
    })!
    const projection = createLegacyApprovalProjection({ event, translator: createTranslator('zh-CN'), createOpaqueId: ids() })
    const chinese = presentLegacyApprovalProjection(projection, createTranslator('zh-CN'), 'awaiting')
    expect(chinese.title).toBe('修改设置')
    expect(chinese.details[0].text).toContain('深色科技')
    expect(chinese.details[1].text).toContain('老周')
    expect(chinese.warnings).toHaveLength(1)
    expect(projection.choices.map((item) => item.decision)).toEqual(['reject', 'allow_once'])
    const english = presentLegacyApprovalProjection(projection, createTranslator('en-US'), 'awaiting')
    expect(english.title).toBe('Change settings')
    expect(english.details[0].text).toContain('Dark')
    expect(english.details[1].text).toContain('老周')
  })

  it.each([
    [fullAccess('session-a', 'host-request-secret', 'Write-Output approval'), 'command'],
    [mcpApproval(), 'external_tool'],
  ] as const)('projects %s as a stable %s presentation without leaking private identifiers', (event, appearanceHint) => {
    const projection = createLegacyApprovalProjection({ event, translator: translator('first'), createOpaqueId: ids() })
    const view = presentLegacyApprovalProjection(projection, translator('first'), 'awaiting')

    expect(view.appearanceHint).toBe(appearanceHint)
    expect(view.id).toMatch(/^opaque-/)
    expect(view.sessionId).toBe(event.sessionId)
    expect(view.phase).toBe('awaiting')
    expect(view.choices.some((choice) => choice.tone === 'danger')).toBe(true)
    expect(view.choices.some((choice) => choice.tone === 'primary')).toBe(true)
    const serialized = JSON.stringify(view)
    expect(serialized).not.toContain(event.requestId)
    expect(serialized).not.toContain('allow_once')
    expect(serialized).not.toContain('grant_for_session')
    expect(serialized).not.toContain('approvalMode')
    expect(serialized).not.toContain('writes')
  })

  it('offers persistent exec-policy approval only for concrete amendments and matches MCP remember flags', () => {
    const labelsFor = (event: HbsToolApprovalRequestedEvent) => presentLegacyApprovalProjection(
      createLegacyApprovalProjection({ event, translator: translator('t'), createOpaqueId: ids() }),
      translator('t'),
      'awaiting',
    ).choices.map((choice) => choice.label)

    expect(labelsFor(execPolicy())).not.toContain('t:permissions.approval.mcp.allowAlways')
    expect(labelsFor(execPolicy([]))).not.toContain('t:permissions.approval.mcp.allowAlways')
    expect(labelsFor(execPolicy(['git', 'status']))).toContain('t:permissions.approval.mcp.allowAlways')

    const mcpCases: Array<readonly [boolean, boolean, string[]]> = [
      [false, false, []],
      [true, false, ['t:permissions.approval.mcp.allowSession']],
      [false, true, ['t:permissions.approval.mcp.allowAlways']],
      [true, true, ['t:permissions.approval.mcp.allowAlways', 't:permissions.approval.mcp.allowSession']],
    ]
    for (const [allowSession, allowPersistent, expected] of mcpCases) {
      expect(labelsFor(mcpApproval(allowSession, allowPersistent)).filter((label) => label.includes('.mcp.allow')))
        .toEqual(expected)
    }
  })

  it.each([
    ['BigInt', Object.freeze({ count: 1n })],
    ['cyclic object', (() => { const value: Record<string, unknown> = {}; value.self = value; return value })()],
  ] as const)('fails closed when MCP arguments contain an unrepresentable %s', (_name, argumentsValue) => {
    const event: HbsToolApprovalRequestedEvent = Object.freeze({ ...mcpApproval(), arguments: argumentsValue })
    const projection = createLegacyApprovalProjection({ event, translator: translator('t'), createOpaqueId: ids() })
    const view = presentLegacyApprovalProjection(projection, translator('t'), 'awaiting')

    expect(view.subject.text).toBe('Calendar/create_event')
    expect(view.warnings).toContain('t:permissions.approval.mcp.argumentsUnavailable')
    expect(presentLegacyApprovalProjection(projection, translator('second'), 'awaiting').warnings)
      .toContain('second:permissions.approval.mcp.argumentsUnavailable')
    expect(view.choices).toHaveLength(1)
    expect(view.choices[0]).toMatchObject({ label: 't:permissions.approval.reject', tone: 'danger', selection: 'none' })
    expect(resolveLegacyApprovalResponse(projection, { approvalId: view.id, choiceId: view.choices[0]!.id })).toEqual({
      ok: true,
      input: { requestId: event.requestId, decision: 'reject' },
    })
  })
})
