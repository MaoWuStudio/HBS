// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { HbsTerminalState } from '@hongbaoshu/frontend-api/plugin'
import type { TerminalWorkbenchExecuteRequest } from '@shared/terminal/terminalWorkbench'
import { TerminalTextDecoder } from '@shared/terminal/terminalText'
import type { ExtensionWorkbenchScope } from '../extensions/extension-workbench-domain'
import { createProductionRuntimeCommandBrokerPathResolver, createRuntimeCommandBrokerClient } from '../tools/runtime-command/runtime-command-broker-client'
import { TerminalWorkbenchService } from './terminal-workbench-service'
import { TerminalShellCatalog } from './terminal-shell-catalog'
import { resolveTerminalCommandShell } from './terminal-command-shell'
import { createTerminalPluginPort } from './terminal-plugin-port'
import { TerminalOutputReferences } from './terminal-output-references'

const historySettings = vi.hoisted(() => ({ file: '' }))
vi.mock('./terminal-shell-history', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./terminal-shell-history')>()
  return {
    ...actual,
    powershellHistoryIntegration: (nonce: string) => (
      // Configure the real line editor before its first input; never touch user history.
      `Set-PSReadLineOption -HistorySaveStyle SaveNothing -HistorySavePath '${historySettings.file.replaceAll("'", "''")}'; ${actual.powershellHistoryIntegration(nonce)}`
    ),
  }
})

