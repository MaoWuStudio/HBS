// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { Terminal } from '@xterm/xterm'
import { describe, expect, it, vi } from 'vitest'
import type { HbsTerminalOutput, HbsTerminalState } from '@hongbaoshu/frontend-api/plugin'
import type { TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import type { ExtensionWorkbenchScope } from '../extensions/extension-workbench-domain'
import type { HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import type { RuntimeCommandBrokerAttachment, RuntimeCommandBrokerAttachmentEvent, RuntimeCommandBrokerClient, RuntimeCommandBrokerTerminalFact } from '../tools/runtime-command/runtime-command-broker-client-contract'
import { createProductionRuntimeCommandBrokerPathResolver, createRuntimeCommandBrokerClient } from '../tools/runtime-command/runtime-command-broker-client'
import { executeAppResourceTool } from '../app-resources/app-resource-tool'
import { fixtureRawSources, hostLocationModule } from '../host/test-support/electron-fixture'
import { buildTerminalPlugin } from '../../../plugins/terminal/build.mjs'
import { TerminalWorkbenchService } from './terminal-workbench-service'
import { createTerminalPluginPort } from './terminal-plugin-port'
import { TerminalOutputReferences, installTerminalOutputReferences } from './terminal-output-references'
import { terminalCommandArgv } from './terminal-command-shell'

function createProductionBrokerFactory(runRoot: string) {
  const repoRoot = process.cwd()
  const productionPaths = createProductionRuntimeCommandBrokerPathResolver({
    isPackaged: false,
    moduleDir: path.join(repoRoot, 'electron', 'services'),
    localAppData: runRoot,
  })
  return () => createRuntimeCommandBrokerClient({
    paths: {
      ...productionPaths,
      resolveWorkerPath: () => path.join(repoRoot, 'build', 'runtime-command-broker', `win32-${process.arch}`, 'hbs-runtime-command-broker.exe'),
    },
  })
}

function createControlledBrokerAttachment() {
  const listeners = new Map<RuntimeCommandBrokerAttachmentEvent, Set<(value: unknown) => void>>()
  const stdout = new PassThrough(), stderr = new PassThrough()
  let fact: RuntimeCommandBrokerTerminalFact | undefined
  const terminate = vi.fn(async () => ({ type: 'control_accepted' }))
  const writeStdin = vi.fn(async (_data: string | Buffer) => ({ type: 'control_accepted' }))
  const resizeTerminal = vi.fn(async () => {})
  const attachment = {
    stdout, stderr, targetProcessSpawnState: 'started', observation: 'alive',
    get terminalFact() { return fact },
    on(event: RuntimeCommandBrokerAttachmentEvent, listener: (value: unknown) => void) {
      const set = listeners.get(event) ?? new Set(); set.add(listener); listeners.set(event, set)
      return () => { set.delete(listener) }
    },
    terminate, writeStdin, resizeTerminal,
  } as unknown as RuntimeCommandBrokerAttachment
  const start = vi.fn<RuntimeCommandBrokerClient['start']>(async () => attachment)
  const shutdownOwner = vi.fn(() => { stdout.end(); stderr.end() })
  return {
    stdout, stderr, terminate, writeStdin, resizeTerminal, attachment, start, shutdownOwner,
    exit(known = true) {
      fact = { finalStateKnown: known, exitCode: known ? 0 : null, reasonCode: known ? 'completed' : 'outcome_unknown' } as RuntimeCommandBrokerTerminalFact
      stdout.end('final output\n'); stderr.end()
      for (const listener of listeners.get('terminal') ?? []) listener(fact)
    },
  }
}

describe('TerminalWorkbenchService lifecycle and ConPTY runtime', () => {
  it.runIf(process.platform === 'win32')('runs two isolated user ConPTY shells, retains module-off output, resizes, interrupts and exports complete history', async () => {
    const repoRoot = process.cwd()
    const artifactRoot = path.resolve(repoRoot, '.tmp', 'test-artifacts')
    const runRoot = path.join(artifactRoot, `user-terminal-${randomUUID()}`)
    if (path.dirname(runRoot) !== artifactRoot) throw new Error('terminal_test_cleanup_outside_artifacts')
    const cwd = path.join(runRoot, 'workspace')
    await mkdir(cwd, { recursive: true })
    let enabled = true
    const service = new TerminalWorkbenchService({
      storageRoot: path.join(runRoot, 'output'), isEnabled: () => enabled, publish: () => {},
      resolveShell: async () => ({ executablePath: path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), argv: ['-NoLogo', '-NoProfile', '-NoExit', '-Command', `Set-PSReadLineOption -HistorySaveStyle SaveNothing -HistorySavePath '${path.join(runRoot, 'shell-history.txt').replaceAll("'", "''")}'`] }),
      environment: { ...process.env, APPDATA: path.join(runRoot, 'app-data'), USERPROFILE: path.join(runRoot, 'profile') },
      createClient: createProductionBrokerFactory(runRoot),
    })
    const cursors = new Map<string, number>()
    const outputs = new Map<string, string>()
    const read = async (id: string) => {
      const page = await service.readOutput(id, cursors.get(id) ?? 0)
      cursors.set(id, page.nextOffset)
      const text = Buffer.from(page.data).toString('utf8')
      outputs.set(id, (outputs.get(id) ?? '') + text)
      if (text.includes('\x1b[6n') && enabled) await service.input(id, '\x1b[1;1R')
      return outputs.get(id) ?? ''
    }
    try {
      await service.create({ cwd, columns: 80, rows: 24 })
      const first = service.getState().sessions[0]!
      await expect.poll(async () => { await read(first.id); const current = service.getState().sessions[0]!; return { status: current.status, error: current.error } }, { timeout: 15_000 }).toEqual({ status: 'running', error: null })
      await expect.poll(async () => await read(first.id), { timeout: 15_000 }).toContain('PS ')
      await service.input(first.id, "$global:hbsValue='retained'; [Console]::WriteLine(('HBS_'+'FIRST'))\r")
      await expect.poll(async () => await read(first.id), { timeout: 15_000 }).toContain('HBS_FIRST')
      await service.resize(first.id, 100, 30)
      await service.create({ cwd, columns: 90, rows: 25 })
      const second = service.getState().sessions[1]!
      await expect.poll(async () => await read(second.id), { timeout: 15_000 }).toContain('PS ')
      await service.input(second.id, "[Console]::WriteLine(('HBS_'+[string]::IsNullOrEmpty($global:hbsValue)))\r")
      await expect.poll(async () => await read(second.id), { timeout: 15_000 }).toContain('HBS_True')
      await service.input(first.id, "Start-Sleep -Milliseconds 300; [Console]::WriteLine(('OFF_'+$global:hbsValue))\r")
      enabled = false
      service.notifyChanged()
      expect(service.getState().sessions).toHaveLength(2)
      await expect(service.input(first.id, 'x')).rejects.toThrow('terminal_module_disabled')
      await expect(service.create({ cwd, columns: 80, rows: 24 })).rejects.toThrow('terminal_module_disabled')
      await expect.poll(async () => await read(first.id), { timeout: 15_000 }).toContain('OFF_retained')
      enabled = true
      await service.input(first.id, "[Console]::WriteLine(('BEFORE_'+'INTERRUPT')); Start-Sleep -Seconds 60\r")
      await expect.poll(async () => await read(first.id), { timeout: 15_000 }).toContain('BEFORE_INTERRUPT')
      const interruptOffset = (await read(first.id)).length
      await service.input(first.id, '\x03')
      // Ctrl-C processing can discard already queued keystrokes. Wait for the shell's new prompt.
      await expect.poll(async () => (await read(first.id)).slice(interruptOffset), { timeout: 15_000 }).toContain('PS ')
      await service.input(first.id, "[Console]::WriteLine(('AFTER_'+'INTERRUPT'))\r")
      await expect.poll(async () => await read(first.id), { timeout: 15_000 }).toContain('AFTER_INTERRUPT')
      await service.close(first.id)
      await expect.poll(() => service.getState().sessions[0]!.status, { timeout: 15_000 }).toBe('exited')
      expect(service.getState().sessions[1]!.status).toBe('running')
      const destination = path.join(runRoot, 'complete.log')
      await service.exportOutput(first.id, destination)
      const exported = await readFile(destination, 'utf8')
      expect(exported).toContain('HBS_FIRST')
      expect(exported).toContain('AFTER_INTERRUPT')
      const originalOutput = path.join(runRoot, 'output', `${first.id}.vt`)
      await service.exportOutput(first.id, originalOutput)
      expect(await readFile(originalOutput, 'utf8')).toBe(exported)
      await service.remove(first.id)
      expect(service.getState().sessions.map((item) => item.id)).toEqual([second.id])
      expect(await readFile(originalOutput, 'utf8')).toBe(exported)
      await service.remove(second.id)
      expect(service.getState().sessions).toEqual([])
      expect((await readFile(path.join(runRoot, 'output', `${second.id}.vt`), 'utf8'))).toContain('HBS_True')
    } finally {
      await service.dispose()
      await rm(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 90_000)

  async function controlledTerminal() {
    const artifactRoot = path.resolve(process.cwd(), '.tmp', 'test-artifacts')
    const runRoot = path.join(artifactRoot, `terminal-removal-${randomUUID()}`)
    if (path.dirname(runRoot) !== artifactRoot) throw new Error('terminal_test_cleanup_outside_artifacts')
    await mkdir(runRoot, { recursive: true })
    const broker = createControlledBrokerAttachment()
    const service = new TerminalWorkbenchService({
      storageRoot: path.join(runRoot, 'logs'), isEnabled: () => true, publish: () => {},
      resolveShell: async () => ({ executablePath: path.join(runRoot, 'powershell.exe'), argv: [] }),
      createClient: () => ({ start: broker.start, shutdownOwner: broker.shutdownOwner } as unknown as RuntimeCommandBrokerClient),
    })
    return {
      service, ...broker,
      create: () => service.create({ cwd: runRoot, columns: 80, rows: 24 }),
      log: (id: string) => readFile(path.join(runRoot, 'logs', `${id}.vt`), 'utf8'),
      async cleanup() { await service.dispose(); await rm(runRoot, { recursive: true, force: true }) },
    }
  }

  it('owns live protocol replies and state independently of command facts, subscriptions and output replay', async () => {
    const fixture = await controlledTerminal()
    try {
      const id = (await fixture.create()).selectedId!
      const nonce = /633;HBS;([a-f0-9]+);/u.exec(fixture.start.mock.calls[0]![0]!.argv.join(' '))![1]
      const push = async (data: string) => {
        const bytes = fixture.service.getState().sessions[0]!.outputBytes + Buffer.byteLength(data)
        fixture.stdout.write(data)
        await expect.poll(() => fixture.service.getState().sessions[0]!.outputBytes).toBe(bytes)
      }
      await push(`\x1b]633;HBS;${nonce};P;0;completed\x07`)
      expect(fixture.service.getState().sessions[0]!.inputState).toBe('idle')
      await fixture.service.input(id, '\x1b[I')
      await fixture.service.input(id, '\x1b[O')
      expect(fixture.service.getState().sessions[0]!.inputState).toBe('idle')
      fixture.writeStdin.mockClear()
      await push('\x1b]7501;?\x07\x1b[c')
      await expect.poll(() => fixture.writeStdin.mock.calls.length).toBe(2)
      expect(fixture.writeStdin.mock.calls[0]![0]).toBe([...'\x1b]7501;?\x1b\\'].map(char => `\x1b[0;0;${char.charCodeAt(0)};1;0;1_`).join(''))
      expect(fixture.writeStdin.mock.calls[1]![0]).toBe('\x1b[?1;2c')
      expect(fixture.service.getState().sessions[0]!.inputState).toBe('idle')
      await fixture.service.input(id, 'claude\r')
      await push('\x1b]7501;state=idle:app=codex\x1b\\')
      expect(fixture.service.getState().sessions[0]).toMatchObject({ inputState: 'busy', exitCode: null, programStatuses: [{ id: '', state: 'idle', app: 'codex' }] })
      for (const state of ['working', 'blocked:kind=auth', 'done', 'error']) {
        await push(`\x1b]7501;state=${state}:app=codex\x1b\\`)
        expect(fixture.service.getState().sessions[0]).toMatchObject({ inputState: 'busy', exitCode: null })
      }
      const before = fixture.service.getState().sessions[0]!
      const callCount = fixture.writeStdin.mock.calls.length
      const view = vi.fn(); const unsubscribe = fixture.service.subscribe(view); unsubscribe()
      await fixture.service.readOutput(id, 0)
      await fixture.service.readOutput(id, 0)
      fixture.service.select(id)
      expect(fixture.service.getState().sessions[0]).toEqual(before)
      expect(fixture.writeStdin).toHaveBeenCalledTimes(callCount)
      expect(view).not.toHaveBeenCalled()
      await fixture.service.input(id, '\x1b[1;1R')
      await fixture.service.input(id, '\x1b[I')
      await fixture.service.input(id, '\x1b[O')
      expect(fixture.service.getState().sessions[0]?.programStatuses?.[0]?.state).toBe('error')
      await fixture.service.input(id, 'x')
      expect(fixture.service.getState().sessions[0]?.programStatuses).toEqual([])
      await push('\x1b]7501;state=done\x07\x1b]7501;state=working:id=child\x07')
      fixture.exit()
      await expect.poll(() => fixture.service.getState().sessions[0]?.status).toBe('exited')
      expect(fixture.service.getState().sessions[0]?.programStatuses).toEqual([{ id: '', state: 'done' }])
    } finally { await fixture.cleanup() }
  })

  it('waits for confirmed exit after a terminate acknowledgement and preserves all output on disk', async () => {
    const fixture = await controlledTerminal()
    try {
      await fixture.create()
      const id = fixture.service.getState().sessions[0]!.id
      fixture.stdout.write('before close\n')
      const removal = fixture.service.remove(id)
      const duplicate = fixture.service.remove(id)
      await expect.poll(() => fixture.terminate.mock.calls.length).toBe(1)
      expect(fixture.service.getState().sessions[0]?.status).toBe('closing')
      fixture.exit()
      await Promise.all([removal, duplicate])
      expect(fixture.service.getState().sessions).toEqual([])
      expect(await fixture.log(id)).toBe('before close\nfinal output\n')
      expect(fixture.shutdownOwner).toHaveBeenCalledOnce()
    } finally { await fixture.cleanup() }
  })

  it('closes a PTY that finishes starting after removal was requested', async () => {
    const fixture = await controlledTerminal()
    let release!: (attachment: RuntimeCommandBrokerAttachment) => void
    fixture.start.mockImplementation(() => new Promise<RuntimeCommandBrokerAttachment>((resolve) => { release = resolve }))
    try {
      const creation = fixture.create()
      await expect.poll(() => fixture.start.mock.calls.length).toBe(1)
      const id = fixture.service.getState().sessions[0]!.id
      const removal = fixture.service.remove(id)
      expect(fixture.service.getState().sessions[0]?.status).toBe('closing')
      release(fixture.attachment)
      await creation
      await expect.poll(() => fixture.terminate.mock.calls.length).toBe(1)
      fixture.exit()
      await removal
      expect(fixture.service.getState().sessions).toEqual([])
      expect(await fixture.log(id)).toBe('final output\n')
    } finally { await fixture.cleanup() }
  })

  it('keeps the instance and its output when termination fails or the final outcome is unknown', async () => {
    const fixture = await controlledTerminal()
    try {
      await fixture.create()
      const id = fixture.service.getState().sessions[0]!.id
      fixture.terminate.mockRejectedValueOnce(new Error('control_lost'))
      await expect(fixture.service.remove(id)).rejects.toThrow('terminal_exit_unknown')
      expect(fixture.service.getState().sessions[0]).toMatchObject({ id, status: 'error' })
      expect(await fixture.log(id)).toBe('')
    } finally { await fixture.cleanup() }
    const unknown = await controlledTerminal()
    try {
      await unknown.create()
      const id = unknown.service.getState().sessions[0]!.id
      const removal = unknown.service.remove(id)
      await expect.poll(() => unknown.terminate.mock.calls.length).toBe(1)
      unknown.exit(false)
      await expect(removal).rejects.toThrow('terminal_exit_unknown')
      expect(unknown.service.getState().sessions[0]).toMatchObject({ id, status: 'error', exitCode: null })
    } finally { await unknown.cleanup() }
  })

  it('settles an in-flight removal when the Host shuts down without another terminal event', async () => {
    const fixture = await controlledTerminal()
    try {
      await fixture.create()
      const id = fixture.service.getState().sessions[0]!.id
      const removal = fixture.service.remove(id)
      const result = expect(removal).rejects.toThrow('terminal_owner_closed')
      await expect.poll(() => fixture.terminate.mock.calls.length).toBe(1)
      await Promise.all([fixture.service.dispose(), result])
      expect(fixture.shutdownOwner).toHaveBeenCalledOnce()
    } finally { await fixture.cleanup() }
  })
})

describe('terminalV1 plugin port isolation and lifetime', () => {
  async function portFixture() {
    const artifactRoot = path.resolve(process.cwd(), '.tmp/test-artifacts')
    const directory = path.join(artifactRoot, `terminal-plugin-${randomUUID()}`)
    if (path.dirname(directory) !== artifactRoot) throw new Error('terminal_test_cleanup_outside_artifacts')
    const workspace = path.join(directory, 'workspace'), other = path.join(directory, 'other')
    await mkdir(workspace, { recursive: true }); await mkdir(other)
    const broker = createControlledBrokerAttachment()
    let enabled = true
    const service = new TerminalWorkbenchService({
      storageRoot: path.join(directory, 'logs'), isEnabled: () => enabled, publish: () => {},
      resolveShell: async () => ({ executablePath: process.execPath, argv: [] }),
      createClient: () => ({ start: broker.start, shutdownOwner: broker.shutdownOwner }) as unknown as RuntimeCommandBrokerClient,
    })
    const selected = path.join(directory, 'export.log')
    const selectExportPath = vi.fn(async (): Promise<string | null> => selected)
    const openOutputDirectory = vi.fn(async () => {})
    const references = new TerminalOutputReferences(path.join(directory, 'logs', 'references'), service)
    const bindSelection = vi.fn((id: string, sessionId: string | null) => references.bindSelection(id, sessionId))
    const port = createTerminalPluginPort(service, { selectExportPath, openOutputDirectory, bindSelection })
    const controller = new AbortController()
    let current = true
    const scope: ExtensionWorkbenchScope = {
      installationId: 'installed-terminal', sessionId: null, workspaceId: 'workspace', workspacePath: workspace,
      access: 'read-write', signal: controller.signal, assertCurrent() { if (!current) throw new Error('identity_expired') },
    }
    const request = (method: string, input: object = {}, owner = scope) => Promise.resolve(port.request(owner, { method, input }))
    return {
      service, port, request, scope, workspace, other, controller, selectExportPath, selected, references, bindSelection, ...broker,
      expire() { current = false },
      disable() { enabled = false; current = false; controller.abort(); service.notifyChanged() },
      async cleanup() { await service.dispose(); await rm(directory, { recursive: true, force: true }) },
    }
  }

  it('binds selection only to Main-issued conversation context and migrates the draft before readback', async () => {
    const f = await portFixture()
    try {
      const state = await f.request('create', { columns: 80, rows: 24 }) as HbsTerminalState
      const id = state.sessions[0].id
      f.stdout.write('REAL_SELECTED_OUTPUT\n')
      await expect.poll(() => f.service.getState().sessions[0].outputBytes).toBeGreaterThan(0)
      f.references.promoteDraft('promoted-conversation')
      expect((await f.references.readSelected('promoted-conversation', {}, () => {})).content).toContain('REAL_SELECTED_OUTPUT')
      await f.request('select', { id, sessionId: 'forged-conversation' }, { ...f.scope, sessionId: 'new-conversation' })
      expect(f.bindSelection).toHaveBeenLastCalledWith(id, 'new-conversation')
      expect((await f.references.readSelected('new-conversation', {}, () => {})).content).toContain('REAL_SELECTED_OUTPUT')
      await expect(f.references.readSelected('forged-conversation', {}, () => {})).rejects.toThrow('当前会话还没有可读的终端')
    } finally { await f.cleanup() }
  })

  it('exposes the real owner through a bound workspace and preserves complete JSON output', async () => {
    const f = await portFixture()
    try {
      const changed = vi.fn()
      const stop = f.port.subscribe!(f.scope, changed)
      await f.request('create', { columns: 80, rows: 24 })
      const state = await f.request('getState') as HbsTerminalState
      const id = state.sessions[0]!.id
      expect(state.sessions[0]).toMatchObject({ cwd: f.workspace, status: 'running' })
      await f.request('input', { id, data: 'echo hello\r' })
      await f.request('resize', { id, columns: 100, rows: 40 })
      expect(f.writeStdin).toHaveBeenCalledWith('echo hello\r')
      expect(f.resizeTerminal).toHaveBeenCalledWith({ columns: 100, rows: 40 })
      f.stdout.write('hello 世界\r\n')
      await expect.poll(() => f.service.getState().sessions[0]?.outputBytes).toBe(Buffer.byteLength('hello 世界\r\n'))
      const output = await f.request('readOutput', { id, offset: 0 }) as HbsTerminalOutput
      expect(Buffer.from(output.data).toString('utf8')).toBe('hello 世界\r\n')
      expect(JSON.parse(JSON.stringify(output))).toEqual(output)
      await f.request('exportOutput', { id })
      expect(await readFile(f.selected, 'utf8')).toBe('hello 世界\r\n')
      expect(changed).toHaveBeenCalled()
      stop()
      const before = changed.mock.calls.length
      f.service.notifyChanged()
      expect(changed).toHaveBeenCalledTimes(before)
    } finally { await f.cleanup() }
  })

  it('does not accept a caller-selected cwd or expose another workspace session', async () => {
    const f = await portFixture()
    try {
      const foreign = await f.service.create({ cwd: f.other, columns: 80, rows: 24 })
      expect((await f.request('getState') as HbsTerminalState).sessions).toEqual([])
      await expect(f.request('input', { id: foreign.sessions[0]!.id, data: 'not allowed' })).rejects.toThrow('terminal_session_not_found')
      await expect(f.request('readOutput', { id: foreign.sessions[0]!.id, offset: 0 })).rejects.toThrow('terminal_session_not_found')
      await expect(f.request('create', { cwd: f.other, columns: 80, rows: 24 })).rejects.toThrow('terminal_request_invalid')
      expect(f.writeStdin).not.toHaveBeenCalled()
    } finally { await f.cleanup() }
  })

  it('publishes opted-in output offsets, isolates workspaces and retains all VT bytes', async () => {
    const f = await portFixture()
    try {
      const state = await f.request('create', { columns: 80, rows: 24 }) as HbsTerminalState
      const id = state.sessions[0]!.id
      const changed = vi.fn()
      const stop = f.port.subscribe!(f.scope, changed)
      await expect.poll(() => changed.mock.calls.length).toBe(1)
      const initial = await f.request('getState', { outputEvents: 'offsets' }) as HbsTerminalState
      const foreignScope = { ...f.scope, workspacePath: f.other, signal: new AbortController().signal }
      const foreign = vi.fn()
      const stopForeign = f.port.subscribe!(foreignScope, foreign)
      await f.request('getState', { outputEvents: 'offsets' }, foreignScope)
      await expect.poll(() => foreign.mock.calls.length).toBe(1)
      const count = 48
      for (let index = 0; index < count; index++) f.stdout.write('hello')
      const end = count * 5
      await expect.poll(() => changed.mock.calls.at(-1)?.[0]?.offsets).toEqual([[id, end]])
      const updates = changed.mock.calls.slice(1).map(([event]) => event)
      expect(updates[0].baseRevision).toBe(initial.revision)
      expect(updates.length).toBeLessThan(count)
      expect(updates.every(event => !('sessions' in event))).toBe(true)
      expect(foreign.mock.calls.at(-1)?.[0]?.offsets).toEqual([])
      const page = await f.request('readOutput', { id, offset: 0 }) as HbsTerminalOutput
      expect(Buffer.from(page.data).toString()).toBe('hello'.repeat(count))
      stop(); stopForeign()
    } finally { await f.cleanup() }
  })

  it('gives snapshots read inside one output frame their actual revision', async () => {
    const f = await portFixture()
    try {
      const initial = await f.request('create', { columns: 80, rows: 24 }) as HbsTerminalState
      const signals = vi.fn()
      const stop = f.service.subscribe(() => {}, signals)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const write = async (text: string, end: number) => {
        f.stdout.write(text)
        while (f.service.getState().sessions[0]!.outputBytes < end) await new Promise<void>(resolve => setImmediate(resolve))
        return f.service.getState()
      }
      const middle = await write('first', 5)
      const last = await write('last', 9)
      expect(middle.revision).toBeGreaterThan(initial.revision)
      expect(last.revision).toBeGreaterThan(middle.revision)
      expect(signals).not.toHaveBeenCalled()
      vi.advanceTimersByTime(16)
      expect(signals).toHaveBeenCalledWith({ baseRevision: initial.revision, revision: last.revision, offsets: [[initial.sessions[0]!.id, 9]] })
      stop()
    } finally {
      vi.useRealTimers()
      await f.cleanup()
    }
  })

  it('preserves the existing shared user terminal list when workbench access is explicitly declared', async () => {
    const f = await portFixture()
    try {
      await f.service.create({ cwd: f.other, columns: 80, rows: 24 })
      await f.request('create', { columns: 80, rows: 24 })
      const scope = { ...f.scope, resourceScope: 'workbench' as const }
      const state = await f.request('getState', {}, scope) as HbsTerminalState
      expect(state.sessions.map(session => session.cwd)).toEqual([f.other, f.workspace])
      await f.request('input', { id: state.sessions[0].id, data: 'user input' }, scope)
      expect(f.writeStdin).toHaveBeenCalledWith('user input')
      await expect(f.request('input', { id: state.sessions[0].id, data: 'denied' }, { ...scope, access: 'read' })).rejects.toThrow('terminal_permission_denied')
      f.expire()
      await expect(f.request('getState', {}, scope)).rejects.toThrow('identity_expired')
    } finally { await f.cleanup() }
  })

  it('allows read-only state/output and rejects terminal mutations', async () => {
    const f = await portFixture()
    try {
      await f.request('create', { columns: 80, rows: 24 })
      const readonly = { ...f.scope, access: 'read' as const }
      const state = await f.request('getState', {}, readonly) as HbsTerminalState
      await f.request('readOutput', { id: state.sessions[0]!.id, offset: 0 }, readonly)
      await expect(f.request('input', { id: state.sessions[0]!.id, data: 'bad' }, readonly)).rejects.toThrow('terminal_permission_denied')
      await expect(f.request('exportOutput', { id: state.sessions[0]!.id }, readonly)).rejects.toThrow('terminal_permission_denied')
    } finally { await f.cleanup() }
  })

  it('cancels a pending creation and closes a late native attachment without deleting its record', async () => {
    const f = await portFixture()
    let release!: (attachment: RuntimeCommandBrokerAttachment) => void
    f.start.mockImplementation(() => new Promise(resolve => { release = resolve }))
    try {
      const creation = f.request('create', { columns: 80, rows: 24 })
      const cancelled = expect(creation).rejects.toThrow('terminal_request_cancelled')
      await expect.poll(() => f.start.mock.calls.length).toBe(1)
      f.controller.abort()
      await cancelled
      expect(f.service.getState().sessions[0]?.status).toBe('closing')
      release(f.attachment)
      await expect.poll(() => f.terminate.mock.calls.length).toBe(1)
      expect(f.service.getState().sessions).toHaveLength(1)
    } finally { await f.cleanup() }
  })

  it('invalidates queued input and export after package identity changes while keeping running output', async () => {
    const f = await portFixture()
    try {
      await f.request('create', { columns: 80, rows: 24 })
      const id = f.service.getState().sessions[0]!.id
      let unblock!: () => void
      f.writeStdin.mockImplementationOnce(() => new Promise<{ type: string }>(resolve => { unblock = () => resolve({ type: 'control_accepted' }) }))
      const first = f.request('input', { id, data: 'first' })
      await expect.poll(() => f.writeStdin.mock.calls.length).toBe(1)
      const queued = f.request('input', { id, data: 'stale' })
      const rejected = expect(queued).rejects.toThrow('identity_expired')
      f.expire(); unblock()
      await expect(first).rejects.toThrow('identity_expired')
      await rejected
      expect(f.writeStdin).toHaveBeenCalledTimes(1)
      expect(f.terminate).not.toHaveBeenCalled()
      expect(f.service.getState().sessions).toHaveLength(1)
    } finally { await f.cleanup() }
    const exported = await portFixture()
    try {
      await exported.request('create', { columns: 80, rows: 24 })
      const id = exported.service.getState().sessions[0]!.id
      exported.selectExportPath.mockImplementation(async () => { exported.disable(); return exported.selected })
      await expect(exported.request('exportOutput', { id })).rejects.toThrow('terminal_request_cancelled')
      await expect(readFile(exported.selected)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await exported.cleanup() }
  })

  it('stops an expired subscription and keeps terminal records after plugin disable', async () => {
    const f = await portFixture()
    try {
      await f.request('create', { columns: 80, rows: 24 })
      const changed = vi.fn()
      f.port.subscribe!(f.scope, changed)
      await expect.poll(() => changed.mock.calls.length).toBe(1)
      f.disable()
      f.service.notifyChanged()
      expect(changed).toHaveBeenCalledTimes(1)
      await expect(f.request('getState')).rejects.toThrow('terminal_request_cancelled')
      expect(f.service.getState().sessions).toHaveLength(1)
      expect(f.terminate).not.toHaveBeenCalled()
    } finally { await f.cleanup() }
  })
})

describe('terminal message command completion', () => {
  type PromptOutcome = 'completed' | 'stopped' | 'failed'

  /** Real service, history parser and output files; only the broker is controlled. */
  async function controlledCommand(shell = 'powershell', source?: string) {
    const artifactRoot = path.resolve('.tmp/test-artifacts')
    const runRoot = path.join(artifactRoot, `terminal-completion-${randomUUID()}`)
    if (path.dirname(runRoot) !== artifactRoot) throw new Error('terminal_test_cleanup_outside_artifacts')
    await mkdir(runRoot, { recursive: true })
    const broker = createControlledBrokerAttachment()
    const publish = vi.fn<(state: TerminalWorkbenchState) => void>()
    const service = new TerminalWorkbenchService({
      storageRoot: path.join(runRoot, 'output'), isEnabled: () => true, publish,
      createClient: () => ({ start: broker.start, shutdownOwner: broker.shutdownOwner } as unknown as RuntimeCommandBrokerClient),
    })
    const command = source ?? (shell === 'powershell'
      ? "[Console]::WriteLine('COMMAND_UI'); $reply=Read-Host 'Continue'; [Console]::WriteLine(('REPLY_'+$reply))"
      : 'echo COMMAND_UI')
    const cleanup = async () => {
      await service.dispose()
      await rm(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
    try {
      await service.create({
        cwd: runRoot, columns: 80, rows: 24,
        shell: { executablePath: path.join(runRoot, `${shell}.exe`), argv: [] },
        execution: { sourceKey: 'completion-fixture', command, language: shell },
      })
      const id = service.getState().selectedId!
      const launch = broker.start.mock.calls[0][0]
      const integration = shell === 'bash'
        ? await readFile(launch.argv[launch.argv.indexOf('--rcfile') + 1], 'utf8')
        : [...launch.argv, ...Object.values(launch.env)].join(' ')
      const nonce = /633;HBS;([a-f0-9]{32});/u.exec(integration)?.[1]
      expect(nonce).toBeDefined()
      const frame = (payload: string) => `\x1b]633;HBS;${nonce};${payload}\x07`
      const prompt = (exitCode: number | null = 0, outcome: PromptOutcome = 'completed') => frame(`P;${exitCode ?? ''};${outcome}`)
      const historyPrompt = (historyId: number, exitCode: number | null = 0, outcome: PromptOutcome = 'completed') => (
        frame(`${historyId};${Buffer.from(historyId === 1 ? 'startup integration' : command).toString('base64')}`) + prompt(exitCode, outcome)
      )
      let outputBytes = 0
      return {
        service, id, command, writeStdin: broker.writeStdin, publish, prompt, historyPrompt, cleanup,
        current: () => service.getState().sessions.find(session => session.id === id)!,
        async output(text: string) {
          outputBytes += Buffer.byteLength(text)
          broker.stdout.write(text)
          await expect.poll(() => service.getState().sessions.find(session => session.id === id)?.outputBytes).toBe(outputBytes)
        },
        async initialWriteCompleted() {
          await expect.poll(() => broker.writeStdin.mock.calls.length).toBe(1)
          await broker.writeStdin.mock.results[0].value
        },
      }
    } catch (error) {
      await cleanup()
      throw error
    }
  }

  it('does not complete on duplicated initial history prompts in the same output chunk', async () => {
    const fixture = await controlledCommand()
    try {
      const initial = fixture.historyPrompt(1)
      await fixture.output(initial + initial)
      await fixture.initialWriteCompleted()
      await fixture.output('COMMAND_UI\r\nContinue: ')

      expect(fixture.current()).toMatchObject({ status: 'running', execution: { status: 'running', exitCode: null } })
      expect(fixture.current().execution?.outputEnd).toBeUndefined()
      expect(fixture.writeStdin).toHaveBeenCalledOnce()
      expect(fixture.publish.mock.calls.some(([state]) => state.sessions.some(session => session.execution?.status === 'completed'))).toBe(false)
    } finally { await fixture.cleanup() }
  })

  it('ignores the same history id after stdin completes and finishes only at the next command history entry', async () => {
    const fixture = await controlledCommand()
    try {
      await fixture.output(fixture.historyPrompt(1))
      await fixture.initialWriteCompleted()
      await fixture.output('COMMAND_UI\r\nContinue: ' + fixture.historyPrompt(1))
      expect(fixture.current().execution).toMatchObject({ status: 'running', exitCode: null })
      expect(fixture.current().execution?.outputEnd).toBeUndefined()

      await fixture.service.input(fixture.id, 'y\r')
      expect(fixture.writeStdin).toHaveBeenLastCalledWith('y\r')
      await fixture.output('REPLY_y\r\n' + fixture.historyPrompt(2))
      expect(fixture.current()).toMatchObject({
        status: 'running', execution: { status: 'completed', exitCode: 0 }, lastCommand: { command: fixture.command },
      })
      expect(fixture.current().execution?.outputEnd).toBeGreaterThan(fixture.current().execution?.outputStart ?? 0)
      expect(Buffer.from((await fixture.service.readOutput(fixture.id, 0)).data).toString('utf8')).toContain('REPLY_y')
    } finally { await fixture.cleanup() }
  })

  it('settles cancelled continuation input without reusing the previous history exit code or later output', async () => {
    const fixture = await controlledCommand('powershell', 'Write-Output "unfinished')
    try {
      await fixture.output(fixture.historyPrompt(1, 23))
      await fixture.initialWriteCompleted()
      await fixture.service.input(fixture.id, '\x03')
      await fixture.output(fixture.historyPrompt(1, 23))
      expect(fixture.current().execution).toMatchObject({ status: 'interrupted', exitCode: null })
      const canceled = fixture.current().execution
      await fixture.output('later command output\r\n' + fixture.historyPrompt(2))
      expect(fixture.current().execution).toEqual(canceled)
    } finally { await fixture.cleanup() }
  })

  it.each([
    { outcome: 'failed', exitCode: 23, interrupt: false, status: 'completed' },
    { outcome: 'stopped', exitCode: null, interrupt: false, status: 'interrupted' },
    { outcome: 'completed', exitCode: 130, interrupt: true, status: 'interrupted' },
  ] as const)('preserves $outcome completion with exit code $exitCode and interrupt=$interrupt', async ({ outcome, exitCode, interrupt, status }) => {
    const fixture = await controlledCommand()
    try {
      await fixture.output(fixture.historyPrompt(1))
      await fixture.initialWriteCompleted()
      if (interrupt) await fixture.service.input(fixture.id, '\x03')
      await fixture.output('command output\r\n' + fixture.historyPrompt(2, exitCode, outcome))
      expect(fixture.current()).toMatchObject({ status: 'running', execution: { status, exitCode }, lastCommand: { command: fixture.command } })
      const completed = fixture.current().execution
      await fixture.output(fixture.historyPrompt(2))
      expect(fixture.current().execution).toEqual(completed)
    } finally { await fixture.cleanup() }
  })

  it.each([
    { shell: 'cmd', exitCode: null },
    { shell: 'bash', exitCode: 0 },
  ])('completes $shell commands whose integration emits only P markers', async ({ shell, exitCode }) => {
    const fixture = await controlledCommand(shell)
    try {
      await fixture.output(fixture.prompt(exitCode))
      await fixture.initialWriteCompleted()
      expect(fixture.current().execution?.status).toBe('running')
      await fixture.output('COMMAND_UI\r\n' + fixture.prompt(exitCode))
      expect(fixture.current()).toMatchObject({ status: 'running', execution: { status: 'completed', exitCode } })
    } finally { await fixture.cleanup() }
  })
})

describe('terminal interactive execution, Ctrl-C inheritance and Electron UI integration', () => {
  it('executes one real interactive terminal invocation, reads it through terminalV1, and quotes the same output for model readback', async () => {
    const root = path.resolve('.tmp/test-artifacts', `terminal-command-${randomUUID()}`)
    if (path.dirname(root) !== path.resolve('.tmp/test-artifacts')) throw new Error('unsafe_test_cleanup')
    await mkdir(root, { recursive: true })
    const windows = process.platform === 'win32'
    const clients = vi.fn(createProductionBrokerFactory(root))
    const service = new TerminalWorkbenchService({
      storageRoot: path.join(root, 'output'), isEnabled: () => true, publish: () => {}, createClient: windows ? clients : undefined,
      environment: { ...process.env, HOME: root, APPDATA: path.join(root, 'app-data'), USERPROFILE: path.join(root, 'profile') },
      resolveShell: async () => windows
        ? { executablePath: path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), argv: ['-NoLogo', '-NoProfile'] }
        : { executablePath: '/bin/sh', argv: [] },
    })
    const references = new TerminalOutputReferences(path.join(root, 'references'), service)
    const uninstall = installTerminalOutputReferences(references)
    const scope: ExtensionWorkbenchScope = { installationId: 'terminal', sessionId: 'conversation', workspaceId: 'workspace', workspacePath: root, signal: new AbortController().signal, assertCurrent() {}, access: 'read-write' }
    let captured: Awaited<ReturnType<typeof references.capture>> | undefined
    const port = createTerminalPluginPort(service, { selectExportPath: async () => null, openOutputDirectory: async () => {}, bindSelection: (id, sessionId) => references.bindSelection(id, sessionId), quoteOutput: async (input, _session, check) => { captured = await references.capture(input.id, input.selection, check) } })
    let offset = 0, output = ''
    let id = ''
    const canvases = new Map<string, Terminal>()
    const read = async () => {
      const page = await port.request(scope, { method: 'readOutput', input: { id, offset } }) as { data: number[]; nextOffset: number }
      offset = page.nextOffset
      const text = Buffer.from(page.data).toString('utf8'); output += text
      let canvas = canvases.get(id)
      if (!canvas) {
        const terminalId = id
        canvas = new Terminal({ cols: 100, rows: 30 })
        canvas.parser.registerCsiHandler({ final: 'c' }, params => params.length === 0 || params.length === 1 && params[0] === 0)
        canvas.onData(data => { void service.input(terminalId, data) })
        canvases.set(id, canvas)
      }
      await new Promise<void>(resolve => canvas.write(new Uint8Array(page.data), resolve))
      return output
    }
    try {
      const request = {
        cwd: root, columns: 100, rows: 30, sourceKey: 'conversation/message/fence', language: 'shell',
        command: windows
          ? "[Console]::WriteLine('READY_FOR_INPUT'); $answer = Read-Host 'Continue'; [Console]::WriteLine(('ANSWER_' + $answer)); 1..100 | ForEach-Object { [Console]::WriteLine(('ROW_' + $_)) }; exit 7"
          : 'echo READY_FOR_INPUT; read -r answer; echo "ANSWER_$answer"; n=1; while [ "$n" -le 100 ]; do echo "ROW_$n"; n=$((n+1)); done; exit 7',
      }
      const [one, duplicate] = await Promise.all([service.execute(request), service.execute(request)])
      id = one.selectedId!
      expect(duplicate.selectedId).toBe(id)
      expect(clients).toHaveBeenCalledTimes(windows ? 1 : 0)
      expect(service.getState().sessions).toHaveLength(1)
      await expect.poll(read, { timeout: 15_000 }).toContain('READY_FOR_INPUT')
      expect(service.getState().sessions[0]).toMatchObject({ id, status: 'running', exitCode: null, execution: { id: `runtime-execution-${id}`, command: request.command } })
      await service.execute(request)
      expect(clients).toHaveBeenCalledTimes(windows ? 1 : 0)
      expect(service.getState().sessions).toHaveLength(1)
      const independent = await service.execute({ ...request, sourceKey: 'another-message', command: windows ? "[Console]::WriteLine('INDEPENDENT'); exit 0" : 'echo INDEPENDENT; exit 0' })
      expect(independent.selectedId).not.toBe(id)
      expect(clients).toHaveBeenCalledTimes(windows ? 2 : 0)
      expect(service.getState().sessions).toHaveLength(2)
      expect(service.getState().sessions.find(item => item.id === id)?.status).toBe('running')
      await port.request(scope, { method: 'select', input: { id } })
      const readSelected = { tool: 'file_read' as const, args: { path: 'hongbaoshu://terminal-output/selected' }, permissionState: { sessionId: 'conversation' } as HbsTurnPermissionState, signal: scope.signal, assertCurrent: scope.assertCurrent }
      const selectedOutput = await executeAppResourceTool(readSelected)
      expect(selectedOutput.content).toContain('READY_FOR_INPUT')
      expect(selectedOutput.path).not.toBe(readSelected.args.path)
      await expect(executeAppResourceTool({ ...readSelected, permissionState: { sessionId: 'other-conversation' } as HbsTurnPermissionState })).rejects.toThrow('terminal_output_no_selection_for_conversation')
      await port.request(scope, { method: 'input', input: { id, data: 'y\r' } })
      await expect.poll(read, { timeout: 15_000 }).toContain('ANSWER_y')
      await expect.poll(read, { timeout: 15_000 }).toContain('ROW_100')
      await expect.poll(() => service.getState().sessions[0]?.status, { timeout: 15_000 }).toBe('exited')
      expect(service.getState().sessions[0]?.exitCode).toBe(7)
      await port.request(scope, { method: 'quoteOutput', input: { id, toAi: true } })
      expect(captured?.text).toContain('ANSWER_y')
      expect(captured?.text).toContain('ROW_100')
      const modelRead = await executeAppResourceTool({ tool: 'file_read', args: { path: captured!.address }, permissionState: {} as HbsTurnPermissionState, signal: scope.signal, assertCurrent: scope.assertCurrent })
      expect(modelRead.content).toContain('ANSWER_y')
      expect(modelRead.content).not.toContain('\x1b[')
      await service.remove(id)
      expect((await references.read({ path: captured!.address }, () => {})).content).toContain('ROW_100')

      if (!windows) return
      const ordinary = await service.create({ cwd: root, columns: 100, rows: 30 })
      id = ordinary.selectedId!; offset = 0; output = ''
      await expect.poll(read, { timeout: 15_000 }).toContain('PS ')
      await service.input(id, 'Set-PSReadLineOption -PredictionSource None\r')
      await expect.poll(async () => { await read(); return service.getState().sessions.find(item => item.id === id)?.lastCommand?.command }, { timeout: 15000 }).toBe('Set-PSReadLineOption -PredictionSource None')
      await service.input(id, "Write-Output 'FIRST_HISTORY_COMMAND'\r")
      await expect.poll(async () => { await read(); return service.getState().sessions.find(item => item.id === id)?.lastCommand?.command }, { timeout: 15_000 }).toBe("Write-Output 'FIRST_HISTORY_COMMAND'")
      await service.input(id, "Write-Output 'LATEST_HISTORY_COMMAND'\r")
      await expect.poll(async () => { await read(); return service.getState().sessions.find(item => item.id === id)?.lastCommand?.command }, { timeout: 15_000 }).toBe("Write-Output 'LATEST_HISTORY_COMMAND'")
      const recent = await references.capture(id)
      expect(recent.text).toContain('LATEST_HISTORY_COMMAND')
      expect(recent.text).not.toContain('FIRST_HISTORY_COMMAND')
      expect(service.getState().sessions.find(item => item.id === id)).toMatchObject({ status: 'running', exitCode: null })
      const cmd = await service.execute({ cwd: root, columns: 100, rows: 30, sourceKey: 'cmd-message', language: 'cmd', command: 'echo CMD_COMMAND' })
      id = cmd.selectedId!; offset = 0; output = ''
      await expect.poll(read, { timeout: 15_000 }).toContain('CMD_COMMAND')
      await expect.poll(async () => { await read(); return service.getState().sessions.find(item => item.id === id)?.execution?.status }, { timeout: 15_000 }).toBe('completed')
      expect(service.getState().sessions.find(item => item.id === id)).toMatchObject({ status: 'running', exitCode: null, execution: { exitCode: null } })
      await service.input(id, 'echo CMD_NEXT\r')
      await expect.poll(read, { timeout: 15_000 }).toContain('CMD_NEXT')
    } finally {
      for (const canvas of canvases.values()) canvas.dispose()
      uninstall(); await service.dispose()
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 60_000)

  it.each([
    ['pwsh.exe', ['-Command', 'echo hello']], ['powershell.exe', ['-Command', 'echo hello']],
    ['cmd.exe', ['/d', '/s', '/c', 'echo hello']], ['bash.exe', ['-c', 'echo hello']], ['sh.exe', ['-c', 'echo hello']], ['zsh.exe', ['-c', 'echo hello']], ['fish.exe', ['-c', 'echo hello']],
  ])('uses the real %s command semantics', (executablePath, expected) => {
    expect(terminalCommandArgv({ executablePath, argv: [] }, 'echo hello')).toEqual(expected)
  })

  it.skipIf(process.platform !== 'win32')('interrupts a user ConPTY command and accepts continued input when the Host inherits ignored Ctrl+C', async () => {
    const repoRoot = process.cwd()
    const artifactRoot = path.resolve(repoRoot, '.tmp', 'test-artifacts')
    await mkdir(artifactRoot, { recursive: true })
    const runRoot = await mkdtemp(path.join(artifactRoot, 'terminal-control-inheritance-'))
    const powershell = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const report = path.join(runRoot, 'result.json')
    const host = path.join(runRoot, 'host.cjs')
    const launcher = path.join(runRoot, 'ignore-control.ps1')
    const temporary = path.join(runRoot, 'temp')
    const environment = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      APPDATA: path.join(runRoot, 'app-data'),
      LOCALAPPDATA: path.join(runRoot, 'local-app-data'),
      USERPROFILE: path.join(runRoot, 'profile'),
      HOME: path.join(runRoot, 'profile'),
      TEMP: temporary, TMP: temporary, TMPDIR: temporary,
    }
    const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`
    try {
      await Promise.all([environment.APPDATA, environment.LOCALAPPDATA, environment.USERPROFILE, temporary]
        .map(directory => mkdir(directory, { recursive: true })))
      await build({
        stdin: {
          resolveDir: repoRoot,
          loader: 'ts',
          contents: `
            import {writeFile} from 'node:fs/promises';
            import {runTerminalControlInheritanceScenario} from './electron/services/terminal/terminal-control-inheritance.test-support';
            const watchdog = setTimeout(() => { console.error('terminal inheritance child timeout'); process.exit(1); }, 45000);
            runTerminalControlInheritanceScenario(${JSON.stringify({ repoRoot, runRoot, powershell })})
              .then(result => writeFile(${JSON.stringify(report)}, JSON.stringify({ok: true, ...result})))
              .catch(async error => {
                await writeFile(${JSON.stringify(report)}, JSON.stringify({ok: false, error: String(error), stack: error.stack}));
                process.exitCode = 1;
              })
              .finally(() => clearTimeout(watchdog));
          `,
        },
        outfile: host,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        tsconfig: path.join(repoRoot, 'tsconfig.json'),
      })
      await writeFile(launcher, `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TerminalControlInheritanceProbe {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
}
'@
if (-not [TerminalControlInheritanceProbe]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)) {
  throw "SetConsoleCtrlHandler failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
}
Write-Output 'HBS_PARENT_IGNORES_CTRL_C'
& ${psQuote(process.execPath)} ${psQuote(host)}
exit $LASTEXITCODE
`, 'utf8')
      let stdout = ''
      let failure: unknown
      try {
        const result = await promisify(execFile)(powershell,
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launcher],
          { cwd: runRoot, env: environment, windowsHide: true, timeout: 50_000 })
        stdout = result.stdout
      } catch (error) { failure = error }
      const result = await readFile(report, 'utf8').catch(error => JSON.stringify({
        ok: false, error: `Missing child report: ${String(error)}`, launchFailure: String(failure),
      }))
      const outcome: unknown = JSON.parse(result)
      expect(outcome, `${result}\n${failure ? String(failure) : ''}`).toMatchObject({
        ok: true, terminalId: expect.any(String), shellPid: expect.stringMatching(/^\d+$/), disposed: true,
      })
      expect(failure).toBeUndefined()
      expect(stdout).toContain('HBS_PARENT_IGNORES_CTRL_C')
    } finally {
      const canonicalRoot = await realpath(runRoot)
      const canonicalParent = await realpath(artifactRoot)
      expect(path.dirname(canonicalRoot), 'terminal_test_cleanup_outside_artifacts').toBe(canonicalParent)
      await rm(canonicalRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      await expect(stat(runRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  }, 60_000)

  it('connects real xterm keyboard input and retained surfaces to the pinned Electron terminal Host', async () => {
    const project = path.resolve('.')
    const parent = path.join(project, '.tmp/test-artifacts')
    const artifacts = path.join(parent, `terminal-ui-${randomUUID()}`)
    const host = path.join(artifacts, 'host')
    const userData = path.join(artifacts, 'user-data')
    const secondRoot = path.join(artifacts, 'second-root')
    const report = path.join(artifacts, 'report.json')
    await mkdir(host, { recursive: true })
    await mkdir(userData, { recursive: true })
    await mkdir(secondRoot, { recursive: true })
    try {
      await buildTerminalPlugin(path.join(artifacts, 'terminal-package'))
      await build({ stdin: { resolveDir: project, loader: 'ts', contents: `import {contextBridge,ipcRenderer} from 'electron';import {createBrowserTerminalPreloadApi} from './electron/preload/api-browser-terminal';const terminalApi=createBrowserTerminalPreloadApi({ipcRenderer});contextBridge.exposeInMainWorld('workbench',{
        terminalRequest:(method,input)=>ipcRenderer.invoke('fixture:terminal',{method,input}),terminalWorkbenchExecute:payload=>ipcRenderer.invoke('terminal-workbench:execute',payload),terminalWorkbenchSelect:id=>ipcRenderer.invoke('terminal-workbench:select',{id}),terminalWorkbenchQuote:payload=>ipcRenderer.invoke('terminal-workbench:quote',payload),onTerminalWorkbenchQuote:callback=>{ipcRenderer.on('terminal-workbench:quote',(_event,value)=>callback(value));},terminalWorkbenchGetState:terminalApi.terminalWorkbenchGetState,terminalWorkbenchCreate:payload=>ipcRenderer.invoke('terminal-workbench:create',payload),
        terminalWorkbenchInput:(id,data)=>ipcRenderer.invoke('terminal-workbench:input',{id,data}),terminalWorkbenchResize:(id,columns,rows)=>ipcRenderer.invoke('terminal-workbench:resize',{id,columns,rows}),
        terminalWorkbenchClose:id=>ipcRenderer.invoke('terminal-workbench:close',{id}),terminalWorkbenchReadOutput:(id,offset)=>ipcRenderer.invoke('terminal-workbench:read-output',{id,offset}),
        terminalWorkbenchExportOutput:id=>ipcRenderer.invoke('terminal-workbench:export-output',{id}),onTerminalWorkbenchChanged:terminalApi.onTerminalWorkbenchChanged
      });` }, outfile: path.join(host, 'preload.cjs'), bundle: true, platform: 'node', external: ['electron'] })
      await build({ stdin: { resolveDir: project, loader: 'tsx', contents: `import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {WorkbenchTerminalSurface} from ${JSON.stringify(path.join(project, 'plugins/terminal/src/WorkbenchTerminalSurface.tsx'))};import {TerminalEnvironmentProvider} from ${JSON.stringify(path.join(project, 'plugins/terminal/src/environment.tsx'))};
        import {PrototypeCodeBlock} from ${JSON.stringify(path.join(project, 'src/frontends/default/content/PrototypeCodeBlock.tsx'))};import {PrototypeUiProvider} from ${JSON.stringify(path.join(project, 'src/frontends/default/shell/PrototypeUi.tsx'))};import {I18nProvider} from ${JSON.stringify(path.join(project, 'src/i18n/I18nProvider.tsx'))};
        const commandText="[Console]::WriteLine(('COMMAND_'+'UI')); $reply=Read-Host 'Continue'; [Console]::WriteLine(('REPLY_'+$reply))";function MessageCommand(){return <div data-message-id="fixture-message" data-session-id="fixture-chat" style={{padding:12}}><PrototypeCodeBlock text={commandText} language="powershell" workspaceRoot={${JSON.stringify(host)}} preferenceScope="fixture-chat"/></div>};
        const client={request:(method,input)=>window.workbench.terminalRequest(method,input),subscribe:listener=>window.workbench.onTerminalWorkbenchChanged(listener)};
        function Fixture(){const [visible,setVisible]=useState(true);window.setSurfaceVisible=setVisible;return <I18nProvider><PrototypeUiProvider><div style={{height:'100%',display:'flex',flexDirection:'column'}}><MessageCommand/><div style={{flex:1,minHeight:0}}><TerminalEnvironmentProvider value={{client,language:'zh-CN',workspacePath:${JSON.stringify(host)},openRequestId:'initial-user-open'}}><div hidden={!visible} style={{height:'100%'}}><WorkbenchTerminalSurface visible={visible} narrow={false}/></div></TerminalEnvironmentProvider></div></div></PrototypeUiProvider></I18nProvider>};createRoot(document.getElementById('root')).render(<Fixture/>);` }, outfile: path.join(host, 'renderer.js'), loader: { '.svg': 'dataurl' }, bundle: true, platform: 'browser', format: 'iife', tsconfig: path.join(project, 'tsconfig.json') })
      await writeFile(path.join(host, 'index.html'), '<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="renderer.css"><style>html,body,#root{height:100%;margin:0}:root{--surface-1:#fbfaf7;--surface-2:#f1efea;--surface-elevated:#fff;--code-bg:#f5f3ee;--border-subtle:#e5e1d9;--border-strong:#d7d2c8;--text-primary:#24211b;--text-secondary:#69645c;--text-tertiary:#837e75;--text-faint:#989288;--hover:#eae6de;--selected:#e9e4da;--accent:#a95632;--accent-soft:#a9563225;--bg-secondary:#f1efea;--bg-primary:#fbfaf7;--border-primary:#e5e1d9}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>')
      const runner = `import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import {app,BrowserWindow,dialog,ipcMain} from 'electron';
        import {registerTerminalWorkbenchHandlers} from ${JSON.stringify(path.join(project, 'electron/ipc/runtime/terminal-workbench-handler.ts'))};import {updateConfig} from ${JSON.stringify(path.join(project, 'electron/services/config/config-store.ts'))};import {getBuiltinModuleManager} from ${JSON.stringify(path.join(project, 'electron/services/extensions/builtin-module-manager.ts'))};import {createHostPinnedAppLocation} from ${hostLocationModule};
        import {getExtensionWorkbenchDomain} from ${JSON.stringify(path.join(project, 'electron/services/extensions/extension-workbench-domain.ts'))};import {getExtensionManager} from ${JSON.stringify(path.join(project, 'electron/services/extensions/extension-manager-instance.ts'))};const host=${JSON.stringify(host)},report=${JSON.stringify(report)};app.setPath('userData',${JSON.stringify(userData)});let win,stage='start';const messages=[],terminalInputs=[];
        const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));const until=async(check,label)=>{const deadline=Date.now()+12000;while(Date.now()<deadline){const result=await check();if(result)return result;await wait(30);}throw new Error(label);};
        const timeout=setTimeout(()=>{fs.writeFile(report,JSON.stringify({error:'terminal UI timeout',stage,messages})).finally(()=>app.exit(1));},45000);
        app.whenReady().then(async()=>{updateConfig({workspaces:[{id:'fixture',name:'Primary',path:host},{id:'secondary',name:'Secondary',path:${JSON.stringify(secondRoot)}}],workspaceCollections:{schemaVersion:1,collections:[{id:'fixture-collection',name:'Fixture',workspaceIds:['fixture','secondary']}]}});await getExtensionManager().installDirectory(${JSON.stringify(path.join(artifacts, 'terminal-package'))});const entry=path.join(host,'index.html');win=new BrowserWindow({show:false,width:900,height:650,webPreferences:{preload:path.join(host,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});win.webContents.on('console-message',event=>messages.push(event.message));registerTerminalWorkbenchHandlers(()=>win,createHostPinnedAppLocation({packagedEntryPath:entry}));ipcMain.handle('fixture:terminal',async(event,request)=>{assert.equal(event.sender,win.webContents);const trace=request.method==='input'?{input:request.input,accepted:false,stage,at:Date.now()}:null;if(trace)terminalInputs.push(trace);const value=await getExtensionWorkbenchDomain('terminalV1').request({installationId:'fixture',workspaceId:'fixture',workspacePath:host,sessionId:null,resourceScope:'workbench',access:'read-write',signal:new AbortController().signal,assertCurrent(){}},request);if(trace)trace.accepted=true;return value});await win.loadFile(entry);
          const js=code=>win.webContents.executeJavaScript(code);const state=()=>js('window.workbench.terminalWorkbenchGetState()');const click=label=>js('document.querySelector('+JSON.stringify('[aria-label="'+label+'"]').replaceAll('<','\\u003c')+').click()');
          const menuAction=async label=>{await click(['导出完整终端输出','停止终端'].includes(label)?'终端操作':'切换终端实例');await js('Array.from(document.querySelectorAll("button")).find(button=>button.textContent.trim().startsWith('+JSON.stringify(label)+')).click()');};
          await until(()=>js('Boolean(document.querySelector("[aria-label=切换终端实例]"))'),'Component did not mount');stage='create';const first=await until(async()=>{const value=(await state()).sessions[0];if(value?.status==='error')throw new Error(value.error);return value?.status==='running'?value:false;},'Native shell did not start');
          const text=()=>js('document.querySelector("[data-hbs-terminal-id][data-selected=true] .xterm-rows")?.innerText||""');await until(async()=>(await text()).includes('PS '),'PowerShell prompt missing');
          stage='source-directories';await until(()=>js('document.querySelectorAll(".hbs-terminal-sources button").length===2'),'Source directories missing');await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');if(process.env.HBS_TERMINAL_INITIAL_SCREENSHOT)await fs.writeFile(process.env.HBS_TERMINAL_INITIAL_SCREENSHOT,(await win.webContents.capturePage()).toPNG());await js('document.querySelectorAll(".hbs-terminal-sources button")[1].click()');await until(async()=>(await state()).sessions[0].cwd===${JSON.stringify(secondRoot)},'Directory button did not change the real shell');await until(()=>js('document.querySelector(".hbs-terminal-sources button")&&!document.querySelector(".hbs-terminal-sources button").disabled'),'Directory change remained busy');await js('document.querySelector("[data-hbs-terminal-id][data-selected=true] textarea").focus();document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"1",altKey:true,bubbles:true,cancelable:true}))');await until(async()=>(await state()).sessions[0].cwd===host,'Alt+1 did not return to the original directory');assert.equal((await state()).sessions[0].workspacePath,host);stage='keyboard';await js('document.querySelector("[data-hbs-terminal-id][data-selected=true] textarea").focus()');const keyboardCommand="$global:hbsUi='alive'; [Console]::WriteLine(('UI_'+'KEYBOARD'))";await win.webContents.insertText(keyboardCommand);await until(()=>terminalInputs.filter(input=>input.accepted&&input.stage==='keyboard').map(input=>input.input.data).join('').includes(keyboardCommand),'xterm paste did not reach the Host');await js('new Promise(resolve=>requestAnimationFrame(resolve))');await js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",code:"Enter",keyCode:13,which:13,bubbles:true,cancelable:true}))');await until(async()=>(await text()).includes('UI_KEYBOARD'),'xterm input did not reach the shell');
          stage='retain';await js('window.setSurfaceVisible(false)');const hiddenCommand=${JSON.stringify("[Console]::WriteLine(('HIDDEN_'+$global:hbsUi))\r")};await js('window.workbench.terminalWorkbenchInput('+JSON.stringify(first.id)+','+JSON.stringify(hiddenCommand)+')');await until(async()=>(await text()).includes('HIDDEN_alive'),'Hidden terminal stopped consuming output');await js('window.setSurfaceVisible(true)');
          stage='second';await menuAction('新建终端');const second=await until(async()=>{const value=(await state()).sessions[1];return value?.status==='running'?value:false},'Second terminal missing');await until(async()=>await js('document.querySelector("[data-hbs-terminal-id][data-selected=true]").dataset.hbsTerminalId')===second.id&&(await text()).includes('PS '),'Second prompt missing');assert.equal((await state()).sessions[0].status,'running');
          stage='module';await getBuiltinModuleManager().setEnabled('terminal',false);await click('切换终端实例');await until(()=>js('Array.from(document.querySelectorAll("button")).find(button=>button.textContent.trim()==="新建终端").disabled'),'Disabled module still allowed create');await click('切换终端实例');await assert.rejects(()=>js('window.workbench.terminalWorkbenchInput('+JSON.stringify(first.id)+',"x")'),/terminal_module_disabled/);assert.equal((await state()).sessions.length,2);await getBuiltinModuleManager().setEnabled('terminal',true);
          stage='select-and-clear';await menuAction(first.title);await until(async()=>(await text()).includes('HIDDEN_alive'),'First terminal display was not retained');win.setSize(560,650);await until(()=>js('document.querySelector("[data-hbs-terminal-id][data-selected=true] .xterm-screen").getBoundingClientRect().width<560'),'Terminal did not fit after resize');const before=(await state()).sessions[0].outputBytes;await click('清屏');assert.ok((await state()).sessions[0].outputBytes>=before);
          stage='export';dialog.showSaveDialog=async()=>({canceled:false,filePath:path.join(host,'full.log')});await menuAction('导出完整终端输出');await until(async()=>{try{return(await fs.readFile(path.join(host,'full.log'),'utf8')).includes('UI_KEYBOARD')}catch{return false}},'Full output was not exported');
          stage='close';await menuAction('停止终端');await until(async()=>(await state()).sessions[0].status==='exited','Close did not end the terminal');assert.equal((await state()).sessions[1].status,'running');
          stage='message-command';await js('void window.workbench.onTerminalWorkbenchQuote(value=>{window.lastTerminalQuote=value})');await js('Array.from(document.querySelectorAll("button")).find(button=>button.textContent.trim()==="运行").click()');const execution=await until(async()=>(await state()).sessions.find(session=>session.execution&&session.status==='running'),'Message command did not start');await click('展开输出');await until(async()=>{const output=await text();return output.includes('COMMAND_UI')&&output.includes('Continue:')},'Read-Host did not become ready');await js('(()=>{const input=document.querySelector(".hbs-command-result__input input");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"y");input.dispatchEvent(new Event("input",{bubbles:true}));})()');await js('new Promise(resolve=>requestAnimationFrame(resolve))');await js('Array.from(document.querySelectorAll(".hbs-command-result button")).find(button=>button.textContent.trim()==="发送").click()');await until(async()=>(await text()).includes('REPLY_y'),'Message input did not reach the same PTY');await until(async()=>(await state()).sessions.find(session=>session.id===execution.id).execution.status==='completed','Message command did not complete');assert.equal((await state()).sessions.find(session=>session.id===execution.id).status,'running');const followingInput=${JSON.stringify("[Console]::WriteLine(('STILL_'+'INTERACTIVE'))\r")};await js('window.workbench.terminalWorkbenchInput('+JSON.stringify(execution.id)+','+JSON.stringify(followingInput)+')');await until(async()=>(await text()).includes('STILL_INTERACTIVE'),'Persistent terminal did not accept the next input');const count=(await state()).sessions.length;await click('在终端中打开');assert.equal((await state()).selectedId,execution.id);assert.equal((await state()).sessions.length,count);await js('Array.from(document.querySelectorAll(".hbs-command-result button")).find(button=>button.textContent.trim()==="交给 AI").click()');await until(()=>js('window.lastTerminalQuote?.reference.text.includes("REPLY_y")'),'Message quote did not preserve output');assert.equal((await js('window.lastTerminalQuote')).reference.terminalId,execution.id);
          await until(()=>js('document.querySelector(".hbs-command-result__body")?.textContent.includes("REPLY_y") && document.querySelector(".hbs-command-result [role=status]")?.textContent.includes("已结束")'),'Message output/status did not catch up with Host');await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');if(process.env.HBS_TERMINAL_SCREENSHOT)await fs.writeFile(process.env.HBS_TERMINAL_SCREENSHOT,(await win.webContents.capturePage()).toPNG());await fs.writeFile(report,JSON.stringify({ok:true,messages}));
        }).then(()=>{clearTimeout(timeout);win?.destroy();app.quit();}).catch(async error=>{clearTimeout(timeout);await fs.writeFile(report,JSON.stringify({error:String(error),stack:error.stack,stage,messages,terminalInputs,screen:await win?.webContents.executeJavaScript('document.body.innerText')}));win?.destroy();app.quit();});`
      await build({ stdin: { contents: runner, resolveDir: project, loader: 'ts' }, outfile: path.join(host, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'playwright-core', 'better-sqlite3'], define: { __dirname: JSON.stringify(path.join(project, 'electron', 'services')) }, tsconfig: path.join(project, 'tsconfig.json'), plugins: [fixtureRawSources, { name: 'isolated-user-terminal-shell', setup(builder) {
        builder.onResolve({ filter: /^\.\/terminal-shell-history$/ }, () => ({ path: 'isolated-history', namespace: 'terminal-history-fixture' }))
        builder.onLoad({ filter: /.*/, namespace: 'terminal-history-fixture' }, () => ({ loader: 'ts', resolveDir: project, contents: `import {TerminalShellHistory,powershellHistoryIntegration as actual} from ${JSON.stringify(path.join(project, 'electron/services/terminal/terminal-shell-history.ts'))};export {TerminalShellHistory};export const powershellHistoryIntegration=nonce=>${JSON.stringify(`Set-PSReadLineOption -HistorySaveStyle SaveNothing -HistorySavePath '${path.join(host, 'shell-history.txt').replaceAll("'", "''")}'; `)}+actual(nonce);` }))
        builder.onResolve({ filter: /^(?:\.\.\/)+services\/terminal\/terminal-workbench-service$/ }, () => ({ path: 'isolated-terminal', namespace: 'terminal-fixture' }))
        builder.onLoad({ filter: /.*/, namespace: 'terminal-fixture' }, () => ({ loader: 'ts', resolveDir: project, contents: `import {TerminalWorkbenchService as ActualService} from ${JSON.stringify(path.join(project, 'electron/services/terminal/terminal-workbench-service.ts'))};export class TerminalWorkbenchService extends ActualService {constructor(options){super({...options,resolveShell:async()=>({executablePath:${JSON.stringify(path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))},argv:['-NoLogo','-NoProfile']})});}}` }))
      } }] })
      const environment: NodeJS.ProcessEnv = { ...process.env, LOCALAPPDATA: path.join(artifacts, 'local-app-data'), APPDATA: path.join(artifacts, 'app-data'), USERPROFILE: path.join(artifacts, 'profile') }
      delete environment.ELECTRON_RUN_AS_NODE
      let failure: unknown
      try { await promisify(execFile)(process.execPath, [path.join(host, 'main.cjs'), '--lang=zh-CN'], { env: environment, cwd: host, windowsHide: true, timeout: 50_000 }) } catch (error) { failure = error }
      const result = JSON.parse(await readFile(report, 'utf8')) as Record<string, unknown>
      expect(result, failure ? String(failure) : undefined).toMatchObject({ ok: true })
    } finally { if (path.dirname(artifacts) === parent) await rm(artifacts, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  }, 60_000)
})
