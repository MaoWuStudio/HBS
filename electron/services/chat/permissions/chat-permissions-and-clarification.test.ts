// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { dialog, type BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RespondHbsToolApprovalResult } from '@shared/permissions/toolApprovals'
import type { ClarificationRequest } from '@shared/tools/clarification'

const turnState = vi.hoisted(() => ({ create: vi.fn((input: unknown) => input) }))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

vi.mock('../../tools/permissions/turn-permission-state', () => ({
  createHbsTurnPermissionState: turnState.create,
}))

import type { HbsCommandApprovalRequester } from '../../tools/permissions/command-approval-request'
import {
  DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
  describeHbsTrustedPermissionProfile,
} from '../../tools/permissions/trusted-permission-profile-catalog'
import { createChatPermissionHostController } from './chat-permission-runtime-controller'
import {
  createMainChatTurnPermissionState,
  isMainChatEnvironmentSelectionStaticForDeferredCore,
  resolveMainChatEnvironmentSelection,
} from './chat-turn-permission-state'
import {
  createClarificationDispatcher,
  dismissAllPendingClarifications,
  dismissPendingClarificationsForSession,
  pendingClarificationRequests,
  resetPendingClarificationRequestsForTests,
  resolvePendingClarificationRequest,
  shutdownPendingClarificationRequests,
} from './clarification'
import { createGrokBuildPermissionDialog } from './grok-build-permission-dialog'

describe('chat permission host controller', () => {
  const ignoredResponse = Object.freeze({ ok: false, status: 'ignored' as const, reasonCode: 'request_not_found' })
  const acceptedResponse = Object.freeze({ ok: true, status: 'accepted' as const })

  function createHost(
    name: string,
    calls: string[],
    response: RespondHbsToolApprovalResult = ignoredResponse,
  ) {
    return {
      cancelSession: vi.fn((sessionId: string) => { calls.push(`${name}:session:${sessionId}`) }),
      cancelAll: vi.fn(() => { calls.push(`${name}:all`) }),
      respond: vi.fn(() => {
        calls.push(`${name}:respond`)
        return response
      }),
    }
  }

  it('preserves host cancellation and shutdown-cleanup order', () => {
    const calls: string[] = []
    const command = {
      ...createHost('command', calls),
      request: vi.fn() as unknown as HbsCommandApprovalRequester,
    }
    const controller = createChatPermissionHostController({ command, mcp: createHost('mcp', calls) })

    controller.cancelSession('session-a')
    controller.cancelAll()
    const labels: string[] = []
    controller.runShutdownCleanup((label, cleanup) => {
      labels.push(label)
      cleanup()
    })

    expect(calls).toEqual([
      'command:session:session-a',
      'mcp:session:session-a',
      'command:all',
      'mcp:all',
      'command:all',
      'mcp:all',
    ])
    expect(labels).toEqual(['tool approval cancellation', 'MCP approval cancellation'])
    expect(controller.requestCommandApproval).toBe(command.request)
  })

  it('returns the first accepted response in command and MCP order and stops routing once accepted', () => {
    const fallbackCalls: string[] = []
    const fallback = createChatPermissionHostController({
      command: { ...createHost('command', fallbackCalls), request: vi.fn() as unknown as HbsCommandApprovalRequester },
      mcp: createHost('mcp', fallbackCalls, acceptedResponse),
    })
    expect(fallback.respond({ requestId: 'request-a' })).toEqual(acceptedResponse)
    expect(fallbackCalls).toEqual(['command:respond', 'mcp:respond'])

    const earlyCalls: string[] = []
    const early = createChatPermissionHostController({
      command: { ...createHost('command', earlyCalls, acceptedResponse), request: vi.fn() as unknown as HbsCommandApprovalRequester },
      mcp: createHost('mcp', earlyCalls),
    })
    expect(early.respond({ requestId: 'request-a' })).toEqual(acceptedResponse)
    expect(earlyCalls).toEqual(['command:respond'])
  })
})

