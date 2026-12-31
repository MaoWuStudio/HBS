// SPDX-License-Identifier: MPL-2.0
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTask } from '@shared/agents/agentTasks'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import type { ExtensionsSnapshot, InstalledExtension } from '@shared/extensions/extensionContracts'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import type { StageWorkflow } from '@shared/workflows/stageWorkflows'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'

const runtime = vi.hoisted(() => ({
  tasks: [] as AgentTask[],
  workflows: [] as StageWorkflow[],
  openAgentTask: vi.fn(),
  openStageWorkflow: vi.fn(),
  openMemory: vi.fn(async () => {}),
}))

vi.mock('@/features/agent/useAgentTasks', () => ({
  useAgentTasks: () => ({ tasks: runtime.tasks }),
  openAgentTask: runtime.openAgentTask,
  openStageWorkflow: runtime.openStageWorkflow,
}))
vi.mock('@/features/agent/useStageWorkflows', () => ({
  useStageWorkflows: () => ({ workflows: runtime.workflows }),
}))
vi.mock('../shell/WorkspaceCollections', () => ({
  useWorkspaceCollections: () => ({ openMemory: runtime.openMemory }),
}))

import type { ActivityTimelineItem } from '@/features/chat/activity/chatRenderParts'
import { MessagePresentationScope } from '@/features/chat/activity/messagePresentationState'
import { resetHistoryImageReadbackCacheForTests, ToolCallImageOwnerContext } from '@/features/chat/attachments/historyImageReadback'
import { resetTimelineThumbnailCacheForTests, TimelineImage } from '@/features/chat/attachments/TimelineImage'
import { resetWorkspaceImagePreviewCacheForTests } from '@/features/chat/attachments/workspaceImagePreviewCache'
import { ExtensionRegistryProvider } from '@/features/extensions/ExtensionRegistry'
import { resetImageCanvasStateForTests } from '@/features/image-canvas/imageCanvasState'
import { I18nProvider, useI18n } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { ProjectMemoryActivity, ProjectMemoryFileLink } from './ProjectMemoryActivity'
import { PrototypeActivityPart, PrototypeActivityRun } from './PrototypeActivity'
import { PluginManagementActions } from './PrototypePluginActions'
import { sessionImagePreview } from './test-support/session-image-preview.fixture'
import { MeasuredTranscriptRegion, TranscriptRegionWindowContext, TranscriptSurfaceVisibleContext } from './TranscriptRegionWindow'

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
  }
  expect(predicate()).toBe(true)
}

function LocaleSwitch() {
  const { setLocalePreference } = useI18n()
  return <button type="button" data-switch-en onClick={() => void setLocalePreference('en-US')}>English</button>
}

