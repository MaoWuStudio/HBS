// SPDX-License-Identifier: MPL-2.0
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTask, AgentTaskChanged, AgentTaskRequest } from '@shared/agents/agentTasks'
import type { StageWorkflow, StageWorkflowChanged, StageWorkflowRequest } from '@shared/workflows/stageWorkflows'
import type { TerminalWorkbenchSession, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import type { HbsTerminalClient } from '@hongbaoshu/frontend-api/plugin'
import { I18nProvider, useI18n } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { closeAgentTask, openStageWorkflow, useAgentTasks, useAgentTaskSelection } from '@/features/agent/useAgentTasks'
import { useStageWorkflows } from '@/features/agent/useStageWorkflows'
import type { RuntimeTaskCenterModel } from '@/features/runtime/runtimeTaskCenterPresentation'
import { buildRuntimeTaskCenterProjection, type RuntimeTaskCenterStatus, type RuntimeTaskCenterTask } from '@/features/runtime/runtimeTaskCenterProjection'
import { WorkbenchTerminalSurface } from '../../../../plugins/terminal/src/WorkbenchTerminalSurface'
import { TerminalEnvironmentProvider } from '../../../../plugins/terminal/src/environment'
import { WorkbenchTasksSurface } from './WorkbenchTasksSurface'
import { NativeWorkflowCard, type NativeWorkflowViewState } from './NativeWorkflowCard'

const terminals = vi.hoisted(() => [] as Array<{
  options: Record<string, unknown>; data: (value: string) => void
  clear: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>
  getSelection: ReturnType<typeof vi.fn>
}>)

vi.mock('@xterm/xterm', () => ({ Terminal: class {
  options: Record<string, unknown>
  data = (_value: string) => {}
  clear = vi.fn(); focus = vi.fn(); blur = vi.fn(); dispose = vi.fn()
  getSelection = vi.fn(() => '')
  primaryAttributes?: (params: number[]) => boolean
  parser = { registerCsiHandler: vi.fn((_identifier: unknown, handler: (params: number[]) => boolean) => { this.primaryAttributes = handler; return { dispose: vi.fn() } }) }
  constructor(options: Record<string, unknown>) { this.options = options; terminals.push(this) }
  loadAddon() {}
  open() {}
  onData(listener: (value: string) => void) { this.data = listener; return { dispose: vi.fn() } }
  onResize() { return { dispose: vi.fn() } }
  write(data: Uint8Array, done: () => void) {
    if (new TextDecoder().decode(data).includes('\x1b[c') && !this.primaryAttributes?.([0])) this.data('\x1b[?1;2c')
    done()
  }
} }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))
vi.mock('../chat/PrototypeMessageStream', () => ({
  PrototypeMessageStream: ({ sessionId, messages }: { sessionId: string; messages: { content: string }[] }) => (
    <div data-transcript={sessionId}>{messages.map((message) => message.content).join('|')}</div>
  ),
}))
vi.mock('../chat/PrototypeInterruptions', () => ({
  PrototypeInterruptions: ({ sessionId }: { sessionId: string }) => <div data-interruptions={sessionId} />,
}))

import { AgentTaskDetails } from './AgentTaskDetails'

function LocaleControl() {
  const { setLocalePreference } = useI18n()
  return <button onClick={() => void setLocalePreference('en-US')}>English</button>
}

describe('WorkbenchTerminalSurface', () => {
  const getState = vi.fn(), create = vi.fn(), select = vi.fn(), input = vi.fn(), close = vi.fn(), remove = vi.fn(), exportOutput = vi.fn(), quoteOutput = vi.fn()
  const readOutput = vi.fn()
  let root: Root, container: HTMLDivElement, state: TerminalWorkbenchState, changed: (state: TerminalWorkbenchState) => void

  const session = (id = 'one', status: TerminalWorkbenchSession['status'] = 'running'): TerminalWorkbenchSession => ({
    id, title: `Shell ${id}`, shell: 'pwsh.exe', cwd: 'F:/project', createdAt: 1, outputBytes: 0, exitCode: status === 'exited' ? 0 : null,
    error: null, status, canClose: status === 'running',
  })

  const client = {
    request: async (method: string, values: Record<string, unknown>) => {
      switch (method) {
        case 'getState': return getState()
        case 'getLaunchOptions': return { shells: [], directories: [], defaultShellId: 'auto' }
        case 'create': return create(values)
        case 'select': return select(values)
        case 'input': return input(values.id, values.data)
        case 'close': return close(values.id)
        case 'remove': return remove(values.id)
        case 'exportOutput': return exportOutput(values.id)
        case 'quoteOutput': return quoteOutput(values)
        case 'readOutput': return readOutput(values)
        default: return null
      }
    },
    subscribe: (listener: typeof changed) => { changed = listener; return () => {} },
  } as HbsTerminalClient

  function TerminalLocaleHarness({ visible, narrow }: { visible: boolean; narrow: boolean }) {
    const { locale } = useI18n()
    return (
      <TerminalEnvironmentProvider value={{ client, language: locale }}>
        <WorkbenchTerminalSurface visible={visible} narrow={narrow} />
      </TerminalEnvironmentProvider>
    )
  }

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(250)
    terminals.length = 0
    state = { enabled: true, revision: 1, sessions: [] }
    getState.mockImplementation(async () => state)
    select.mockImplementation(async () => state)
    input.mockResolvedValue(undefined)
    readOutput.mockImplementation(async (values: { id: string; offset: number }) => ({ ...values, nextOffset: values.offset, totalBytes: values.offset, data: [] }))
    close.mockImplementation(async (id: string) => ({ ...state, revision: state.revision + 1, sessions: state.sessions.map((item) => item.id === id ? { ...item, status: 'exited', exitCode: 0, canClose: false } : item) }))
    remove.mockImplementation(async (id: string) => ({ ...state, revision: state.revision + 1, sessions: state.sessions.filter((item) => item.id !== id) }))
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {},
      terminalWorkbenchGetState: async () => state,
      onTerminalWorkbenchChanged: (callback: typeof changed) => { changed = callback; return () => {} },
      terminalWorkbenchCreate: create, terminalWorkbenchInput: input, terminalWorkbenchClose: close, terminalWorkbenchRemove: remove,
      terminalWorkbenchExportOutput: exportOutput, terminalWorkbenchOpenOutputDirectory: vi.fn(),
      terminalWorkbenchResize: vi.fn(), terminalWorkbenchReadOutput: vi.fn(),
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  async function render(visible = true) {
    await act(async () => root.render(
      <I18nProvider>
        <TerminalEnvironmentProvider value={{ client, language: 'zh-CN' }}>
          <WorkbenchTerminalSurface visible={visible} narrow={false} />
        </TerminalEnvironmentProvider>
      </I18nProvider>,
    ))
  }
  function button(label: string) {
    const found = [...container.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.getAttribute('aria-label') === label || node.textContent?.startsWith(label))
    expect(found, label).toBeDefined(); return found!
  }
  async function click(label: string) { await act(async () => button(label).click()) }
  async function menu() { await click('切换终端实例') }

  it('shows program states in the list independently of shell busy state and safely renders details', async () => {
    state.sessions = [{ ...session(), inputState: 'busy' }]
    await render(); await menu()
    const cases = [
      { state: 'working', label: '工作中' }, { state: 'idle', label: '等待指令' },
      { state: 'blocked', kind: 'permission', label: '等待授权' },
      { state: 'blocked', kind: 'question', label: '等待回答' },
      { state: 'blocked', kind: 'auth', label: '等待登录' },
      { state: 'done', label: '已完成' }, { state: 'error', label: '程序失败' },
    ] as const
    for (const item of cases) {
      state = { ...state, revision: state.revision + 1, sessions: [{ ...state.sessions[0]!, programStatuses: [{ id: '', state: item.state, ...('kind' in item ? { kind: item.kind } : {}), app: 'codex', msg: '<img src=x onerror=alert(1)>' }] }] }
      await act(async () => changed(state))
      expect(container.querySelector('[data-program-state]')?.textContent).toContain(item.label)
      expect(container.querySelector('[data-program-state]')?.getAttribute('title')).toContain('<img src=x onerror=alert(1)>')
      expect(container.querySelector('img')).toBeNull()
      expect(terminals[0]!.options.disableStdin).toBe(false)
    }
    expect(input).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  it('keeps Host state across hidden and reopened panels without replaying historical protocol replies or states', async () => {
    const bytes = [...new TextEncoder().encode('\x1b]7501;?\x07\x1b[c\x1b]7501;state=working:app=codex\x1b\\')]
    state.sessions = [{ ...session(), outputBytes: bytes.length, programStatuses: [{ id: '', state: 'done', app: 'codex' }] }]
    readOutput.mockImplementation(async ({ id, offset }: { id: string; offset: number }) => ({ id, offset, nextOffset: bytes.length, totalBytes: bytes.length, data: bytes.slice(offset) }))
    await render(); await menu()
    expect(container.querySelector('[data-program-state]')?.textContent).toContain('已完成')
    await render(false)
    state = { ...state, revision: 2, sessions: [{ ...state.sessions[0]!, programStatuses: [{ id: '', state: 'blocked', kind: 'auth' }] }] }
    await act(async () => changed(state))
    await render()
    expect(container.querySelector('[data-program-state]')?.textContent).toContain('等待登录')
    await act(async () => root.unmount())
    root = createRoot(container)
    await render(); await menu()
    expect(container.querySelector('[data-program-state]')?.textContent).toContain('等待登录')
    expect(readOutput.mock.calls.filter(([value]) => value.offset === 0)).toHaveLength(2)
    expect(input).not.toHaveBeenCalled()
  })

  it('starts empty without an extra input or an automatically created process', async () => {
    await render()
    expect(container.textContent).toContain('还没有终端实例')
    expect(container.querySelector('input')).toBeNull()
    expect(create).not.toHaveBeenCalled()
    create.mockResolvedValue({ ...state, revision: 2, sessions: [session()] })
    await click('新建终端')
    expect(create).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-hbs-terminal-id="one"]')).not.toBeNull()
  })

  it('quotes selected xterm text and falls back to the Host output without a selection', async () => {
    state.sessions = [{ ...session(), outputBytes: 120 }]
    await render()
    terminals[0]!.getSelection.mockReturnValue('selected 世界\nexact output')
    await click('引用到会话')
    expect(quoteOutput).toHaveBeenLastCalledWith({ id: 'one', selection: 'selected 世界\nexact output', toAi: false })
    terminals[0]!.getSelection.mockReturnValue('')
    await click('终端操作'); await click('交给 AI · 终端输出')
    expect(quoteOutput).toHaveBeenLastCalledWith({ id: 'one', toAi: true })
    expect(create).not.toHaveBeenCalled()
  })

  it('sends canvas input and Ctrl+C, clears only the canvas, and stops without removing the instance', async () => {
    state.sessions = [session()]
    await render()
    const terminal = terminals[0]!
    await act(async () => terminals[0]!.data('echo hello\r'))
    expect(input).toHaveBeenLastCalledWith('one', 'echo hello\r')
    const focusCalls = terminal.focus.mock.calls.length
    await act(async () => container.querySelector<HTMLElement>('[data-hbs-terminal-id]')!.click())
    expect(terminal.focus).toHaveBeenCalledTimes(focusCalls + 1)
    await click('发送 Ctrl+C')
    expect(input).toHaveBeenLastCalledWith('one', '\x03')
    expect(close).not.toHaveBeenCalled()
    await click('清屏')
    expect(terminal.clear).toHaveBeenCalledOnce()
    expect(remove).not.toHaveBeenCalled()
    await click('终端操作'); await click('停止终端')
    expect(close).toHaveBeenCalledExactlyOnceWith('one')
    expect(container.textContent).toContain('已退出 · 退出码 0')
    expect(container.querySelector('[data-hbs-terminal-id="one"]')).not.toBeNull()
    expect(terminal.options).toMatchObject({ disableStdin: true, cursorBlink: false })
    await click('终端操作')
    expect(button('停止终端').disabled).toBe(true)
    expect(button('发送 Ctrl+C').disabled).toBe(true)
    expect(create).not.toHaveBeenCalled()
  })

  it('updates canvas input when a reused terminal changes input state without producing output', async () => {
    state.sessions = [{ ...session(), inputState: 'starting' }]
    await render()
    expect(terminals[0]!.options.disableStdin).toBe(true)
    state = { ...state, revision: 2, sessions: [{ ...session(), inputState: 'busy' }] }
    await act(async () => changed(state))
    expect(terminals[0]!.options.disableStdin).toBe(false)
    await act(async () => terminals[0]!.data('continue\r'))
    expect(input).toHaveBeenLastCalledWith('one', 'continue\r')
    expect(create).not.toHaveBeenCalled()
  })

  it('waits for removal and returns to the empty state without creating another shell', async () => {
    state.sessions = [session()]
    let finish!: (value: TerminalWorkbenchState) => void
    remove.mockImplementation(() => new Promise<TerminalWorkbenchState>((resolve) => { finish = resolve }))
    await render()
    await click('终端操作'); await click('关闭并移除终端')
    expect(remove).toHaveBeenCalledExactlyOnceWith('one')
    await click('终端操作')
    expect(button('关闭并移除终端').disabled).toBe(true)
    expect(container.querySelector('[data-hbs-terminal-id="one"]')).not.toBeNull()
    await act(async () => finish({ ...state, revision: 2, sessions: [] }))
    expect(container.textContent).toContain('还没有终端实例')
    expect(terminals[0]!.dispose).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
  })

  it('keeps user stop available while another terminal operation is pending', async () => {
    state.sessions = [session()]
    let finish!: () => void
    exportOutput.mockReturnValue(new Promise<void>((resolve) => { finish = resolve }))
    await render(); await click('终端操作'); await click('导出完整终端输出')
    await click('终端操作')
    expect(button('停止终端').disabled).toBe(false)
    await click('停止终端')
    expect(close).toHaveBeenCalledExactlyOnceWith('one')
    expect(container.textContent).toContain('已退出')
    await act(async () => finish())
  })

  it('retains the selected instance on failure and ignores an older snapshot after successful removal', async () => {
    state.sessions = [session('one'), session('two')]
    await render()
    await menu(); await click('Shell two')
    remove.mockRejectedValueOnce(new Error('terminal_exit_unknown'))
    await click('终端操作'); await click('关闭并移除终端')
    expect(container.querySelector('[data-hbs-terminal-id="two"][data-selected="true"]')).not.toBeNull()
    expect(container.textContent).toContain('终端退出状态尚未确认')
    await click('终端操作'); await click('关闭并移除终端')
    await act(async () => changed(state))
    expect(container.querySelector('[data-hbs-terminal-id="two"]')).toBeNull()
    expect(container.querySelector('[data-hbs-terminal-id="one"][data-selected="true"]')).not.toBeNull()
  })

  it.each(['outside', 'escape', 'trigger'])('terminal instance menu closes by %s', async (action) => {
    state.sessions = [session()]; await render(); const trigger = button('切换终端实例'); await menu()
    expect(container.querySelector('[data-anchored-popup]')).not.toBeNull()
    await act(async () => {
      if (action === 'trigger') trigger.click()
      else if (action === 'escape') document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      else document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(container.querySelector('[data-anchored-popup]')).toBeNull()
    expect(input).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled()
  })

  it('binds to a pinned session in single-tab mode without rendering a nested instance switcher', async () => {
    state.sessions = [
      session('one'),
      { ...session('two'), programStatuses: [{ id: '', state: 'working', app: 'vite' }] },
    ]
    const openSettings = vi.fn()
    await act(async () => root.render(
      <I18nProvider>
        <TerminalEnvironmentProvider value={{ client, language: 'zh-CN', pinnedSessionId: 'two', openSettings }}>
          <WorkbenchTerminalSurface visible narrow={false} />
        </TerminalEnvironmentProvider>
      </I18nProvider>,
    ))
    expect(container.querySelector('[aria-label="切换终端实例"]')).toBeNull()
    expect(container.querySelector('[data-hbs-terminal-id="one"]')).toBeNull()
    expect(container.querySelector('[data-hbs-terminal-id="two"][data-selected="true"]')).not.toBeNull()
    expect(container.querySelector('[data-program-state="working"]')?.textContent).toContain('工作中')

    await click('终端操作')
    await click('设置默认 Shell…')
    expect(openSettings).toHaveBeenCalledTimes(1)
  })

  it('keeps a terminal mounted across visibility and language changes without reconnecting', async () => {
    state = { enabled: true, revision: 1, sessions: [{ id: 'shell', title: '用户终端', cwd: 'F:/用户目录', shell: 'pwsh', status: 'exited', createdAt: 1, outputBytes: 4, exitCode: 0, error: null, canClose: false }] }
    const renderLocale = (visible: boolean) => act(async () => root.render(<I18nProvider><LocaleControl /><TerminalLocaleHarness visible={visible} narrow={false} /></I18nProvider>))
    await renderLocale(true)
    expect(container.textContent).toContain('用户终端')
    await menu()
    expect(container.textContent).not.toContain('AI 命令任务')
    await menu()
    const canvas = container.querySelector('[data-hbs-terminal-id="shell"][data-selected="true"]')
    expect(canvas).not.toBeNull()
    expect(container.querySelector('input')).toBeNull()

    await renderLocale(false)
    await renderLocale(true)
    expect(container.querySelector('[data-hbs-terminal-id="shell"][data-selected="true"]')).toBe(canvas)
    expect(getState).toHaveBeenCalledOnce()
    expect(select).toHaveBeenCalledTimes(2)
    expect(select).toHaveBeenLastCalledWith({ id: 'shell' })

    await click('English')
    expect(container.querySelector('[data-hbs-terminal-id="shell"][data-selected="true"]')).toBe(canvas)
    expect(container.querySelector('input')).toBeNull()
    expect(container.textContent).toContain('用户终端')
    expect(container.textContent).toContain('Exit 0')
    expect(container.textContent).toContain('Output can still be selected and copied')
    expect(container.textContent).not.toContain('AI command')
    expect(getState).toHaveBeenCalledOnce()
    expect(select).toHaveBeenCalledTimes(2)
    expect(create).not.toHaveBeenCalled()
  })
})

describe('WorkbenchTasksSurface', () => {
  function command(status: RuntimeTaskCenterStatus, name: string = status, extra: Partial<RuntimeTaskCenterTask> = {}): RuntimeTaskCenterTask {
    const input = status === 'blocked'
      ? { legacyTasks: [{ taskId: name, command: name, status, startedAt: '2026-09-18T00:00:00Z', durationMs: 0, backgrounded: false }] }
      : { providerNeutralTasks: [{ taskId: name, description: name, status }] }
    return { ...buildRuntimeTaskCenterProjection(input)[0]!, displayLabel: name, ...extra }
  }

  let root: Root, container: HTMLDivElement, model: RuntimeTaskCenterModel
  const toggle = vi.fn(), more = vi.fn(), cancel = vi.fn(), clear = vi.fn(), confirm = vi.fn(), copy = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {} })
    vi.clearAllMocks()
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('navigator', { language: 'zh-CN', clipboard: { writeText: copy } })
    copy.mockResolvedValue(undefined)
    confirm.mockResolvedValue(true); clear.mockResolvedValue(undefined)
    model = { tasks: [], onToggleTask: toggle, onLoadMore: more, onCancel: cancel, onClear: clear, confirmClear: confirm }
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    closeAgentTask()
    useWorkbenchStore.setState({ ...initialState })
    vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals()
  })

  async function render(update: Partial<RuntimeTaskCenterModel> = {}, visible = true) {
    model = { ...model, ...update }
    await act(async () => root.render(<I18nProvider><LocaleControl /><WorkbenchTasksSurface model={model} visible={visible} /></I18nProvider>))
  }
  function button(label: string) {
    const found = [...container.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.getAttribute('aria-label') === label || node.textContent === label)
    expect(found, label).toBeDefined()
    return found!
  }
  async function click(label: string) { await act(async () => button(label).click()) }
  const section = (key: string) => container.querySelector<HTMLElement>(`[data-task-section="${key}"]`)!
  const finishedToggle = () => section('history').querySelector<HTMLButtonElement>('button[aria-expanded]')!

  it('retains a workflow expansion while parked, indexes its members once, and folds its ended graph into history', async () => {
    let workflow: StageWorkflow = { id: 'workflow', rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: 'call', status: 'running', createdAt: 1, updatedAt: 2, revision: 1,
      definition: { title: 'Pipeline', nodes: [{ id: 'a', title: 'Child A', prompt: 'Inspect', dependsOn: [] }, { id: 'b', title: 'Report', prompt: 'Report', dependsOn: ['a'] }] },
      nodes: [{ id: 'a', status: 'running', attempts: [{ taskId: 'task-a', executionId: 'a-run' }] }, { id: 'b', status: 'pending', attempts: [] }] }
    let task: AgentTask = { id: 'task-a', rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: 'a', childSessionId: 'child-a', title: 'Child A', prompt: 'Inspect', provider: 'xai', model: 'grok-4.7', createdAt: 1, updatedAt: 2, revision: 1,
      executions: [{ id: 'a-run', requestId: 'a', prompt: 'Inspect', status: 'running', createdAt: 1 }] }
    const workflowEvents = new Set<(event: StageWorkflowChanged) => void>(), agentEvents = new Set<(event: AgentTaskChanged) => void>()
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN',
      stageWorkflow: async () => ({ ok: true, snapshot: { sessionId: 'root', workflows: [workflow] } }),
      agentTask: async () => ({ ok: true, snapshot: { sessionId: 'root', tasks: [task] } }),
      onStageWorkflowChanged: (callback: (event: StageWorkflowChanged) => void) => { workflowEvents.add(callback); return () => workflowEvents.delete(callback) },
      onAgentTaskChanged: (callback: (event: AgentTaskChanged) => void) => { agentEvents.add(callback); return () => agentEvents.delete(callback) },
    })
    useWorkbenchStore.setState({ ...initialState, sessions: [{ id: 'root', title: 'Parent', createdAt: 1, updatedAt: 1, messageCount: 0 }], currentSessionId: 'root' })
    closeAgentTask(); closeAgentTask()
    await render(); await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelectorAll('[data-workflow-id]')).toHaveLength(1)
    expect(container.querySelector('.hbs-agent-summary')).toBeNull()
    await click('展开工作流 · Pipeline')
    expect(container.textContent).toContain('grok-4.7')
    await render({}, false); await render({}, true); await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelector('[data-workflow-id]')?.getAttribute('data-open')).toBe('true')
    task = { ...task, revision: 2, executions: [{ ...task.executions[0], status: 'failed' }] }
    workflow = { ...workflow, revision: 2, status: 'failed', nodes: [{ ...workflow.nodes[0], status: 'failed' }, { ...workflow.nodes[1], status: 'blocked' }] }
    await act(async () => {
      for (const callback of agentEvents) callback({ sessionId: 'root', taskId: task.id, revision: 2 })
      for (const callback of workflowEvents) callback({ sessionId: 'root', workflowId: workflow.id, revision: 2 })
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })
    expect(section('history').querySelector('[data-workflow-id]')?.getAttribute('data-density')).toBe('row')
    expect(section('history').querySelector('[data-workflow-id]')?.getAttribute('data-open')).toBe('false')
    expect(container.textContent).toContain('1 项失败')
  })

  it('keeps interruption available while unrelated history removal is busy', async () => {
    const active = command('running', 'Active')
    await render({ tasks: [active, command('completed')], busy: true })
    expect(button('中断 Active').disabled).toBe(false)
    expect(button('中断 Active').dataset.hbsTooltip).toBe('中断 Active')
    expect(button('中断 Active').hasAttribute('title')).toBe(false)
    expect(button('移除历史记录').disabled).toBe(true)
    await click('中断 Active')
    expect(cancel).toHaveBeenCalledExactlyOnceWith(active)
  })

  it('shows a saved terminal result while retaining recovered execution authority and a separate remove action', async () => {
    const remove = vi.fn().mockResolvedValue(undefined)
    const task = command('orphaned_unconfirmed', 'Saved task', { historicalResult: { status: 'completed', createdAt: '2026-09-18T00:00:00Z', updatedAt: '2026-09-18T00:00:12Z', exitCode: 0 } })
    await render({ tasks: [task], onRemove: remove })
    await act(async () => finishedToggle().click())
    expect(section('history').textContent).toContain('12s · 已完成')
    expect(section('history').textContent).toContain('上次记录')
    expect(container.querySelector('[aria-label="中断 Saved task"]')).toBeNull()
    expect(button('移除记录 · Saved task').dataset.hbsTooltip).toBe('移除记录，保留日志，不会终止进程。')
    await click('移除记录 · Saved task')
    expect(remove).toHaveBeenCalledExactlyOnceWith(task)
    expect(toggle).not.toHaveBeenCalled()
    expect(button('展开任务 · Saved task').getAttribute('aria-expanded')).toBe('false')
  })

  it('captures the current history before confirmation so later completed tasks are not removed', async () => {
    const old = command('orphaned_unconfirmed', 'Old')
    let resolve!: (confirmed: boolean) => void
    confirm.mockImplementationOnce(() => new Promise<boolean>((done) => { resolve = done }))
    await render({ tasks: [old, command('running', 'Later')] })
    await click('移除历史记录')
    await render({ tasks: [old, command('completed', 'Later')] })
    await act(async () => resolve(true))
    expect(clear).toHaveBeenCalledExactlyOnceWith([old])
  })

  it('shows the empty face without fabricating workflow records', async () => {
    await render()
    expect(container.textContent).toContain('没有正在运行的任务')
    expect(container.textContent).not.toContain('阶段工作流记录暂不可用')
    expect(container.querySelector('[data-task-key]')).toBeNull()
    expect(toggle).not.toHaveBeenCalled()
  })

  it('groups unknown results in history without changing runtime status or execution authority', async () => {
    const tasks = (['running', 'backgrounded', 'blocked', 'orphaned_unconfirmed', 'completed', 'failed', 'timed_out', 'cancelled'] as const).map((status) => command(status))
    await render({ tasks })
    expect([...section('active').querySelectorAll('[data-task-key]')].map((node) => node.textContent)).toEqual([expect.stringContaining('running'), expect.stringContaining('backgrounded'), expect.stringContaining('blocked')])
    expect(section('attention')).toBeNull()
    expect(tasks[3]).toMatchObject({ status: 'orphaned_unconfirmed', section: 'attention', authority: 'recovered' })
    expect(finishedToggle().getAttribute('aria-expanded')).toBe('false')
    await act(async () => finishedToggle().click())
    expect([...section('history').querySelectorAll('[data-task-key]')].map((node) => node.querySelector('button')?.getAttribute('aria-label'))).toEqual([
      '展开任务 · orphaned_unconfirmed', '展开任务 · completed', '展开任务 · failed', '展开任务 · timed_out', '展开任务 · cancelled',
    ])
    expect(section('active').textContent).toContain('—')
    expect(toggle).not.toHaveBeenCalled()
  })

  it('keeps output collapsed per card and delegates paging and retry to the existing model', async () => {
    const first = command('running', 'Build'), second = command('backgrounded', 'Watch')
    const ready = { status: 'ready' as const, content: 'first output', hasMore: true, truncated: true, previewOnly: false }
    await render({ tasks: [first, second], outputStateByTaskKey: { [first.key]: ready, [second.key]: { ...ready, content: 'second output' } } })
    expect(container.textContent).not.toContain('first output')
    expect(container.textContent).not.toContain('second output')
    expect(toggle).not.toHaveBeenCalled()
    await click('展开任务 · Build')
    expect(toggle).toHaveBeenCalledExactlyOnceWith(first)
    expect(container.textContent).toContain('first output')
    expect(container.textContent).not.toContain('second output')
    expect(container.textContent).toContain('当前显示的输出已截断，复制仅包含这里保留的内容。')
    const region = container.querySelector<HTMLElement>('[role="region"]')!
    Object.defineProperties(region, { clientHeight: { value: 220 }, scrollHeight: { value: 500 } })
    more.mockClear()
    region.scrollTop = 100
    await act(async () => region.dispatchEvent(new Event('scroll', { bubbles: true })))
    expect(more).not.toHaveBeenCalled()
    await render({ outputStateByTaskKey: { [first.key]: { ...ready, content: 'next page' } } })
    region.scrollTop = 280
    await act(async () => { region.dispatchEvent(new Event('scroll', { bubbles: true })); region.dispatchEvent(new Event('scroll', { bubbles: true })) })
    expect(more).toHaveBeenCalledExactlyOnceWith(first)
    await render({ outputStateByTaskKey: { [first.key]: { ...ready, status: 'loading' } } })
    await act(async () => region.dispatchEvent(new Event('scroll', { bubbles: true })))
    expect(more).toHaveBeenCalledOnce()
    expect(container.querySelector('[role="status"]')?.textContent).toBe('正在读取输出…')
    await render({ outputStateByTaskKey: { [first.key]: { ...ready, status: 'error' } } })
    expect(container.textContent).toContain('first output')
    await click('读取输出失败 · 重试')
    expect(toggle).toHaveBeenLastCalledWith(first)
    expect(toggle).toHaveBeenCalledTimes(2)
    await click('展开任务 · Watch')
    expect(button('收起任务 · Build').getAttribute('aria-expanded')).toBe('true')
    expect(button('收起任务 · Watch').getAttribute('aria-expanded')).toBe('true')
  })

  it('labels legacy previews truthfully and respects read and cancellation capabilities', async () => {
    const preview = command('orphaned_unconfirmed', 'Recovered'), blocked = command('blocked', 'Denied', { canReadOutput: false, canCancel: false })
    await render({ tasks: [preview, blocked], outputStateByTaskKey: { [preview.key]: { status: 'ready', content: 'last lines', hasMore: false, truncated: true, previewOnly: true } } })
    await act(async () => finishedToggle().click())
    await click('展开任务 · Recovered')
    expect(container.textContent).toContain('仅有历史输出预览，无法继续读取。')
    expect(container.textContent).not.toContain('完整输出保留在任务记录中')
    await click('展开任务 · Denied')
    expect(container.querySelector('[aria-label="输出 · Denied"]')).toBeNull()
    expect(container.querySelector('[aria-label^="中断 "]')).toBeNull()
  })

  it('interrupts the selected task and waits for the authoritative completion before moving it', async () => {
    const first = command('running', 'Build'), second = command('backgrounded', 'Watch')
    await render({ tasks: [first, second] })
    await click('中断 Build')
    expect(cancel).toHaveBeenCalledExactlyOnceWith(first)
    expect(section('active').textContent).toContain('Build')
    await render({ actionKey: first.key })
    expect(button('中断 Build').disabled).toBe(true)
    expect(button('中断 Watch').disabled).toBe(false)
    await render({ tasks: [command('cancelled', 'Build', { exitCode: 130 }), second], actionKey: null })
    expect(finishedToggle().getAttribute('aria-expanded')).toBe('true')
    expect(button('收起任务 · Build').getAttribute('aria-expanded')).toBe('true')
    expect(section('history').textContent).toContain('已中断')
    expect(section('history').querySelector('.hbs-task-failure')).toBeNull()
    expect(section('history').textContent).toContain('退出码 130')
  })

  it('opens finished once on a transition even while hidden, without overriding a later manual collapse', async () => {
    const old = command('completed', 'Old'), running = command('running', 'Build')
    await render({ tasks: [old, running] })
    expect(finishedToggle().getAttribute('aria-expanded')).toBe('false')
    const done = command('completed', 'Build', { exitCode: 0, durationMs: 47000 })
    await render({ tasks: [old, done] }, false)
    expect(finishedToggle().getAttribute('aria-expanded')).toBe('true')
    button('展开任务 · Build').focus()
    await click('展开任务 · Build')
    expect(document.activeElement).toBe(button('收起任务 · Build'))
    expect(section('history').textContent).toContain('✓ 退出码 0')
    expect(section('history').textContent).toContain('47s')
    await click('收起任务 · Build')
    expect(document.activeElement).toBe(button('展开任务 · Build'))
    await act(async () => finishedToggle().click())
    await render({ tasks: [old, { ...done, message: 'final output arrived' }] })
    expect(finishedToggle().getAttribute('aria-expanded')).toBe('false')
    await render({ tasks: [old, done, command('running', 'Next')] })
    await render({ tasks: [old, done, command('failed', 'Next', { exitCode: 2, reasonCode: 'build_failed', message: 'Compile error' })] })
    expect(finishedToggle().getAttribute('aria-expanded')).toBe('true')
    await click('展开任务 · Next')
    expect(section('history').textContent).toContain('退出码 2')
    expect(section('history').textContent).not.toContain('build_failed')
    await click('诊断详情')
    expect(section('history').textContent).toContain('build_failed')
    expect(section('history').textContent).toContain('Compile error')
  })

  it('uses the existing clear confirmation and keeps records until the model updates', async () => {
    await render({ tasks: [command('running'), command('completed')] })
    confirm.mockResolvedValueOnce(false)
    await click('移除历史记录')
    expect(clear).not.toHaveBeenCalled()
    await click('移除历史记录')
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(clear).toHaveBeenCalledOnce()
    expect(section('history')).not.toBeNull()
    expect(section('active').textContent).toContain('running')
    clear.mockRejectedValueOnce(new Error('Could not clear history'))
    await click('移除历史记录')
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not clear history')
  })

  it('translates controls without changing user labels, output or expanded state', async () => {
    const task = command('backgrounded', '用户命令')
    await render({ tasks: [task], outputStateByTaskKey: { [task.key]: { status: 'ready', content: '用户原文\n  output', hasMore: false, truncated: false, previewOnly: false } } })
    await click('展开任务 · 用户命令')
    toggle.mockClear()
    await click('English')
    expect(button('Collapse task · 用户命令').getAttribute('aria-expanded')).toBe('true')
    expect(button('Collapse task · 用户命令').textContent).toContain('用户命令')
    expect(container.textContent).toContain('Output')
    expect(container.textContent).toContain('用户原文\n  output')
    expect(container.textContent).toContain('Running in background')
    expect(toggle).not.toHaveBeenCalled()
  })

  it('updates a running duration only while visible and catches up from the shared timestamp', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-18T00:00:05Z'))
    await render({ tasks: [command('running', 'Build', { createdAt: '2026-09-18T00:00:00Z' })] })
    expect(section('active').textContent).toContain('5s')
    await act(async () => vi.advanceTimersByTime(2000))
    expect(section('active').textContent).toContain('7s')
    await render({}, false)
    await act(async () => vi.advanceTimersByTime(10000))
    expect(section('active').textContent).toContain('7s')
    await render({}, true)
    expect(section('active').textContent).toContain('17s')
  })

  it('keeps technical errors folded, copies only available output and does not collapse on detail actions', async () => {
    const task = command('orphaned_unconfirmed', 'Command', { createdAt: '2026-09-18T00:00:00Z', updatedAt: '2026-09-18T00:00:00Z', durationMs: 0,
      message: 'The previous Host task catalog is not an authenticated terminal receipt.', reasonCode: 'sandbox_command_task_host_restarted' })
    await render({ tasks: [task], outputStateByTaskKey: { [task.key]: { status: 'ready', content: 'retained output', hasMore: false, truncated: false, previewOnly: true } } })
    expect(container.querySelector('[aria-label="移除历史记录"]')).not.toBeNull()
    await act(async () => finishedToggle().click())
    await act(async () => container.querySelector<HTMLElement>('[data-task-key]')!.click())
    expect(button('收起任务 · 命令任务').getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('结果未确认')
    expect(container.textContent).toContain('命令 · —')
    expect(container.textContent).not.toContain('0s')
    expect(container.textContent).not.toContain(task.reasonCode)
    const copyAction = button('复制输出 · 命令任务')
    expect(copyAction.dataset.hbsTooltip).toBe('复制已读取的输出')
    await click('复制输出 · 命令任务')
    expect(copyAction.dataset.hbsTooltip).toBe('已复制')
    expect(copyAction.hasAttribute('data-copied')).toBe(true)
    expect(copy).toHaveBeenCalledExactlyOnceWith('retained output')
    expect(button('收起任务 · 命令任务').getAttribute('aria-expanded')).toBe('true')
    await click('诊断详情')
    expect(container.textContent).toContain(task.reasonCode)
    await click('复制诊断')
    expect(copy).toHaveBeenLastCalledWith(`${task.message}\n${task.reasonCode}`)
    await act(async () => container.querySelector('.hbs-task-output')!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(button('收起任务 · 命令任务').getAttribute('aria-expanded')).toBe('true')
  })

  it('does not poll a hidden card or retry failed output automatically', async () => {
    vi.useFakeTimers()
    const task = command('running', 'Build')
    const ready = { status: 'ready' as const, content: 'live output', hasMore: false, truncated: false, previewOnly: false }
    await render({ tasks: [task], outputStateByTaskKey: { [task.key]: ready } })
    await click('展开任务 · Build')
    const region = container.querySelector<HTMLElement>('[role="region"]')!
    Object.defineProperties(region, { clientHeight: { value: 100 }, scrollHeight: { value: 100 } })
    more.mockClear()
    await act(async () => vi.advanceTimersByTime(1000))
    expect(more).toHaveBeenCalledOnce()
    await render({}, false)
    await act(async () => vi.advanceTimersByTime(3000))
    expect(more).toHaveBeenCalledOnce()
    await render({ outputStateByTaskKey: { [task.key]: { ...ready, status: 'error' } } })
    more.mockClear(); toggle.mockClear()
    await act(async () => vi.advanceTimersByTime(3000))
    expect(more).not.toHaveBeenCalled()
    expect(toggle).not.toHaveBeenCalled()
  })

  it('shows a steady waiting message for an active empty task and switches to no-output only after completion', async () => {
    const running = command('backgrounded', 'Sync')
    const emptyReady = { status: 'ready' as const, content: '', hasMore: false, truncated: false, previewOnly: false }
    await render({ tasks: [running], outputStateByTaskKey: { [running.key]: emptyReady } })
    await click('展开任务 · Sync')
    expect(container.querySelector('.hbs-task-output')?.textContent).toBe('等待命令输出…')
    expect(container.querySelector('[role="status"]')).toBeNull()
    const done = command('completed', 'Sync', { exitCode: 0 })
    await render({ tasks: [done], outputStateByTaskKey: { [done.key]: emptyReady } })
    expect(container.querySelector('.hbs-task-output')?.textContent).toBe('暂无输出')
  })

  it('uses 2-level navigation: opening a workflow expands it directly on Tasks surface and child back returns in one step', async () => {
    const workflow: StageWorkflow = {
      id: 'wf-nav', rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: 'call', status: 'running', createdAt: 1, updatedAt: 2, revision: 1,
      definition: { title: 'Localization Plan', nodes: [{ id: 'n1', title: 'Scan Scripts', prompt: 'Count strings', dependsOn: [] }] },
      nodes: [{ id: 'n1', status: 'running', attempts: [{ taskId: 'task-n1', executionId: 'exec-n1' }] }],
    }
    const childTask: AgentTask = {
      id: 'task-n1', rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: 'n1', childSessionId: 'child-n1',
      title: 'Scan Scripts', prompt: 'Count strings', provider: 'google-vertex', model: 'google/gemini-4-carbon', createdAt: 1, updatedAt: 2, revision: 1,
      executions: [{ id: 'exec-n1', requestId: 'n1', prompt: 'Count strings', status: 'running', createdAt: 1, startedAt: 2 }],
    }
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      stageWorkflow: async () => ({ ok: true, snapshot: { sessionId: 'root', workflows: [workflow] } }),
      agentTask: async (req: { type: string }) => req.type === 'detail'
        ? { ok: true, snapshot: { sessionId: 'root', tasks: [childTask] }, detail: { task: childTask, hasMore: false, messages: [] } }
        : { ok: true, snapshot: { sessionId: 'root', tasks: [childTask] } },
      onStageWorkflowChanged: () => () => {},
      onAgentTaskChanged: () => () => {},
    })
    useWorkbenchStore.setState({ ...initialState, sessions: [{ id: 'root', title: 'Parent', createdAt: 1, updatedAt: 1, messageCount: 0 }], currentSessionId: 'root', openWorkbenchSurface: vi.fn() })
    closeAgentTask()
    await render(); await act(async () => { await vi.dynamicImportSettled() })

    await act(async () => { openStageWorkflow('root', 'wf-nav') })
    expect(container.querySelector('[data-screen-label]')?.getAttribute('data-screen-label')).toBe('任务面')
    expect(container.querySelector('[data-workflow-id="wf-nav"]')?.getAttribute('data-open')).toBe('true')

    await click('Scan Scripts · 进行中')
    await act(async () => { await vi.dynamicImportSettled() })
    expect(container.querySelector('[data-screen-label]')?.getAttribute('data-screen-label')).toBe('子任务记录')

    const backBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.getAttribute('aria-label')?.includes('返回任务'))!
    expect(backBtn).toBeDefined()
    expect(backBtn.textContent).toBe('Scan Scripts')
    await act(async () => backBtn.click())
    expect(container.querySelector('[data-screen-label]')?.getAttribute('data-screen-label')).toBe('任务面')
    expect(container.querySelector('[data-workflow-id="wf-nav"]')?.getAttribute('data-open')).toBe('true')
  })
})

