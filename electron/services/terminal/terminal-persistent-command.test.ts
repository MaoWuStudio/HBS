// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { TerminalWorkbenchService } from './terminal-workbench-service'
import { resolveTerminalCommandShell } from './terminal-command-shell'
import { TerminalOutputReferences } from './terminal-output-references'
import { createProductionRuntimeCommandBrokerPathResolver, createRuntimeCommandBrokerClient } from '../tools/runtime-command/runtime-command-broker-client'
import { RuntimeCommandBrokerClientError } from '../tools/runtime-command/runtime-command-broker-client-contract'

// Exercise installed interpreters without loading the developer's PowerShell
// profile (for example Conda startup and personalized line-editor bindings).
vi.mock('./terminal-command-shell', async original => {
  const actual = await original<typeof import('./terminal-command-shell')>()
  return { ...actual, resolveTerminalCommandShell: async (language: string) => {
    const shell = await actual.resolveTerminalCommandShell(language)
    return shell && /^(powershell|pwsh)$/u.test(language)
      ? { ...shell, argv: [...shell.argv, '-NoProfile'] } : shell
  } }
})

const cases = [
  { language: 'powershell', finish: "$hbsPersistent='retained'; [Console]::WriteLine('FINISHED_FIRST')", next: "[Console]::WriteLine(('NEXT_'+$hbsPersistent))", interrupt: "$hbsPersistent='afterInterrupt'; [Console]::WriteLine(('SLEEP_'+'READY')); Start-Sleep -Seconds 60", after: "[Console]::WriteLine(('AFTER_'+$hbsPersistent))" },
  { language: 'pwsh', finish: "$hbsPersistent='retained'; [Console]::WriteLine('FINISHED_FIRST')", next: "[Console]::WriteLine(('NEXT_'+$hbsPersistent))", interrupt: "$hbsPersistent='afterInterrupt'; [Console]::WriteLine(('SLEEP_'+'READY')); Start-Sleep -Seconds 60", after: "[Console]::WriteLine(('AFTER_'+$hbsPersistent))" },
  { language: 'cmd', finish: 'set "HBS_PERSISTENT=retained"&echo FINISHED_FIRST', next: 'echo NEXT_%HBS_PERSISTENT%', interrupt: 'set "HBS_PERSISTENT=afterInterrupt"&echo SLEEP_REA^DY&ping -n 60 127.0.0.1', after: 'echo AFTER_%HBS_PERSISTENT%' },
  // This foreground child installs its interrupt handler before announcing
  // readiness, then blocks in a builtin without spawning another process.
  ...['bash', 'sh', 'zsh'].map(language => ({ language, finish: "hbs_persistent=retained; printf '%s\\n' FINISHED_FIRST", next: 'printf "NEXT_%s\\n" "$hbs_persistent"', interrupt: "hbs_persistent=afterInterrupt; sh -c 'trap \"exit 130\" INT; printf \"%s\\n\" SLEEP_READY; read unused'", after: 'printf "AFTER_%s\\n" "$hbs_persistent"' })),
  { language: 'fish', finish: 'set hbs_persistent retained; echo FINISHED_FIRST', next: 'echo NEXT_$hbs_persistent', interrupt: 'set hbs_persistent afterInterrupt; echo SLEEP_READY; sleep 60', after: 'echo AFTER_$hbs_persistent' },
]