describe('PrototypeActivity timeline, diagnostics, and turn errors', () => {
  const turnError = (code: string, message: string) => ({
    type: 'turn-error' as const, key: 'turn-error', error: { source: 'bridge' as const, code, message, occurredAt: 1 },
  })
  let container: HTMLDivElement, root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {} })
    runtime.tasks = []; runtime.workflows = []
    runtime.openAgentTask.mockReset(); runtime.openStageWorkflow.mockReset(); runtime.openMemory.mockReset()
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('exports tool and turn failure diagnostics inside expanded host-defect rows without exposing collapsed capsules or private arguments', async () => {
    const save = vi.fn().mockResolvedValue('cancelled')
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', exportDiagnostics: save })
    const call: ToolCall = {
      name: 'skills_read', id: 'call', arguments: { id: 'private-name' }, result: 'private-result', status: 'failed',
      providerToolCallRef: { schemaVersion: 1, authority: 'host-provider-transcript', protocol: 'openai-compatible', transcriptKey: 'key', turnSequence: 2, toolCallId: 'call' },
    }
    const draw = async (toolCall: ToolCall) => act(async () => root.render(<I18nProvider><PrototypeActivityRun sessionId="session" items={[{ type: 'tool-call', key: 'skill', toolCall }]} /></I18nProvider>))
    await draw(call)
    const button = () => container.querySelector<HTMLButtonElement>('.hbs-diagnostic-export')
    const fold = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    // Collapsed activity summary stays clean without a warning export capsule
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    expect(button()).toBeNull()
    await act(async () => fold.click())
    expect(fold.getAttribute('aria-expanded')).toBe('true')
    expect(button()).toBeTruthy()
    await act(async () => button()!.click())
    expect(save).toHaveBeenCalledWith({ kind: 'tool', tool: 'skills_read', sessionId: 'session', callId: 'call', transcriptKey: 'key', modelTurn: 2 })
    expect(save).toHaveBeenCalledTimes(1)
    await draw({ ...call, displayJson: '{"settlement":"cancelled_before_execution"}' })
    expect(button()).toBeNull()
    await draw({ ...call, status: 'completed' })
    expect(button()).toBeNull()

    save.mockResolvedValue('saved')
    const part = turnError('provider_http_429', 'private body')
    await act(async () => root.render(<I18nProvider><PrototypeActivityPart sessionId="s" part={{ ...part, error: { ...part.error, messageId: 'a' } }} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.textContent).not.toContain('private body')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
    expect(container.querySelector('[role="dialog"] pre')?.textContent).toContain('private body')
    await act(async () => container.querySelector<HTMLButtonElement>('.hbs-diagnostic-export')!.click())
    expect(save).toHaveBeenCalledWith({ kind: 'turn', sessionId: 's', messageId: 'a', httpStatus: 429 })
  })

  it('copies the distinct diagnostic fields, without exposing export on a cancelled turn', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const save = vi.fn()
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', exportDiagnostics: save })
    vi.stubGlobal('navigator', { clipboard: { writeText }, languages: ['zh-CN'] })
    const code = 'hbs_permission_cancelled'
    const part = turnError(code, code)
    await act(async () => root.render(<I18nProvider><PrototypeActivityPart part={{ ...part, error: { ...part.error, retryError: 'retry cancelled' } }} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
    expect(container.querySelector('[role="dialog"] pre')?.textContent).toBe(code + '\nretry cancelled')
    expect(container.querySelector('.hbs-diagnostic-export')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="复制原因"]')!.click())
    expect(writeText).toHaveBeenCalledExactlyOnceWith(code + '\nretry cancelled')
    expect(save).not.toHaveBeenCalled()
  })

  it('windows a 120-step expanded run, restores all steps when unwindowed, and preserves inner rail scroll position', async () => {
    const tracked = new Set<Element>()
    const observers: Array<(entries: Array<{ target: Element; isIntersecting: boolean; rootBounds?: DOMRectReadOnly | null }>) => void> = []
    const intersect = (entries: Array<{ target: Element; isIntersecting: boolean; rootBounds?: DOMRectReadOnly | null }>) => {
      for (const callback of observers) callback(entries)
    }
    let measure: (entries: Array<{ target: Element; borderBoxSize: Array<{ blockSize: number }> }>) => void = () => {}
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: Array<{ target: Element; isIntersecting: boolean; rootBounds?: DOMRectReadOnly | null }>) => void) { observers.push(callback) }
      observe(target: Element) { tracked.add(target) }
      unobserve(target: Element) { tracked.delete(target) }
      disconnect() { tracked.clear() }
    })
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: typeof measure) { measure = callback }
      observe() {}; unobserve() {}; disconnect() {}
    })
    const items = Array.from({ length: 120 }, (_, index) => ({
      type: 'tool-call' as const, key: String(index),
      toolCall: { id: String(index), name: 'example_action', status: 'completed' as const, arguments: {}, result: String(index) },
    }))
    const draw = (windowed: boolean) => act(async () => root.render(
      <I18nProvider><div data-hbs-msgscroll=""><TranscriptRegionWindowContext.Provider value={windowed}><PrototypeActivityRun items={items} /></TranscriptRegionWindowContext.Provider></div></I18nProvider>,
    ))
    await draw(true)
    await act(async () => container.querySelector('button')!.click())
    const [first, last] = [[...tracked][0]!, [...tracked].at(-1)!]
    expect(tracked.size).toBe(15)
    await act(async () => intersect([{ target: first, isIntersecting: true }]))
    expect(container.querySelectorAll('.hbs-activity-step')).toHaveLength(8)
    measure([{ target: first, borderBoxSize: [{ blockSize: 348 }] }])
    await act(async () => intersect([{ target: first, isIntersecting: false }, { target: last, isIntersecting: true }]))
    expect((first as HTMLElement).style.height).toBe('348px')
    expect(last.querySelectorAll('.hbs-activity-step')).toHaveLength(8)
    expect(container.querySelectorAll('.hbs-activity-step')).toHaveLength(8)
    await draw(false)
    expect(container.querySelectorAll('.hbs-activity-step')).toHaveLength(120)

    // MeasuredTranscriptRegion restores inner activity rail scrollTop on re-entry
    tracked.clear()
    const drawRegion = (surfaceVisible: boolean) => act(async () => root.render(
      <I18nProvider><div data-hbs-msgscroll=""><TranscriptSurfaceVisibleContext.Provider value={surfaceVisible}><TranscriptRegionWindowContext.Provider value>
        <MeasuredTranscriptRegion name="settled-part" estimate={300}>{() => <div data-hbs-activity-scroll="">Steps</div>}</MeasuredTranscriptRegion>
      </TranscriptRegionWindowContext.Provider></TranscriptSurfaceVisibleContext.Provider></div></I18nProvider>,
    ))
    await drawRegion(true)
    const regionTarget = [...tracked][0]!
    const rail = () => container.querySelector<HTMLElement>('[data-hbs-activity-scroll]')
    await act(async () => intersect([{ target: regionTarget, isIntersecting: true }]))
    rail()!.scrollTop = 520
    await act(async () => intersect([{ target: regionTarget, isIntersecting: false }]))
    expect(rail()).toBeNull()
    await act(async () => intersect([{ target: regionTarget, isIntersecting: true }]))
    expect(rail()!.scrollTop).toBe(520)

    // Hidden surface or zero-rect rootBounds must park the mounted region without unmounting it
    await drawRegion(false)
    await act(async () => intersect([{ target: regionTarget, isIntersecting: false }]))
    expect(rail()).not.toBeNull()
    await drawRegion(true)
    await act(async () => intersect([{ target: regionTarget, isIntersecting: false, rootBounds: { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0, x: 0, y: 0, toJSON: () => ({}) } }]))
    expect(rail()).not.toBeNull()
  })

  it('expands consecutive completed MCP calls, animates live icon transitions, and keeps program children with parent markers', async () => {
    const make = (id: string, toolName: string): ToolCall => ({
      id, name: 'mcp_' + 'a'.repeat(32), status: 'completed', arguments: {},
      displayJson: JSON.stringify({ mcp: { serverId: 'index', serverName: 'Codegraph', toolName } }), result: id,
    })
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun items={[make('first', 'lookup'), make('second', 'lookup'), make('third', 'inspect')].map((toolCall) => ({ type: 'tool-call' as const, key: toolCall.id, toolCall }))} /></I18nProvider>))
    await act(async () => container.querySelector('button')!.click())
    const batch = Array.from(container.querySelectorAll<HTMLElement>('.hbs-activity-step')).find((row) => row.textContent?.includes('Codegraph lookup · 2 次调用'))!
    expect(batch).toBeTruthy(); expect(container.textContent).toContain('Codegraph · inspect')
    await act(async () => batch.click())
    expect(Array.from(container.querySelectorAll('.hbs-activity-step')).filter((row) => row.textContent?.includes('Codegraph · lookup'))).toHaveLength(2)

    const drawIcon = (name: string, status: ToolCall['status']) => act(async () => root.render(<I18nProvider><PrototypeActivityRun key="icon" items={[{ type: 'tool-call', key: 'a', toolCall: { id: 'a', status, name, arguments: {} } }]} /></I18nProvider>))
    await drawIcon('skills_read', 'running')
    expect(container.querySelector('.hbs-activity-icon-enter')).toBeNull()
    expect(container.querySelector('.hbs-activity-icon-breathe')).not.toBeNull()
    await drawIcon('configure_provider', 'running')
    expect(container.querySelector('.hbs-activity-icon-enter')).not.toBeNull()
    await drawIcon('configure_provider', 'completed')
    expect(container.querySelector('.hbs-activity-icon-enter, .hbs-activity-icon-breathe')).toBeNull()

    // Slides in first tool after live thinking without remounting the fold button
    const thought = { type: 'thinking' as const, content: 'Planning', inline: true, key: 't' }
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="slide" streaming items={[thought]} /></I18nProvider>))
    const btn = container.querySelector('button')
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="slide" streaming items={[thought, { type: 'tool-call', key: 's', toolCall: { id: 's', name: 'skills_read', arguments: { id: 'docs' }, status: 'running' } }]} /></I18nProvider>))
    expect(container.querySelector('button')).toBe(btn)
    expect(container.querySelector('.hbs-activity-icon-enter')).not.toBeNull()

    // Program child retains parentCallId marker
    const child: ToolCall = { id: 'child', parentCallId: 'program', name: 'read', arguments: { path: 'a.txt' }, status: 'completed', result: 'Read.' }
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="child" items={[{ type: 'tool-call', key: child.id, toolCall: child }]} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    await act(async () => (container.querySelector('button[aria-expanded="false"][data-hbs-tooltip="展开这一段的工具记录"]') as HTMLElement).click())
    expect(container.querySelector('[data-parent-tool-call-id="program"]')).not.toBeNull()
    expect(container.textContent).toContain('a.txt')
  })

  it('animates native tasks and workflows, aggregates failed child tasks, and keeps one workflow card outside the fold', async () => {
    const task: AgentTask = {
      id: 'task', rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: 'spawn', childSessionId: 'child',
      title: 'Inspect terminal input', prompt: 'Inspect', provider: 'xai', createdAt: 1, updatedAt: 1, revision: 1,
      executions: [{ id: 'execution', requestId: 'request', prompt: 'Inspect', status: 'running', createdAt: 1 }],
    }
    const call: ToolCall = { id: 'spawn', name: 'dispatch_agent_task', arguments: { title: task.title, prompt: task.prompt }, status: 'completed', result: JSON.stringify({ ok: true, data: { task } }) }
    const items = [{ type: 'tool-call' as const, key: call.id, toolCall: call }]
    runtime.tasks = [task]
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun sessionId="root" items={items} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelector('.hbs-activity-sweep')).not.toBeNull()
    await act(async () => (container.querySelector('[role="button"]') as HTMLElement).click())
    expect(runtime.openAgentTask).toHaveBeenCalledWith(task)
    runtime.tasks = [{ ...task, executions: [{ ...task.executions[0], status: 'waiting', waitReason: 'approval' }] }]
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun sessionId="root" items={items} /></I18nProvider>))
    expect(container.querySelector('.hbs-activity-sweep')).toBeNull(); expect(container.textContent).toContain('等待审批')
    runtime.tasks = [{ ...task, executions: [{ ...task.executions[0], status: 'completed' }] }]
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun sessionId="root" items={items} /></I18nProvider>))
    expect(container.textContent).toContain('已完成')

    // Failed child aggregate
    const pair: AgentTask[] = ['a', 'b'].map((id, index) => ({
      id, rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: `spawn-${id}`, childSessionId: `child-${id}`,
      title: `Inspect ${id}`, prompt: 'Inspect', provider: 'xai', createdAt: 1, updatedAt: 2, revision: 1,
      executions: [{ id: `execution-${id}`, requestId: id, prompt: 'Inspect', status: index === 0 ? 'completed' : 'failed', createdAt: 1 }],
    }))
    runtime.tasks = pair
    const calls: ToolCall[] = pair.map((t) => ({ id: t.spawnCallId, name: 'dispatch_agent_task', arguments: { title: t.title, prompt: t.prompt }, status: 'completed', result: JSON.stringify({ ok: true, data: { task: t } }) }))
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="agg" sessionId="root" items={[{ type: 'tool-group', key: 'delegated', toolCalls: calls }]} /></I18nProvider>))
    expect(container.textContent).toContain('已派出 2 项子任务 · 1 项失败')
    await act(async () => container.querySelector('button')!.click())
    const failed = [...container.querySelectorAll<HTMLElement>('.hbs-activity-step')].find((el) => el.textContent?.includes('Inspect b'))!
    expect(failed.textContent).toContain('失败')
    await act(async () => failed.click())
    expect(runtime.openAgentTask).toHaveBeenCalledWith(pair[1])

    // Workflow pause vs user wait + single compact chat card + V2 task.ref receipt without duplicate title
    const workflow: StageWorkflow = {
      id: 'workflow', rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: 'launch',
      definition: { title: 'Review then summarize', nodes: [{ id: 'node', title: 'Inspect', prompt: 'Inspect', dependsOn: [] }] },
      nodes: [{ id: 'node', status: 'running', attempts: [] }], status: 'paused', createdAt: 1, updatedAt: 1, revision: 1,
    }
    runtime.workflows = [workflow]
    const launched: ToolCall = { id: 'launch', name: 'start_workflow', arguments: { title: workflow.definition.title }, status: 'completed', result: JSON.stringify({ ok: true, data: { task: { ref: workflow.id, revision: 1, receipt: 'accepted' } } }) }
    await act(async () => root.render(<I18nProvider><MemoryRouter><PrototypeActivityRun key="wf-v2" sessionId="root" items={[{ type: 'thinking', key: 'thinking', content: 'Inspect in parallel', inline: true }, { type: 'tool-call', key: 'launch', toolCall: launched }]} /></MemoryRouter></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.textContent).toContain('已思考')
    expect(container.textContent?.split(workflow.definition.title).length).toBe(2)

    const observed: ToolCall = { id: 'read-workflow', name: 'inspect_workflows', arguments: { workflow_id: workflow.id, timeout_ms: 0 }, status: 'completed', result: JSON.stringify({ ok: true, data: { workflow } }) }
    const wfItems = [{ type: 'thinking' as const, key: 'thinking', content: 'Inspect in parallel', inline: true }, { type: 'tool-group' as const, key: 'group', toolCalls: [launched, observed] }]
    await act(async () => root.render(<I18nProvider><MemoryRouter><PrototypeActivityRun key="wf" sessionId="root" items={wfItems} /></MemoryRouter></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelector('.hbs-activity-sweep')).not.toBeNull()
    expect(container.querySelectorAll('[data-density="chat"]')).toHaveLength(1)
    runtime.workflows = [{ ...workflow, status: 'cancelled', nodes: [{ ...workflow.nodes[0], status: 'cancelled' }] }]
    await act(async () => root.render(<I18nProvider><MemoryRouter><PrototypeActivityRun key="wf" sessionId="root" items={wfItems} /></MemoryRouter></I18nProvider>))
    expect(container.querySelector('[data-density="chat"]')).toBeNull()
    expect(container.textContent).toContain('已停止')
  })

  it('labels runtime turn errors accurately in zh-CN and en-US without inventing guidance', async () => {
    const part = turnError('browser_presentation_failed', 'The browser view could not confirm that the page was displayed.')
    await act(async () => root.render(<I18nProvider><LocaleSwitch /><PrototypeActivityPart part={part} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    const notice = container.querySelector('[role="alert"]')!
    expect(notice.querySelector('strong')?.textContent).toBe('系统错误')
    expect(notice.querySelector('p')?.textContent).toBe(part.error.message)
    expect(notice.getAttribute('data-error-source')).toBe('bridge')
    expect(notice.getAttribute('data-error-code')).toBe(part.error.code)
    expect(notice.textContent).not.toContain('任务面板')

    await act(async () => container.querySelector<HTMLButtonElement>('[data-switch-en]')!.click())
    expect(container.querySelector('[role="alert"] strong')?.textContent).toBe('System error')
    expect(container.querySelector('[role="alert"] p')?.textContent).toBe(part.error.message)

    await act(async () => root.render(<I18nProvider><PrototypeActivityPart key="other" part={turnError('chat_dispatch_internal_error', 'The chat dispatch failed before a terminal result was produced.')} /></I18nProvider>))
    expect(container.querySelector('[role="alert"] p')?.textContent).toBe('The chat dispatch failed before a terminal result was produced.')
  })

  it('shows specific 429 guidance in both languages and keeps the upstream diagnostic', async () => {
    const draw = (code: string) => act(async () => root.render(<I18nProvider><LocaleSwitch />
      <PrototypeActivityPart part={turnError(code, 'Upstream detail')} />
    </I18nProvider>))
    const guidance = async () => {
      expect(container.querySelector('[role="dialog"]')).toBeNull()
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
      return container.querySelector('[role="dialog"] p')?.textContent
    }
    await draw('provider_concurrency_http_429')
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('并发')
    expect(await guidance()).toContain('并发')
    expect(container.querySelector('[role="dialog"] pre')?.textContent).toContain('Upstream detail')
    expect(container.querySelector('.provider-incomplete__retry button')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[data-switch-en]')!.click())
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/concurrent/iu)
    for (const [reason, hint] of [['rpm', 'RPM'], ['tpm', 'TPM'], ['tpd', 'daily'], ['throughput', 'RPM'],
      ['account_limit', 'quota'], ['burst', 'gradually'], ['usage_paused', 'paused']]) {
      await draw(`provider_${reason}_http_429`)
      expect(await guidance()).toContain(hint)
    }
    await draw('openai_compatible_http_429')
    expect(await guidance()).toContain('Wait before retrying')
  })

  it('explains expired provider sessions in both languages while preserving the original error', async () => {
    const part = turnError('provider_session_expired_http_410', 'The upstream provider is offline.')
    const draw = (code: string) => act(async () => root.render(<I18nProvider><LocaleSwitch />
      <PrototypeActivityPart sessionId="s" canRetry part={{ ...part, error: { ...part.error, code, messageId: 'a' } }} />
    </I18nProvider>))
    await draw(part.error.code)
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelector('[role="alert"] p')?.textContent).toMatch(/新建会话.*分叉/u)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
    expect(container.querySelector('[role="dialog"] p')?.textContent).toMatch(/新建会话.*分叉.*X-Session-ID/u)
    expect(container.querySelector('[role="dialog"] pre')?.textContent).toContain(part.error.message)
    expect(container.querySelector('.provider-incomplete__retry')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[role="dialog"] .hbs-detail-close')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[data-switch-en]')!.click())
    expect(container.querySelector('[role="alert"] p')?.textContent).toMatch(/new conversation.*fork/u)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click())
    expect(container.querySelector('[role="dialog"] p')?.textContent).toMatch(/new conversation.*fork.*X-Session-ID/u)
    await draw('openai_compatible_http_410')
    expect(container.querySelector('[role="alert"] p')?.textContent).toBe(part.error.message)
    expect(container.querySelector('.provider-incomplete__retry')).not.toBeNull()
  })

  it('keeps browser page references inside expanded details and manages live browser frame lifecycle', async () => {
    const closedCall: ToolCall = { id: 'browser-call', name: 'browser', arguments: { action: 'snapshot' }, status: 'completed', displayJson: JSON.stringify({ browser: { action: 'snapshot', pages: [{ engine: 'embedded', tabId: 'closed-tab' }] } }) }
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun items={[{ type: 'tool-call', key: closedCall.id, toolCall: closedCall }]} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.textContent).not.toContain('原页面已关闭')
    await act(async () => container.querySelector('button')!.click())
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.textContent).toContain('原页面已关闭')

    const { acceptBrowserPageState } = await import('@/features/browser/browserPageState')
    const { getBrowserWorkbenchState } = await import('@/features/browser/browserWorkbenchBridge')
    const empty = await getBrowserWorkbenchState()
    const target = { engine: 'embedded', tabId: 'controlled' } as const
    const owner = { sessionId: 'chat', turnId: 'turn', callId: 'browse' }
    const tab = { id: target.tabId, sessionId: 'chat', workspaceId: null, url: 'https://example.test/', title: 'Example', loading: false, zoomFactor: 1, canGoBack: false, canGoForward: false, lastError: null, updatedAt: 1, documentRevision: 2 }
    const getFrame = vi.fn().mockResolvedValue({ target, documentRevision: 2, dataUrl: 'data:image/png;base64,AAAA' })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', browserWorkbenchGetPageFrame: getFrame })
    const draw = async (status: ToolCall['status']) => {
      const call: ToolCall = { id: owner.callId, name: 'browser', arguments: { action: 'click' }, status }
      await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="live-browser" sessionId="chat" items={[{ type: 'tool-call', key: call.id, toolCall: call }]} /></I18nProvider>))
      await act(async () => { await vi.dynamicImportSettled() })
    }
    await draw('running')
    await act(async () => acceptBrowserPageState({ ...empty, revision: 2, tabs: [{ ...tab, control: { owner, phase: 'running', revision: 1 } }] }))
    const card = () => container.querySelector('[data-hbs-browser-card]')
    expect(card()?.textContent).toContain('正在点击页面元素')
    expect(card()?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(getFrame).toHaveBeenCalledExactlyOnceWith({ target, activityKey: expect.any(String) })
    await act(async () => acceptBrowserPageState({ ...empty, revision: 2, tabs: [{ ...tab, control: { owner, phase: 'paused', revision: 2 } }] }))
    expect(card()?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    await act(async () => acceptBrowserPageState({ ...empty, revision: 2, tabs: [{ ...tab, control: { owner, phase: 'ended', revision: 3 } }] }))
    expect(card()?.querySelector('.hbs-browser-thumb')?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    let finish!: (image: unknown) => void
    getFrame.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    await act(async () => acceptBrowserPageState({ ...empty, revision: 3, tabs: [{ ...tab, documentRevision: 3, control: { owner, phase: 'running', revision: 1 } }] }))
    expect(card()?.querySelector('img')).toBeNull()
    await act(async () => acceptBrowserPageState({ ...empty, revision: 4, tabs: [{ ...tab, privatePage: true, control: { owner, phase: 'running', revision: 1 } }] }))
    expect(container.textContent).not.toContain('Example')
    await act(async () => acceptBrowserPageState({ ...empty, revision: 5, tabs: [{ ...tab, control: { owner, phase: 'human', revision: 2 } }] }))
    await act(async () => finish({ target, documentRevision: 3, dataUrl: 'data:image/jpeg;base64,BBBB' }))
    expect(card()?.querySelector('img')).toBeNull(); expect(card()?.textContent).toContain('继续 AI')
    await act(async () => acceptBrowserPageState({ ...empty, revision: 6, tabs: [{ ...tab, control: { owner, phase: 'ended', revision: 3 } }] }))
    await draw('completed')
    expect(card()?.getAttribute('data-hbs-browser-card')).toBe('settled')
    expect(card()?.textContent).toContain('Example'); expect(card()?.querySelector('img')).toBeNull()
    expect(card()?.querySelector('.hbs-browser-card-controls')).toBeNull()

    // Multi-tab convergence into one card with tab pills + flicker-free same-document call handoff
    const tab2 = { ...tab, id: 'tab-2', title: 'Bilibili Video', documentRevision: 2 }
    const ownerPtc1 = { sessionId: 'chat', turnId: 'turn-ptc', callId: 'ptc-1' }
    const ownerPtc2 = { sessionId: 'chat', turnId: 'turn-ptc', callId: 'ptc-2' }
    getFrame.mockResolvedValueOnce({ target: { engine: 'embedded', tabId: 'tab-2' }, documentRevision: 2, dataUrl: 'data:image/png;base64,CCCC' })
    const scriptCall: ToolCall = { id: 'prog-live', name: 'run_tool_script', arguments: { title: '切换并核对视频', code: 'return 1' }, status: 'running' }
    const tab1Ref: ToolCall = { id: 'ptc-0', parentCallId: 'prog-live', name: 'browser', arguments: { action: 'snapshot' }, status: 'completed', displayJson: JSON.stringify({ browser: { action: 'snapshot', pages: [target] } }) }
    const tab2Call1: ToolCall = { id: 'ptc-1', parentCallId: 'prog-live', name: 'browser', arguments: { action: 'click' }, status: 'running', displayJson: JSON.stringify({ browser: { action: 'click', pages: [{ engine: 'embedded', tabId: 'tab-2' }] } }) }
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="multi-tab" sessionId="chat" streaming items={[{ type: 'tool-group', key: 'multi', toolCalls: [scriptCall, tab1Ref, tab2Call1] }]} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    await act(async () => acceptBrowserPageState({ ...empty, revision: 7, tabs: [tab, { ...tab2, control: { owner: ownerPtc1, phase: 'running', revision: 1 } }] }))
    expect(container.querySelectorAll('[data-hbs-browser-card]')).toHaveLength(1)
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2)
    expect(card()?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,CCCC')
    // Next PTC sub-call on the same documentRevision keeps previous frame visible while next getFrame is pending
    let resolveNext!: (image: unknown) => void
    getFrame.mockReturnValueOnce(new Promise(resolve => { resolveNext = resolve }))
    await act(async () => acceptBrowserPageState({ ...empty, revision: 8, tabs: [tab, { ...tab2, control: { owner: ownerPtc2, phase: 'running', revision: 2 } }] }))
    expect(container.querySelectorAll('[data-hbs-browser-card]')).toHaveLength(1)
    expect(card()?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,CCCC')
    await act(async () => resolveNext({ target: { engine: 'embedded', tabId: 'tab-2' }, documentRevision: 2, dataUrl: 'data:image/png;base64,DDDD' }))
    expect(card()?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,DDDD')
    // Clicking the first tab pill switches the displayed tab inside the single card
    await act(async () => container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[0]!.click())
    expect(container.querySelectorAll('[data-hbs-browser-card]')).toHaveLength(1)
    expect(card()?.textContent).toContain('Example')
  })

  it('renders structured tool readback, folds >=3 consecutive file reads, controls file_move undo visibility, and bounds expanded scrollers', async () => {
    const starter: ToolCall = { id: 'exec-1', name: 'exec_command', arguments: { cmd: 'npm test -- unit' }, status: 'completed', result: JSON.stringify({ ok: true, toolName: 'exec_command', guidance: 'INTERNAL_PROTOCOL_GUIDANCE', nextAction: 'INTERNAL_NEXT_ACTION', data: { session_id: 11, output: 'PASS suite 1\n', start_offset: 0, next_offset: 13, process_complete: false } }) }
    const poll: ToolCall = { id: 'poll-1', name: 'control_command', arguments: { session_id: 11 }, status: 'completed', result: JSON.stringify({ ok: true, toolName: 'control_command', guidance: 'POLL_GUIDANCE', data: { session_id: 11, output: 'PASS suite 2\n', start_offset: 13, next_offset: 26, exit_code: 0, wall_time_seconds: 1.4, process_complete: true } }) }
    const grepCall: ToolCall = { id: 'grep-1', name: 'grep', arguments: { pattern: 'ContextBar' }, status: 'completed', result: JSON.stringify({ ok: true, guidance: 'GREP_GUIDANCE', data: { matchCount: 2, matches: ['src/ContextBar.tsx:14:export function ContextBar()', 'src/ContextBar.tsx:28:return <div />'] } }) }
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun workspaceRoot="F:/repo" items={[{ type: 'tool-group', key: 'g1', toolCalls: [starter, poll, grepCall] }]} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.textContent).toContain('已运行 npm test -- unit')
    expect(container.textContent).toContain('已搜索 ContextBar')
    expect(container.textContent).not.toContain('control_command')
    await act(async () => (container.querySelector('button[aria-expanded="false"][data-hbs-tooltip="展开这一段的工具记录"]') as HTMLElement).click())
    const steps = [...container.querySelectorAll<HTMLElement>('.hbs-activity-step')]
    expect(steps).toHaveLength(2); expect(steps[1]!.textContent).toContain('2 处匹配')
    await act(async () => steps[0]!.click())
    const readback = container.querySelector('[data-hbs-tool-readback="command"]')!
    expect(readback.textContent).toContain('PASS suite 1\nPASS suite 2')
    expect(readback.textContent).toContain('退出码 0 · 1.4s')
    expect(readback.textContent).not.toContain('INTERNAL_PROTOCOL_GUIDANCE')
    await act(async () => readback.querySelector<HTMLButtonElement>('button[aria-label="查看原始输出"]')!.click())
    expect(container.querySelector('[data-hbs-tool-readback="raw"]')?.textContent).toContain('POLL_GUIDANCE')
    await act(async () => steps[1]!.click())
    expect(container.querySelector('[data-hbs-tool-readback="search"]')?.textContent).toContain('src/ContextBar.tsx')
    expect(container.querySelector('[data-hbs-tool-readback="search"]')?.textContent).not.toContain('GREP_GUIDANCE')

    // 2 reads stay flat; 3 reads fold into sub-row; scroller tracks data-scrolling
    const makeRead = (id: string, path: string): ToolCall => ({ id, name: 'file_read', arguments: { path }, status: 'completed', result: JSON.stringify({ ok: true, data: { path, startLine: 1, endLine: 2, content: 'const a = 1\n' } }) })
    await act(async () => root.render(<I18nProvider><MemoryRouter><PrototypeActivityRun key="three" items={[{ type: 'thinking', key: 't1', content: 'Reviewing layout.', inline: true }, { type: 'tool-group', key: 'three', toolCalls: [makeRead('r1', 'src/one.ts'), makeRead('r2', 'src/two.ts'), makeRead('r3', 'src/three.ts')] }]} /></MemoryRouter></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    const scroller = container.querySelector<HTMLElement>('[data-hbs-activity-scroll]')!
    expect(scroller.classList.contains('hbs-activity-scroll')).toBe(true)
    vi.useFakeTimers()
    await act(async () => scroller.dispatchEvent(new Event('scroll', { bubbles: false })))
    expect(scroller.getAttribute('data-scrolling')).toBe('true')
    await act(async () => vi.advanceTimersByTime(350))
    expect(scroller.getAttribute('data-scrolling')).toBeNull()
    vi.useRealTimers()
    const subStep = container.querySelector<HTMLElement>('.hbs-activity-step')!
    expect(subStep.textContent).toContain('已读取 3 个文件')
    expect(container.textContent).not.toContain('three.ts')
    await act(async () => subStep.click())
    expect(container.textContent).toContain('three.ts')

    // Collapsed and streaming activity headers hide undo buttons; expanded details retain per-step undo
    const batchResult = (changeId: string) => ({ schemaVersion: 1, kind: 'file-operations', action: 'move', status: 'completed', changeId, sessionId: 'root', items: [{ operation: 'move', path: `${changeId}.md`, destinationPath: `moved-${changeId}.md`, state: 'completed' }] })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readFileBatch: vi.fn(async ({ changeId }: { changeId: string }) => batchResult(changeId)), onFileBatchChanged: () => () => {}, undoFileBatch: vi.fn() })
    const moveCall = (id: string, changeId: string): ToolCall => ({ id, name: 'file_move', arguments: {}, status: 'completed', result: JSON.stringify(batchResult(changeId)) })
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="multi-move" items={[{ type: 'tool-group', key: 'multi', toolCalls: [moveCall('m1', 'chg-1'), moveCall('m2', 'chg-2'), moveCall('m3', 'chg-3')] }]} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '撤销')).toHaveLength(0)
    await act(async () => (container.querySelector('button[aria-expanded="false"][data-hbs-tooltip="展开这一段的工具记录"]') as HTMLElement).click())
    await act(async () => { await vi.dynamicImportSettled() })
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '撤销')).toHaveLength(3)
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="single-move" items={[{ type: 'tool-group', key: 'single', toolCalls: [makeRead('r-1', 'README.md'), moveCall('m-only', 'chg-only')] }]} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelector('[data-hbs-activity-trailing]')).toBeNull()
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '撤销')).toHaveLength(0)
    await act(async () => (container.querySelector('button[aria-expanded="false"][data-hbs-tooltip="展开这一段的工具记录"]') as HTMLElement).click())
    await act(async () => { await vi.dynamicImportSettled() })
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '撤销')).toHaveLength(1)
    // Standalone single file_move keeps undo hidden while collapsed and reveals it on expand
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="solo-move" items={[{ type: 'tool-call', key: 'solo', toolCall: moveCall('m-solo', 'chg-solo') }]} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '撤销')).toHaveLength(0)
    await act(async () => (container.querySelector('[role="button"][aria-expanded="false"]') as HTMLElement).click())
    await act(async () => { await vi.dynamicImportSettled() })
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '撤销')).toHaveLength(1)
    // Streaming live activity header never displays trailing undo buttons
    const runningRead: ToolCall = { id: 'r-live', name: 'read_file', arguments: { path: 'live.ts' }, status: 'running' }
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="streaming-move" streaming items={[{ type: 'tool-group', key: 'stream', toolCalls: [moveCall('m-prev', 'chg-prev'), runningRead] }]} /></I18nProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelector('[data-hbs-activity-trailing]')).toBeNull()
    expect([...container.querySelectorAll('button')].filter((b) => b.textContent === '撤销')).toHaveLength(0)
  })
})

