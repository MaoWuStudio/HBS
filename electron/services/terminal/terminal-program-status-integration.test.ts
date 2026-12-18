// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { TerminalProgramStatusTracker } from './terminal-program-status'
import { TerminalWorkbenchService } from './terminal-workbench-service'
import { createProductionRuntimeCommandBrokerPathResolver, createRuntimeCommandBrokerClient } from '../tools/runtime-command/runtime-command-broker-client'

describe('OSC 7501 program status protocol parser', () => {
  const osc = (body: string, end = '\x1b\\') => Buffer.from(`\x1b]7501;${body}${end}`)
  const b64 = (value: string) => Buffer.from(value).toString('base64')

  it('accepts Codex unsolicited lifecycle reports, keeps results until acknowledgement, and distinguishes blocked kinds', () => {
    const reply = vi.fn(), tracker = new TerminalProgramStatusTracker(reply)
    const statuses = ['idle', 'working', 'blocked:kind=permission', 'working', 'done', 'done', 'idle', 'error', 'idle']
    for (const state of statuses) {
      tracker.push(osc(`state=${state}:app=codex`))
      expect(tracker.snapshot()).toEqual([{ id: '', state: state.split(':')[0], app: 'codex', ...(state.startsWith('blocked') ? { kind: 'permission' } : {}) }])
    }
    for (const kind of ['permission', 'question', 'auth']) {
      tracker.push(osc(`state=blocked:kind=${kind}:app=codex`, '\x07'))
      expect(tracker.snapshot()[0]?.kind).toBe(kind)
    }
    tracker.push(osc('state=done:app=codex'))
    tracker.push(Buffer.from('\x1b[?1049l\x1b[!p'))
    expect(tracker.snapshot()[0]?.state).toBe('done')
    tracker.endProgram()
    expect(tracker.snapshot()[0]?.state).toBe('done')
    tracker.acknowledge()
    expect(tracker.snapshot()).toEqual([])
    expect(reply).not.toHaveBeenCalled()
  })

  it('handles arbitrary byte splits and replies to the Claude probe before DA1 without reflecting program text', () => {
    const reply = vi.fn(), tracker = new TerminalProgramStatusTracker(reply)
    const bytes = Buffer.concat([osc('?', '\x07'), Buffer.from('\x1b[c'), osc(`state=working:msg=${b64('你好')}`), osc('?', '\x1b\\')])
    for (const byte of bytes) tracker.push(Buffer.from([byte]))
    expect(reply.mock.calls.map(([value]) => value)).toEqual(['\x1b]7501;?\x1b\\', '\x1b[?1;2c', '\x1b]7501;?\x1b\\'])
    expect(tracker.snapshot()).toEqual([{ id: '', state: 'working', msg: '你好' }])
  })

  it('replaces records, inherits app dynamically, clears subtrees and applies prompt/RIS lifecycle in stream order', () => {
    const tracker = new TerminalProgramStatusTracker(() => {}, 'trusted')
    tracker.push(osc('state=working:app=build'))
    tracker.push(osc('state=blocked:id=test/unit:kind=question:progress=42'))
    tracker.push(osc('state=done:id=test/integration'))
    expect(tracker.snapshot()[1]).toMatchObject({ app: 'build', kind: 'question', progress: 42 })
    tracker.push(osc('state=working:app=other'))
    expect(tracker.snapshot().find(record => record.id === 'test/unit')?.app).toBe('other')
    tracker.push(osc('state=working:id=test/unit'))
    expect(tracker.snapshot().find(record => record.id === 'test/unit')).toEqual({ id: 'test/unit', state: 'working', app: 'other' })
    tracker.push(Buffer.concat([Buffer.from('\x1b]633;HBS;trusted;P;0;completed\x07'), osc('state=working:id=new')]))
    expect(tracker.snapshot().map(record => record.id)).toEqual(['test/integration', 'new'])
    tracker.push(osc('state=clear:id=test'))
    expect(tracker.snapshot().map(record => record.id)).toEqual(['new'])
    tracker.push(Buffer.from('\x1b]133;A\x07'))
    expect(tracker.snapshot()).toEqual([])
    tracker.push(osc('state=error'))
    tracker.push(Buffer.from('\x1bc'))
    expect(tracker.snapshot()).toEqual([])
  })

  it('skips unknown keys and malformed pairs, takes last duplicate, and ignores unsupported states and invalid IDs', () => {
    const tracker = new TerminalProgramStatusTracker(() => {})
    tracker.push(osc('state=working:future=yes:broken:state=blocked: kind = mystery :progress=101'))
    expect(tracker.snapshot()).toEqual([{ id: '', state: 'blocked' }])
    for (const body of ['state=future', 'app=only', 'state=idle:id=', 'state=idle:id=bad!', 'state=idle:id=a//b', `state=idle:id=${'a/'.repeat(8)}b`]) tracker.push(osc(body))
    expect(tracker.snapshot()).toEqual([{ id: '', state: 'blocked' }])
  })

  it('discards whole invalid reports and bounds the stream buffer and record set to the protocol limits', () => {
    const tracker = new TerminalProgramStatusTracker(() => {})
    tracker.push(osc('state=working'))
    const invalid = [
      'state=done:msg=a', 'state=done:msg=____', `state=done:msg=${b64('bad\ntext')}`,
      'state=done:msg=/w==', `state=done:title=${b64('x'.repeat(193))}`,
      `state=done:msg=${b64('x'.repeat(2049))}`, `state=done:app=${'x'.repeat(33)}`,
      `state=done:${'k'.repeat(17)}=x`, `state=done:msg=${b64('bad\x00')}:msg=${b64('fine')}`,
      `state=done:future=${'x'.repeat(5000)}`,
    ]
    for (const body of invalid) { tracker.push(osc(body)); expect(tracker.snapshot()).toEqual([{ id: '', state: 'working' }]) }
    tracker.push(osc(`state=done:msg=${b64('safe\u202etext')}`))
    expect(tracker.snapshot()[0]?.msg).toBe('safetext')
    tracker.push(Buffer.concat([Buffer.from('\x1bP'), osc('state=error'), Buffer.from('\x1b\\')]))
    expect(tracker.snapshot()[0]?.state).toBe('done')
    tracker.push(osc('state=clear'))
    for (let i = 0; i < 256; i++) tracker.push(osc(`state=working:id=${i}`))
    tracker.push(osc('state=idle:id=0'))
    tracker.push(osc('state=done:id=new'))
    expect(tracker.snapshot()).toHaveLength(256)
    expect(tracker.snapshot().some(record => record.id === '1')).toBe(false)
    expect(tracker.snapshot().some(record => record.id === '0')).toBe(true)
  })
})

