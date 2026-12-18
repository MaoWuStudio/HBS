// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HbsTerminalClient, HbsTerminalState } from '@hongbaoshu/frontend-api/plugin'
import { terminalClient } from './bridge'
import { TerminalEnvironmentProvider } from './environment'
import { useWorkbenchTerminalController } from './useWorkbenchTerminalController'

describe('useWorkbenchTerminalController', () => {
let root: Root, container: HTMLDivElement
let controller: ReturnType<typeof useWorkbenchTerminalController>
let state: HbsTerminalState, changed: (state: HbsTerminalState) => void
let hostSession: string | null
const bindings: Array<{ id: string; sessionId: string | null }> = []
const request = vi.fn()
const client = { request, subscribe: (listener: typeof changed) => { changed = listener; return () => {} } } as HbsTerminalClient
function Probe({ visible }: { visible: boolean }) { controller = useWorkbenchTerminalController({ visible }); return <span>{controller.selected}</span> }

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  bindings.length = 0
  request.mockReset()
  state = { enabled: true, revision: 1, selectedId: 'one', sessions: ['one', 'two'].map(id => ({ id, title: id, cwd: 'F:/workspace', shell: 'pwsh.exe', status: 'running', createdAt: 1, outputBytes: 0, exitCode: null, error: null, canClose: true })) }
  request.mockImplementation(async (method: string, input: { id?: string }) => {
    if (method === 'getState') return state
    if (method === 'getLaunchOptions') return { shells: [], directories: [], defaultShellId: 'auto' }
    if (method === 'select') {
      bindings.push({ id: input.id!, sessionId: hostSession })
      state = { ...state, revision: state.revision + 1, selectedId: input.id }
      changed(state)
      return state
    }
    throw new Error(`Unexpected terminal operation: ${method}`)
  })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
async function render(sessionId: string | null, visible = true, contextReady = true, openRequestId?: string) {
  hostSession = sessionId
  await act(async () => root.render(<TerminalEnvironmentProvider value={{ client, language: 'zh-CN', workspacePath: 'F:/workspace', sessionId, contextReady, openRequestId }}><Probe visible={visible} /></TerminalEnvironmentProvider>))
}

it('consumes an explicit open after context readiness and does not recreate after removal or a panel toggle', async () => {
  const original = request.getMockImplementation()!
  request.mockImplementation(async (method, input) => method === 'ensureOpened' ? state : original(method, input))
  await render('conversation-a', true, false, 'open-1')
  expect(request.mock.calls.filter(([method]) => method === 'ensureOpened')).toHaveLength(0)
  await render('conversation-a', true, true, 'open-1')
  expect(request).toHaveBeenCalledWith('ensureOpened', { requestId: 'open-1', columns: 80, rows: 24 })
  await act(async () => changed({ ...state, revision: 10, sessions: [] }))
  await render('conversation-a', false, true, 'open-1'); await render('conversation-a', true, true, 'open-1')
  expect(request.mock.calls.filter(([method]) => method === 'ensureOpened')).toHaveLength(1)
  expect(request.mock.calls.filter(([method]) => method === 'create')).toHaveLength(0)
  await render('conversation-a', true, true, 'open-2')
  expect(request.mock.calls.filter(([method]) => method === 'ensureOpened')).toHaveLength(2)
})

it('settles a pending open while hidden and does not stay stuck creating on return', async () => {
  let finish!: (value: HbsTerminalState) => void
  const original = request.getMockImplementation()!
  request.mockImplementation((method, input) => method === 'ensureOpened' ? new Promise(resolve => { finish = resolve }) : original(method, input))
  await render('conversation-a', true, true, 'open-1')
  expect(controller.creating).toBe(true)
  expect(bindings).toEqual([])
  await render('conversation-a', false, true, 'open-1')
  await act(async () => finish(state))
  await render('conversation-a', true, true, 'open-1')
  expect(controller.creating).toBe(false)
  expect(request.mock.calls.filter(([method]) => method === 'ensureOpened')).toHaveLength(1)
})

it('waits for the conversation restore result before binding a globally selected terminal', async () => {
  let finish!: (value: HbsTerminalState) => void
  const original = request.getMockImplementation()!
  request.mockImplementation((method, input) => method === 'ensureOpened' ? new Promise(resolve => { finish = resolve }) : original(method, input))
  await render('conversation-b', true, true, 'open-b')
  expect(bindings).toEqual([])
  await act(async () => finish({ ...state, revision: 5, selectedId: 'two' }))
  expect(bindings).toEqual([{ id: 'two', sessionId: 'conversation-b' }])
})

it('binds the visible terminal on mount and switch, without rebinding each output update or launching commands', async () => {
  await render('conversation-a')
  expect(bindings).toEqual([{ id: 'one', sessionId: 'conversation-a' }])
  await act(async () => { changed({ ...state, revision: state.revision + 1, sessions: state.sessions.map(session => ({ ...session, outputBytes: 200 })) }) })
  expect(bindings).toHaveLength(1)
  await act(async () => controller.setSelected('two'))
  expect(bindings).toEqual([{ id: 'one', sessionId: 'conversation-a' }, { id: 'two', sessionId: 'conversation-a' }])
  expect(request.mock.calls.some(([method]) => ['create', 'ensureOpened', 'input'].includes(method))).toBe(false)
})

it('uses the new conversation and promoted draft context even when the visible terminal is unchanged', async () => {
  await render('conversation-a')
  await render(null)
  await render('created-from-draft')
  await render('conversation-b')
  expect(bindings).toEqual([
    { id: 'one', sessionId: 'conversation-a' }, { id: 'one', sessionId: null },
    { id: 'one', sessionId: 'created-from-draft' }, { id: 'one', sessionId: 'conversation-b' },
  ])
})

it('waits for Host context and visibility, and binds when the parked panel becomes visible again', async () => {
  await render('conversation-a', true, false)
  expect(bindings).toEqual([])
  await render('conversation-a', false, true)
  expect(bindings).toEqual([])
  await render('conversation-a', true, true)
  await render('conversation-b', false, true)
  expect(bindings).toEqual([{ id: 'one', sessionId: 'conversation-a' }])
  await render('conversation-b', true, true)
  expect(bindings.at(-1)).toEqual({ id: 'one', sessionId: 'conversation-b' })
})
})

