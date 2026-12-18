// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeBlock } from '@/components/content/CodeBlock'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { TerminalCommandBoundary } from './TerminalCommandBoundary'
import type { TerminalWorkbenchExecution, TerminalWorkbenchSession, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import { useTerminalCommand } from './useTerminalCommand'
import { TerminalCommandResult } from './TerminalCommandResult'

function Command() {
  return <div data-message-id="reply" data-session-id="conversation"><TerminalCommandBoundary text="Read-Host Continue" language="powershell" sessionId="conversation" workspaceRoot="F:/work">{({ runButton, runResult }) => <CodeBlock text="Read-Host Continue" language="powershell" runButton={runButton} runResult={runResult} />}</TerminalCommandBoundary></div>
}

it('launches only on click, remounts the Host execution, continues stdin and opens/quotes that same terminal', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let state: TerminalWorkbenchState = { enabled: true, revision: 0, sessions: [] }
  const listeners = new Set<(value: TerminalWorkbenchState) => void>()
  const execute = vi.fn(async (input: { sourceKey: string; command: string; language: string }) => {
    state = { enabled: true, revision: 1, selectedId: 'terminal', sessions: [{ id: 'terminal', title: '终端 1', shell: 'powershell.exe', cwd: 'F:/work', status: 'running', createdAt: 1, outputBytes: 0, exitCode: null, error: null, canClose: true, execution: { id: 'execution', ...input } }] }
    for (const listener of listeners) listener(state)
    return state
  })
  const input = vi.fn(async () => {}), select = vi.fn(async () => state), quote = vi.fn(async () => {})
  const open = vi.fn()
  const originalOpen = useWorkbenchStore.getState().openWorkbenchSurface
  const output = new TextEncoder().encode('\x1b[32mContinue [y/n]?\x1b[0m')
  vi.stubGlobal('workbench', {
    terminalWorkbenchExecute: execute, terminalWorkbenchGetState: async () => state,
    onTerminalWorkbenchChanged: (listener: (value: TerminalWorkbenchState) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    terminalWorkbenchInput: input, terminalWorkbenchSelect: select, terminalWorkbenchQuote: quote,
    terminalWorkbenchReadOutput: async (id: string, offset: number) => ({ id, offset, data: output.subarray(offset), nextOffset: output.length, totalBytes: output.length }),
    getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {},
  })
  useWorkbenchStore.setState({ ...initialState, currentSessionId: 'conversation', openWorkbenchSurface: open })
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const draw = async (visible = true) => act(async () => root.render(<I18nProvider>{visible && <Command />}</I18nProvider>))
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.getAttribute('aria-label') === label || node.textContent === label)!
  try {
    await draw()
    expect(execute).not.toHaveBeenCalled()
    await act(async () => { button('运行').click() })
    await act(async () => vi.dynamicImportSettled())
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0][0]).toMatchObject({ command: 'Read-Host Continue', cwd: 'F:/work' })
    expect(execute.mock.calls[0][0]).not.toHaveProperty('mode')
    state = { ...state, revision: 2, sessions: state.sessions.map(session => ({ ...session, outputBytes: output.length })) }
    await act(async () => { for (const listener of listeners) listener(state) })
    expect(container.textContent).toContain('运行中')
    expect(container.textContent).not.toContain('等待输入')
    await act(async () => button('展开输出').click())
    expect(container.textContent).toContain('Continue [y/n]?')
    const field = container.querySelector('input')!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'y'); field.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => button('发送').click())
    expect(input).toHaveBeenCalledWith('terminal', 'y\r', 'execution')
    await act(async () => button('中断（Ctrl+C）').click())
    expect(input).toHaveBeenCalledWith('terminal', '\x03', 'execution')
    await act(async () => button('在终端中打开').click())
    expect(select).toHaveBeenCalledWith('terminal', 'conversation')
    expect(open).toHaveBeenCalledWith('terminal')
    await act(async () => button('交给 AI').click())
    expect(quote).toHaveBeenCalledWith({ id: 'terminal', sessionId: 'conversation', toAi: true, executionId: 'execution' })
    await draw(false); await draw()
    expect(container.querySelector('[data-execution-id="execution"]')).not.toBeNull()
    expect(execute).toHaveBeenCalledOnce()
  } finally { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState({ openWorkbenchSurface: originalOpen }); vi.unstubAllGlobals() }
})