type ExecuteInput = TerminalWorkbenchExecuteRequest & { preferredTerminalId?: string }
const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`
const installedWindowsShells: Record<'powershell' | 'pwsh', boolean> = process.platform === 'win32'
  ? {
      powershell: await resolveTerminalCommandShell('powershell').then(() => true, () => false),
      pwsh: await resolveTerminalCommandShell('pwsh').then(() => true, () => false),
    }
  : { powershell: false, pwsh: false }

function createBrokerClientFactory(root: string) {
  const paths = createProductionRuntimeCommandBrokerPathResolver({
    isPackaged: false,
    moduleDir: path.resolve('electron/services'),
    localAppData: root,
  })
  return () => createRuntimeCommandBrokerClient({
    paths: {
      ...paths,
      resolveWorkerPath: () => path.resolve('build/runtime-command-broker', `win32-${process.arch}`, 'hbs-runtime-command-broker.exe'),
    },
  })
}

describe('terminal opening and directory switching', () => {
  it('opens real detected shells once, changes Unicode/metacharacter directories through the prompt, and retains their creation binding', async () => {
    const root = path.resolve('.tmp/test-artifacts', `terminal-opening-${randomUUID()}`)
    if (path.dirname(root) !== path.resolve('.tmp/test-artifacts')) throw new Error('unsafe_test_cleanup')
    historySettings.file = path.join(root, 'shell-history.txt')
    const workspace = path.join(root, 'workspace'), target = path.join(root, "space 中文 & %HBS_TEST_EXPAND% ! ^! ' [x]")
    await mkdir(workspace, { recursive: true }); await mkdir(target)
    const createClient = vi.fn(createBrokerClientFactory(root))
    const catalog = new TerminalShellCatalog()
    const available = await catalog.list()
    const windows = process.platform === 'win32'
    let preferredShell = windows ? 'powershell' : 'sh'
    expect(available.some(shell => shell.id === preferredShell)).toBe(true)
    let selected: string | undefined
    const resolve = async (id = preferredShell) => {
      const shell = await catalog.resolve(id)
      return { ...shell, argv: shell.id === 'pwsh' || shell.id === 'powershell' ? [...shell.argv, '-NoProfile'] : shell.argv }
    }
    const service = new TerminalWorkbenchService({
      storageRoot: path.join(root, 'output'), isEnabled: () => true, publish: () => {},
      createClient: windows ? createClient : undefined, resolveShell: resolve,
      environment: { ...process.env, APPDATA: path.join(root, 'app-data'), LOCALAPPDATA: path.join(root, 'local-app-data'), USERPROFILE: path.join(root, 'profile'), HOME: root, HISTFILE: path.join(root, 'bash-history'), HBS_TEST_EXPAND: 'WRONG_DIRECTORY' },
    })
    const scope: ExtensionWorkbenchScope = { installationId: 'terminal', sessionId: 'conversation', workspaceId: 'workspace', workspacePath: workspace, signal: new AbortController().signal, assertCurrent() {}, access: 'read-write', resourceScope: 'workbench' }
    const port = createTerminalPluginPort(service, {
      selectExportPath: async () => null, openOutputDirectory: async () => {},
      selectedTerminal: () => selected, bindSelection: id => { selected = id }, resolveShell: resolve,
      launchOptions: async () => ({ shells: available, defaultShellId: preferredShell, resolvedDefaultShellId: preferredShell, directories: [{ id: 'original', name: 'workspace', path: workspace }, { id: 'second', name: 'second', path: target }] }),
    })
    const request = (method: string, input: object) => Promise.resolve(port.request(scope, { method, input }))
    const outputs = new Map<string, { offset: number; text: string; answered: number }>()
    const drain = async (id: string) => {
      const output = outputs.get(id) ?? { offset: 0, text: '', answered: 0 }
      const page = await service.readOutput(id, output.offset)
      output.offset = page.nextOffset; output.text += Buffer.from(page.data).toString('utf8')
      let query = output.text.indexOf('\x1b[6n', output.answered)
      while (query >= 0) { output.answered = query + 4; await service.input(id, '\x1b[1;1R'); query = output.text.indexOf('\x1b[6n', output.answered) }
      outputs.set(id, output)
      return output.text
    }
    const current = (id: string) => service.getState().sessions.find(session => session.id === id)!
    const waitIdle = async (id: string) => expect.poll(async () => { await drain(id); return current(id).inputState }, { timeout: 20_000 }).toBe('idle')
    const finishChange = async (id: string, directoryId: string) => {
      let done = false
      const change = request('changeDirectory', { id, directoryId })
      void change.finally(() => { done = true }).catch(() => {})
      await expect.poll(async () => { await drain(id); return done }, { timeout: 20_000 }).toBe(true)
      await change
    }
    try {
      for (const shell of available) {
        preferredShell = shell.id
        const requestId = `open-${shell.id}`
        const count = createClient.mock.calls.length
        const [first, duplicate] = await Promise.all([request('ensureOpened', { requestId, columns: 100, rows: 30 }), request('ensureOpened', { requestId: `${requestId}-repeat`, columns: 100, rows: 30 })]) as HbsTerminalState[]
        const id = first.selectedId!
        expect(duplicate.selectedId).toBe(id)
        expect(service.getState().sessions).toHaveLength(1)
        expect(createClient).toHaveBeenCalledTimes(windows ? count + 1 : 0)
        await waitIdle(id)
        expect(current(id)).toMatchObject({ shellId: shell.id, shellVersion: shell.version, workspacePath: workspace, cwd: workspace, cwdKnown: true, hasRunCommand: false })
        await finishChange(id, 'second')
        expect(current(id)).toMatchObject({ cwd: target, cwdKnown: true, workspacePath: workspace, hasRunCommand: false })
        if (shell.id === 'cmd') {
          await service.input(id, 'setlocal EnableDelayedExpansion\r'); await waitIdle(id)
          await finishChange(id, 'original'); await finishChange(id, 'second')
          expect(current(id).cwd).toBe(target)
          await service.input(id, 'endlocal\r'); await waitIdle(id)
        }
        // A workspace-limited client retains the terminal after its live cwd moves.
        const limited = await port.request({ ...scope, resourceScope: 'workspace' }, { method: 'getState', input: {} }) as HbsTerminalState
        expect(limited.sessions.some(session => session.id === id)).toBe(true)
        await service.input(id, 'echo REAL_COMMAND\r')
        await waitIdle(id)
        expect(current(id).hasRunCommand).toBe(true)
        await expect(request('changeDirectory', { id, directoryId: 'forged' })).rejects.toThrow('terminal_source_directory_unavailable')
        const beforePartial = (await drain(id)).length
        await service.input(id, 'partial')
        await expect.poll(async () => (await drain(id)).slice(beforePartial), { timeout: 15_000 }).toContain('partial')
        await expect(request('changeDirectory', { id, directoryId: 'original' })).rejects.toThrow('terminal_directory_change_requires_prompt')
        await service.input(id, '\x03'); await waitIdle(id)
        await service.close(id)
        await expect.poll(() => current(id).status, { timeout: 15_000 }).toBe('exited')
        await service.remove(id)
        const replay = await request('ensureOpened', { requestId, columns: 100, rows: 30 }) as HbsTerminalState
        expect(replay.sessions).toHaveLength(0)
        expect(createClient).toHaveBeenCalledTimes(windows ? count + 1 : 0)
        expect(await readFile(path.join(root, 'output', `${id}.vt`), 'utf8')).toContain('REAL_COMMAND')
      }
      console.info(JSON.stringify({ verifiedNativeShells: available.map(({ id, version }) => ({ id, version })) }))
    } catch (error) {
      console.error(JSON.stringify({ states: service.getState(), outputs: [...outputs].map(([id, output]) => ({ id, tail: new TerminalTextDecoder().push(Buffer.from(output.text)).replace(/[ \t]{2,}/gu, ' ').slice(-2200) })) }))
      throw error
    } finally { await service.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  }, 180_000)
})

describe('Windows PowerShell command history and line editing', () => {
  async function createHistoryFixture(language: 'powershell' | 'pwsh') {
    const root = path.resolve('.tmp/test-artifacts', `terminal-command-history-${language}-${randomUUID()}`)
    if (path.dirname(root) !== path.resolve('.tmp/test-artifacts')) throw new Error('unsafe_test_cleanup')
    await mkdir(root, { recursive: true })
    historySettings.file = path.join(root, 'shell-history.txt')
    const shell = await resolveTerminalCommandShell(language)
    if (!shell) throw new Error(`Missing test interpreter: ${language}`)
    const service = new TerminalWorkbenchService({
      storageRoot: path.join(root, 'output'), isEnabled: () => true, publish: () => {},
      environment: { ...process.env, APPDATA: path.join(root, 'app-data'), USERPROFILE: path.join(root, 'profile'), HOME: root },
      // Test-only isolation; production shell/profile choices remain unchanged.
      resolveShell: async () => ({ ...shell, argv: ['-NoLogo', '-NoProfile'] }),
      createClient: createBrokerClientFactory(root),
    })
    const references = new TerminalOutputReferences(path.join(root, 'references'), service)
    const outputs = new Map<string, () => string>()
    return {
      references,
      async execute(command: string) {
        const result = await service.execute({ sourceKey: randomUUID(), command, language: 'shell', cwd: root, columns: 320, rows: 30 })
        const id = result.selectedId!
        let offset = 0, raw = '', text = '', answeredThrough = 0
        const decoder = new TerminalTextDecoder()
        outputs.set(id, () => raw)
        const state = () => service.getState().sessions.find(session => session.id === id)!
        const read = async () => {
          const page = await service.readOutput(id, offset)
          offset = page.nextOffset
          raw += Buffer.from(page.data).toString('utf8')
          text += decoder.push(Buffer.from(page.data))
          // Respond to real terminal cursor queries, including queries split across pages.
          let query = raw.indexOf('\x1b[6n', answeredThrough)
          while (query >= 0) {
            answeredThrough = query + 4
            await service.input(id, '\x1b[1;1R')
            query = raw.indexOf('\x1b[6n', answeredThrough)
          }
          return text
        }
        return {
          id, state, read,
          input: (data: string) => service.input(id, data),
          completed: async () => {
            await expect.poll(async () => { await read(); return state().execution?.status }, { timeout: 15_000 }).toBe('completed')
            expect(state().status).toBe('running')
          },
          contains: async (value: string, from = 0) => {
            await expect.poll(async () => (await read()).slice(from), { timeout: 15_000 }).toContain(value)
          },
        }
      },
      output: () => `${JSON.stringify(service.getState())}\n${[...outputs].map(([id, read]) => `${id}: ${read()}`).join('\n')}`,
      async close() {
        await service.dispose()
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      },
    }
  }

  for (const language of ['powershell', 'pwsh'] as const) {
    const installed = installedWindowsShells[language]
    it.skipIf(!installed)(`${language}: shows the original single line and recalls it with ↑, retaining Unicode, quotes and execution output`, async () => {
      const host = await createHistoryFixture(language)
      const command = `$hbsValue = '中文 "双引号" 与 ''单引号'''; [Console]::WriteLine(('RESULT_' + $hbsValue))`
      const value = `中文 "双引号" 与 '单引号'`
      try {
        // A final source-file newline is one submission, not a second empty command.
        const terminal = await host.execute(`${command}\r\n`)
        await terminal.completed()
        await terminal.contains(`RESULT_${value}`)
        const first = await terminal.read()
        expect(first).toContain(command)
        expect(first).not.toContain('ScriptBlock]::Create')
        expect(first).not.toContain('command.ps1')
        expect(terminal.state().execution?.exitCode).toBe(0)

        const firstExecution = terminal.state().execution!
        const from = first.length
        await terminal.input('\x1b[A')
        await terminal.contains(command, from)
        expect((await terminal.read()).slice(from)).not.toContain('command.ps1')
        const recalled = (await terminal.read()).length
        await terminal.input('\r')
        await terminal.contains(`RESULT_${value}`, recalled)
        await terminal.input("[Console]::WriteLine(('VERSION_' + $PSVersionTable.PSVersion.ToString())); [Console]::WriteLine(('PERSISTED_' + $hbsValue))\r")
        await terminal.contains(language === 'powershell' ? 'VERSION_5.1.' : 'VERSION_7.')
        await terminal.contains(`PERSISTED_${value}`)

        const reference = await host.references.capture(terminal.id, undefined, () => {}, false, firstExecution.id)
        expect(reference.command).toBe(`${command}\r\n`)
        expect(reference.text).toContain(command)
        expect(reference.text.match(/RESULT_中文/gu)).toHaveLength(1)
        expect(reference.text).not.toContain('PERSISTED_')
        expect(reference.text).not.toContain('command.ps1')
      } catch (error) {
        throw new Error(`${String(error)}\nShell output: ${host.output()}`)
      } finally { await host.close() }
    }, 70_000)

    it.skipIf(!installed)(`${language}: accepts interactive input, interrupts, preserves shell context and reports native and shell exit codes`, async () => {
      const host = await createHistoryFixture(language)
      try {
        const interactive = await host.execute("[Console]::WriteLine(('READY_' + 'INPUT')); $answer = Read-Host 'Continue'; [Console]::WriteLine(('ANSWER_' + $answer))")
        await interactive.contains('READY_INPUT')
        await interactive.contains('Continue:')
        expect(interactive.state().execution?.status).toBe('running')
        await interactive.input('中文 "yes"\r')
        await interactive.completed()
        await interactive.contains('ANSWER_中文 "yes"')
        expect(interactive.state().execution?.exitCode).toBe(0)

        const interrupt = await host.execute("$hbsAfter = 'kept'; [Console]::WriteLine(('WAIT_' + 'READY')); Start-Sleep -Seconds 60")
        await interrupt.contains('WAIT_READY')
        const beforeInterrupt = (await interrupt.read()).length
        await interrupt.input('\x03')
        await expect.poll(async () => { await interrupt.read(); return interrupt.state().execution?.status }, { timeout: 15_000 }).toBe('interrupted')
        await interrupt.contains('PS ', beforeInterrupt)
        expect(interrupt.state().status).toBe('running')
        await interrupt.input("[Console]::WriteLine(('CONTINUED_' + $hbsAfter))\r")
        await interrupt.contains('CONTINUED_kept')

        const failure = await host.execute('cmd.exe /d /c exit 7')
        await failure.completed()
        expect(failure.state().execution?.exitCode).toBe(7)
        await failure.input("[Console]::WriteLine(('STILL_' + 'RUNNING'))\r")
        await failure.contains('STILL_RUNNING')
        await failure.input('exit 6\r')
        await expect.poll(async () => { await failure.read(); return failure.state().status }, { timeout: 15_000 }).toBe('exited')
        expect(failure.state().exitCode).toBe(6)
        expect(failure.state().execution?.exitCode).toBe(7)
      } catch (error) {
        throw new Error(`${String(error)}\nShell output: ${host.output()}`)
      } finally { await host.close() }
    }, 80_000)

    it.skipIf(!installed)(`${language}: completes Clear-History without waiting for another command`, async () => {
      const host = await createHistoryFixture(language)
      try {
        const terminal = await host.execute('Clear-History')
        await terminal.completed()
        expect(terminal.state().execution?.exitCode).toBe(0)
        const completed = terminal.state().execution!
        await terminal.input("[Console]::WriteLine(('AFTER_CLEAR_' + 'HISTORY'))\r")
        await terminal.contains('AFTER_CLEAR_HISTORY')
        expect(terminal.state().execution).toEqual(completed)
        const reference = await host.references.capture(terminal.id, undefined, () => {}, false, completed.id)
        expect(reference.command).toBe('Clear-History')
        expect(reference.text).not.toContain('AFTER_CLEAR_HISTORY')
      } catch (error) {
        throw new Error(`${String(error)}\nShell output: ${host.output()}`)
      } finally { await host.close() }
    }, 45_000)

    it.skipIf(!installed)(`${language}: cancels incomplete quote continuation before the next command`, async () => {
      const host = await createHistoryFixture(language)
      try {
        const terminal = await host.execute('[Console]::WriteLine("UNFINISHED')
        await terminal.contains('>> ')
        expect(terminal.state().execution?.status).toBe('running')
        const beforeInterrupt = (await terminal.read()).length
        await terminal.input('\x03')
        await terminal.contains('PS ', beforeInterrupt)
        expect(terminal.state().status).toBe('running')
        const canceled = terminal.state().execution!

        // Prove the native shell is usable even if Host completion accounting regresses.
        await terminal.input("[Console]::WriteLine(('AFTER_CANCEL_' + 'CONTINUATION'))\r")
        await terminal.contains('AFTER_CANCEL_CONTINUATION')
        expect(canceled, `Execution at the returned prompt: ${JSON.stringify(canceled)}`).toMatchObject({ status: 'interrupted', exitCode: null })
        expect(terminal.state().execution).toEqual(canceled)
        const reference = await host.references.capture(terminal.id, undefined, () => {}, false, canceled.id)
        expect(reference.text).not.toContain('AFTER_CANCEL_CONTINUATION')
      } catch (error) {
        throw new Error(`${String(error)}\nShell output: ${host.output()}`)
      } finally { await host.close() }
    }, 45_000)

    it.skipIf(!installed)(`${language}: keeps multiline source atomic while incomplete single lines use native continuation`, async () => {
      const host = await createHistoryFixture(language)
      try {
        const multiline = await host.execute("[Console]::WriteLine(('MULTI_' + 'READY'))\n$answer = Read-Host '继续'\n[Console]::WriteLine(('MULTI_' + $answer))")
        await multiline.contains('MULTI_READY')
        expect(await multiline.read()).toContain('ScriptBlock]::Create')
        expect(multiline.state().execution?.status).toBe('running')
        await multiline.input('中文\r')
        await multiline.completed()
        await multiline.contains('MULTI_中文')

        const quote = await host.execute('[Console]::WriteLine("QUOTE_FIRST')
        await quote.contains('>> ')
        expect(quote.state().execution?.status).toBe('running')
        expect(await quote.read()).not.toContain('ScriptBlock]::Create')
        await quote.input('QUOTE_SECOND")\r')
        await quote.completed()
        await quote.contains('QUOTE_FIRST\nQUOTE_SECOND')

        const continuation = await host.execute("[Console]::WriteLine(('BACKTICK_' + `")
        await continuation.contains('>> ')
        expect(continuation.state().execution?.status).toBe('running')
        await continuation.input("'CONTINUED'))\r")
        await continuation.completed()
        await continuation.contains('BACKTICK_CONTINUED')
      } catch (error) {
        throw new Error(`${String(error)}\nShell output: ${host.output()}`)
      } finally { await host.close() }
    }, 80_000)
  }
})