describe('terminalClient bridge', () => {
  it('reconstructs output offsets, requests a snapshot for a gap and ignores late offsets', async () => {
    const sent = vi.spyOn(parent, 'postMessage').mockImplementation(() => {})
    const changed = vi.fn()
    const stop = terminalClient.subscribe(changed)
    const receive = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { source: parent, data }))
    const full = (revision: number, outputBytes: number) => ({ enabled: true, revision, sessions: [{ id: 't', outputBytes }] })
    const output = (baseRevision: number, revision: number, bytes: number) => receive({
      channel: 'hbs:workbench-changed', capability: 'terminalV1', value: { baseRevision, revision, offsets: [['t', bytes]] },
    })
    try {
      const initial = terminalClient.request('getState', {})
      const first = sent.mock.calls[0]![0]
      expect(first.request.input.outputEvents).toBe('offsets')
      receive({ channel: 'hbs:app-result', requestId: first.requestId, result: { ok: true, value: full(1, 0) } })
      await initial
      output(0, 2, 24)
      expect(changed).toHaveBeenLastCalledWith(full(2, 24))
      output(3, 4, 48)
      const repair = sent.mock.calls[1]![0]
      receive({ channel: 'hbs:app-result', requestId: repair.requestId, result: { ok: true, value: full(4, 48) } })
      await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith(full(4, 48)))
      output(1, 2, 24)
      expect(changed).toHaveBeenCalledTimes(2)
    } finally {
      stop()
      sent.mockRestore()
    }
  })
})
