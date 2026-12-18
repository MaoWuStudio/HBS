// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
  HBS_COMMAND_USER_APPROVAL_REASON_CODE,
  HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY,
} from '@shared/permissions/commandApprovalEvidence'
import { projectWindowsCommandIsolationState, type WindowsCommandIsolationState } from '@shared/permissions/windowsCommandIsolation'
import { buildToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import { readRuntimeCommandTaskTraceSummary, summarizeRuntimeCapabilityOutput } from './runtimeTraceRecorder'
import { WindowsCommandIsolationStatus } from './WindowsCommandIsolationStatus'
import { formatWindowsCommandSandboxSetupDiagnostics, readCommandIsolationFailure } from './windowsCommandSandboxDiagnosticsDisplay'

describe('composer command isolation status', () => {
  let root: Root, container: HTMLDivElement, changed: (state: WindowsCommandIsolationState) => void
  const base: WindowsCommandIsolationState = { implementation: 'elevated', privateDesktop: true, status: 'failed', revision: 1, canRetry: true, reason: '后端返回的实际失败原因。' }
  const action = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    action.mockReset().mockResolvedValue({ applicable: true, implementation: 'elevated', privateDesktop: true, state: { ...base, status: 'ready', revision: 3 } })
    vi.stubGlobal('workbench', {
      getWindowsCommandIsolationState: vi.fn(async () => ({ applicable: true, implementation: 'elevated', privateDesktop: true, state: base })),
      runWindowsCommandIsolationAction: action,
      onWindowsCommandIsolationChanged: (listener: typeof changed) => { changed = listener; return () => {} },
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals() })

  const render = async (enabled = true, sessionId?: string) => { await act(async () => root.render(<WindowsCommandIsolationStatus scope={sessionId ? { sessionId } : {}} enabled={enabled} />)) }
  const button = (text: string) => [...container.querySelectorAll('button')].find(item => item.textContent === text || item.getAttribute('aria-label') === text)!

  it('reloads the Host selection when a new command uses a different isolation configuration', async () => {
    await render()
    const next = { ...base, privateDesktop: false, revision: 2, reason: '新配置的准备失败。' }
    vi.mocked(window.workbench.getWindowsCommandIsolationState).mockResolvedValue({ applicable: true, implementation: 'elevated', privateDesktop: false, state: next })
    await act(async () => changed(next))
    expect(container.textContent).toContain(next.reason)
    expect(container.textContent).not.toContain(base.reason)

    await act(async () => changed({ ...base, revision: 3, reason: '另一配置的失败。' }))
    expect(container.textContent).toContain(next.reason)
    expect(container.textContent).not.toContain('另一配置的失败。')
  })

  it('tracks the configuration returned by retry instead of filtering later events with the initial configuration', async () => {
    await render()
    const updated = { applicable: true, implementation: 'elevated' as const, privateDesktop: false, state: { ...base, privateDesktop: false, status: 'ready' as const, revision: 3 } }
    action.mockResolvedValue(updated)
    vi.mocked(window.workbench.getWindowsCommandIsolationState).mockResolvedValue(updated)
    await act(async () => button('重试准备').click())
    expect(container.textContent).toBe('')
    await act(async () => changed({ ...base, privateDesktop: true, revision: 4 }))
    expect(container.textContent).toBe('')
    await act(async () => changed({ ...base, privateDesktop: false, revision: 5 }))
    expect(container.textContent).toContain(base.reason)
  })

  it('has a single dismissible failure on welcome and reappears on the next command state revision', async () => {
    await render()
    expect(container.textContent).toContain('命令隔离没准备好')
    expect(container.textContent).toContain(base.reason)
    expect(button('诊断详情')).toBeUndefined()
    expect(button('重新检查')).toBeUndefined()
    await act(async () => button('关闭命令隔离提示').click())
    expect(container.textContent).toBe('')
    await render()
    expect(container.textContent).toBe('')
    await act(async () => changed({ ...base, revision: 2 }))
    expect(container.textContent).toContain(base.reason)
    await act(async () => button('重试准备').click())
    expect(action).toHaveBeenCalledWith({}, 'retry')
    expect(container.textContent).toBe('')
    await render(true, 'conversation')
    expect(container.textContent).toContain(base.reason)
  })

  it('waits for backend setup events and hides as soon as preparation succeeds', async () => {
    vi.useFakeTimers(); vi.setSystemTime(10_000)
    let complete!: (value: unknown) => void
    action.mockImplementation(() => new Promise(resolve => { complete = resolve }))
    await render(true, 'conversation')
    await act(async () => button('重试准备').click())
    expect(container.textContent).not.toContain('命令隔离已准备好')
    await act(async () => changed({ ...base, status: 'preparing', revision: 2 }))
    expect(container.textContent).toContain('正在准备命令隔离')
    await act(async () => vi.advanceTimersByTime(10_000))
    expect(container.textContent).toContain('正在准备命令隔离')
    await act(async () => {
      const state = { ...base, status: 'ready' as const, revision: 3 }
      changed(state); complete({ applicable: true, implementation: 'elevated', privateDesktop: true, state })
    })
    expect(container.textContent).toBe('')
  })

  it('omits the action area when retry is unavailable and hides all prompts in full access', async () => {
    await render()
    await act(async () => changed({ ...base, reason: '本机资源需要手动处理。', revision: 2, canRetry: false }))
    expect(container.textContent).toContain('本机资源需要手动处理。')
    expect(button('重试准备')).toBeUndefined()
    expect(button('重新检查')).toBeUndefined()
    expect(container.querySelector('.hbs-command-isolation__actions')).toBeNull()
    await render(false)
    expect(container.textContent).toBe('')
    expect(action).not.toHaveBeenCalled()
  })

  it('projects only the minimal Host status fields and rejects missing failure reasons', () => {
    expect(projectWindowsCommandIsolationState({ ...base, windowsErrorCode: 5, setupIssueCodes: ['firewall_invalid'], request: { credential: 'secret' } })).toEqual(base)
    expect(projectWindowsCommandIsolationState({ ...base, reason: undefined })).toBeUndefined()
    expect(projectWindowsCommandIsolationState({ ...base, status: 'completed' })).toBeUndefined()
  })
})

describe('Windows command sandbox diagnostics Renderer projection', () => {
  it('labels only not-started commands and preserves the safe diagnosis in display metadata', () => {
    const data = { targetProcessSpawnState: 'not_started', setupIssueCodes: ['elevation_required'], windowsErrorCode: 1223, rawMessage: 'PRIVATE' }
    const call = { id: 'call', name: 'exec_command', arguments: {}, status: 'failed' as const, result: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ data }) }] }) }
    expect(readCommandIsolationFailure(call)).toBe('Win32 1223 · setup: elevation_required')
    expect(readCommandIsolationFailure({ ...call, result: JSON.stringify({ data: { ...data, targetProcessSpawnState: 'unknown' } }) })).toBeUndefined()
    const displayJson = buildToolCallDisplayJson({ toolName: 'run_command', data })
    expect(displayJson).not.toContain('PRIVATE')
    expect(readCommandIsolationFailure({ ...call, result: undefined, displayJson })).toBe('Win32 1223 · setup: elevation_required')
  })

  it('keeps bounded Win32 and allowlisted phase facts through summary and replay', () => {
    const summary = summarizeRuntimeCapabilityOutput({
      ok: false,
      toolName: 'run_command',
      data: {
        status: 'unavailable',
        reasonCode: 'runtime_sandbox_acl_refresh_failed',
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
        windowsErrorCode: 87,
        setupIssueCodes: ['runtime_acl_application_failed', 'acl_provision_failed'],
        rawPath: 'D:\\private\\workspace',
        message: 'raw setup text must not be displayed',
      },
    })
    expect(summary).toMatchObject({
      reasonCode: 'runtime_sandbox_acl_refresh_failed',
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
      windowsErrorCode: 87,
      setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
    })
    expect(summary).not.toHaveProperty('rawPath')
    expect(summary).not.toHaveProperty('message')
    expect(readRuntimeCommandTaskTraceSummary(JSON.parse(JSON.stringify(summary)))).toMatchObject({
      windowsErrorCode: 87,
      setupIssueCodes: ['acl_provision_failed', 'runtime_acl_application_failed'],
    })
    expect(formatWindowsCommandSandboxSetupDiagnostics(summary)).toBe(
      'Win32 87 · setup: acl_provision_failed, runtime_acl_application_failed',
    )
  })

  it('rejects non-u32 errors and non-allowlisted setup text', () => {
    const summary = summarizeRuntimeCapabilityOutput({
      ok: false,
      toolName: 'run_command',
      data: {
        status: 'unavailable',
        windowsErrorCode: -1,
        setupIssueCodes: ['runtime_acl_application_failed', 'secret_path=D:\\private'],
      },
    })
    expect(summary).not.toHaveProperty('windowsErrorCode')
    expect(summary).not.toHaveProperty('setupIssueCodes')
    expect(formatWindowsCommandSandboxSetupDiagnostics(summary)).toBe('')
  })

  it('keeps safe manual approval provenance through outputSummary replay', () => {
    const approvalEvidence = {
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'user',
      authorizationPath: 'user',
      outcome: 'allow',
      grantScope: 'once',
      requestIdHash: `sha256:${'a'.repeat(64)}`,
      decisionDigest: `sha256:${'b'.repeat(64)}`,
      reasonCode: HBS_COMMAND_USER_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY,
    }
    const summary = summarizeRuntimeCapabilityOutput({
      ok: true,
      toolName: 'run_command',
      data: { status: 'completed', approvalEvidence, reviewerRationale: 'not a safe display field' },
    })
    expect(summary).toMatchObject({ approvalEvidence })
    expect(readRuntimeCommandTaskTraceSummary(JSON.parse(JSON.stringify(summary)))?.approvalEvidence).toEqual(approvalEvidence)
    expect(summary).not.toHaveProperty('reviewerRationale')
  })
})