describe('AgentTaskDetails', () => {
  let root: Root, node: HTMLDivElement, task: AgentTask
  const api = vi.fn()
  const events = new Set<(event: AgentTaskChanged) => void>()
  const snapshot = () => ({ sessionId: 'parent', tasks: [task] })
  function App() { const state = useAgentTasks('parent'); return <I18nProvider><AgentTaskDetails task={state.tasks[0] ?? task} visible /></I18nProvider> }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    task = { id: 'task', rootSessionId: 'parent', parentSessionId: 'parent', parentTurnId: 'turn', spawnCallId: 'spawn', childSessionId: 'child',
      title: 'Inspect native tasks', prompt: 'Inspect the selected files.', provider: 'deepseek', model: 'deepseek-v4-flash', createdAt: 1, updatedAt: 2, revision: 1,
      executions: [{ id: 'execution-1', requestId: 'spawn', prompt: 'Inspect', status: 'running', createdAt: 1, startedAt: 2 }] }
    api.mockReset(); events.clear()
    api.mockImplementation(async (request: AgentTaskRequest) => {
      if (request.type === 'detail') return { ok: true, snapshot: snapshot(), detail: { task, hasMore: false, messages: [{ id: 'answer', role: 'assistant', content: 'Retained output', timestamp: 3 }] } }
      if (request.type === 'interrupt') task = { ...task, revision: 2, executions: task.executions.map((execution) => ({ ...execution, status: 'cancelled', result: 'Retained output', finishedAt: 5 })) }
      return { ok: true, snapshot: snapshot() }
    })
    vi.stubGlobal('workbench', { agentTask: api, onAgentTaskChanged: (callback: (event: AgentTaskChanged) => void) => { events.add(callback); return () => events.delete(callback) }, getLocalePreference: async () => 'zh-CN' })
    useWorkbenchStore.setState({ ...initialState, sessions: [{ id: 'parent', title: 'Parent conversation', createdAt: 1, updatedAt: 1, messageCount: 0 }], currentSessionId: 'parent' })
    node = document.createElement('div'); document.body.append(node); root = createRoot(node)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    node.remove()
    closeAgentTask()
    useWorkbenchStore.setState({ ...initialState })
    vi.useRealTimers(); vi.unstubAllGlobals()
  })

  it('reads the terminal history when its revision arrives during an earlier detail read', async () => {
    let finishEarlier!: (response: unknown) => void
    const earlier = new Promise((resolve) => { finishEarlier = resolve })
    const oldTask = structuredClone(task)
    let reads = 0
    api.mockImplementation(async (request: AgentTaskRequest) => {
      if (request.type !== 'detail') return { ok: true, snapshot: snapshot() }
      if (++reads === 1) return earlier
      return { ok: true, snapshot: snapshot(), detail: { task, hasMore: false, messages: [{ id: 'answer', role: 'assistant', content: 'Final durable output', timestamp: 3 }] } }
    })
    await act(async () => root.render(<App />))
    task = { ...task, revision: 2, executions: [{ ...task.executions[0], status: 'completed', finishedAt: 5 }] }
    await act(async () => { for (const event of events) event({ sessionId: 'parent', taskId: task.id, revision: 2 }) })
    await act(async () => finishEarlier({ ok: true, snapshot: { sessionId: 'parent', tasks: [oldTask] }, detail: { task: oldTask, hasMore: false, messages: [{ id: 'answer', role: 'assistant', content: 'Earlier output', timestamp: 3 }] } }))
    await act(async () => { await vi.waitFor(() => expect(reads).toBe(2)) })
    expect(node.textContent).toContain('Final durable output')
    expect(node.textContent).not.toContain('Earlier output')
  })

  it('uses live stream updates and durable revisions without reading history on each clock tick', async () => {
    vi.useFakeTimers()
    await act(async () => root.render(<App />))
    api.mockClear()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(api.mock.calls.filter(([request]) => request.type === 'detail')).toHaveLength(0)
    await act(async () => useWorkbenchStore.setState({ messagesBySession: { child: [{ id: 'live', role: 'assistant', timestamp: 4, content: 'Live child text', isComplete: false }] } }))
    expect(node.textContent).toContain('Live child text')
    expect(node.querySelector('.hbs-agent-live-status [role=status]')?.textContent).toBe('正在回复…')
    await act(async () => useWorkbenchStore.setState({ messagesBySession: { child: [{ id: 'live', role: 'assistant', timestamp: 4,
      content: '', isComplete: false, toolCalls: [{ name: 'skills_read', id: 'skill', arguments: { id: 'writer' }, status: 'running' }] }] } }))
    expect(node.querySelector('.hbs-agent-live-status [role=status]')?.textContent).toBe('正在读取技能')
    expect(api.mock.calls.filter(([request]) => request.type === 'detail')).toHaveLength(0)
    await act(async () => useWorkbenchStore.setState({ messageHistoryBySession: { child: { hasMore: false, loading: false, oldestMessageId: 'answer', historyRevision: 2 } } }))
    expect(api.mock.calls.filter(([request]) => request.type === 'detail')).toHaveLength(1)
  })

  it('defers hidden child transcript updates and reads the latest durable boundary when shown', async () => {
    const draw = async (visible: boolean) => act(async () => root.render(<I18nProvider><AgentTaskDetails task={task} visible={visible} /></I18nProvider>))
    await draw(true)
    expect(node.textContent).toContain('Retained output')
    await draw(false)
    api.mockClear()
    await act(async () => useWorkbenchStore.setState({
      messagesBySession: { child: [{ id: 'live', role: 'assistant', timestamp: 4, content: 'Latest hidden child text', isComplete: false }] },
      messageHistoryBySession: { child: { hasMore: false, loading: false, oldestMessageId: 'answer', historyRevision: 3 } },
    }))
    expect(node.textContent).not.toContain('Latest hidden child text')
    expect(api.mock.calls.filter(([request]) => request.type === 'detail')).toHaveLength(0)
    await draw(true)
    expect(node.textContent).toContain('Latest hidden child text')
    expect(api.mock.calls.filter(([request]) => request.type === 'detail')).toHaveLength(1)
    expect(useWorkbenchStore.getState().currentSessionId).toBe('parent')
  })

  it('keeps the conversation canvas clean without inspector usage footnotes and resolves friendly model names', async () => {
    useWorkbenchStore.setState((state) => ({
      ...state,
      availableModels: [{
        id: 'api::vertex::gemini-4-carbon', modelId: 'gemini-4-carbon', name: 'Gemini 4 Carbon',
        provider: 'Google Vertex', providerId: 'google-vertex', channelName: 'Vertex AI',
        channelType: 'api', backendType: 'native_agent', available: true,
      }],
    }))
    task = {
      ...task, revision: 10, provider: 'google-vertex', model: 'google/gemini-4-carbon',
      executions: [{ ...task.executions[0], status: 'cancelled', finishedAt: 5, error: 'Cancelled by user', usage: { totalTokens: 14_988 }, usageIncomplete: true }],
    }
    await act(async () => root.render(<App />))
    expect(node.querySelector('.hbs-agent-model-line')?.textContent).toContain('模型 Gemini 4 Carbon')
    expect(node.querySelector('.hbs-agent-model-line')?.getAttribute('title')).toBe('google-vertex · gemini-4-carbon')
    expect(node.querySelector('h2')).toBeNull()
    expect(node.textContent).not.toContain('用量记录不完整')
    expect(node.textContent).not.toContain('14,988 tokens')
    expect(node.textContent).not.toContain('Cancelled by user')
    expect(node.querySelector('.hbs-agent-live-status')?.textContent).toContain('已停止')
  })

  it('shows retained activity and interrupts the exact child execution without changing the main session', async () => {
    await act(async () => root.render(<App />))
    expect(node.querySelector('[data-transcript]')?.getAttribute('data-transcript')).toBe('child')
    expect(node.querySelector('[data-interruptions]')?.getAttribute('data-interruptions')).toBe('child')
    expect(node.textContent).toContain('Retained output')
    expect(node.querySelector('.hbs-agent-model-line')?.textContent).toContain('模型 deepseek-v4-flash')
    expect(node.querySelector('.hbs-agent-model-line')?.getAttribute('title')).toBe('deepseek · deepseek-v4-flash')
    const stop = [...node.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('中断子任务'))!
    await act(async () => stop.click())
    expect(api).toHaveBeenCalledWith({ type: 'interrupt', sessionId: 'parent', taskId: 'task', executionId: 'execution-1' })
    expect(node.textContent).toContain('已停止')
    expect(node.textContent).toContain('继续任务')
    expect(useWorkbenchStore.getState().currentSessionId).toBe('parent')
  })

  it('offers explicit continuation for a retained paused queue', async () => {
    task = { ...task, queuePaused: true, executions: [
      { ...task.executions[0], status: 'failed', finishedAt: 3 },
      { id: 'execution-2', requestId: 'followup', prompt: 'Next step', status: 'queued', createdAt: 4 },
    ] }
    await act(async () => root.render(<App />))
    expect(node.textContent).toContain('待继续')
    const resume = [...node.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('继续任务'))!
    await act(async () => resume.click())
    expect(api).toHaveBeenCalledWith(expect.objectContaining({ type: 'continue', sessionId: 'parent', taskId: 'task' }))
  })

  it('renders rich markdown in the prompt bubble, deduplicates the initial agent-input bubble, and displays live provider retry status', async () => {
    const longPrompt = [
      '你负责对工作区进行**全量盘点**，使用 `exec_command` 读取脚本。',
      ...Array.from({ length: 7 }, (_, i) => `Line ${i + 1}: Inspect module and report metrics carefully.`),
    ].join('\n')
    task = { ...task, prompt: longPrompt }
    api.mockImplementation(async (request: AgentTaskRequest) => {
      if (request.type === 'detail') {
        return {
          ok: true, snapshot: snapshot(),
          detail: {
            task, hasMore: false,
            messages: [
              { id: 'agent-input:execution-1', role: 'user', content: longPrompt, timestamp: 2 },
              { id: 'agent-input:execution-2', role: 'user', content: 'Follow-up instruction', timestamp: 4 },
              { id: 'answer-2', role: 'assistant', content: 'Updated report', timestamp: 5 },
            ],
          },
        }
      }
      return { ok: true, snapshot: snapshot() }
    })
    await act(async () => root.render(<I18nProvider><AgentTaskDetails task={task} visible workflowNode /></I18nProvider>))
    const backButton = node.querySelector<HTMLButtonElement>('.hbs-agent-back')!
    expect(backButton.getAttribute('aria-label')).toContain('返回任务')
    expect(backButton.textContent).toBe('Inspect native tasks')
    const promptCard = node.querySelector('.hbs-agent-prompt-card')!
    expect(promptCard.querySelector('strong')?.textContent).toBe('全量盘点')
    expect(promptCard.querySelector('code')?.textContent).toBe('exec_command')
    expect(promptCard.getAttribute('data-collapsed')).toBe('true')
    const toggle = node.querySelector<HTMLButtonElement>('.hbs-agent-prompt-toggle')!
    expect(toggle.textContent).toBe('展开全部')
    await act(async () => toggle.click())
    expect(promptCard.getAttribute('data-collapsed')).toBe('false')
    expect(toggle.textContent).toBe('收起')
    expect(node.querySelector('[data-transcript]')?.textContent).toBe('Follow-up instruction|Updated report')

    await act(async () => useWorkbenchStore.setState({
      messagesBySession: {
        child: [{
          id: 'live-retry', role: 'assistant', timestamp: 6, content: '', isComplete: false,
          meta: { providerRecovery: { status: 'waiting', attempt: 4, retryAt: Date.now() + 15_000, code: '429', message: 'Rate limited' } },
        }],
      },
    }))
    expect(node.querySelector('.hbs-agent-live-status')?.textContent).toContain('第 4 次')
    const reason = node.querySelector<HTMLButtonElement>('.hbs-agent-live-status [aria-label="查看重试原因"]')
    expect(reason).toBeTruthy()
    await act(async () => reason!.click())
    expect(node.querySelector('.hbs-agent-live-status [role="tooltip"]')?.textContent).toBe('429 · Rate limited')
  })
})

