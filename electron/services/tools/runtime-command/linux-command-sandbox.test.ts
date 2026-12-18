// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { compileCommandSandboxPolicy, resolveCommandSandboxPolicy } from '../../sandbox/command-sandbox-policy'
import { linuxCommandSandboxBackend, prepareLinuxSandboxCommand } from './linux-command-sandbox'
import {
  captureRuntimeCommandFilesystemIdentity,
  revalidateRuntimeCommandFilesystemIdentity,
  revalidateRuntimeCommandFilesystemIdentityMetadata,
} from './runtime-command-filesystem-identity'

describe.runIf(process.platform === 'linux')('Linux command isolation', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let root: string
  let workspace: string
  beforeAll(() => {
    fs.mkdirSync(parent, { recursive: true })
    execFileSync(process.execPath, ['scripts/build/ensure-native-runtime.cjs'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
  })
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(parent, 'command-isolation-'))
    workspace = path.join(root, 'workspace 中文')
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true })
    fs.writeFileSync(path.join(workspace, '.git', 'config'), 'original')
    fs.writeFileSync(path.join(root, 'sibling'), 'original')
  })
  afterEach(() => {
    if (path.dirname(root) === parent) fs.rmSync(root, { recursive: true, force: true })
  })

  function prepare(mode: 'workspace-write' | 'read-only', script: string, expires = false) {
    const compiled = compileCommandSandboxPolicy({ mode, workspaceRoots: [workspace] })
    if (compiled.status !== 'compiled') throw new Error(compiled.reasonCode)
    const sandbox = resolveCommandSandboxPolicy({ policy: compiled.policy, backend: linuxCommandSandboxBackend() })
    if (sandbox.status !== 'ready') throw new Error(sandbox.reasonCode)
    expect(sandbox.canFallbackToUnsandboxed).toBe(false)
    return prepareLinuxSandboxCommand({
      policy: sandbox.policy, workspaceRoots: [workspace], temporaryWriteRoots: [], authorities: [],
      cwd: workspace, executable: '/bin/sh', argv: ['-c', script],
      environment: { PATH: '/usr/bin:/bin', HOME: root, TEST_VALUE: 'isolated-value' },
      ...(expires ? { expiresAtMs: 1, expiresAtUptimeMs: 1 } : {}),
    })
  }

  function execute(plan: ReturnType<typeof prepare>) {
    const result = spawnSync(plan.executable, plan.argv, { cwd: workspace, env: plan.environment, encoding: 'utf8' })
    if (result.error) throw result.error
    return result
  }

  it('preserves cwd, scopes writes, protects metadata, and isolates the process and network namespaces', () => {
    const plan = prepare('workspace-write', [
      'set -e',
      'echo "$TEST_VALUE"',
      'echo workspace > allowed',
      'test ! -w .git/config && test ! -w ../sibling',
      'test ! -w /',
      'readlink /proc/self/ns/net',
      'readlink /proc/self/ns/pid',
      'pwd',
    ].join('\n'))
    expect(plan.argv.join(' ')).not.toContain('isolated-value')
    expect(plan.environment.TEST_VALUE).toBeUndefined()
    const result = execute(plan)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout[0]).toBe('\x1e')
    expect(result.stdout).toContain('isolated-value')
    expect(result.stdout).toContain(workspace)
    expect(result.stdout).not.toContain(fs.readlinkSync('/proc/self/ns/net'))
    expect(result.stdout).not.toContain(fs.readlinkSync('/proc/self/ns/pid'))
    expect(fs.readFileSync(path.join(workspace, 'allowed'), 'utf8')).toBe('workspace\n')
    for (const target of ['.git/config', '../sibling']) {
      const denied = execute(prepare('workspace-write', 'echo forbidden > ' + target))
      expect(denied.status).not.toBe(0)
      expect(fs.readFileSync(path.join(workspace, target), 'utf8')).toBe('original')
    }
  })

  it('mounts the workspace read-only and does not reserve absent metadata directories', () => {
    const result = execute(prepare('read-only', 'cat .git/config; echo bad > not-allowed'))
    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe('\x1eoriginal')
    expect(fs.existsSync(path.join(workspace, 'not-allowed'))).toBe(false)
    expect(fs.existsSync(path.join(workspace, '.agents'))).toBe(false)
  })

  it('allows a private listener while preventing outbound connections and Unix datagrams', () => {
    const program = [
      'import socket',
      'server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)',
      'server.bind("listener.sock")',
      'server.listen()',
      'for operation in [lambda: socket.socket(socket.AF_UNIX).connect("listener.sock"),',
      '                  lambda: socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM),',
      '                  lambda: socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)]:',
      '    try: operation()',
      '    except PermissionError: continue',
      '    raise RuntimeError("unexpected socket access")',
    ].join('\n')
    const result = execute(prepare('workspace-write', "python3 -I -B -c '" + program + "'"))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe('\x1e')
  })

  it('rejects a symlink substituted for a protected directory before launch', () => {
    const plan = prepare('workspace-write', 'touch should-not-run')
    fs.renameSync(path.join(workspace, '.git'), path.join(root, 'metadata'))
    fs.symlinkSync(path.join(root, 'metadata'), path.join(workspace, '.git'))
    const result = execute(plan)
    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(fs.existsSync(path.join(workspace, 'should-not-run'))).toBe(false)
  })

  it('does not acknowledge a launch after the authorized directory is replaced or the approval expires', () => {
    const plan = prepare('workspace-write', 'touch should-not-run')
    fs.renameSync(workspace, path.join(root, 'old'))
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true })
    for (const denied of [plan, prepare('workspace-write', 'touch should-not-run', true)]) {
      const result = execute(denied)
      expect(result.status, result.stderr).toBe(125)
      expect(result.stdout).toBe('')
    }
    expect(fs.existsSync(path.join(workspace, 'should-not-run'))).toBe(false)
  })
})