describe('message cards in reused terminals', () => {
  let state: TerminalWorkbenchState
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  let currentCommand: ReturnType<typeof useTerminalCommand>
  const listeners = new Set<(value: TerminalWorkbenchState) => void>()
  const logs = new Map<string, Uint8Array>()
  const input = vi.fn(), quote = vi.fn(), select = vi.fn(), execute = vi.fn(), read = vi.fn()
  const originalOpen = useWorkbenchStore.getState().openWorkbenchSurface
  const open = vi.fn()
  const key = (message: string, text = `echo ${message}`) => JSON.stringify(['conversation', message, 0, text])
  const execution = (id: string, message: string, fields: Partial<TerminalWorkbenchExecution> = {}): TerminalWorkbenchExecution => ({
    id, sourceKey: key(message), command: `echo ${message}`, language: 'powershell', status: 'completed', exitCode: 0, ...fields,
  })
  const terminal = (executions: TerminalWorkbenchExecution[], fields: Partial<TerminalWorkbenchSession> = {}): TerminalWorkbenchSession => ({
    id: 'terminal', title: 'Shared terminal', shell: 'powershell.exe', cwd: 'F:/work', createdAt: 1,
    status: 'running', inputState: 'busy', outputBytes: 0, exitCode: null, error: null, canClose: true,
    execution: executions.at(-1), executions, ...fields,
  })
  function Card({ message }: { message: string }) {
    return <div data-message-id={message} data-session-id="conversation"><TerminalCommandBoundary text={`echo ${message}`} language="powershell" sessionId="conversation" workspaceRoot="F:/work">{({ runButton, runResult }) => <>{runButton}{runResult}</>}</TerminalCommandBoundary></div>
  }
  function InputHarness() {
    const command = useTerminalCommand({ text: 'echo first', language: 'powershell', sessionId: 'conversation', workspaceRoot: 'F:/work' })
    currentCommand = command
    return <div data-message-id="first"><div ref={command.root} data-hbs-terminal-command><TerminalCommandResult command={command} /></div></div>
  }
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    for (const mock of [input, quote, select, execute, read, open]) mock.mockReset()
    input.mockResolvedValue(undefined); quote.mockResolvedValue(undefined)
    state = { enabled: true, revision: 0, sessions: [] }
    listeners.clear(); logs.clear()
    execute.mockImplementation(async () => state); select.mockImplementation(async () => state)
    read.mockImplementation(async (id: string, offset: number) => {
      const bytes = logs.get(id) ?? new Uint8Array()
      return { id, offset, data: bytes.subarray(offset), nextOffset: bytes.length, totalBytes: bytes.length }
    })
    vi.stubGlobal('workbench', {
      terminalWorkbenchExecute: execute, terminalWorkbenchGetState: async () => state,
      onTerminalWorkbenchChanged: (listener: (value: TerminalWorkbenchState) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      terminalWorkbenchInput: input, terminalWorkbenchSelect: select, terminalWorkbenchQuote: quote, terminalWorkbenchReadOutput: read,
      getLocalePreference: async () => 'zh-CN', setLocalePreference: async () => {},
    })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'conversation', openWorkbenchSurface: open })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState({ openWorkbenchSurface: originalOpen }); vi.unstubAllGlobals() })
  async function draw(content: React.ReactNode) {
    await act(async () => root.render(<I18nProvider>{content}</I18nProvider>))
    await act(async () => vi.dynamicImportSettled())
  }
  async function emit(sessions: TerminalWorkbenchSession[]) {
    state = { ...state, revision: state.revision + 1, sessions }
    await act(async () => { for (const listener of listeners) listener(state) })
  }
  function button(scope: Element, label: string) {
    const result = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(node => node.getAttribute('aria-label') === label || node.textContent === label)
    expect(result, label).toBeDefined(); return result!
  }
  const card = (id: string) => container.querySelector(`[data-execution-id="${id}"]`)!

  it('remounts historical cards with their own status, bounded output and quote execution id', async () => {
    const bytes = new TextEncoder().encode('FIRST\nSECOND\n')
    logs.set('terminal', bytes)
    const first = execution('first-run', 'first', { outputStart: 0, outputEnd: 6 })
    const second = execution('second-run', 'second', { status: 'running', exitCode: null, outputStart: 6 })
    state.sessions = [terminal([first, second], { outputBytes: bytes.length })]
    await draw(<><Card message="first" /><Card message="second" /></>)
    expect(execute).not.toHaveBeenCalled()
    expect(card('first-run').textContent).toContain('已结束')
    expect(card('second-run').textContent).toContain('运行中')
    await act(async () => { button(card('first-run'), '展开输出').click(); button(card('second-run'), '展开输出').click() })
    expect(card('first-run').querySelector('pre')?.textContent).toBe('FIRST\n')
    expect(card('second-run').querySelector('pre')?.textContent).toBe('SECOND\n')
    expect(card('first-run').querySelector('input')).toBeNull()
    expect(card('first-run').querySelector('[aria-label="中断（Ctrl+C）"]')).toBeNull()
    expect(card('second-run').querySelector('input')).not.toBeNull()
    await act(async () => button(card('first-run'), '交给 AI').click())
    expect(quote).toHaveBeenCalledWith({ id: 'terminal', sessionId: 'conversation', toAi: true, executionId: 'first-run' })
    await act(async () => button(card('first-run'), '在终端中打开').click())
    expect(select).toHaveBeenCalledWith('terminal', 'conversation')
    expect(open).toHaveBeenCalledWith('terminal')
    expect(execute).not.toHaveBeenCalled()
  })

  it('follows the newest execution when a rerun returns to an earlier-created terminal', async () => {
    const first = execution('run-one', 'first', { sequence: 1, outputStart: 0, outputEnd: 6 })
    const second = execution('run-two', 'first', { sequence: 2, outputStart: 0, outputEnd: 7 })
    const newest = execution('run-three', 'first', { sequence: 3, status: 'running', exitCode: null, outputStart: 6 })
    const one = terminal([first], { id: 'terminal-one', inputState: 'idle', outputBytes: 6 })
    const two = terminal([second], { id: 'terminal-two', createdAt: 2, inputState: 'idle', outputBytes: 7 })
    logs.set('terminal-one', new TextEncoder().encode('FIRST\n'))
    logs.set('terminal-two', new TextEncoder().encode('SECOND\n'))
    state.sessions = [one]
    await draw(<Card message="first" />)
    expect(card('run-one')).not.toBeNull()
    execute.mockImplementationOnce(async () => {
      state = { ...state, revision: state.revision + 1, selectedId: 'terminal-two', sessions: [one, two] }
      return state
    })
    await act(async () => button(container, '在新终端中运行').click())
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'new' }))
    expect(card('run-two')).not.toBeNull()

    state = { ...state, selectedId: 'terminal-one' }
    await emit([one, two])
    const bytes = new TextEncoder().encode('FIRST\nLATEST\n')
    logs.set('terminal-one', bytes)
    const reused = terminal([first, newest], { id: 'terminal-one', outputBytes: bytes.length })
    execute.mockImplementationOnce(async () => {
      state = { ...state, revision: state.revision + 1, sessions: [reused, two] }
      return state
    })
    await act(async () => button(container, '重新运行').click())
    expect(execute.mock.calls.at(-1)![0]).not.toHaveProperty('mode')
    expect(card('run-two')).toBeNull()
    expect(card('run-three').textContent).toContain('运行中')
    await act(async () => button(card('run-three'), '展开输出').click())
    expect(card('run-three').querySelector('pre')?.textContent).toBe('LATEST\n')
    const field = card('run-three').querySelector('input')!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'y'); field.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => button(card('run-three'), '发送').click())
    expect(input).toHaveBeenLastCalledWith('terminal-one', 'y\r', 'run-three')
    await act(async () => button(card('run-three'), '中断（Ctrl+C）').click())
    expect(input).toHaveBeenLastCalledWith('terminal-one', '\x03', 'run-three')
    await act(async () => button(card('run-three'), '在终端中打开').click())
    expect(select).toHaveBeenLastCalledWith('terminal-one', 'conversation')
    await act(async () => button(card('run-three'), '交给 AI').click())
    expect(quote).toHaveBeenLastCalledWith({ id: 'terminal-one', sessionId: 'conversation', toAi: true, executionId: 'run-three' })

    await emit([terminal([first, { ...newest, status: 'completed', exitCode: 0, outputEnd: bytes.length }], { id: 'terminal-one', inputState: 'idle', outputBytes: bytes.length }), two])
    await draw(null); await draw(<Card message="first" />)
    expect(card('run-three').textContent).toContain('已结束')
    expect(card('run-two')).toBeNull()
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('preserves old snapshot order without sequences and prioritizes a sequenced rerun over legacy history', async () => {
    const first = execution('legacy-one', 'first', { outputStart: 0, outputEnd: 0 })
    const second = execution('legacy-two', 'first', { outputStart: 0, outputEnd: 0 })
    const one = terminal([first], { id: 'older-terminal', inputState: 'idle' })
    const two = terminal([second], { id: 'newer-terminal', createdAt: 2, inputState: 'idle', executions: undefined })
    state.sessions = [one, two]
    await draw(<Card message="first" />)
    expect(card('legacy-two')).not.toBeNull()
    const sequenced = execution('sequenced-run', 'first', { sequence: 1, outputStart: 0, outputEnd: 0 })
    await emit([terminal([first, sequenced], { id: 'older-terminal', inputState: 'idle' }), two])
    expect(card('sequenced-run')).not.toBeNull()
    expect(card('legacy-two')).toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })

  it('drops an old pending preview after the same source starts another execution in the same terminal', async () => {
    let finish!: (page: { id: string; offset: number; data: Uint8Array; nextOffset: number; totalBytes: number }) => void
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const first = execution('first-run', 'first', { outputStart: 0, outputEnd: 4 })
    state.sessions = [terminal([first], { outputBytes: 4 })]
    await draw(<Card message="first" />)
    expect(read).toHaveBeenCalledWith('terminal', 0)
    const bytes = new TextEncoder().encode('OLD\nNEW\n')
    logs.set('terminal', bytes)
    const second = execution('next-run', 'first', { outputStart: 4, outputEnd: 8 })
    await emit([terminal([first, second], { outputBytes: bytes.length })])
    await act(async () => finish({ id: 'terminal', offset: 0, data: bytes, nextOffset: bytes.length, totalBytes: bytes.length }))
    expect(card('first-run')).toBeNull()
    await act(async () => button(card('next-run'), '展开输出').click())
    expect(card('next-run').querySelector('pre')?.textContent).toBe('NEW\n')
    expect(read).toHaveBeenCalledWith('terminal', 4)
  })

  it('resets preview by execution id even when a zero-output rerun starts at the same offset', async () => {
    const old = execution('old-run', 'first', { outputStart: 0, outputEnd: 0 })
    state.sessions = [terminal([old])]
    await draw(<Card message="first" />)
    const next = execution('new-run', 'first', { outputStart: 0, status: 'running', exitCode: null })
    const bytes = new TextEncoder().encode('CURRENT\n'); logs.set('terminal', bytes)
    await emit([terminal([old, next], { outputBytes: bytes.length })])
    expect(card('old-run')).toBeNull()
    await act(async () => button(card('new-run'), '展开输出').click())
    expect(card('new-run').querySelector('pre')?.textContent).toBe('CURRENT\n')
    expect(card('new-run').querySelector('input')).not.toBeNull()
  })

  it.each(['first', 'second'])('does not send an old callback to the new active %s execution', async nextSource => {
    const first = execution('first-run', 'first', { status: 'running', exitCode: null, outputStart: 0 })
    state.sessions = [terminal([first])]
    await draw(<InputHarness />)
    const staleInput = currentCommand.input
    await act(async () => { await currentCommand.input('before\r') })
    expect(input).toHaveBeenLastCalledWith('terminal', 'before\r', 'first-run')
    input.mockClear()
    await emit([terminal([{ ...first, status: 'completed', outputEnd: 0 }, execution('next-run', nextSource, { status: 'running', exitCode: null, outputStart: 0 })])])
    let accepted: boolean | undefined
    await act(async () => { accepted = await staleInput('\x03') })
    expect(accepted).toBe(false)
    expect(input).not.toHaveBeenCalled()
    if (nextSource === 'second') expect(container.querySelector('[aria-label="中断（Ctrl+C）"]')).toBeNull()
  })

  it.each([false, true])('offers an explicit new-terminal action before or after execution (hasHistory=%s)', async hasHistory => {
    if (hasHistory) state.sessions = [terminal([execution('old-run', 'first', { outputStart: 0, outputEnd: 0 })], { inputState: 'idle' })]
    await draw(<Card message="first" />)
    await act(async () => button(container, '在新终端中运行').click())
    await act(async () => vi.dynamicImportSettled())
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: 'echo first', sourceKey: key('first'), sessionId: 'conversation', cwd: 'F:/work', mode: 'new' }))
  })
})