describe('ProjectMemoryActivity & PluginManagementActions', () => {
  let container: HTMLDivElement, root: Root, currentPath = ''
  const listeners = new Set<(snapshot: ExtensionsSnapshot) => void>()
  function LocationProbe() { currentPath = useLocation().pathname + useLocation().search; return null }
  const installedPomodoro = (enabled = true): InstalledExtension => ({
    id: 'ext-pomodoro', packageId: 'local.pomodoro-note', name: '番茄钟便笺', version: '0.1.0', enabled,
    installedAt: '2026-11-18T00:00:00.000Z', source: 'local', managedAuthoringSource: true,
    contributes: { actions: [{ id: 'open', label: '番茄钟便笺', placement: 'activity-bar', command: { type: 'open-app', appId: 'main' } }], apps: [{ id: 'main', title: '番茄钟便笺', entry: 'ui/index.html', placement: 'workspace' }], settings: [], themes: [] },
    settings: {}, bundledCapabilities: { skills: false, mcp: false },
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    currentPath = ''; listeners.clear(); runtime.openMemory.mockReset()
    vi.stubGlobal('workbench', {
      getLocalePreference: vi.fn().mockResolvedValue('zh-CN'),
      extensionsList: vi.fn().mockResolvedValue({ ok: true, value: { extensions: [installedPomodoro(true)] } }),
      onExtensionsChanged: (listener: (snapshot: ExtensionsSnapshot) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  it('opens retained project memory, stays quiet for normal statuses, and surfaces unavailable read failures', async () => {
    const memory = { workspaceId: 'project-b', workspacePath: 'D:\\other-project', relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready', sourceVersion: 'sha256:old-snapshot' }
    await act(async () => root.render(<I18nProvider><ProjectMemoryFileLink source={{ workspacePath: memory.workspacePath, relativePath: PROJECT_MEMORY_RELATIVE_PATH }} /></I18nProvider>))
    await act(async () => [...container.querySelectorAll('button')].find((i) => i.textContent === '打开当前文件')!.click())
    expect(runtime.openMemory).toHaveBeenCalledWith({ workspacePath: memory.workspacePath, relativePath: PROJECT_MEMORY_RELATIVE_PATH })
    for (const status of ['ready', 'missing', 'disabled'] as const) {
      await act(async () => root.render(<I18nProvider><ProjectMemoryActivity value={{ ...memory, status }} /></I18nProvider>))
      expect(container.textContent).toBe('')
    }
    await act(async () => root.render(<I18nProvider><ProjectMemoryActivity value={{ ...memory, status: 'unavailable', reason: 'permission denied' }} /></I18nProvider>))
    expect(container.textContent).toContain('未能读取记忆')
    await act(async () => container.querySelector('button')!.click())
    expect(container.textContent).toContain('permission denied')
  })

  it('navigates extension open capsules, disables on extension toggle, and routes marketplace catalog install capsules', async () => {
    const localCall: ToolCall = {
      id: 'call-install', name: 'manage_plugins', status: 'completed', arguments: { action: 'install', source: { kind: 'local', path: 'C:/managed/pomodoro/src' } },
      result: JSON.stringify({ status: 'completed', saved: true, installation: { installationId: 'ext-pomodoro', packageId: 'local.pomodoro-note', name: '番茄钟便笺', version: '0.1.0', enabled: true, components: { skills: 0, mcp: false, apps: 1, themes: 0 }, apps: [{ id: 'main', title: '番茄钟便笺', placement: 'workspace' }], diagnostics: [] } }),
    }
    await act(async () => root.render(<I18nProvider><MemoryRouter initialEntries={['/chat']}><ExtensionRegistryProvider><LocationProbe /><PluginManagementActions call={localCall} /></ExtensionRegistryProvider></MemoryRouter></I18nProvider>))
    const btn = container.querySelector('button')!
    expect(btn.textContent).toContain('打开 番茄钟便笺'); expect(btn.disabled).toBe(false)
    await act(async () => btn.click())
    expect(currentPath).toBe('/apps/ext-pomodoro/main')
    await act(async () => { for (const listener of listeners) listener({ extensions: [installedPomodoro(false)] }) })
    expect(container.querySelector('button')?.disabled).toBe(true)

    const catalogCall: ToolCall = {
      id: 'call-catalog', name: 'manage_plugins', status: 'completed', arguments: { action: 'install', catalogId: 'firecrawl' },
      result: JSON.stringify({ status: 'completed', saved: true, catalogInstall: { catalogId: 'firecrawl', name: 'Firecrawl', authMode: 'oauth', serverIds: ['srv-firecrawl'], needsAuthServerId: 'srv-firecrawl' } }),
    }
    await act(async () => root.render(<I18nProvider><MemoryRouter initialEntries={['/chat']}><ExtensionRegistryProvider><LocationProbe /><PluginManagementActions call={catalogCall} /></ExtensionRegistryProvider></MemoryRouter></I18nProvider>))
    const buttons = [...container.querySelectorAll('button')]
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['需要登录', '在插件页查看'])
    await act(async () => buttons[0]!.click())
    expect(currentPath).toBe('/plugins?plugin=firecrawl&section=accounts')
    await act(async () => buttons[1]!.click())
    expect(currentPath).toBe('/plugins?plugin=firecrawl')
  })
})

describe('PrototypeArtifactActivity & PrototypeViewImageActivity', () => {
  let container: HTMLDivElement, root: Root

  const makeDeliverArtifactCall = (id: string, artifact: { id: string; kind: 'image' | 'md' | 'doc' | 'web' | 'file'; path: string; name: string; workspacePath?: string; byteLength?: number; lineCount?: number; revision?: string }, turnSequence?: number, transcriptKey?: string): ToolCall => ({
    id, name: 'deliver_artifact', arguments: { path: artifact.path, name: artifact.name }, argumentsJson: JSON.stringify({ path: artifact.path, name: artifact.name }), status: 'completed',
    result: JSON.stringify({ type: 'hbs.artifact_delivery', schemaVersion: 1, artifact: { workspacePath: artifact.kind === 'web' ? undefined : 'E:/凡人修仙传', ...artifact } }),
    ...(turnSequence !== undefined && transcriptKey ? { providerToolCallRef: createProviderToolCallReference({ toolCallId: id, turnSequence, transcriptKey }) } : {}),
  })

  const makeGenerateImageCall = (id: string, options: { title?: string; prompt?: string; path?: string; status?: ToolCall['status']; byteLength?: number; revision?: string; error?: string; turnSequence?: number; transcriptKey?: string }): ToolCall => {
    const status = options.status ?? 'completed'
    const args: Record<string, unknown> = { ...(options.title ? { title: options.title } : {}), ...(options.prompt ? { prompt: options.prompt } : {}) }
    return {
      id, name: 'generate_image', arguments: args, argumentsJson: JSON.stringify(args), status,
      ...(status === 'completed'
        ? { result: JSON.stringify({ type: 'hbs.artifact_delivery', schemaVersion: 1, artifact: { id: `art-${id}`, kind: 'image', name: options.title ?? `${id}.png`, path: options.path ?? `E:/凡人修仙传/generated-images/${id}.png`, workspacePath: 'E:/凡人修仙传', byteLength: options.byteLength ?? 1024, revision: options.revision ?? `rev-${id}` }, mimeType: 'image/png', model: 'gpt-image-2.6-sunburst' }) }
        : status === 'failed' ? { result: JSON.stringify({ ok: false, error: options.error ?? 'provider rate limited' }) } : {}),
      ...(options.turnSequence !== undefined && options.transcriptKey ? { providerToolCallRef: createProviderToolCallReference({ toolCallId: id, turnSequence: options.turnSequence, transcriptKey: options.transcriptKey }) } : {}),
    }
  }

  const makeViewImageCall = (id: string, path: string, status: ToolCall['status'] = 'completed'): ToolCall => ({
    id, name: 'view_image', arguments: { path }, argumentsJson: JSON.stringify({ path }), status,
    ...(status === 'completed' ? { result: JSON.stringify({ ok: true, status: 'completed', capabilityName: 'view_image', data: { ok: true, toolName: 'view_image', data: { byteLength: 2_301_169, width: 941, height: 1672, imageAvailable: true, mediaType: 'image/png' } } }) } : {}),
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    runtime.tasks = []; runtime.workflows = []
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
    resetImageCanvasStateForTests(); resetHistoryImageReadbackCacheForTests(); resetWorkspaceImagePreviewCacheForTests()
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: 'sess-media',
      sessions: [{ id: 'sess-media', title: '媒体活动测试', createdAt: 1, updatedAt: 1, messageCount: 0 }],
      workspaces: [
        { id: 'ws-lore', name: '凡人修仙传', path: 'E:/凡人修仙传', kind: 'main', branch: 'main' },
        { id: 'ws-default', name: 'Default Workspace', path: 'C:/Users/test/Default Workspace', kind: 'main', branch: 'main' },
      ],
      sessionWorktrees: {},
    })
  })
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove()
    useWorkbenchStore.setState(initialState)
    vi.restoreAllMocks(); vi.unstubAllGlobals()
  })

  it('aggregates deliver_artifact images (including access_tool_catalog wrappers) and mixed deliveries into collapsed steps that expand lazily', async () => {
    const readWorkspaceFile = vi.fn().mockResolvedValue({ content: '', byteLength: 1024, mimeType: 'image/png', previewContentBase64: TINY_PNG_BASE64 })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile })
    const transcriptKey = `sha256:${'a'.repeat(64)}`
    const calls: ToolCall[] = [{ id: 'cmd-prep', name: 'exec_command', arguments: { command: 'ls assets' }, status: 'completed', result: JSON.stringify({ ok: true, data: { output: 'ok\n', exit_code: 0 } }), providerToolCallRef: createProviderToolCallReference({ toolCallId: 'cmd-prep', turnSequence: 0, transcriptKey }) }]
    for (let i = 0; i < 9; i += 1) {
      const turnSequence = Math.floor(i / 3) + 1
      const delivery = makeDeliverArtifactCall(`del-${i + 1}`, { id: `art-${i + 1}`, kind: 'image', path: `E:/凡人修仙传/assets/lineup_${i + 1}.png`, name: `${i}. 交付图 ${i + 1}`, byteLength: 1024, revision: `rev-del-${i + 1}` }, turnSequence, transcriptKey)
      if (i >= 6) {
        const parentId = `atc-del-${i + 1}`
        calls.push({ id: parentId, name: 'access_tool_catalog', arguments: { name: 'deliver_artifact', arguments_json: delivery.argumentsJson ?? '{}' }, argumentsJson: JSON.stringify({ name: 'deliver_artifact', arguments_json: delivery.argumentsJson ?? '{}' }), status: 'completed', result: delivery.result, providerToolCallRef: createProviderToolCallReference({ toolCallId: parentId, turnSequence, transcriptKey }) }, { ...delivery, parentCallId: parentId })
      } else calls.push(delivery)
    }
    await act(async () => root.render(<I18nProvider><MemoryRouter><PrototypeActivityRun items={[{ type: 'tool-group', key: 'tg-deliver-9', toolCalls: calls }]} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></MemoryRouter></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    const deliveryStep = Array.from(container.querySelectorAll<HTMLElement>('.hbs-activity-step')).find((el) => el.textContent?.includes('已交付 9 项产出物'))!
    expect(deliveryStep.getAttribute('aria-expanded')).toBe('false')
    expect(readWorkspaceFile).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('工具目录')

    await act(async () => deliveryStep.click())
    expect(container.textContent).not.toContain('hbs.artifact_delivery')
    await waitForCondition(() => container.querySelectorAll('.hbs-view-image-tile__img').length === 9)
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-view-image-tile')!.click())
    await waitForCondition(() => Boolean(document.querySelector('[data-screen-label="图片产出物预览"]')))

    // Mixed image + markdown + web batch
    const mixedItems: ActivityTimelineItem[] = [{ type: 'tool-group', key: 'tg-mixed', toolCalls: [
      makeDeliverArtifactCall('mix-1', { id: 'art-img', kind: 'image', path: 'E:/凡人修仙传/assets/preview.png', name: '成图预览.png', byteLength: 1024, revision: 'rev-img' }),
      makeDeliverArtifactCall('mix-2', { id: 'art-md', kind: 'md', path: 'E:/凡人修仙传/reports/summary.md', name: '角色校对报告.md', byteLength: 4096, lineCount: 88 }),
      makeDeliverArtifactCall('mix-3', { id: 'art-web', kind: 'web', path: 'https://example.com/design-spec', name: '线上设计稿链接' }),
    ] }]
    await act(async () => root.render(<I18nProvider><MemoryRouter><PrototypeActivityRun key="mixed" items={mixedItems} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></MemoryRouter></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    const batchStep = Array.from(container.querySelectorAll<HTMLElement>('.hbs-activity-step')).find((el) => el.textContent?.includes('已交付 3 项产出物'))!
    await act(async () => batchStep.click())
    await waitForCondition(() => container.querySelectorAll('.hbs-view-image-tile__img').length === 1)
    expect(container.querySelector('[data-hbs-artifact-image-strip="1"]')).not.toBeNull()
    expect(container.querySelector<HTMLAnchorElement>('a[href="https://example.com/design-spec"]')).not.toBeNull()
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.includes('角色校对报告.md'))).toBe(true)
  })

  it('keeps failed generate_image steps standalone with named error readback, groups successes, and falls back to history snapshots on ENOENT', async () => {
    const readWorkspaceFile = vi.fn().mockImplementation(async (_ws: string, relPath: string) => {
      if (relPath.includes('draft_deleted')) throw new Error('ENOENT: file deleted')
      return { content: '', byteLength: 1024, mimeType: 'image/png', previewContentBase64: TINY_PNG_BASE64 }
    })
    const thumbnailSrc = 'hbs-media://preview/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/session-image-thumbnail'
    const readHistoryImagePreviews = vi.fn().mockResolvedValue([{ index: 0, name: '方案A背视图.png', mimeType: 'image/png', byteLength: 2048, digest: 'b'.repeat(64), src: 'hbs-media://preview/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/session-image-original', thumbnailSrc }])
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile, readHistoryImagePreviews })
    const transcriptKey = `sha256:${'c'.repeat(64)}`
    const calls = [
      makeGenerateImageCall('gen-1', { title: '方案A背视图', path: 'E:/凡人修仙传/generated-images/draft_deleted.png', byteLength: 2048, revision: 'rev-gen-1', turnSequence: 0, transcriptKey }),
      makeGenerateImageCall('gen-fail-1', { title: '方案B初稿', status: 'failed', error: 'image generation quota exceeded', turnSequence: 1, transcriptKey }),
      makeGenerateImageCall('gen-fail-2', { prompt: 'Studio turnaround reference of three heroines', status: 'failed', error: 'safety filter triggered', turnSequence: 2, transcriptKey }),
      makeGenerateImageCall('gen-2', { title: '方案M折中版', path: 'E:/凡人修仙传/generated-images/plan_m.png', byteLength: 1024, revision: 'rev-gen-2', turnSequence: 3, transcriptKey }),
      makeGenerateImageCall('gen-3', { title: '最终精修同框', path: 'E:/凡人修仙传/generated-images/final_lineup.png', byteLength: 1024, revision: 'rev-gen-3', turnSequence: 4, transcriptKey }),
    ]
    const owners = new Map([['gen-1', { messageId: 'assistant-msg-gen', imageCallOrdinal: 0, hasMultipleRevisionsForTarget: false }]])
    await act(async () => root.render(<I18nProvider><MemoryRouter><ToolCallImageOwnerContext.Provider value={owners}><PrototypeActivityRun items={[{ type: 'tool-group', key: 'tg-gen', toolCalls: calls }]} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></ToolCallImageOwnerContext.Provider></MemoryRouter></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    const steps = Array.from(container.querySelectorAll<HTMLElement>('.hbs-activity-step'))
    expect(steps.map((s) => s.textContent)).toEqual(expect.arrayContaining([
      expect.stringContaining('已生成图片 · 方案A背视图'), expect.stringContaining('生成图片失败 · 方案B初稿'),
      expect.stringContaining('生成图片失败 · Studio turnaround'), expect.stringContaining('已生成 2 张图片'),
    ]))
    expect(readHistoryImagePreviews).not.toHaveBeenCalled()
    await act(async () => steps.find((el) => el.textContent?.includes('已生成图片 · 方案A背视图'))!.click())
    await waitForCondition(() => Boolean(container.querySelector('.hbs-view-image-tile__img')))
    expect(readHistoryImagePreviews).toHaveBeenCalledWith({ sessionId: 'sess-media', messageId: 'assistant-msg-gen' })
    expect(container.querySelector<HTMLImageElement>('.hbs-view-image-tile__img')?.getAttribute('src')).toContain(thumbnailSrc)
    await act(async () => steps.find((el) => el.textContent?.includes('生成图片失败 · 方案B初稿'))!.click())
    expect(container.textContent).toContain('image generation quota exceeded')
    await act(async () => steps.find((el) => el.textContent?.includes('已生成 2 张图片'))!.click())
    await waitForCondition(() => container.querySelectorAll('.hbs-view-image-tile__img').length === 3)
  })

  it.each(['direct', 'checkpoint', 'access_tool_catalog', 'object_catalog', 'run_code', 'run_tool_script', 'window', 'camera'])('folds %s recording receipts inside the activity stream with concise media copy until expanded and previewed', async mode => {
    const desktop = mode === 'window' || mode === 'camera'
    const attachmentId = 'recording-' + 'a'.repeat(32) + (mode === 'window' ? '-mp4' : '')
    const sha256 = 'sha256:' + 'b'.repeat(64)
    const url = 'hbs-media://preview/12345678-1234-4123-8123-123456789abc'
    const read = vi.fn().mockResolvedValue({ kind: 'video', url, revision: sha256 })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readChatStoredAttachmentPreview: read })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const args = { action: mode === 'direct' ? 'record_clip' : mode === 'checkpoint' ? 'record_checkpoint' : 'record_stop', tabId: 'tab' }
    const data = { ...args, source: mode, status: 'completed', attachmentId, attachmentUri: 'hongbaoshu://attachment/' + attachmentId, name: attachmentId + '.webm',
      sha256, durationMs: 5400, width: 1280, height: 720, hasAudio: true, audioCapture: 'captured' }
    const call: ToolCall = { id: 'clip', name: desktop ? 'inspect_visual' : 'browser', status: 'completed', arguments: args, result: JSON.stringify({ ok: true, status: 'completed', data }) }
    const calls: ToolCall[] = mode === 'direct' || mode === 'checkpoint' || desktop ? [call] : mode === 'access_tool_catalog' || mode === 'object_catalog'
      ? [{ ...call, name: 'access_tool_catalog', arguments: { name: 'browser', ...(mode === 'object_catalog' ? { arguments: args } : { arguments_json: JSON.stringify(args) }) } }]
      : [{ id: 'prog', name: mode, status: 'completed', arguments: { code: 'return 1' } }, { ...call, parentCallId: 'prog' }]
    await act(async () => root.render(<I18nProvider><PrototypeUiProvider><PrototypeActivityRun sessionId="sess-media"
      items={[{ type: 'tool-group', key: 'recording', toolCalls: calls }]} /></PrototypeUiProvider></I18nProvider>))
    expect(container.querySelector('[data-hbs-recording]')).toBeNull()
    expect(container.querySelector('button.hbs-activity-1')?.textContent).toContain('已阅览 1 段视频')
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    const toggle = () => container.querySelector<HTMLButtonElement>('[data-hbs-recording] button')!
    expect(toggle().textContent).toContain('已阅览视频 · 5.4s')
    expect(toggle().textContent).not.toContain('1280×720')
    expect(toggle().textContent).not.toContain('含标签页内录')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.hbs-delivery')).toBeNull()
    expect(read).not.toHaveBeenCalled()
    await act(async () => toggle().click())
    await waitForCondition(() => container.querySelector<HTMLVideoElement>('.hbs-delivery video')?.src === url)
    expect(read).toHaveBeenCalledWith({ sessionId: 'sess-media', messageId: attachmentId, attachmentIndex: 0 })
    expect(toggle().textContent).toContain('收起')
    await act(async () => toggle().click())
    expect(container.querySelector('video')).toBeNull()
  })

  it('elides paired record_start and recording media_read, folds consecutive browser sub-steps, and surfaces run_code intent title', async () => {
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN' })
    const attachmentId = 'recording-' + 'c'.repeat(32)
    const sha256 = 'sha256:' + 'd'.repeat(64)
    const calls: ToolCall[] = [
      { id: 'prog-1', name: 'run_tool_script', status: 'completed', arguments: { title: '切换并核对播放状态', code: 'return 1' } },
      { id: 'b1', parentCallId: 'prog-1', name: 'browser', status: 'completed', arguments: { action: 'snapshot' } },
      { id: 'b2', parentCallId: 'prog-1', name: 'browser', status: 'completed', arguments: { action: 'click' } },
      { id: 'b3', parentCallId: 'prog-1', name: 'browser', status: 'completed', arguments: { action: 'wait' } },
      { id: 'r-start', parentCallId: 'prog-1', name: 'browser', status: 'completed', arguments: { action: 'record_start' } },
      {
        id: 'r-stop', parentCallId: 'prog-1', name: 'browser', status: 'completed', arguments: { action: 'record_stop' },
        result: JSON.stringify({
          ok: true, status: 'completed',
          data: { action: 'record_stop', source: 'tab', status: 'completed', attachmentId, attachmentUri: `hongbaoshu://attachment/${attachmentId}`, name: `${attachmentId}.webm`, sha256, durationMs: 3200, width: 1000, height: 560, hasAudio: false },
        }),
      },
      { id: 'r-read', parentCallId: 'prog-1', name: 'file_read', status: 'completed', arguments: { path: `hongbaoshu://attachment/${attachmentId}` } },
    ]
    await act(async () => root.render(<I18nProvider><PrototypeUiProvider><PrototypeActivityRun sessionId="sess-media"
      items={[{ type: 'tool-group', key: 'combo', toolCalls: calls }]} /></PrototypeUiProvider></I18nProvider>))
    const header = container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!
    expect(header.textContent).toContain('已查看 1 段画面')
    expect(header.textContent).toContain('已完成 3 项浏览器操作')
    expect(header.textContent).not.toContain('工具调用')
    expect(header.textContent).not.toContain('个文件')
    await act(async () => header.click())
    expect(container.textContent).toContain('切换并核对播放状态')
    expect(container.textContent).toContain('已完成 3 项浏览器操作')
    expect(container.textContent).toContain('已查看画面 · 3.2s')
    expect(container.textContent).not.toContain(attachmentId)
  })

  it('renders single/multi view_image strips, resolves Default Workspace images, opens Lightbox, and splits consecutive sampling steps', async () => {
    const readWorkspaceFile = vi.fn().mockImplementation(async (wsPath: string, relPath: string) => {
      if (relPath.startsWith('generated-images/') && !wsPath.includes('Default Workspace')) throw new Error('ENOENT')
      return { content: '', byteLength: 1024, mimeType: 'image/png', previewContentBase64: TINY_PNG_BASE64 }
    })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile })
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun items={[{ type: 'tool-call', key: 'tc-1', toolCall: makeViewImageCall('call-1', 'assets/gu.png') }]} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></I18nProvider>))
    expect(container.textContent).toContain('已查看 1 张图像'); expect(container.textContent).not.toContain('imageAvailable')
    expect(container.querySelector('[data-hbs-view-image-run]')).not.toBeNull()
    await waitForCondition(() => container.querySelector<HTMLImageElement>('.hbs-view-image-tile__img')?.alt === 'gu.png')
    const headerButton = container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!
    await act(async () => headerButton.click()); expect(container.querySelector('.hbs-view-image-strip')).toBeNull()
    await act(async () => headerButton.click()); expect(container.querySelector('.hbs-view-image-strip')).toBeTruthy()

    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="five" items={[{ type: 'tool-group', key: 'tg-5', toolCalls: [makeViewImageCall('c1', 'portraits/a.png'), makeViewImageCall('c2', 'portraits/b.png'), makeViewImageCall('c3', 'portraits/c.png'), makeViewImageCall('c4', 'portraits/d.png'), makeViewImageCall('c5', 'generated-images/sess-media/e.png')] }]} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></I18nProvider>))
    expect(container.textContent).toContain('已查看 5 张图像')
    await waitForCondition(() => container.querySelectorAll('.hbs-view-image-tile__img').length === 5)
    await act(async () => container.querySelectorAll<HTMLButtonElement>('button.hbs-view-image-tile')[4]!.click())
    await waitForCondition(() => Boolean(document.querySelector('[data-screen-label="查看图像预览"]')))

    // Separate strips across consecutive sampling turnSequences
    const stepCalls = [0, 0, 1, 1, 2].map((turnSequence, i) => ({
      ...makeViewImageCall(i % 2 === 0 ? 'first' : 'second', `dir/${i}.png`),
      providerToolCallRef: createProviderToolCallReference({ toolCallId: i % 2 === 0 ? 'first' : 'second', turnSequence, transcriptKey: `sha256:${'a'.repeat(64)}` }),
    }))
    await act(async () => root.render(<I18nProvider><MemoryRouter><PrototypeActivityRun key="steps" items={[{ type: 'thinking', key: 'thought', content: 'compare', inline: true }, { type: 'tool-group', key: 'images', toolCalls: stepCalls }]} /></MemoryRouter></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    const strips = Array.from(container.querySelectorAll('[data-hbs-view-image-strip]'))
    expect(strips.map((s) => Array.from(s.querySelectorAll('[role="listitem"]')).map((t) => t.getAttribute('title')))).toEqual([['dir/0.png', 'dir/1.png'], ['dir/2.png', 'dir/3.png'], ['dir/4.png']])
  })

  it('deduplicates cropped SVG view_image reads, refreshes invalidated preview tokens, and falls back to persisted blobs for multi-revision crops', async () => {
    let readCount = 0
    const token1 = 'hbs-media://preview/11111111-1111-4111-8111-111111111111'
    const token2 = 'hbs-media://preview/22222222-2222-4222-8222-222222222222'
    const readWorkspaceFile = vi.fn().mockImplementation(async () => ({ previewUrl: ++readCount === 1 ? token1 : token2, mimeType: 'image/png', byteLength: 2_301_169 }))
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile })
    const makeCrop = (id: string, x: number, y: number, width: number, height: number): ToolCall => ({
      id, name: 'view_image', arguments: { path: 'portraits/su_wanning.png', crop: { x, y, width, height, unit: 'px' } }, status: 'completed',
      result: JSON.stringify({ ok: true, data: { byteLength: 180_000, width, height, sourceWidth: 941, sourceHeight: 1672, crop: { x, y, width, height, unit: 'px' }, imageAvailable: true, mediaType: 'image/png' } }),
    })
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun items={[{ type: 'tool-group', key: 'tg-crops', toolCalls: [makeCrop('crop-1', 94, 133, 753, 368), makeCrop('crop-2', 188, 752, 565, 502)] }]} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></I18nProvider>))
    expect(container.textContent).toContain('已查看 2 张图像')
    await waitForCondition(() => container.querySelectorAll('.hbs-view-image-tile__crop-svg').length === 2)
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1)
    const svgs = container.querySelectorAll<SVGSVGElement>('.hbs-view-image-tile__crop-svg')
    expect(svgs[0]?.getAttribute('viewBox')).toBe('94 133 753 368')
    expect(svgs[1]?.getAttribute('viewBox')).toBe('188 752 565 502')
    const svgImage = svgs[0]!.querySelector('image')!
    expect(svgImage.getAttribute('href')).toBe(token1)
    await act(async () => svgImage.dispatchEvent(new Event('error')))
    await waitForCondition(() => container.querySelector('.hbs-view-image-tile__crop-svg image')?.getAttribute('href') === token2)
    expect(readWorkspaceFile).toHaveBeenCalledTimes(2)

    // Multi-revision persisted blob bypasses stale disk file and renders as already-cropped <img>
    resetHistoryImageReadbackCacheForTests(); resetWorkspaceImagePreviewCacheForTests()
    const stored = sessionImagePreview(1, '02.png', 68)
    const readHistoryImagePreviews = vi.fn().mockResolvedValue([stored])
    const readFail = vi.fn().mockRejectedValue(new Error('ENOENT'))
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile: readFail, readHistoryImagePreviews })
    const owners = new Map([['call-deleted-crop', { messageId: 'assistant-step-109', imageCallOrdinal: 0, hasMultipleRevisionsForTarget: true }]])
    await act(async () => root.render(<I18nProvider><ToolCallImageOwnerContext.Provider value={owners}><PrototypeActivityRun key="deleted" items={[{ type: 'tool-call', key: 'tc-del', toolCall: { ...makeCrop('call-deleted-crop', 0, 1512, 1075, 648), arguments: { path: 'tmp/02.png', crop: { x: 0, y: 1512, width: 1075, height: 648, unit: 'px' } } } }]} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></ToolCallImageOwnerContext.Provider></I18nProvider>))
    await waitForCondition(() => container.querySelector<HTMLImageElement>('.hbs-view-image-tile__img') !== null)
    expect(readHistoryImagePreviews).toHaveBeenCalledWith({ sessionId: 'sess-media', messageId: 'assistant-step-109' })
    expect(readFail).not.toHaveBeenCalled()
    expect(container.querySelector('.hbs-view-image-tile__crop-svg')).toBeNull()
    expect(container.querySelector<HTMLImageElement>('.hbs-view-image-tile__img')?.getAttribute('src')).toContain(stored.thumbnailSrc)
  })

  it('tracks live vs completed counts, elides access_tool_catalog shells, and groups run_tool_script view_image children', async () => {
    const readWorkspaceFile = vi.fn().mockResolvedValue({ content: '', byteLength: 1024, mimeType: 'image/png', previewContentBase64: TINY_PNG_BASE64 })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile })
    const settled = [
      makeViewImageCall('a', 'dir_a/01.png'), makeViewImageCall('b', 'dir_b/01.png'), makeViewImageCall('dup', 'dir_a\\01.png'),
      { ...makeViewImageCall('crop-0', 'dir_a/01.png'), arguments: { path: 'dir_a/01.png', crop: { unit: 'px', x: 1, y: 2, width: 3, height: 4 } } },
      { ...makeViewImageCall('crop-1', 'dir_a/01.png'), arguments: { path: 'dir_a/01.png', crop: { x: 1, height: 4, unit: 'px', y: 2, width: 3 } } },
    ]
    const drawLive = (first: ToolCall['status'], second: ToolCall['status']) => act(async () => root.render(
      <I18nProvider><PrototypeActivityRun items={[{ type: 'tool-call', key: 'read', toolCall: { id: 'read', name: 'read', arguments: { path: 'index.md' }, status: 'completed' } }, { type: 'tool-group', key: 'images', toolCalls: [...settled, makeViewImageCall('live1', 'first.png', first), makeViewImageCall('live2', 'last.png', second)] }]} /></I18nProvider>,
    ))
    const parent = () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!
    const imageRow = () => Array.from(container.querySelectorAll('.hbs-activity-step')).find((r) => r.textContent?.includes('查看'))!
    await drawLive('running', 'pending')
    expect(parent().textContent).toContain('正在查看 2 张图像')
    await act(async () => parent().click())
    expect(parent().textContent).toContain('已查看 3 张图像'); expect(imageRow().textContent).toContain('正在查看 2 张图像')
    await drawLive('completed', 'running')
    expect(imageRow().textContent).toContain('正在查看图像 · last.png'); expect(parent().textContent).toContain('已查看 4 张图像')
    await drawLive('completed', 'completed')
    expect(imageRow().textContent).toContain('已查看 5 张图像'); expect(parent().textContent).toContain('已查看 5 张图像')

    // Elides parallel access_tool_catalog shells and splits across sampling steps
    const transcriptKey = `sha256:${'b'.repeat(64)}`
    const makePair = (i: number, path: string, turnSequence: number): [ToolCall, ToolCall] => {
      const parentId = `atc-${i}`
      const child = { ...makeViewImageCall(`catalog_${i}`, path), parentCallId: parentId }
      return [{ id: parentId, name: 'access_tool_catalog', arguments: { name: 'view_image', arguments_json: JSON.stringify({ path }) }, argumentsJson: JSON.stringify({ name: 'view_image', arguments_json: JSON.stringify({ path }) }), status: 'completed', result: child.result, providerToolCallRef: createProviderToolCallReference({ toolCallId: parentId, turnSequence, transcriptKey }) }, child]
    }
    const [p1, c1] = makePair(1, 'portraits/a.png', 0), [p2, c2] = makePair(2, 'portraits/b.png', 0), [p3, c3] = makePair(3, 'portraits/c.png', 0), [p4, c4] = makePair(4, 'portraits/d.png', 1)
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="cat-pure" items={[{ type: 'tool-group', key: 'tg-cat', toolCalls: [p1, p2, p3, c1, c2, c3] }]} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></I18nProvider>))
    expect(container.querySelector('[data-hbs-view-image-run]')).not.toBeNull()
    expect(container.textContent).toContain('已查看 3 张图像'); expect(container.textContent).not.toContain('工具目录')
    expect(container.querySelector('[data-parent-tool-call-id]')).toBeNull()

    const cmd: ToolCall = { id: 'cmd-1', name: 'exec_command', arguments: { command: 'ls' }, status: 'completed', result: JSON.stringify({ ok: true, data: { output: 'a.png\n', exit_code: 0 } }), providerToolCallRef: createProviderToolCallReference({ toolCallId: 'cmd-1', turnSequence: 0, transcriptKey }) }
    await act(async () => root.render(<I18nProvider><MemoryRouter><PrototypeActivityRun key="cat-mix" items={[{ type: 'tool-group', key: 'tg-cat-m', toolCalls: [cmd, p1, p2, p3, c1, c2, c3, p4, c4] }]} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></MemoryRouter></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    expect(container.textContent).not.toContain('工具目录')
    expect(Array.from(container.querySelectorAll('[data-hbs-view-image-strip]')).map((s) => Array.from(s.querySelectorAll('[role="listitem"]')).map((t) => t.getAttribute('title')))).toEqual([['portraits/a.png', 'portraits/b.png', 'portraits/c.png'], ['portraits/d.png']])

    // Groups run_tool_script view_image children into nested strip
    const prog: ToolCall = { id: 'prog-1', name: 'run_tool_script', arguments: { code: 'return 1' }, status: 'completed', result: JSON.stringify({ value: { ok: true }, logs: [] }) }
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="script" items={[{ type: 'tool-group', key: 'tg-script', toolCalls: [prog, { ...makeViewImageCall('ptc_1', 'portraits/a.png'), parentCallId: 'prog-1' }, { ...makeViewImageCall('ptc_2', 'portraits/b.png'), parentCallId: 'prog-1' }] }]} workspaceRoot="E:/凡人修仙传" sessionId="sess-media" /></I18nProvider>))
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    const nested = container.querySelector('[data-parent-tool-call-id="prog-1"]')
    expect(nested?.textContent).toContain('已查看 2 张图像')
    await waitForCondition(() => nested?.querySelectorAll('.hbs-view-image-tile__img').length === 2)

    // Keeps expand chevron when thinking precedes generate_video, while hiding it on pure generate_video
    const videoCall: ToolCall = { id: 'vid-1', name: 'generate_video', arguments: { prompt: 'ocean' }, status: 'completed', result: JSON.stringify({ ok: true }) }
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="vid-pure" items={[{ type: 'tool-call', key: 'tc-vid', toolCall: videoCall }]} /></I18nProvider>))
    expect(container.querySelectorAll('button.hbs-activity-1 svg')).toHaveLength(1)
    await act(async () => root.render(<I18nProvider><PrototypeActivityRun key="vid-mixed" items={[{ type: 'thinking', key: 'th-vid', content: '**Framing shot**\nWide pan.', inline: false }, { type: 'tool-call', key: 'tc-vid', toolCall: videoCall }]} /></I18nProvider>))
    expect(container.querySelectorAll('button.hbs-activity-1 svg')).toHaveLength(2)
    expect(container.querySelector('button.hbs-activity-1')?.textContent).toContain('已思考 · Framing shot · 已生成视频')
  })

  it('filters diagnostic export buttons to expanded host defects while suppressing collapsed capsules, user stops, PTC, and recovered failures', async () => {
    const save = vi.fn().mockResolvedValue('cancelled')
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', exportDiagnostics: save })
    const drawRun = async (key: string, toolCalls: ToolCall[], expand = true) => {
      await act(async () => root.render(
        <I18nProvider><PrototypeActivityRun key={key} sessionId="session" items={[{ type: 'tool-group', key, toolCalls }]} /></I18nProvider>,
      ))
      if (expand) {
        const fold = container.querySelector<HTMLButtonElement>('button.hbs-activity-1')
        if (fold?.getAttribute('aria-expanded') === 'false') {
          await act(async () => fold.click())
        }
      }
    }
    const exportBtn = () => container.querySelector<HTMLButtonElement>('.hbs-diagnostic-export')

    // Non-fault settlements: not_started, approval_denied, and user-stopped indeterminate results
    await drawRun('non-fault', [
      { id: 'c-ns', name: 'browser', arguments: {}, status: 'failed', displayJson: JSON.stringify({ settlement: 'not_started' }) },
      { id: 'c-ad', name: 'run_command', arguments: {}, status: 'failed', displayJson: JSON.stringify({ settlement: 'approval_denied' }) },
      { id: 'c-stop', name: 'skills_read', arguments: {}, status: 'failed', result: 'Chat generation was stopped by the user. Its final outcome is unknown.', displayJson: JSON.stringify({ settlement: 'indeterminate' }) },
    ])
    expect(exportBtn()).toBeNull()

    // PTC run_code throw & child tool failure
    await drawRun('ptc-err', [
      { id: 'ptc-parent', name: 'run_tool_script', arguments: { code: 'throw 1' }, status: 'failed', result: 'ReferenceError: x is not defined' },
      { id: 'ptc-child', parentCallId: 'ptc-parent', name: 'browser', arguments: { action: 'click' }, status: 'failed', result: 'element missing' },
    ])
    expect(exportBtn()).toBeNull()

    // Structured operational JSON errors & later-step self-recovery
    await drawRun('recoverable', [
      { id: 'c-target', name: 'browser', arguments: { action: 'click' }, status: 'failed', result: JSON.stringify({ code: 'browser_action_target_unavailable' }) },
      { id: 'c-args', name: 'skills_read', arguments: {}, status: 'failed', result: JSON.stringify({ reasonCode: 'invalid_tool_arguments' }) },
      { id: 'c-raw-recovered', name: 'file_read', arguments: { path: 'a.txt' }, status: 'failed', result: 'raw transient failure' },
      { id: 'c-ok', name: 'file_read', arguments: { path: 'b.txt' }, status: 'completed', result: JSON.stringify({ ok: true }) },
    ])
    expect(exportBtn()).toBeNull()

    // Genuine indeterminate settlement stays hidden while collapsed and surfaces export when expanded
    await drawRun('indeterminate', [
      { id: 'c-indet', name: 'browser', arguments: {}, status: 'failed', displayJson: JSON.stringify({ settlement: 'indeterminate' }) },
      { id: 'c-later', name: 'browser', arguments: {}, status: 'completed', result: JSON.stringify({ ok: true }) },
    ], false)
    expect(exportBtn()).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    expect(exportBtn()).not.toBeNull()

    // Explicit host fault code surfaces export inside expanded rail
    await drawRun('host-code', [
      { id: 'c-host', name: 'browser', arguments: {}, status: 'failed', result: JSON.stringify({ code: 'tool_execution_outcome_unknown' }) },
    ])
    expect(exportBtn()).not.toBeNull()

    // Command isolation setup failure surfaces export inside expanded rail
    await drawRun('cmd-iso', [
      {
        id: 'c-iso',
        name: 'run_command',
        arguments: { command: 'echo 1' },
        status: 'failed',
        displayJson: JSON.stringify({
          commandIsolationFailure: { setupIssueCodes: ['sandbox_token_denied'] },
        }),
      },
    ])
    expect(exportBtn()).not.toBeNull()
  })

  it('recovers live unpersisted view_image via toolCallId, renders clean unavailable fallbacks on terminal errors, and previews media_read & extract_keyframes', async () => {
    resetHistoryImageReadbackCacheForTests()
    resetWorkspaceImagePreviewCacheForTests()
    const livePreview = sessionImagePreview(1, 'cal_feet_ruler.png', 1024)
    const readHistoryImagePreviews = vi.fn().mockResolvedValue([livePreview])
    const readWorkspaceFile = vi.fn().mockRejectedValue(new Error('ENOENT'))
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', readWorkspaceFile, readHistoryImagePreviews })

    const liveOwners = new Map([
      ['live-call-1', { messageId: 'live-unpersisted-msg', imageCallOrdinal: 0, hasMultipleRevisionsForTarget: false, liveUnpersisted: true }],
    ])
    await act(async () => root.render(
      <I18nProvider><ToolCallImageOwnerContext.Provider value={liveOwners}>
        <PrototypeActivityRun
          key="live-fallback"
          items={[{ type: 'tool-call', key: 'live-1', toolCall: makeViewImageCall('live-call-1', 'tmp/cal_feet_ruler.png') }]}
          workspaceRoot="E:/凡人修仙传"
          sessionId="sess-live"
        />
      </ToolCallImageOwnerContext.Provider></I18nProvider>,
    ))
    await waitForCondition(() => Boolean(container.querySelector('.hbs-view-image-tile__img')))
    expect(readHistoryImagePreviews).toHaveBeenCalledWith({ sessionId: 'sess-live', messageId: 'live-unpersisted-msg', toolCallId: 'live-call-1' })
    expect(container.querySelector<HTMLImageElement>('.hbs-view-image-tile__img')?.getAttribute('src')).toContain(livePreview.thumbnailSrc)

    // Terminal decode errors on both normal <img> and cropped <svg><image> clear dead DOM and show unavailable fallback
    resetHistoryImageReadbackCacheForTests()
    resetWorkspaceImagePreviewCacheForTests()
    let failReads = false
    const failingWorkspaceRead = vi.fn().mockImplementation(async () => {
      if (failReads) throw new Error('ENOENT')
      return { previewUrl: 'hbs-media://preview/33333333-3333-4333-8333-333333333333', mimeType: 'image/png', byteLength: 500 }
    })
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      readWorkspaceFile: failingWorkspaceRead,
      readHistoryImagePreviews: vi.fn().mockResolvedValue([]),
    })
    const cropCall: ToolCall = {
      id: 'err-crop', name: 'view_image', arguments: { path: 'tmp/gone.png', crop: { x: 0, y: 0, width: 100, height: 100, unit: 'px' } }, status: 'completed',
      result: JSON.stringify({ ok: true, data: { byteLength: 500, width: 100, height: 100, sourceWidth: 400, sourceHeight: 400, crop: { x: 0, y: 0, width: 100, height: 100, unit: 'px' }, imageAvailable: true, mediaType: 'image/png' } }),
    }
    await act(async () => root.render(
      <I18nProvider>
        <PrototypeActivityRun
          key="terminal-error"
          items={[{ type: 'tool-group', key: 'tg-err', toolCalls: [makeViewImageCall('err-full', 'tmp/gone.png'), cropCall] }]}
          workspaceRoot="E:/凡人修仙传"
          sessionId="sess-err"
        />
      </I18nProvider>,
    ))
    await waitForCondition(() => Boolean(container.querySelector('.hbs-view-image-tile__img')) && Boolean(container.querySelector('.hbs-view-image-tile__crop-svg')))
    failReads = true
    await act(async () => {
      container.querySelector<HTMLImageElement>('.hbs-view-image-tile__img')?.dispatchEvent(new Event('error'))
      container.querySelector('.hbs-view-image-tile__crop-svg image')?.dispatchEvent(new Event('error'))
    })
    await waitForCondition(() => container.querySelectorAll('[data-hbs-view-image-unavailable="1"]').length === 2)
    expect(container.querySelector('.hbs-view-image-tile__img')).toBeNull()
    expect(container.querySelector('.hbs-view-image-tile__crop-svg')).toBeNull()

    // media_read (audio slice) & extract_keyframes structured readback
    resetHistoryImageReadbackCacheForTests()
    resetWorkspaceImagePreviewCacheForTests()
    const audioUrl = 'hbs-media://preview/44444444-4444-4444-8444-444444444444'
    const frame0 = sessionImagePreview(1, 'frame-0.png', 1024, 0)
    const frame1 = sessionImagePreview(2, 'frame-1.png', 1024, 1)
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      readWorkspaceFile: vi.fn().mockResolvedValue({ previewUrl: audioUrl, mimeType: 'audio/mpeg', byteLength: 4096 }),
      readHistoryImagePreviews: vi.fn().mockResolvedValue([frame0, frame1]),
    })
    const mediaCall: ToolCall = {
      id: 'mr-1', name: 'media_read', status: 'completed',
      arguments: { path: 'audio/voice_note.mp3', start_sec: 12, end_sec: 45 },
      result: JSON.stringify({ ok: true, data: { path: 'audio/voice_note.mp3', category: 'audio', durationSec: 120, slice: { audio: { startOffsetSeconds: 12, endOffsetSeconds: 45 } } } }),
    }
    const keyframesCall: ToolCall = {
      id: 'kf-1', name: 'extract_keyframes', status: 'completed',
      arguments: { path: 'videos/demo.mp4' },
      result: JSON.stringify({ ok: true, data: { path: 'videos/demo.mp4', frameCount: 2, frames: [{ timestampSeconds: 1.5, width: 640, height: 360 }, { timestampSeconds: 4.2, width: 640, height: 360 }] } }),
    }
    const kfOwners = new Map([['kf-1', { messageId: 'msg-kf', imageCallOrdinal: 0, hasMultipleRevisionsForTarget: false }]])
    await act(async () => root.render(
      <I18nProvider><MemoryRouter><ToolCallImageOwnerContext.Provider value={kfOwners}>
        <PrototypeActivityRun
          key="media-readback"
          items={[{ type: 'tool-group', key: 'tg-media-rb', toolCalls: [mediaCall, keyframesCall] }]}
          workspaceRoot="E:/凡人修仙传"
          sessionId="sess-rb"
        />
      </ToolCallImageOwnerContext.Provider></MemoryRouter></I18nProvider>,
    ))
    await act(async () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!.click())
    const rows = Array.from(container.querySelectorAll<HTMLElement>('.hbs-activity-step'))
    const mediaRow = rows.find((el) => el.textContent?.includes('voice_note.mp3'))!
    const kfRow = rows.find((el) => el.textContent?.includes('demo.mp4'))!
    expect(mediaRow.textContent).toContain('0:12–0:45')
    expect(kfRow.textContent).toContain('2 帧')
    await act(async () => mediaRow.click())
    await waitForCondition(() => container.querySelector<HTMLAudioElement>('[data-hbs-tool-readback="media-read"] audio')?.getAttribute('src') === audioUrl)
    await act(async () => kfRow.click())
    await waitForCondition(() => container.querySelectorAll('[data-hbs-tool-readback="keyframes"] .hbs-view-image-tile__img').length === 2)
  })

  it('defaults expanded activity rails to bottom, remembers manual scrollTop across fold toggles, and mounts warm TimelineImage synchronously', async () => {
    const presentation = new Map<string, unknown>()
    const items: ActivityTimelineItem[] = Array.from({ length: 6 }, (_, index) => ({
      type: 'tool-call',
      key: `scroll-step-${index}`,
      toolCall: { id: `scroll-step-${index}`, name: 'exec_command', status: 'completed', arguments: { command: `echo ${index}` }, result: 'ok' },
    }))
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-hbs-activity-scroll') ? 1200 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-hbs-activity-scroll') ? 380 : 0
    })
    await act(async () => root.render(
      <I18nProvider><MessagePresentationScope values={presentation} name="run-scroll">
        <PrototypeActivityRun items={items} />
      </MessagePresentationScope></I18nProvider>,
    ))
    const toggleBtn = () => container.querySelector<HTMLButtonElement>('button.hbs-activity-1')!
    const rail = () => container.querySelector<HTMLElement>('[data-hbs-activity-scroll]')!

    // First expand pins to bottom
    await act(async () => toggleBtn().click())
    expect(rail().dataset.hbsPinnedBottom).toBe('1')
    expect(rail().scrollTop).toBe(820)

    // Manual upward scroll disengages pin and persists scrollTop across collapse/reopen
    await act(async () => {
      rail().scrollTop = 240
      rail().dispatchEvent(new Event('scroll'))
    })
    expect(rail().dataset.hbsPinnedBottom).toBeUndefined()
    await act(async () => toggleBtn().click())
    expect(container.querySelector('[data-hbs-activity-scroll]')).toBeNull()
    await act(async () => toggleBtn().click())
    expect(rail().scrollTop).toBe(240)
    expect(rail().dataset.hbsPinnedBottom).toBeUndefined()

    // TimelineImage warm cache renders synchronously without pending opacity flash on remount
    resetTimelineThumbnailCacheForTests()
    vi.stubGlobal('IntersectionObserver', undefined)
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' })
    Object.defineProperty(blob, 'stream', { value: () => new ReadableStream() })
    const createdUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: async () => blob }))
    vi.stubGlobal('ImageDecoder', class {
      static async isTypeSupported() { return true }
      tracks = { ready: Promise.resolve(), selectedTrack: { animated: false } }
      close() {}
    })
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 320, height: 180, close: vi.fn() }))
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return { drawImage: vi.fn() } }
      async convertToBlob() { return blob }
    })
    vi.stubGlobal('Image', class {
      naturalWidth = 1200
      naturalHeight = 675
      onload: (() => void) | null = null
      removeAttribute() {}
      set src(_value: string) { queueMicrotask(() => this.onload?.()) }
    })
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const next = `blob:warm-${createdUrls.length + 1}`
      createdUrls.push(next)
      return next
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const source = 'hbs-media://preview/55555555-5555-4555-8555-555555555555'
    await act(async () => root.render(<TimelineImage owner={{ id: 'first' }} src={source} alt="preview" />))
    await waitForCondition(() => container.querySelector<HTMLImageElement>('img')?.getAttribute('src')?.startsWith('blob:warm-') === true)
    await act(async () => root.render(null))
    // Remount with a fresh owner object: warm shared cache must hit synchronously with zero pending attribute
    await act(async () => root.render(<TimelineImage owner={{ id: 'second' }} src={source} alt="preview" />))
    const remounted = container.querySelector<HTMLImageElement>('img')!
    expect(remounted.dataset.hbsThumbnailPending).toBeUndefined()
    expect(remounted.getAttribute('src')).toBe(createdUrls[createdUrls.length - 1])
    resetTimelineThumbnailCacheForTests()
  })
})