describe('OSC 7501 ConPTY and Claude CLI integration', () => {
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  async function fixture() {
    const root = path.resolve('.tmp/test-artifacts', `terminal-program-status-${randomUUID()}`)
    await mkdir(root, { recursive: true })
    const paths = createProductionRuntimeCommandBrokerPathResolver({ isPackaged: false, moduleDir: path.resolve('electron/services'), localAppData: root })
    let enabled = true, id = '', offset = 0, output = ''
    const service = new TerminalWorkbenchService({
      storageRoot: path.join(root, 'output'), isEnabled: () => enabled, publish: () => {},
      resolveShell: async () => ({ executablePath: path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), argv: ['-NoLogo', '-NoProfile'] }),
      environment: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ANTHROPIC_|CLAUDE_)/iu.test(key))),
        APPDATA: path.join(root, 'app-data'), USERPROFILE: path.join(root, 'profile'),
        CLAUDE_CONFIG_DIR: path.join(root, 'claude-config'), DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      createClient: () => createRuntimeCommandBrokerClient({ paths: { ...paths, resolveWorkerPath: () => path.resolve('build/runtime-command-broker', `win32-${process.arch}`, 'hbs-runtime-command-broker.exe') } }),
    })
    const read = async () => {
      const page = await service.readOutput(id, offset)
      offset = page.nextOffset
      const text = Buffer.from(page.data).toString('utf8'); output += text
      if (text.includes('\x1b[6n') && enabled) await service.input(id, '\x1b[1;1R')
      return output
    }
    return {
      root, service, read,
      state: () => service.getState().sessions.find(session => session.id === id)!,
      setEnabled: (value: boolean) => { enabled = value; service.notifyChanged() },
      async execute(command: string, sourceKey = randomUUID()) {
        const state = await service.execute({ command, sourceKey, language: 'powershell', cwd: root, columns: 120, rows: 40, sessionId: 'program-status-test' })
        id = state.selectedId!
        return id
      },
      input: (data: string) => service.input(id, data),
      async cleanup() {
        await service.dispose()
        if (path.dirname(root) !== path.resolve('.tmp/test-artifacts')) throw new Error('unsafe_test_cleanup')
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      },
    }
  }

  it.runIf(process.platform === 'win32')('carries Claude detection and unsolicited Codex states through the production user terminal, retaining input, resize, interruption and reuse', async () => {
    const run = await fixture()
    const child = path.join(run.root, 'agent.cjs')
    // Wire reports follow OSC 7501 rev 0.4, not screen-text heuristics. The probe's
    // DA1 fence reproduces Claude's Windows failure without a model/account.
    await writeFile(child, String.raw`
const report = body => process.stdout.write('\x1b]7501;' + body + '\x1b\\');
process.stdin.setRawMode(true);
let pending = '', input = '', probes = 0;
const query = () => process.stdout.write('\x1b]7501;?\x07\x1b[c');
process.stdout.on('resize', () => process.stdout.write('RESIZED_' + process.stdout.columns + '_' + process.stdout.rows + '\n'));
process.stdin.on('data', bytes => {
  input += bytes.toString('utf8');
  pending += bytes.toString('utf8');
  const reply = '\x1b]7501;?\x1b\\';
  if (pending.includes(reply)) {
    const fence = pending.indexOf('\x1b[?1;2c');
    if (fence >= 0 && fence < pending.indexOf(reply)) { process.stdout.write('BAD_PROBE_ORDER'); process.exit(9); }
    pending = pending.replace(reply, ''); probes++;
    process.stdout.write('PROBE_OK_' + probes + '\n');
    report('state=' + (probes > 1 ? 'blocked:kind=question' : 'idle') + ':app=codex');
  }
  pending = pending.replace(/\x1b\[\?[0-9;]*c/g, '');
  if (pending.includes('\x03')) { report('state=idle:app=codex'); process.stdout.write('INTERRUPTED\n'); process.exit(130); }
  let end;
  while ((end = pending.indexOf('\r')) >= 0) {
    const line = pending.slice(0, end); pending = pending.slice(end + 1);
    if (line === 'hidden') { setTimeout(query, 100); continue; }
    if (line === 'paste') { process.stdout.write('INPUT_HEX_' + Buffer.from(input).toString('hex') + '\n'); continue; }
    if (line === 'exit') { report('state=working:app=codex'); process.exit(0); }
    if (line === 'clear') { report('state=clear'); continue; }
    report('state=' + line + ':app=codex');
  }
});
query();
`)
    try {
      const node = path.join(process.env.ProgramFiles!, 'nodejs/node.exe')
      const id = await run.execute(`& ${quote(node)} ${quote(child)}`)
      await expect.poll(run.read, { timeout: 15000 }).toContain('PROBE_OK_1')
      expect(await run.read()).not.toContain('BAD_PROBE_ORDER')
      expect(run.state()).toMatchObject({ inputState: 'busy', execution: { status: 'running', exitCode: null }, programStatuses: [{ id: '', state: 'idle', app: 'codex' }] })
      for (const state of ['working', 'blocked:kind=permission', 'working', 'done', 'idle', 'error', 'blocked:kind=auth']) {
        await run.input(`${state}\r`)
        await expect.poll(() => run.state().programStatuses?.[0]?.state).toBe(state.split(':')[0])
        expect(run.state().execution).toMatchObject({ status: 'running', exitCode: null })
        expect(run.state().execution?.outputEnd).toBeUndefined()
      }
      await run.input('hidden\r')
      run.setEnabled(false)
      await expect.poll(run.read, { timeout: 10000 }).toContain('PROBE_OK_2')
      expect(run.state().programStatuses?.[0]).toMatchObject({ state: 'blocked', kind: 'question' })
      const before = run.state().programStatuses
      await run.service.readOutput(id, 0); await run.service.readOutput(id, 0)
      run.setEnabled(true)
      expect(run.state().programStatuses).toEqual(before)
      await run.input('clear\r')
      await expect.poll(() => run.state().programStatuses).toEqual([])
      const paste = '\x1b[200~中文粘贴\r\nsecond line\x1b[201~'
      await run.input(paste + '\r')
      await run.input('paste\r')
      await expect.poll(run.read).toContain(Buffer.from(paste.replace('\r\n', '\r')).toString('hex'))
      await run.service.resize(id, 132, 45)
      await expect.poll(run.read).toContain('RESIZED_132_45')
      await run.input('\x03')
      await expect.poll(run.read).toContain('INTERRUPTED')
      await expect.poll(() => run.state().inputState).toBe('idle')
      expect(run.state().execution?.status).toBe('interrupted')
      const priorExecution = { ...run.state().execution }
      const reused = await run.execute("[Console]::WriteLine(('REUSED_'+'SHELL'))")
      expect(reused).toBe(id)
      await expect.poll(run.read).toContain('REUSED_SHELL')
      await expect.poll(() => run.state().execution?.status).toBe('completed')
      expect(run.state().executions?.[0]).toEqual(priorExecution)
      expect(run.state().execution?.outputStart).toBeGreaterThanOrEqual(priorExecution.outputEnd!)
      expect(run.state().programStatuses).toEqual([])
      await run.input("Write-Output 'KEYBOARX'\x1b[D\x7fD\x1b[F\r")
      // Command text, prompt readiness and authenticated exit arrive independently.
      await expect.poll(async () => { await run.read(); return run.state().lastCommand?.command }, { timeout: 10000 }).toBe("Write-Output 'KEYBOARD'")
      await expect.poll(() => run.state().inputState, { timeout: 10000 }).toBe('idle')
      await run.service.close(id)
      await expect.poll(() => run.state().status, { timeout: 10000 }).toBe('exited')
    } finally { await run.cleanup() }
  }, 45000)

  it.runIf(process.platform === 'win32' && Boolean(process.env.HBS_CLAUDE_CODE_TEST_EXE))('detects program status using the installed Claude CLI without login or a model request', async () => {
    const run = await fixture()
    const debug = path.join(run.root, 'claude-debug.log')
    try {
      await run.execute(`& ${quote(process.env.HBS_CLAUDE_CODE_TEST_EXE!)} --debug-file ${quote(debug)}`)
      await expect.poll(async () => {
        await run.read()
        return readFile(debug, 'utf8').catch(() => '')
      }, { timeout: 20000 }).toContain('programStatus=yes')
      expect(await run.read()).toMatch(/\x1b\]7501;\?/u)
    } finally { await run.cleanup() }
  }, 30000)
})