describe.runIf(process.platform === 'linux')('native Linux filesystem identities', () => {
  const artifacts = path.resolve('.tmp/test-artifacts')
  let directory: string
  beforeEach(() => { fs.mkdirSync(artifacts, { recursive: true }); directory = fs.mkdtempSync(path.join(artifacts, 'linux-identity-')) })
  afterEach(() => { if (path.dirname(directory) !== artifacts) throw new Error('Invalid identity fixture path'); fs.rmSync(directory, { recursive: true, force: true }) })

  it('allows child directories without accepting a replacement workspace object', () => {
    const workspace = path.join(directory, 'workspace')
    fs.mkdirSync(workspace)
    const expected = captureRuntimeCommandFilesystemIdentity({ absolutePath: workspace, kind: 'directory', platform: 'linux' })
    if (!expected) throw new Error('Missing directory identity')
    fs.mkdirSync(path.join(workspace, 'new-child'))
    const input = { absolutePath: workspace, kind: 'directory' as const, platform: 'linux' as const, expected }
    expect(revalidateRuntimeCommandFilesystemIdentity(input)).toBe(true)
    expect(revalidateRuntimeCommandFilesystemIdentityMetadata(input)).toBe(true)
    fs.renameSync(workspace, path.join(directory, 'retained'))
    fs.mkdirSync(workspace)
    expect(revalidateRuntimeCommandFilesystemIdentity(input)).toBe(false)
    expect(revalidateRuntimeCommandFilesystemIdentityMetadata(input)).toBe(false)
  })

  it('still invalidates a regular file when its hard-link count changes', () => {
    const file = path.join(directory, 'file')
    fs.writeFileSync(file, 'retained content')
    const expected = captureRuntimeCommandFilesystemIdentity({ absolutePath: file, kind: 'file', platform: 'linux' })
    if (!expected) throw new Error('Missing file identity')
    fs.linkSync(file, path.join(directory, 'alias'))
    expect(revalidateRuntimeCommandFilesystemIdentity({ absolutePath: file, kind: 'file', expected, platform: 'linux' })).toBe(false)
  })
})

describe('Linux command worker lifecycle', () => {
  it('publishes the Linux root exit before pipe closure and ignores controls during the final drain', async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 42, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null,
    })
    const owner = Object.assign(new EventEmitter(), {
      connected: true, platform: 'linux', stdout: new PassThrough(), stderr: new PassThrough(),
      send: vi.fn(), kill: vi.fn(), disconnect: vi.fn(), exit: vi.fn(),
    })
    vi.doMock('node:process', () => ({ default: owner }))
    vi.doMock('node:child_process', () => ({ spawn: () => child }))
    try {
      await import('./linux-command-worker')
      const commandId = 'linux-exit'
      owner.emit('message', {
        type: 'start', commandId, executable: '/bin/sh', cwd: '/', argv: [], environment: {},
        terminalSession: { type: 'pipes', stdinOpen: true },
        lifecycle: {
          schemaVersion: 1, description: null, runInBackground: false, backgroundEnabled: true,
          autoBackgroundAfterMs: null, foregroundTimeoutMs: 1000, hardSafetyTimeoutMs: 120000, backgroundLeaseMs: 60000,
        },
      })
      child.emit('spawn')
      child.emit('exit', 7, null)
      expect(owner.send).toHaveBeenLastCalledWith({ type: 'terminal', commandId, exitCode: 7, signal: null })
      owner.emit('message', { type: 'kill', commandId, id: 1, reason: 'cancelled' })
      owner.emit('message', { type: 'handoff', commandId, id: 2 })
      expect(owner.kill).not.toHaveBeenCalled()
      child.stdout.write('last bytes')
      expect(owner.stdout.read().toString()).toBe('last bytes')
      child.emit('close', 7, null)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(owner.disconnect).toHaveBeenCalledOnce()
      expect(owner.send.mock.calls.filter(([event]) => event.type === 'terminal')).toHaveLength(1)
    } finally {
      vi.doUnmock('node:child_process')
      vi.doUnmock('node:process')
    }
  })
})