describe('NativeWorkflowCard', () => {
  let root: Root, container: HTMLDivElement, workflow: StageWorkflow, tasks: AgentTask[]
  const api = vi.fn()
  function App({ shown = true, density = 'panel' as 'panel' | 'chat' | 'row', defaultOpen = false }) {
    const state = useStageWorkflows('root'), selected = useAgentTaskSelection()
    const [view, setView] = useState<NativeWorkflowViewState>()
    return <I18nProvider>{shown && <NativeWorkflowCard workflow={state.workflows[0] ?? workflow} tasks={tasks} density={density} defaultOpen={defaultOpen} viewState={view} onViewStateChange={setView} />}<output>{JSON.stringify(selected)}</output></I18nProvider>
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(10_000)
    workflow = { id: 'workflow', rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: 'launch', status: 'running', createdAt: 1, updatedAt: 2, revision: 1,
      definition: { title: '并行检查并汇总', maxConcurrency: 3, nodes: [{ id: 'a', title: '终端检查', prompt: 'Inspect input', dependsOn: [], stage: '并行检查' }, { id: 'b', title: '恢复检查', prompt: 'Inspect recovery', dependsOn: [], stage: '并行检查' }, { id: 'c', title: '汇总', prompt: 'Summarize', dependsOn: ['a', 'b'], stage: '汇总' }] },
      nodes: [{ id: 'a', status: 'running', attempts: [{ taskId: 'task-a', executionId: 'a-run' }] }, { id: 'b', status: 'completed', attempts: [{ taskId: 'task-b', executionId: 'b-run' }] }, { id: 'c', status: 'pending', attempts: [] }] }
    tasks = ['a', 'b'].map((id, index) => ({ id: `task-${id}`, rootSessionId: 'root', parentSessionId: 'root', parentTurnId: 'turn', spawnCallId: id, childSessionId: `child-${id}`, title: workflow.definition.nodes[index].title, prompt: 'Inspect', provider: 'google-vertex', model: 'google/gemini-4-carbon', createdAt: 1, updatedAt: 2, revision: 1,
      executions: [{ id: `${id}-run`, requestId: id, prompt: 'Inspect', status: index ? 'completed' : 'running', createdAt: 1, startedAt: 1000, ...(index ? { finishedAt: 4000 } : {}), usage: { totalTokens: index ? 80 : 120 }, usageIncomplete: !index }] }))
    api.mockReset(); api.mockImplementation(async (request: StageWorkflowRequest) => {
      if (request.type !== 'list') workflow = { ...workflow, status: request.type === 'pause' ? 'paused' : request.type === 'resume' ? 'running' : 'cancelled', revision: workflow.revision + 1,
        ...(request.type === 'cancel' ? { nodes: workflow.nodes.map((node) => node.status === 'completed' ? node : { ...node, status: 'cancelled' as const }) } : {}) }
      return { ok: true, snapshot: { sessionId: 'root', workflows: [workflow] } }
    })
    vi.stubGlobal('workbench', { stageWorkflow: api, onStageWorkflowChanged: () => () => {}, getLocalePreference: async () => 'zh-CN' })
    useWorkbenchStore.setState({ ...initialState, sessions: [{ id: 'root', title: 'Parent', createdAt: 1, updatedAt: 1, messageCount: 0 }], currentSessionId: 'root', openWorkbenchSurface: vi.fn() })
    closeAgentTask(); closeAgentTask()
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    closeAgentTask()
    useWorkbenchStore.setState({ ...initialState })
    vi.useRealTimers(); vi.unstubAllGlobals()
  })

  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent?.includes(label))!
  const phaseButton = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('.hbs-workflow-phase-toggle')].find((element) => element.textContent?.includes(label))!
  const render = async (props: Parameters<typeof App>[0] = {}) => { await act(async () => root.render(<App {...props} />)) }

  it('keeps an independent member running while failed and blocked branches retain their distinct outcomes', async () => {
    const independent = { ...workflow.definition.nodes[0], id: 'd', title: '独立检查', stage: '独立分支' }
    workflow = { ...workflow, definition: { ...workflow.definition, nodes: [...workflow.definition.nodes, independent] },
      nodes: [{ ...workflow.nodes[0], status: 'failed', error: 'provider_error' }, workflow.nodes[1], { ...workflow.nodes[2], status: 'blocked' }, { id: 'd', status: 'running', attempts: [{ taskId: 'task-d', executionId: 'd-run' }] }] }
    tasks = [{ ...tasks[0], executions: [{ ...tasks[0].executions[0], status: 'failed', finishedAt: 5000 }] }, tasks[1],
      { ...tasks[0], id: 'task-d', title: '独立检查', executions: [{ ...tasks[0].executions[0], id: 'd-run', status: 'running' }] }]
    await render({ defaultOpen: true })
    expect(container.querySelector('progress')?.value).toBe(1)
    expect(container.querySelector('progress')?.max).toBe(4)
    expect(container.textContent).toContain('1 项失败')
    expect(container.textContent).toContain('依赖未完成')
    expect(container.textContent).toContain('独立分支')
    expect(container.textContent).not.toContain('最多并发')
    expect(container.textContent).not.toContain('查看工作流')
    expect(container.textContent).not.toContain('任务说明')
    expect(container.querySelector('.hbs-workflow-name')?.classList.contains('hbs-activity-sweep')).toBe(true)
  })

  it('renders the shared member and progress view in English', async () => {
    vi.stubGlobal('workbench', { ...window.workbench, getLocalePreference: async () => 'en-US' })
    await render({ defaultOpen: true })
    expect(container.textContent).toContain('Node usage')
    expect(container.textContent).toContain('1 / 3 completed')
    expect(container.textContent).toContain('Phases')
    expect(button('Pause scheduling')).toBeDefined()
  })

  it('shows compact table metrics, short model name, pause/resume controls, and dependency state', async () => {
    tasks[1] = { ...tasks[1], executions: [...tasks[1].executions, { id: 'outside-graph', requestId: 'outside', prompt: 'Other work', status: 'running', createdAt: 9000, startedAt: 9000, usage: { totalTokens: 9999 } }] }
    await render({ defaultOpen: true })
    expect(container.textContent).toContain('200 tokens *')
    expect(container.textContent).not.toContain('9,999')
    expect(container.textContent).toContain('gemini-4-carbon')
    expect(container.textContent).not.toContain('google-vertex · google/gemini-4-carbon')
    expect(container.textContent).toContain('0:03')
    await act(async () => phaseButton('汇总').click())
    expect(button('汇总 · 等待依赖').disabled).toBe(true)
    expect(container.textContent).toContain('依赖： 终端检查 · 恢复检查')
    await act(async () => button('暂停调度').click())
    expect(api).toHaveBeenCalledWith(expect.objectContaining({ type: 'pause', sessionId: 'root', workflowId: 'workflow' }))
    expect(container.textContent).toContain('正在执行的任务会继续并保留结果')
    await act(async () => button('继续工作流').click())
    expect(api).toHaveBeenCalledWith(expect.objectContaining({ type: 'resume', sessionId: 'root', workflowId: 'workflow' }))
    await act(async () => button('恢复检查 · 已完成').click())
    expect(container.querySelector('output')?.textContent).toContain('"taskId":"task-b","workflowId":"workflow"')
    expect(useWorkbenchStore.getState().currentSessionId).toBe('root')
  })

  it('uses unknown values for missing execution data rather than fabricated zero usage or duration', async () => {
    tasks = [tasks[0]]
    await render({ defaultOpen: true })
    const missing = [...container.querySelectorAll('.hbs-workflow-member')].find((element) => element.textContent?.includes('恢复检查'))!
    expect(missing.querySelector('.hbs-wf-col-model')?.textContent).toBe('—')
    expect(missing.querySelector('.hbs-wf-col-tokens')?.textContent).toBe('—')
    expect(missing.querySelector('.hbs-wf-col-time')?.textContent).toBe('—')
    expect(container.querySelector('.hbs-workflow-meta')?.textContent).toContain('· — ·')
    expect(container.textContent).toContain('120 tokens *')
  })

  it('preserves explicit expansion choices across remounts and folds finished work into a reopenable row', async () => {
    await render()
    await act(async () => button('展开工作流 · 并行检查并汇总').click())
    await act(async () => phaseButton('并行检查').click())
    expect(container.querySelector('.hbs-workflow-phase-toggle')?.getAttribute('aria-expanded')).toBe('false')
    await render({ shown: false }); await render()
    expect(container.querySelector('article')?.getAttribute('data-open')).toBe('true')
    expect(container.querySelector('.hbs-workflow-phase-toggle')?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => button('停止工作流').click())
    await render({ density: 'row' })
    expect(container.querySelector('article')?.getAttribute('data-open')).toBe('false')
    expect(container.querySelector('progress')?.value).toBe(1)
    await act(async () => button('展开工作流 · 并行检查并汇总').click())
    expect(container.querySelector('article')?.getAttribute('data-open')).toBe('true')
    expect(container.textContent).toContain('已停止')
  })

  it('renders a strictly 3-line compact chat card without duplicate progress line and removes it when finished', async () => {
    await render({ density: 'chat' })
    expect(container.querySelector('.hbs-workflow-node-rail')?.querySelectorAll('i')).toHaveLength(3)
    expect(container.querySelector('.hbs-workflow-chat-progress')).toBeNull()
    expect(container.querySelector('.hbs-workflow-meta')?.textContent).toBe('工作流 · 3 个智能体 · 0:09')
    await act(async () => button('并行检查并汇总 · 1 / 3 已完成').click())
    expect(container.querySelector('output')?.textContent).toContain('"workflowId":"workflow"')
    await render({ density: 'panel', defaultOpen: true })
    await act(async () => button('停止工作流').click())
    await render({ density: 'chat' })
    expect(container.querySelector('article')).toBeNull()
  })
})
