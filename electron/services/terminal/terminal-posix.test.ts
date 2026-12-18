// SPDX-License-Identifier: MPL-2.0
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveTerminalCommandShell } from './terminal-command-shell'
import { TerminalWorkbenchService } from './terminal-workbench-service'

describe.runIf(process.platform === 'linux' || process.platform === 'darwin')('POSIX user terminal', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let root: string
  let service: TerminalWorkbenchService
  let enabled = true
  beforeEach(async () => {
    await mkdir(parent, { recursive: true })
    root = await mkdtemp(path.join(parent, 'terminal-posix-'))
    enabled = true
    service = new TerminalWorkbenchService({
      storageRoot: path.join(root, "owner's 终端\\history"),
      environment: { HOME: root, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      isEnabled: () => enabled, publish: () => {},
    })
  })
  afterEach(async () => {
    await service.dispose()
    if (path.dirname(root) === parent) await rm(root, { recursive: true, force: true })
  })

  it('respects execute permission and invokes sh by its original symlink name', async () => {
    const first = path.join(root, 'not-executable')
    await mkdir(first)
    await writeFile(path.join(first, 'sh'), 'not a shell', { mode: 0o600 })
    const sh = path.join(root, 'sh')
    await symlink(await realpath('/bin/sh'), sh)
    await expect(resolveTerminalCommandShell('sh', { env: { Path: root } })).rejects.toThrow('terminal_shell_not_found')
    const shell = await resolveTerminalCommandShell('sh', { env: { PATH: [first, root].join(':') } })
    expect(shell?.executablePath).toBe(sh)
  })

  it('opens a live PTY, resizes, follows literal directories, preserves bytes and drains on removal', async () => {
    const directory = path.join(root, "测试 a'b\\c")
    await mkdir(directory)
    const shell = await resolveTerminalCommandShell('bash')
    const launch = await service.create({ shell: { ...shell!, id: 'bash' }, cwd: root, columns: 82, rows: 30 })
    const id = launch.selectedId!
    const current = () => service.getState().sessions.find(session => session.id === id)!
    const output = async () => Buffer.from((await service.readOutput(id, 0)).data).toString()
    expect(current()).toMatchObject({ status: 'running', error: null })
    await expect.poll(() => current().inputState).toBe('idle')
    await service.resize(id, 92, 36)
    await service.input(id, "stty size; printf '中%s\\n' '文'\r")
    await expect.poll(output).toContain('36 92')
    await expect.poll(output).toContain('中文')
    await expect.poll(() => current().inputState).toBe('idle')
    await service.changeDirectory(id, directory, () => {})
    expect(current().cwd).toBe(await realpath(directory))
    enabled = false
    await expect(service.input(id, 'x')).rejects.toThrow('terminal_module_disabled')
    const log = path.join(root, 'export.vt')
    await service.exportOutput(id, log)
    expect(await readFile(log, 'utf8')).toContain('中文')
    await service.remove(id)
    expect(service.getState().sessions).toHaveLength(0)
  })

  it('reuses a persistent shell inside the same session and reports real command exit codes', async () => {
    const options = { language: 'bash', cwd: root, columns: 80, rows: 24, sessionId: 'conversation' }
    const first = await service.execute({ ...options, sourceKey: 'a', command: 'shared=retained\nfalse' })
    const id = first.selectedId!
    const current = () => service.getState().sessions.find(session => session.id === id)!
    await expect.poll(() => current().execution?.exitCode).toBe(1)
    const next = await service.execute({ ...options, sourceKey: 'b', command: 'echo value-$shared' })
    expect(next.selectedId).toBe(id)
    await expect.poll(() => current().execution?.exitCode).toBe(0)
    expect(Buffer.from((await service.readOutput(id, 0)).data).toString()).toContain('value-retained')
    await service.remove(id)
  })
})