describe('Main chat turn Environment/requirements admission', () => {
  beforeEach(() => {
    turnState.create.mockClear()
  })

  it('never replaces an owner attachment or owner-store failure with FromThread', () => {
    const failedSelection = Object.freeze({
      environmentId: 'local',
      cwd: String.raw`C:\previous-workspace`,
      workspaceRoots: Object.freeze([String.raw`C:\previous-workspace`]),
      config: Object.freeze({ state: 'failed' as const, error: 'owner_failed' }),
    })
    const attached = resolveMainChatEnvironmentSelection({
      attachments: Object.freeze({ status: 'ready' as const, revision: 3, selections: Object.freeze([failedSelection]) }),
      persistedSelection: failedSelection,
      hostBoundWorkspacePath: String.raw`C:\current-workspace`,
      currentWorkspaceRoots: [String.raw`C:\current-workspace`],
    })
    expect(attached).toEqual({ selection: failedSelection })

    const storeFailure = resolveMainChatEnvironmentSelection({
      attachments: Object.freeze({ status: 'unavailable' as const, reasonCode: 'hbs_environment_attachments_invalid' as const, details: Object.freeze([]) }),
      hostBoundWorkspacePath: String.raw`C:\current-workspace`,
      currentWorkspaceRoots: [String.raw`C:\current-workspace`],
    })
    expect(storeFailure.selection).toEqual({})
    expect(storeFailure.defaultSelection).toBeUndefined()

    const absent = resolveMainChatEnvironmentSelection({
      attachments: Object.freeze({ status: 'ready' as const, revision: 0, selections: Object.freeze([]) }),
      hostBoundWorkspacePath: String.raw`C:\current-workspace`,
      currentWorkspaceRoots: [String.raw`C:\current-workspace`],
    })
    expect(absent.selection).toMatchObject({ config: { state: 'from_thread' } })
    expect(absent.defaultSelection).toBe(absent.selection)
  })

  it('allows ready environments with retained inactive roots through deferred Core admission', () => {
    expect(isMainChatEnvironmentSelectionStaticForDeferredCore({ config: { state: 'from_thread' } })).toBe(true)
    expect(isMainChatEnvironmentSelectionStaticForDeferredCore({ config: { state: 'ready', selectedCapabilityRoots: [] } })).toBe(true)
    expect(isMainChatEnvironmentSelectionStaticForDeferredCore({
      config: {
        state: 'ready',
        selectedCapabilityRoots: [{ id: 'plugin-root', location: { type: 'environment', environmentId: 'local', path: 'plugins' } }],
      },
    })).toBe(true)
    expect(isMainChatEnvironmentSelectionStaticForDeferredCore({ config: { state: 'pending' } })).toBe(false)
  })

  it('forwards the legacy network proxy flag for retirement diagnostics', () => {
    const workspace = describeHbsTrustedPermissionProfile(
      DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
      ':workspace',
    )!

    createMainChatTurnPermissionState({
      backendType: 'native_agent',
      apiProviderConfigured: true,
      hostWorkspaceBinding: {} as never,
      hostBoundWorkspacePath: String.raw`C:\workspace`,
      admittedPermissionSelection: {
        status: 'ready',
        selection: {
          schemaVersion: 1,
          sessionId: 'session-network',
          profileId: ':workspace',
          approvalPolicy: 'on-request',
          approvalReviewer: 'user',
          profileKind: 'built-in',
          profileDigest: workspace.profileDigest,
          compilerVersion: workspace.compilerVersion,
          executionStatus: 'ready',
          revision: 0,
          source: 'default',
          profileSelectionSource: 'implicit-default',
        },
      },
      admittedPermissionCatalogSnapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT,
      admittedPermissionSessionSecurityInstance: {} as never,
      networkProxyFeatureEnabled: true,
      sessionId: 'session-network',
      turnId: 'turn-network',
    })

    expect(turnState.create).toHaveBeenCalledWith(expect.objectContaining({
      networkProxyFeatureEnabled: true,
    }))
  })
})

