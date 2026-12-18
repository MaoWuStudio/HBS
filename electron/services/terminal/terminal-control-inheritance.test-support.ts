// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { TerminalWorkbenchService } from './terminal-workbench-service'
import { createProductionRuntimeCommandBrokerPathResolver, createRuntimeCommandBrokerClient } from '../tools/runtime-command/runtime-command-broker-client'

/** Runs only in the isolated Electron Node child whose parent ignores Ctrl+C. */
export async function runTerminalControlInheritanceScenario(input: {
  repoRoot: string
  runRoot: string
  powershell: string
}): Promise<{ terminalId: string; shellPid: string; disposed: true }> {
  // ConPTY can encode trailing prompt whitespace as cursor movement VT bytes.
  const prompt = 'HBS_CONTROL_PROMPT>'
  const historyPath = path.join(input.runRoot, 'shell-history.txt').replaceAll("'", "''")
  const paths = createProductionRuntimeCommandBrokerPathResolver({
    isPackaged: false,
    moduleDir: path.join(input.repoRoot, 'electron', 'services'),
    localAppData: path.join(input.runRoot, 'local-app-data'),
  })
  const service = new TerminalWorkbenchService({
    storageRoot: path.join(input.runRoot, 'output'),
    isEnabled: () => true,
    publish: () => {},
    environment: process.env,
    resolveShell: async () => ({
      executablePath: input.powershell,
      argv: ['-NoLogo', '-NoProfile', '-NoExit', '-Command',
        `Set-PSReadLineOption -HistorySaveStyle SaveNothing -HistorySavePath '${historyPath}'; function prompt { '${prompt} ' }`],
    }),
    createClient: () => createRuntimeCommandBrokerClient({ paths: {
      ...paths,
      resolveWorkerPath: () => path.join(input.repoRoot, 'build', 'runtime-command-broker', `win32-${process.arch}`, 'hbs-runtime-command-broker.exe'),
    } }),
  })
  let output = ''
  let offset = 0
  let cursorQueryTail = ''
  let stage = 'create'
  let terminalId = ''
  let shellPid = ''
  const read = async () => {
    const page = await service.readOutput(terminalId, offset)
    offset = page.nextOffset
    const text = Buffer.from(page.data).toString('utf8')
    output += text
    // Answer the real console's cursor query, including a query split across reads.
    const cursorQueries = cursorQueryTail + text
    for (const _query of cursorQueries.matchAll(/\x1b\[6n/g)) {
      await service.input(terminalId, '\x1b[1;1R')
    }
    cursorQueryTail = cursorQueries.slice(-3)
  }
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      await read()
      if (check()) return
      const current = service.getState().sessions[0]
      assert.notEqual(current?.status, 'error', current?.error ?? 'terminal failed')
      assert.notEqual(current?.status, 'exited', 'shell exited before the expected output')
      await delay(25)
    }
    throw new Error(`Timed out during ${stage}`)
  }
  try {
    const state = await service.create({ cwd: input.runRoot, columns: 100, rows: 30 })
    assert.equal(state.sessions.length, 1)
    terminalId = state.sessions[0]!.id
    stage = 'initial prompt'
    await until(() => output.includes(prompt))
    stage = 'foreground command'
    // Split markers so echoed input cannot satisfy the output assertions.
    await service.input(terminalId, "$global:hbsControlValue='retained'; [Console]::WriteLine(('BEFORE_'+'INTERRUPT:'+$PID+':'+$global:hbsControlValue)); Start-Sleep -Seconds 60\r")
    await until(() => /BEFORE_INTERRUPT:(\d+):retained/.test(output))
    shellPid = /BEFORE_INTERRUPT:(\d+):retained/.exec(output)![1]!
    const interruptOffset = output.length
    stage = 'Ctrl+C returns to the prompt'
    await service.input(terminalId, '\x03')
    await until(() => output.slice(interruptOffset).includes(prompt))
    stage = 'continued input in the same shell'
    await service.input(terminalId, "[Console]::WriteLine(('AFTER_'+'INTERRUPT:'+$PID+':'+$global:hbsControlValue))\r")
    await until(() => output.includes(`AFTER_INTERRUPT:${shellPid}:retained`))
    const continued = service.getState()
    assert.equal(continued.sessions.length, 1)
    assert.equal(continued.sessions[0]!.id, terminalId)
    assert.equal(continued.sessions[0]!.status, 'running')
    stage = 'explicit shell exit'
    await service.input(terminalId, 'exit 7\r')
    await until(() => service.getState().sessions[0]?.status === 'exited')
    assert.equal(service.getState().sessions[0]!.exitCode, 7)
  } catch (error) {
    throw new Error(`${String(error)}\nStage: ${stage}\nShell output: ${output}`, { cause: error })
  } finally {
    // Closing the Host lifeline also disposes a foreground command after a failed assertion.
    await service.dispose()
  }
  return { terminalId, shellPid, disposed: true }
}
