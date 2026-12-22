// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, expect, it, vi } from 'vitest'
import { ComputerUseSidecarClient } from './sidecar-client'

const fixture = vi.hoisted(() => ({ spawn: vi.fn(), launch: vi.fn(), protocol: 'mcp', cancellation: 'notify' }))
vi.mock('node:child_process', () => ({ spawn: fixture.spawn }))
vi.mock('./desktop-backend', () => ({ currentDesktopBackend: () => fixture }))

const specification = { executable: '/fixture/desktop', args: ['--test'], env: { LANG: 'C' } }
beforeEach(() => {
  fixture.spawn.mockReset()
  fixture.launch.mockReset().mockResolvedValue(specification)
  fixture.protocol = 'mcp'
  fixture.cancellation = 'notify'
})

class WorkerFixture extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ id: number; method: string; params?: { name?: string } }> = []
  versions = ['2026-07-28']
  readonly stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    end: vi.fn(),
    write: (line: string) => {
      const request = JSON.parse(line)
      this.requests.push(request)
      if (request.method === 'server/discover') {
        queueMicrotask(() => this.result(request.id, { supportedVersions: this.versions, capabilities: { tools: {} } }))
      } else if (request.method === 'initialize' || ['configure_overlay', 'turn_ended'].includes(request.params?.name)) {
        queueMicrotask(() => this.reply(request.id))
      }
    },
  })
  exitCode = null
  killed = false
  kill() { this.killed = true; queueMicrotask(() => this.emit('exit', 0)) }
  reply(id: number, text = 'ok') {
    this.result(id, { content: [{ type: 'text', text }], isError: false })
  }
  result(id: number, value: Record<string, unknown>) {
    const result = fixture.protocol === 'mcp' ? { resultType: 'complete', ...value } : value
    this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }
}

const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'hbs-computer-use-host', version: '0.1.0' },
}

it('binds input wait notifications to one outstanding request without replaying it', async () => {
  const worker = new WorkerFixture()
  fixture.spawn.mockReturnValue(worker)
  const client = new ComputerUseSidecarClient()
  const onInputWait = vi.fn()
  const notify = (progressToken: number, message: string) => worker.stdout.write(JSON.stringify({
    jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: 1, message },
  }) + '\n')
  await client.callTool('act', {}, { onInputWait, onRequestDispatched() {
    const { id, params } = worker.requests.at(-1)!
    expect(params).toMatchObject({ _meta: { progressToken: id } })
    notify(id + 1, 'input_busy')
    notify(id, 'input_busy')
    notify(id, 'input_ready')
    worker.reply(id)
    notify(id, 'input_busy')
  } })
  expect(onInputWait.mock.calls).toEqual([[true], [false]])
  expect(worker.requests.filter(item => item.method === 'tools/call')).toHaveLength(1)
  await client.shutdown()
})

it('uses protocol cancellation for a worker that handles asynchronous requests', async () => {
  const worker = new WorkerFixture()
  fixture.spawn.mockReturnValue(worker)
  const client = new ComputerUseSidecarClient()
  const controller = new AbortController()
  await expect(client.callTool('observe', {}, {
    signal: controller.signal, onRequestDispatched: () => controller.abort(),
  })).rejects.toThrow('computer_use_sidecar_cancelled')
  expect(worker.requests.map(entry => entry.method)).toEqual([
    'server/discover', 'tools/call', 'notifications/cancelled',
  ])
  for (const request of worker.requests) expect(request.params).toMatchObject({ _meta: meta })
  const cancelled = worker.requests[1]!.id
  expect(worker.requests[2]!.params).toMatchObject({ requestId: cancelled })
  const latest = await client.callTool('observe', {}, { onRequestDispatched() {
    worker.reply(cancelled, 'stale')
    worker.reply(worker.requests.at(-1)!.id, 'current')
  } })
  expect(latest.content).toEqual([{ type: 'text', text: 'current' }])
  expect(worker.killed).toBe(false)
  expect(fixture.spawn).toHaveBeenCalledWith(specification.executable, specification.args,
    expect.objectContaining({ shell: false, env: specification.env }))
  worker.emit('exit', 0)
})

it('preserves native image metadata above the general 10 MiB frame limit, overlay and turn cleanup', async () => {
  const worker = new WorkerFixture()
  fixture.spawn.mockReturnValue(worker)
  const client = new ComputerUseSidecarClient()
  const image = { type: 'image', data: 'A'.repeat(11 * 1024 * 1024), mimeType: 'image/webp', _meta: { snapshot_id: 'a' } }
  const result = await client.callTool('observe', { _overlay: { enabled: true } }, {
    showTargetBorder: false, onRequestDispatched() { worker.result(worker.requests.at(-1)!.id, { content: [image] }) },
  })
  expect(fixture.launch).toHaveBeenCalledWith({}, false, undefined)
  expect(result.content).toEqual([image])
  await client.configureOverlay({ user_wait: true })
  await client.notifyTurnEnded('user', true)
  await client.shutdown()
  expect(worker.requests.slice(1).map(r => r.params)).toEqual([
    { name: 'observe', arguments: { _overlay: { enabled: true } }, _meta: meta },
    { name: 'configure_overlay', arguments: { user_wait: true }, _meta: meta },
    { name: 'turn_ended', arguments: { reason: 'user', restore_foreground: true }, _meta: meta },
    { name: 'turn_ended', arguments: { reason: 'shutdown', restore_foreground: false }, _meta: meta },
  ])
  expect(worker.killed).toBe(true)
  expect(client.isAlive()).toBe(false)
})