describe('clarification request lifecycle', () => {
  class FakeWebContents extends EventEmitter {
    readonly messages: Array<Readonly<{ channel: string; payload: unknown }>> = []
    private destroyed = false

    isDestroyed() {
      return this.destroyed
    }

    send(channel: string, payload: unknown) {
      if (this.destroyed) throw new Error('web_contents_destroyed')
      this.messages.push(Object.freeze({ channel, payload }))
    }

    destroyForTest() {
      this.destroyed = true
      this.emit('destroyed')
    }

    navigateForTest(isMainFrame = true) {
      this.emit('did-start-navigation', {}, 'app://reload', false, isMainFrame)
    }

    crashForTest() {
      this.emit('render-process-gone', {}, { reason: 'crashed' })
    }
  }

  class FakeBrowserWindow extends EventEmitter {
    readonly webContents = new FakeWebContents()
    private destroyed = false

    isDestroyed() {
      return this.destroyed
    }

    closeForTest() {
      this.destroyed = true
      this.emit('closed')
    }
  }

  function clarificationRequest(id: string): ClarificationRequest {
    return {
      id,
      source: 'clarify',
      questions: [{
        key: 'choice',
        title: 'Choice',
        prompt: 'Choose one',
        options: [
          { id: 'yes', label: 'Yes' },
          { id: 'no', label: 'No' },
        ],
        multiSelect: false,
        allowOther: false,
      }],
    }
  }

  function dispatcher(win: FakeBrowserWindow, sessionId: string) {
    return createClarificationDispatcher(win as unknown as BrowserWindow, { sessionId })
  }

  afterEach(() => {
    resetPendingClarificationRequestsForTests()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('delivers complete long question fields to the renderer and retains the selected label', async () => {
    const win = new FakeBrowserWindow()
    const input = clarificationRequest('long-question')
    const fullText = '  完整问题🌏\n'.repeat(300) + '结尾  '
    Object.assign(input.questions[0], { title: fullText, prompt: fullText })
    input.questions[0].options[0] = { id: 'yes', label: fullText, description: fullText }
    const waiting = dispatcher(win, 'session-1')(input)
    expect(JSON.stringify(win.webContents.messages).includes(JSON.stringify(fullText).slice(1, -1))).toBe(true)
    expect(resolvePendingClarificationRequest({ requestId: input.id, status: 'submitted', answers: { choice: { optionIds: ['yes'] } } }).ok).toBe(true)
    expect((await waiting).projection).toContain(fullText)
  })

  it('settles a long free-text answer without changing its content', async () => {
    const win = new FakeBrowserWindow()
    const input = clarificationRequest('long-answer')
    input.questions[0].allowOther = true
    const otherText = '开头\n' + '完整回答🌏\n'.repeat(5_000) + '结尾'
    const waiting = dispatcher(win, 'session-1')(input)
    expect(resolvePendingClarificationRequest({
      requestId: input.id,
      status: 'submitted',
      answers: { choice: { otherText } },
    })).toEqual({ ok: true, requestId: input.id, status: 'submitted' })
    const result = await waiting
    expect(result.answers.choice?.otherText === otherText).toBe(true)
    expect(result.projection.includes(otherText)).toBe(true)
  })

  it('continues waiting beyond the former five-minute timeout until the user responds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const win = new FakeBrowserWindow()
    const waiting = dispatcher(win, 'session-1')(clarificationRequest('request-1'))
    let settled = false
    void waiting.then(() => { settled = true })

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000)

    expect(settled).toBe(false)
    expect(pendingClarificationRequests.has('request-1')).toBe(true)
    expect(win.listenerCount('closed')).toBe(1)
    expect(win.webContents.listenerCount('destroyed')).toBe(1)

    expect(resolvePendingClarificationRequest({
      requestId: 'request-1',
      status: 'submitted',
      answers: { choice: { optionIds: ['yes'] } },
    })).toEqual({ ok: true, requestId: 'request-1', status: 'submitted' })
    await expect(waiting).resolves.toMatchObject({
      id: 'request-1',
      status: 'submitted',
      answers: { choice: { optionIds: ['yes'] } },
    })
    expect(win.listenerCount('closed')).toBe(0)
    expect(win.webContents.listenerCount('destroyed')).toBe(0)
  })

  it('rejects an invalid response without consuming the pending request', async () => {
    const win = new FakeBrowserWindow()
    const waiting = dispatcher(win, 'session-1')(clarificationRequest('request-1'))
    let settled = false
    void waiting.then(() => { settled = true })

    expect(resolvePendingClarificationRequest({ requestId: 'request-1', status: 'approved' })).toEqual({
      ok: false,
      requestId: '',
      errorCode: 'invalid_clarification_response',
    })
    expect(pendingClarificationRequests.has('request-1')).toBe(true)
    expect(settled).toBe(false)
    expect(win.webContents.messages.some(({ payload }) => (
      typeof payload === 'object'
      && payload !== null
      && (payload as { type?: unknown }).type === 'clarification_request_resolved'
    ))).toBe(false)

    expect(resolvePendingClarificationRequest({
      requestId: 'request-1',
      status: 'submitted',
      answers: { choice: { optionIds: ['yes'] } },
    })).toEqual({ ok: true, requestId: 'request-1', status: 'submitted' })
    await expect(waiting).resolves.toMatchObject({ status: 'submitted' })
  })

  it.each([
    ['main-frame navigation', (win: FakeBrowserWindow) => win.webContents.navigateForTest()],
    ['renderer crash', (win: FakeBrowserWindow) => win.webContents.crashForTest()],
    ['renderer destroyed', (win: FakeBrowserWindow) => win.webContents.destroyForTest()],
    ['window closed', (win: FakeBrowserWindow) => win.closeForTest()],
  ])('settles unavailable on %s and detaches every lifecycle listener', async (_label, endRenderer) => {
    const win = new FakeBrowserWindow()
    const waiting = dispatcher(win, 'session-1')(clarificationRequest('request-1'))

    endRenderer(win)

    await expect(waiting).resolves.toMatchObject({ id: 'request-1', status: 'unavailable' })
    expect(pendingClarificationRequests.has('request-1')).toBe(false)
    expect(win.listenerCount('closed')).toBe(0)
    expect(win.webContents.listenerCount('destroyed')).toBe(0)
    expect(win.webContents.listenerCount('did-start-navigation')).toBe(0)
    expect(win.webContents.listenerCount('render-process-gone')).toBe(0)
  })

  it('keeps waiting across subframe navigation', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const win = new FakeBrowserWindow()
    const waiting = dispatcher(win, 'session-1')(clarificationRequest('request-1'))
    let settled = false
    void waiting.then(() => { settled = true })

    win.webContents.navigateForTest(false)

    expect(settled).toBe(false)
    dismissAllPendingClarifications('test cleanup')
    await expect(waiting).resolves.toMatchObject({ status: 'dismissed' })
  })

  it('dismisses the exact pending request when its Host execution signal aborts', async () => {
    const win = new FakeBrowserWindow()
    const controller = new AbortController()
    const waiting = dispatcher(win, 'session-1')(clarificationRequest('request-1'), { signal: controller.signal })

    controller.abort()

    await expect(waiting).resolves.toMatchObject({ id: 'request-1', status: 'dismissed' })
    expect(pendingClarificationRequests.has('request-1')).toBe(false)
    expect(win.listenerCount('closed')).toBe(0)
    expect(win.webContents.listenerCount('destroyed')).toBe(0)
  })

  it('dismisses only the requested session and can then dismiss all remaining sessions', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const win = new FakeBrowserWindow()
    const first = dispatcher(win, 'session-1')(clarificationRequest('request-1'))
    const second = dispatcher(win, 'session-2')(clarificationRequest('request-2'))
    let secondSettled = false
    void second.then(() => { secondSettled = true })

    dismissPendingClarificationsForSession('session-1', 'chat stopped')

    await expect(first).resolves.toMatchObject({ status: 'dismissed' })
    expect(secondSettled).toBe(false)
    expect(pendingClarificationRequests.has('request-2')).toBe(true)

    dismissAllPendingClarifications('all chat generation stopped')

    await expect(second).resolves.toMatchObject({ status: 'dismissed' })
    expect(pendingClarificationRequests.size).toBe(0)
    expect(win.listenerCount('closed')).toBe(0)
    expect(win.webContents.listenerCount('destroyed')).toBe(0)
  })

  it('dismisses every pending request during Host shutdown', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const firstWindow = new FakeBrowserWindow()
    const secondWindow = new FakeBrowserWindow()
    const first = dispatcher(firstWindow, 'session-1')(clarificationRequest('request-1'))
    const second = dispatcher(secondWindow, 'session-2')(clarificationRequest('request-2'))

    shutdownPendingClarificationRequests()

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ status: 'dismissed' }),
      expect.objectContaining({ status: 'dismissed' }),
    ])
    expect(pendingClarificationRequests.size).toBe(0)
    expect(firstWindow.listenerCount('closed')).toBe(0)
    expect(secondWindow.webContents.listenerCount('destroyed')).toBe(0)
  })
})