describe('terminal command reuse and session boundaries', () => {
  async function createReuseFixture() {
    const artifactRoot = path.resolve('.tmp/test-artifacts')
    await mkdir(artifactRoot, { recursive: true })
    const root = await mkdtemp(path.join(artifactRoot, 'terminal-command-reuse-'))
    const workspace = path.join(root, 'workspace')
    const otherWorkspace = path.join(root, 'other-workspace')
    const nested = path.join(workspace, 'nested')
    const virtualEnv = path.join(root, 'venv')
    await Promise.all([workspace, otherWorkspace, nested, virtualEnv].map(directory => mkdir(directory, { recursive: true })))
    historySettings.file = path.join(root, 'shell-history.txt')
    const service = new TerminalWorkbenchService({
      storageRoot: path.join(root, 'output'), isEnabled: () => true, publish: () => {},
      environment: { ...process.env, APPDATA: path.join(root, 'app-data'), LOCALAPPDATA: path.join(root, 'local-app-data'), USERPROFILE: path.join(root, 'profile'), HOME: root },
      resolveShell: async () => ({
        executablePath: path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        argv: ['-NoLogo', '-NoProfile'],
      }),
      createClient: createBrokerClientFactory(root),
    })
    const references = new TerminalOutputReferences(path.join(root, 'references'), service)
    const outputs = new Map<string, { offset: number; raw: string; text: string; answeredThrough: number; decoder: TerminalTextDecoder }>()
    const current = (id: string) => {
      const terminal = service.getState().sessions.find(session => session.id === id)
      if (!terminal) throw new Error(`Missing test terminal: ${id}`)
      return terminal
    }
    const read = async (id: string) => {
      let output = outputs.get(id)
      if (!output) {
        output = { offset: 0, raw: '', text: '', answeredThrough: 0, decoder: new TerminalTextDecoder() }
        outputs.set(id, output)
      }
      const page = await service.readOutput(id, output.offset)
      output.offset = page.nextOffset
      output.raw += Buffer.from(page.data).toString('utf8')
      output.text += output.decoder.push(Buffer.from(page.data))
      let query = output.raw.indexOf('\x1b[6n', output.answeredThrough)
      while (query >= 0) {
        output.answeredThrough = query + 4
        await service.input(id, '\x1b[1;1R')
        query = output.raw.indexOf('\x1b[6n', output.answeredThrough)
      }
      return output.text
    }
    const request = (command: string, overrides: Partial<ExecuteInput> = {}): ExecuteInput => ({
      command, sourceKey: randomUUID(), sessionId: 'reuse-chat', language: 'shell', cwd: workspace, columns: 320, rows: 30, ...overrides,
    })
    const execute = async (command: string, overrides: Partial<ExecuteInput> = {}) => {
      const result = await service.execute(request(command, overrides))
      const id = result.selectedId!
      const execution = current(id).execution
      expect(execution).toBeDefined()
      return { id, executionId: execution!.id }
    }
    const completed = async ({ id, executionId }: { id: string; executionId: string }) => {
      await expect.poll(async () => {
        await read(id)
        const terminal = current(id)
        return { status: terminal.status, inputState: terminal.inputState, execution: terminal.executions?.find(item => item.id === executionId)?.status }
      }, { timeout: 15_000 }).toEqual({ status: 'running', inputState: 'idle', execution: 'completed' })
    }
    const contains = async (id: string, text: string) => {
      await expect.poll(() => read(id), { timeout: 15_000 }).toContain(text)
    }
    return {
      root, workspace, otherWorkspace, nested, virtualEnv, service, references, current, read, request, execute, completed, contains,
      diagnostics: () => `${JSON.stringify(service.getState())}\n${[...outputs].map(([id, output]) => `${id}: ${output.raw}`).join('\n')}`,
      async dispose() {
        await service.dispose()
        const canonicalRoot = await realpath(root)
        expect(path.dirname(canonicalRoot)).toBe(await realpath(artifactRoot))
        await rm(canonicalRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
      },
    }
  }

  async function withReuseFixture(run: (fixture: Awaited<ReturnType<typeof createReuseFixture>>) => Promise<void>) {
    const fixture = await createReuseFixture()
    try { await run(fixture) } catch (error) {
      throw new Error(`${String(error)}\n${fixture.diagnostics()}`, { cause: error })
    } finally { await fixture.dispose() }
  }

  it.skipIf(process.platform !== 'win32')('reuses an idle PowerShell with its PID, variables, location and virtual environment while preserving each command output range', async () => {
    await withReuseFixture(async f => {
      const firstCommand = [
        "$hbsReuseValue='kept'",
        `Set-Location -LiteralPath ${psQuote(f.nested)}`,
        `$env:VIRTUAL_ENV=${psQuote(f.virtualEnv)}`,
        `$env:PATH=${psQuote(f.virtualEnv)}+';'+$env:PATH`,
        "[Console]::WriteLine(('FIRST_'+'ONLY:'+$PID))",
      ].join('; ')
      const first = await f.execute(firstCommand)
      await f.completed(first)
      const firstExecution = { ...f.current(first.id).execution! }
      expect(firstExecution.sessionId).toBe('reuse-chat')
      const originalQuote = await f.references.capture(first.id, undefined, () => {}, false, first.executionId)
      const firstPid = /FIRST_ONLY:(\d+)/.exec(originalQuote.text)?.[1]
      expect(firstPid).toMatch(/^\d+$/)

      const factsFile = path.join(f.root, 'second-command-facts.json')
      const secondCommand = `@{pid=$PID; variable=$hbsReuseValue; cwd=(Get-Location).Path; virtualEnv=$env:VIRTUAL_ENV; pathHead=$env:PATH.Split(';')[0]} | ConvertTo-Json -Compress | Set-Content -LiteralPath ${psQuote(factsFile)} -Encoding UTF8; [Console]::WriteLine(('SECOND_'+'ONLY'))`
      const second = await f.execute(secondCommand)
      await f.completed(second)
      expect(second.id).toBe(first.id)
      expect(second.executionId).not.toBe(first.executionId)
      expect(f.service.getState().sessions).toHaveLength(1)
      const facts: unknown = JSON.parse((await readFile(factsFile, 'utf8')).replace(/^\uFEFF/, ''))
      expect(facts).toEqual({ pid: Number(firstPid), variable: 'kept', cwd: f.nested, virtualEnv: f.virtualEnv, pathHead: f.virtualEnv })

      const terminal = f.current(first.id)
      expect(terminal.execution?.id).toBe(second.executionId)
      expect(terminal.executions?.map(execution => execution.id)).toEqual([first.executionId, second.executionId])
      expect(terminal.executions?.[0]).toEqual(firstExecution)
      expect(terminal.executions?.[1]?.sessionId).toBe('reuse-chat')
      expect(terminal.executions?.[1]?.outputStart).toBeGreaterThanOrEqual(firstExecution.outputEnd!)
      const oldCardQuote = await f.references.capture(first.id, undefined, () => {}, false, first.executionId)
      const newCardQuote = await f.references.capture(second.id, undefined, () => {}, false, second.executionId)
      expect(oldCardQuote.command).toBe(firstCommand)
      expect(oldCardQuote.text).toBe(originalQuote.text)
      expect(oldCardQuote.text).not.toContain('SECOND_ONLY')
      expect(newCardQuote.command).toBe(secondCommand)
      expect(newCardQuote.text).toContain('SECOND_ONLY')
      expect(newCardQuote.text).not.toContain('FIRST_ONLY')
      const historicalRead = await f.references.read({ path: originalQuote.address }, () => {})
      expect(historicalRead.content).toContain(`FIRST_ONLY:${firstPid}`)
      expect(historicalRead.content).not.toContain('SECOND_ONLY')
    })
  }, 45_000)

  it.skipIf(process.platform !== 'win32')('deduplicates repeated clicks and keeps a new command out of a busy Read-Host terminal', async () => {
    await withReuseFixture(async f => {
      const launches = path.join(f.root, 'launches.txt')
      const input = f.request(`[IO.File]::AppendAllText(${psQuote(launches)}, 'launch'); $reply=Read-Host 'INPUT_WAIT'; [Console]::WriteLine(('USER_'+'REPLY:'+$reply))`)
      const [first, duplicate] = await Promise.all([f.service.execute(input), f.service.execute(input)])
      const id = first.selectedId!
      expect(duplicate.selectedId).toBe(id)
      const executionId = f.current(id).execution!.id
      await f.contains(id, 'INPUT_WAIT:')
      expect(f.current(id).inputState).toBe('busy')
      expect((await f.service.execute(input)).selectedId).toBe(id)
      expect(f.service.getState().sessions).toHaveLength(1)
      expect(f.current(id).executions).toHaveLength(1)
      expect(await readFile(launches, 'utf8')).toBe('launch')

      const separate = await f.execute("[Console]::WriteLine(('SEPARATE_'+'COMMAND'))")
      await f.completed(separate)
      expect(separate.id).not.toBe(id)
      expect(f.current(id).execution).toMatchObject({ id: executionId, status: 'running' })
      expect(await f.read(id)).not.toContain('USER_REPLY:')
      expect(await f.read(id)).not.toContain('SEPARATE_COMMAND')
      await f.service.input(id, 'yes\r')
      await f.completed({ id, executionId })
      const quote = await f.references.capture(id, undefined, () => {}, false, executionId)
      expect(quote.text).toContain('USER_REPLY:yes')
      expect(quote.text).not.toContain('SEPARATE_COMMAND')
      expect(await readFile(launches, 'utf8')).toBe('launch')
    })
  }, 45_000)

  it.skipIf(process.platform !== 'win32')('uses the Host-selected ordinary terminal only after its real prompt proves it idle', async () => {
    await withReuseFixture(async f => {
      const created = await f.service.create({ cwd: f.workspace, columns: 320, rows: 30 })
      const id = created.selectedId!
      await expect.poll(async () => { await f.read(id); return f.current(id).inputState }, { timeout: 15_000 }).toBe('idle')
      await f.service.input(id, "$hbsOrdinaryPid=$PID; [Console]::WriteLine(('ORDINARY_'+'READY'))\r")
      await f.contains(id, 'ORDINARY_READY')
      await expect.poll(async () => { await f.read(id); return f.current(id).inputState }, { timeout: 15_000 }).toBe('idle')
      const command = await f.execute("[Console]::WriteLine(('PREFERRED_'+'SAME_'+($PID -eq $hbsOrdinaryPid)))", { preferredTerminalId: id })
      await f.completed(command)
      expect(command.id).toBe(id)
      expect(f.service.getState().sessions).toHaveLength(1)
      const quote = await f.references.capture(id, undefined, () => {}, false, command.executionId)
      expect(quote.text).toContain('PREFERRED_SAME_True')
      expect(f.current(id).execution?.sessionId).toBe('reuse-chat')
    })
  }, 45_000)

  it.skipIf(process.platform !== 'win32')('rejects stale command-card input and interrupt without consuming the next execution Read-Host input', async () => {
    await withReuseFixture(async f => {
      const first = await f.execute("[Console]::WriteLine(('OLD_'+'COMMAND_DONE'))")
      await f.completed(first)
      const replyFile = path.join(f.root, 'current-reply.txt')
      const next = await f.execute(`$reply=Read-Host 'CURRENT_INPUT'; [IO.File]::WriteAllText(${psQuote(replyFile)}, $reply); [Console]::WriteLine(('CURRENT_'+'REPLY:'+$reply))`)
      expect(next.id).toBe(first.id)
      expect(next.executionId).not.toBe(first.executionId)
      await f.contains(next.id, 'CURRENT_INPUT:')

      await expect(f.service.input(next.id, 'stale-card\r', undefined, first.executionId)).rejects.toThrow('terminal_execution_not_running')
      await expect(f.service.input(next.id, '\x03', undefined, first.executionId)).rejects.toThrow('terminal_execution_not_running')
      expect(f.current(next.id).execution).toMatchObject({ id: next.executionId, status: 'running' })
      await expect(stat(replyFile)).rejects.toMatchObject({ code: 'ENOENT' })

      await f.service.input(next.id, 'current-card\r', undefined, next.executionId)
      await f.completed(next)
      expect(await readFile(replyFile, 'utf8')).toBe('current-card')
      const quote = await f.references.capture(next.id, undefined, () => {}, false, next.executionId)
      expect(quote.text).toContain('CURRENT_REPLY:current-card')
      expect(quote.text).not.toContain('stale-card')
      // Direct terminal keyboard input has no execution grant and stays usable.
      await f.service.input(next.id, "[Console]::WriteLine(('DIRECT_'+'KEYBOARD_OK'))\r")
      await f.contains(next.id, 'DIRECT_KEYBOARD_OK')
    })
  }, 45_000)

  const boundaries = ['explicit new', 'different conversation', 'different workspace', 'different shell', 'exited shell', 'unbound calls'] as const
  it.skipIf(process.platform !== 'win32').each(boundaries)('starts a separate terminal for %s', async boundary => {
    await withReuseFixture(async f => {
      const first = await f.execute("[Console]::WriteLine(('BOUNDARY_'+'FIRST'))", boundary === 'unbound calls' ? { sessionId: undefined } : {})
      await f.completed(first)
      if (boundary === 'exited shell') {
        await f.service.input(first.id, 'exit 0\r')
        await expect.poll(async () => { await f.read(first.id); return f.current(first.id).status }, { timeout: 15_000 }).toBe('exited')
      }
      const overrides: Partial<ExecuteInput> = boundary === 'explicit new' ? { mode: 'new' }
        : boundary === 'different conversation' ? { sessionId: 'another-chat' }
        : boundary === 'different workspace' ? { cwd: f.otherWorkspace }
        : boundary === 'different shell' ? { language: 'cmd' }
        : boundary === 'unbound calls' ? { sessionId: undefined } : {}
      const second = await f.execute(boundary === 'different shell' ? 'echo BOUNDARY_SECOND' : "[Console]::WriteLine(('BOUNDARY_'+'SECOND'))", overrides)
      await f.completed(second)
      expect(second.id, boundary).not.toBe(first.id)
      expect(f.service.getState().sessions).toHaveLength(2)
      expect(f.current(first.id).executions?.map(execution => execution.id)).toEqual([first.executionId])
      const firstQuote = await f.references.capture(first.id, undefined, () => {}, false, first.executionId)
      expect(firstQuote.text).toContain('BOUNDARY_FIRST')
      expect(firstQuote.text).not.toContain('BOUNDARY_SECOND')
    })
  }, 45_000)
})