it('distinguishes negotiation failures, RPC rejection, unsupported interaction and normal error results', async () => {
  const old = new WorkerFixture(), worker = new WorkerFixture()
  old.versions = ['2025-11-25']
  fixture.spawn.mockReturnValueOnce(old).mockReturnValueOnce(worker)
  const client = new ComputerUseSidecarClient()
  const onRequestDispatched = vi.fn()
  await expect(client.callTool('act', {}, { onRequestDispatched })).rejects.toMatchObject({
    diagnostic: { kind: 'unsupported-version', completion: 'not-started' },
  })
  expect(onRequestDispatched).not.toHaveBeenCalled()
  expect(old.killed).toBe(true)
  await expect(client.callTool('act', {}, { onRequestDispatched() {
    worker.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: worker.requests.at(-1)!.id, error: { code: -32602, message: 'invalid argument' } }) + '\n')
  } })).rejects.toMatchObject({ diagnostic: { kind: 'protocol', protocolCode: -32602, completion: 'rejected' } })
  await expect(client.callTool('observe', {}, { onRequestDispatched() {
    worker.result(worker.requests.at(-1)!.id, { resultType: 'input_required' })
  } })).rejects.toMatchObject({ diagnostic: { kind: 'unsupported-interaction', completion: 'unknown' } })
  const failure = { content: [{ type: 'text', text: 'preempted' }], isError: true }
  expect(await client.callTool('observe', {}, { onRequestDispatched() {
    worker.result(worker.requests.at(-1)!.id, failure)
  } })).toEqual(failure)
  expect(worker.requests).toHaveLength(4)
  worker.emit('exit', 0)
})

it.each(['eof', 'bad frame', 'pipe error', 'oversized line'])('retires on %s without replaying a dispatched request', async mode => {
  const worker = new WorkerFixture()
  fixture.spawn.mockReturnValue(worker)
  const onDisconnected = vi.fn()
  const client = new ComputerUseSidecarClient({ onDisconnected })
  const dispatch = vi.fn(() => {
    if (mode === 'eof') worker.stdout.end()
    else if (mode === 'bad frame') worker.stdout.write('not-json\n')
    else if (mode === 'oversized line') worker.stdout.write('x'.repeat(32 * 1024 * 1024 + 1))
    else worker.stdin.emit('error', new Error('EPIPE'))
  })
  await expect(client.callTool('act', {}, { onRequestDispatched: dispatch })).rejects.toThrow(/pipe_closed|invalid_message|frame_too_large/u)
  expect(dispatch).toHaveBeenCalledOnce()
  expect(worker.requests).toHaveLength(2)
  expect(fixture.spawn).toHaveBeenCalledOnce()
  expect(onDisconnected).toHaveBeenCalledOnce()
  expect(client.isAlive()).toBe(false)
})

it('isolates a replacement from a cancelled synchronous worker and its late exit', async () => {
  fixture.protocol = 'linux-worker'
  fixture.cancellation = 'terminate'
  const first = new WorkerFixture(), next = new WorkerFixture()
  fixture.spawn.mockReturnValueOnce(first).mockReturnValueOnce(next)
  const onDisconnected = vi.fn()
  const client = new ComputerUseSidecarClient({ onDisconnected })
  const controller = new AbortController()
  await expect(client.callTool('act', {}, {
    signal: controller.signal, onRequestDispatched: () => controller.abort(),
  })).rejects.toThrow('computer_use_sidecar_cancelled')
  expect(first.killed).toBe(true)
  expect(first.requests.map(request => request.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call'])
  expect(first.requests.at(-1)!.params).toEqual({ name: 'act', arguments: {} })
  const result = await client.callTool('observe', {}, {
    onRequestDispatched: () => {
      const id = next.requests.at(-1)!.id
      first.reply(id, 'stale')
      first.emit('exit', 1)
      next.reply(id, 'current')
    },
  })
  expect(onDisconnected).toHaveBeenCalledTimes(1)
  expect(result.content).toEqual([{ type: 'text', text: 'current' }])
  expect(client.isAlive()).toBe(true)
  next.emit('exit', 0)
})

it('cannot spawn after shutdown invalidates an in-flight backend launch', async () => {
  let finish!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  let ready!: () => void
  const starting = new Promise<void>(resolve => { ready = resolve })
  fixture.launch.mockImplementation(async () => { ready(); await waiting; return specification })
  const client = new ComputerUseSidecarClient()
  const pending = client.callTool('observe', {})
  await starting
  await client.shutdown()
  finish()
  await expect(pending).rejects.toThrow('computer_use_sidecar_shutdown')
  expect(fixture.spawn).not.toHaveBeenCalled()
  expect(client.isAlive()).toBe(false)
})