describe('Grok Build permission dialog', () => {
  const showMessageBox = vi.mocked(dialog.showMessageBox)
  const trustedWindow = { isVisible: () => true } as unknown as BrowserWindow
  const toolCall = { kind: 'execute', title: 'Shell command', rawInput: { command: 'type F:/workspace/notes.txt' } }
  const dialogRequest = (signal = new AbortController().signal) => ({
    sessionId: 'test',
    workspacePath: 'F:/workspace',
    toolCall,
    signal,
  })

  beforeEach(() => {
    showMessageBox.mockReset()
  })

  it('asks on the trusted window with complete action details and a default deny', async () => {
    const approve = createGrokBuildPermissionDialog({ getMainWindow: () => trustedWindow, isWindowTrusted: () => true, getLocale: () => 'en-US' })
    showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
      .mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    const input = dialogRequest()
    await expect(approve(input)).resolves.toBe('reject')
    await expect(approve(input)).resolves.toBe('allow_once')
    expect(showMessageBox).toHaveBeenLastCalledWith(trustedWindow, expect.objectContaining({
      buttons: ['Deny', 'Allow once'],
      defaultId: 0,
      cancelId: 0,
      signal: input.signal,
      detail: expect.stringContaining(toolCall.rawInput.command),
    }))
  })

  it('cancels a late click and skips a cancelled request queued behind another dialog', async () => {
    const first = new AbortController()
    const second = new AbortController()
    const approve = createGrokBuildPermissionDialog({ getMainWindow: () => trustedWindow, isWindowTrusted: () => true, getLocale: () => 'en-US' })
    let finish!: (value: { response: number; checkboxChecked: boolean }) => void
    showMessageBox.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const active = approve(dialogRequest(first.signal))
    const queued = approve(dialogRequest(second.signal))
    await Promise.resolve()
    expect(showMessageBox).toHaveBeenCalledOnce()
    first.abort()
    second.abort()
    finish({ response: 1, checkboxChecked: false })
    await expect(active).resolves.toBe('cancelled')
    await expect(queued).resolves.toBe('cancelled')
    expect(showMessageBox).toHaveBeenCalledOnce()
  })

  it('opens no permission dialog without a trusted main window', async () => {
    const approve = createGrokBuildPermissionDialog({ getMainWindow: () => trustedWindow, isWindowTrusted: () => false, getLocale: () => 'en-US' })
    await expect(approve(dialogRequest())).resolves.toBe('cancelled')
    expect(showMessageBox).not.toHaveBeenCalled()
  })
})