for (const scenario of cases) {
  const installed = await resolveTerminalCommandShell(scenario.language).then(() => true, () => false)
  it.skipIf(!installed)(`${scenario.language}: completion and Ctrl+C keep the same shell/context; explicit exit closes it`, async () => {
    const root = path.resolve('.tmp/test-artifacts', `persistent-terminal-${scenario.language}-${randomUUID()}`)
    if (path.dirname(root) !== path.resolve('.tmp/test-artifacts')) throw new Error('unsafe_test_cleanup')
    await mkdir(root, { recursive: true })
    const paths = createProductionRuntimeCommandBrokerPathResolver({ isPackaged: false, moduleDir: path.resolve('electron/services'), localAppData: root })
    const service = new TerminalWorkbenchService({ storageRoot: path.join(root, 'output'), isEnabled: () => true, publish: () => {},
      environment: { ...process.env, APPDATA: path.join(root, 'app-data'), USERPROFILE: path.join(root, 'profile'), HOME: root },
      createClient: process.platform === 'win32' ? () => createRuntimeCommandBrokerClient({ paths: { ...paths, resolveWorkerPath: () => path.resolve('build/runtime-command-broker', `win32-${process.arch}`, 'hbs-runtime-command-broker.exe') } }) : undefined,
    })
    const references = new TerminalOutputReferences(path.join(root, 'references'), service)
    let id = '', offset = 0, text = ''
    let stage = 'create'
    const inputs: Array<{ data: string; accepted: boolean; at: number }> = []
    const input = async (data: string) => {
      const entry = { data, accepted: false, at: Date.now() }; inputs.push(entry)
      await service.input(id, data); entry.accepted = true
    }
    const current = () => service.getState().sessions.find(session => session.id === id)!
    const read = async () => {
      const page = await service.readOutput(id, offset)
      offset = page.nextOffset
      const value = Buffer.from(page.data).toString('utf8'); text += value
      if (value.includes('\x1b[6n')) await service.input(id, '\x1b[1;1R')
      return text
    }
    const settle = async () => { await expect.poll(async () => { await read(); return { status: current().execution?.status, output: text } }, { timeout: 20_000 }).toMatchObject({ status: 'completed' }) }
    try {
      // MSYS sh counts OSC bytes as printable prompt text. Keep the working
      // directory and both prompt markers on one line on deeply nested runners.
      const columns = scenario.language === 'sh' ? root.length + 160 : 100
      const result = await service.execute({ sourceKey: 'finish', command: scenario.finish, language: scenario.language, cwd: root, columns, rows: 30 })
      id = result.selectedId!
      await settle()
      await expect.poll(read, { timeout: 15_000 }).toContain('FINISHED_FIRST')
      expect(current()).toMatchObject({ id, status: 'running', exitCode: null })
      const executionId = current().execution!.id
      const end = current().execution!.outputEnd
      await input(`${scenario.next}\r`)
      await expect.poll(read, { timeout: 15_000 }).toContain('NEXT_retained')
      expect(current().execution!.outputEnd).toBe(end)
      const quoted = await references.capture(id, undefined, () => {}, false, executionId)
      expect(quoted.text).toContain('FINISHED_FIRST')
      expect(quoted.text).not.toContain('NEXT_retained')

      const interrupted = await service.execute({ sourceKey: 'interrupt', command: scenario.interrupt, language: scenario.language, cwd: root, columns, rows: 30 })
      id = interrupted.selectedId!; offset = 0; text = ''
      stage = 'interrupt-ready'
      // The marker is absent from echoed PowerShell/cmd source. For cmd, also
      // wait for ping itself to start before testing foreground interruption.
      await expect.poll(read, { timeout: 20_000 }).toContain('SLEEP_READY')
      if (scenario.language === 'cmd') await expect.poll(read, { timeout: 20_000 }).toMatch(/TTL=\d+/iu)
      expect(current().execution?.status).toBe('running')
      stage = 'interrupt'
      await input('\x03')
      await expect.poll(async () => { await read(); return ['completed', 'interrupted'].includes(current().execution?.status ?? '') }, { timeout: 15_000 }).toBe(true)
      expect(current()).toMatchObject({ id, status: 'running', exitCode: null })
      stage = 'continue'
      await input(`${scenario.after}\r`)
      await expect.poll(read, { timeout: 15_000 }).toContain('AFTER_afterInterrupt')
      stage = 'exit'
      // cmd can deliver its authenticated exit before the final stdin ACK.
      // Only that observed exit, with the exact requested code, is conclusive.
      try { await input('exit 6\r') }
      catch (error) {
        if (scenario.language !== 'cmd' || !(error instanceof RuntimeCommandBrokerClientError)
          || error.code !== 'runtime_command_broker_control_unavailable'
          || current().status !== 'exited' || current().exitCode !== 6) throw error
      }
      await expect.poll(async () => { await read(); return current().status }, { timeout: 15_000 }).toBe('exited')
      expect(current().exitCode).toBe(6)
    } catch (error) {
      throw new Error(`${String(error)}\n${JSON.stringify({ stage, inputs, state: current() })}\nShell output: ${text}`)
    } finally {
      await service.dispose()
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 70_000)
}
