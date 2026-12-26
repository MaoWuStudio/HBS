// SPDX-License-Identifier: MPL-2.0
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, realpath, stat, writeFile, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { Writable } from 'node:stream'
import { finished } from 'node:stream/promises'
import type { TerminalCommandMode, TerminalOutputUpdate, TerminalWorkbenchCreateRequest, TerminalWorkbenchExecuteRequest, TerminalWorkbenchExecution, TerminalWorkbenchOutput, TerminalWorkbenchSession, TerminalWorkbenchState } from '@shared/terminal/terminalWorkbench'
import { isPowerShellExecutableName, resolveTerminalCommandShell, terminalCommandArgv, type TerminalShell } from './terminal-command-shell'
import { powershellHistoryIntegration, TerminalShellHistory } from './terminal-shell-history'
import { preparePersistentTerminalCommand } from './terminal-persistent-command'
import { TerminalProgramStatusTracker } from './terminal-program-status'
import { createUserTerminalProcess, type UserTerminalAttachment, type UserTerminalProcess, type UserTerminalDependencies } from './user-terminal-process'
import { resolveDefaultTerminalShell } from './terminal-shell-catalog'
import { terminalPlatform } from '../host/platform-composition'

interface Session {
  state: TerminalWorkbenchSession
  client: UserTerminalProcess
  attachment?: UserTerminalAttachment
  output: FileHandle
  writer: Writable
  writeComplete: Promise<void>
  stdinQueue: Promise<void>
  resizeQueue: Promise<void>
  closeRequested: boolean
  persistedBytes: number
  pendingOutput?: Buffer
  startup: Promise<void>
  removal?: Promise<void>
  cancelExitWait?: () => void
  unsubscribe: Array<() => void>
  initialInput?: string
  interruptRequested?: boolean
  shell: TerminalShell
  historyNonce: string
  conversationId?: string | null
  promptHistoryId?: string
  commandHistoryId?: string
  commandSubmitted: boolean
  inputHistoryId?: string
  inputSubmitted: boolean
  tracksPrompt: boolean
  programStatus: TerminalProgramStatusTracker
  directoryChange?: { target: string; receipt: string; acknowledged: boolean; resolve: () => void; reject: (error: Error) => void }
}
interface Dependencies extends UserTerminalDependencies {
  storageRoot: string
  isEnabled: () => boolean
  publish: (state: TerminalWorkbenchState) => void
  publishOutput?: (update: TerminalOutputUpdate) => void
  resolveShell?: () => Promise<TerminalShell>
  preferredShellId?: () => string
  describeShell?: (shell: TerminalShell) => Promise<TerminalShell>
  environment?: NodeJS.ProcessEnv
  resolveCommandMode?: () => TerminalCommandMode
}

/** Main-only user shells. Models read only explicitly captured output references. */
export class TerminalWorkbenchService {
  private readonly sessions = new Map<string, Session>()
  private readonly listeners = new Set<(state: TerminalWorkbenchState) => void>()
  private readonly outputListeners = new Map<(state: TerminalWorkbenchState) => void, (update: TerminalOutputUpdate) => void>()
  private readonly pendingOffsets = new Map<string, number>()
  private outputTimer?: ReturnType<typeof setTimeout>
  private revision = 0
  private publishedRevision = 0
  private executionSequence = 0
  private disposed = false
  private selectedId?: string
  private readonly launches = new Map<string, Promise<TerminalWorkbenchState>>()
  private readonly opens = new Map<string, { requests: Set<string>; pending: Promise<void> }>()
  constructor(private readonly dependencies: Dependencies) {}

  getState(): TerminalWorkbenchState {
    return { enabled: this.dependencies.isEnabled(), revision: this.revision, selectedId: this.selectedId, sessions: [...this.sessions.values()].map((session) => ({ ...session.state, programStatuses: session.programStatus.snapshot(), ...(session.state.execution ? { execution: { ...session.state.execution } } : {}), ...(session.state.executions ? { executions: session.state.executions.map(execution => ({ ...execution })) } : {}), canClose: !session.closeRequested && session.state.status !== 'exited' && (Boolean(session.attachment) || session.state.status === 'starting') })) }
  }
  subscribe(listener: (state: TerminalWorkbenchState) => void, output?: (update: TerminalOutputUpdate) => void): () => void {
    this.listeners.add(listener)
    if (output) this.outputListeners.set(listener, output)
    return () => { this.listeners.delete(listener); this.outputListeners.delete(listener) }
  }
  private scheduleOutput(session: TerminalWorkbenchSession): void {
    if (this.disposed) return
    this.revision++
    this.pendingOffsets.set(session.id, session.outputBytes)
    this.outputTimer ??= setTimeout(() => {
      this.outputTimer = undefined
      const update = { baseRevision: this.publishedRevision, revision: this.revision, offsets: [...this.pendingOffsets] }
      this.publishedRevision = update.revision
      this.pendingOffsets.clear()
      let snapshot: TerminalWorkbenchState | undefined
      if (this.dependencies.publishOutput) this.dependencies.publishOutput(update)
      else this.dependencies.publish(snapshot = this.getState())
      for (const listener of this.listeners) {
        const publish = this.outputListeners.get(listener)
        if (publish) publish(update)
        else listener(snapshot ??= this.getState())
      }
    }, 16)
  }
  notifyChanged(): void {
    clearTimeout(this.outputTimer); this.outputTimer = undefined; this.pendingOffsets.clear()
    const state = { ...this.getState(), revision: ++this.revision }
    this.publishedRevision = state.revision
    this.dependencies.publish(state)
    for (const listener of this.listeners) listener(state)
  }
  private requireEnabled(): void {
    if (this.disposed) throw new Error('terminal_owner_closed')
    if (!this.dependencies.isEnabled()) throw new Error('terminal_module_disabled')
  }
  private session(id: string): Session {
    const session = this.sessions.get(id)
    if (!session) throw new Error('terminal_session_not_found')
    return session
  }

  getSessionBinding(id: string): { id: string; title: string; workspace: string } {
    const { state } = this.session(id)
    return { id: state.id, title: state.title, workspace: state.workspacePath ?? state.cwd }
  }

  select(id: string): TerminalWorkbenchState {
    this.session(id)
    this.selectedId = id
    this.notifyChanged()
    return this.getState()
  }

  /** Called only for an explicit user open intent. Replaying that intent after a
   * plugin remount must not recreate a terminal the user subsequently removed. */
  async ensureOpened(input: TerminalWorkbenchCreateRequest & { requestId: string; sessionId: string | null; preferredTerminalId?: string }, authority?: { assertCurrent(): void; signal: AbortSignal }): Promise<TerminalWorkbenchState> {
    this.requireEnabled()
    const cwd = await realpath(input.cwd || os.homedir())
    authority?.assertCurrent()
    const key = JSON.stringify([input.sessionId, terminalPlatform.pathKey(cwd)])
    const previous = this.opens.get(key)
    if (previous?.requests.has(input.requestId)) { await previous.pending; return this.getState() }
    const open = async () => {
      if (previous) await previous.pending.catch(() => {})
      this.requireEnabled(); authority?.assertCurrent()
      const matches = (session: Session | undefined): session is Session => Boolean(session && !session.closeRequested
        && ['starting', 'running'].includes(session.state.status) && sameShellPath(session.state.workspacePath ?? session.state.cwd, cwd))
      const preferred = input.preferredTerminalId ? this.sessions.get(input.preferredTerminalId) : undefined
      const selected = matches(preferred) ? preferred : [...this.sessions.values()].reverse().find(session => matches(session) && session.conversationId === input.sessionId)
      if (selected) return this.select(selected.state.id)
      return this.create({ ...input, cwd, conversationId: input.sessionId }, authority)
    }
    const pending = open().then(() => {})
    const requests = previous?.requests ?? new Set<string>()
    requests.add(input.requestId)
    this.opens.set(key, { requests, pending })
    await pending
    return this.getState()
  }

  async changeDirectory(id: string, directory: string, assertCurrent: () => void): Promise<TerminalWorkbenchState> {
    this.requireEnabled(); assertCurrent()
    const target = await realpath(directory)
    if (!(await stat(target)).isDirectory()) throw new Error('terminal_cwd_not_directory')
    const session = this.session(id)
    const shell = path.basename(session.shell.executablePath).toLowerCase().replace(/\.exe$/u, '')
    const receipt = randomUUID()
    let command: string
    if (shell === 'pwsh' || shell === 'powershell') command = `Set-Location -LiteralPath '${target.replaceAll("'", "''")}' -ErrorAction Stop\r`
    else if (shell === 'cmd') {
      const folder = path.join(this.dependencies.storageRoot, 'startup', id)
      await mkdir(folder, { recursive: true })
      const filename = `cd-${receipt}.cmd`
      // Batch percent escaping plus disabled delayed expansion preserves %, !,
      // Unicode and shell metacharacters. The invocation expands its path once.
      await writeFile(path.join(folder, filename), `@echo off\r\nif "!"=="" (setlocal DisableDelayedExpansion & set "__hbs_delayed=1") else (setlocal DisableDelayedExpansion & set "__hbs_delayed=0")\r\nfor /f "tokens=2 delims=:" %%C in ('chcp') do set "__hbs_codepage=%%C"\r\nchcp 65001>nul\r\ncd /d "${target.replaceAll('%', '%%')}"\r\nset "__hbs_target=%CD%"\r\nif "%__hbs_delayed%"=="1" set "__hbs_target=%__hbs_target:^=^^%"\r\nif "%__hbs_delayed%"=="1" set "__hbs_target=%__hbs_target:!=^!%"\r\nchcp %__hbs_codepage%>nul\r\nendlocal & cd /d "%__hbs_target%"\r\necho \x1b]633;HBS;${session.historyNonce};A;${receipt}\x07\r\n`, 'utf8')
      command = `"%HBS_TERMINAL_STARTUP_${session.historyNonce}%\\${filename}"\r`
    } else {
      const posix = terminalPlatform.toPosixShellPath(target)
      command = `cd -- '${posix.replaceAll("'", "'\\''")}'\r`
    }
    const completed = new Promise<void>((resolve, reject) => {
      const write = session.stdinQueue.then(async () => {
        assertCurrent(); this.requireEnabled()
        if (session.state.status !== 'running' || !session.attachment) throw new Error('terminal_not_running')
        if (session.state.inputState !== 'idle' || session.directoryChange) throw new Error('terminal_directory_change_requires_prompt: 请先完成或取消当前终端输入。')
        session.directoryChange = { target, receipt, acknowledged: shell !== 'cmd', resolve, reject }
        session.inputHistoryId = session.promptHistoryId
        session.inputSubmitted = true
        session.state.inputState = 'busy'
        this.notifyChanged()
        await session.attachment.writeStdin(command)
      })
      session.stdinQueue = write.catch(error => {
        if (session.directoryChange?.resolve === resolve) { session.directoryChange = undefined; session.state.inputState = 'unknown'; this.notifyChanged() }
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    })
    await completed
    assertCurrent()
    return this.getState()
  }

  execute(input: TerminalWorkbenchExecuteRequest & { preferredTerminalId?: string }): Promise<TerminalWorkbenchState> {
    this.requireEnabled()
    if (!input.command.trim() || input.command.includes('\0') || !input.sourceKey) throw new Error('terminal_command_invalid')
    const pending = this.launches.get(input.sourceKey)
    if (pending) return pending
    const active = [...this.sessions.values()].find(({ state }) => state.execution?.sourceKey === input.sourceKey && ['starting', 'running'].includes(state.execution.status ?? state.status))
    if (active) return Promise.resolve(this.select(active.state.id))
    const launch = (async () => {
      const cwd = await realpath(input.cwd || os.homedir())
      const shell = await resolveTerminalCommandShell(input.language, {
        preferredShellId: this.dependencies.preferredShellId,
      }) ?? await (this.dependencies.resolveShell ?? resolveDefaultTerminalShell)()
      this.requireEnabled()
      const mode = input.mode ?? this.dependencies.resolveCommandMode?.() ?? 'reuse'
      // An omitted conversation is an unbound internal call. Only a real
      // conversation (or the explicitly bound draft) can own a reusable shell.
      const candidates = input.sessionId === undefined || mode === 'new' ? [] : [
        ...(input.preferredTerminalId ? [this.sessions.get(input.preferredTerminalId)] : []),
        ...[...this.sessions.values()].reverse().filter(session => session.conversationId === input.sessionId),
      ]
      const reusable = candidates.find((session): session is Session => Boolean(session
        && !session.closeRequested && session.state.status === 'running' && session.attachment
        && session.state.inputState === 'idle' && session.tracksPrompt
        && sameShellPath(session.state.workspacePath ?? session.state.cwd, cwd) && sameShellPath(session.shell.executablePath, shell.executablePath)))
      if (reusable) return this.executeInSession(reusable, input)
      return this.create({ ...input, cwd, shell, execution: { sourceKey: input.sourceKey, command: input.command, language: input.language, sessionId: input.sessionId } })
    })()
    this.launches.set(input.sourceKey, launch)
    void launch.finally(() => { this.launches.delete(input.sourceKey) }).catch(() => {})
    return launch
  }

  private async executeInSession(session: Session, input: TerminalWorkbenchExecuteRequest): Promise<TerminalWorkbenchState> {
    // Reserve the shell before preparing a multiline source file. A concurrent
    // command or user input cannot turn this idle decision into a second write.
    session.state.inputState = 'busy'
    session.conversationId = input.sessionId
    session.commandHistoryId = session.promptHistoryId
    session.inputHistoryId = session.promptHistoryId
    session.commandSubmitted = false
    session.inputSubmitted = false
    session.interruptRequested = false
    const execution: TerminalWorkbenchExecution = {
      id: `runtime-execution-${randomUUID()}`, sourceKey: input.sourceKey, command: input.command,
      language: input.language, sessionId: input.sessionId, status: 'starting', exitCode: null,
      sequence: ++this.executionSequence,
      outputStart: session.state.outputBytes,
    }
    session.state.executions ??= session.state.execution ? [session.state.execution] : []
    session.state.executions.push(execution)
    session.state.execution = execution
    this.selectedId = session.state.id
    this.notifyChanged()
    try {
      const prepared = await preparePersistentTerminalCommand({
        shell: session.shell, command: input.command, directory: path.join(this.dependencies.storageRoot, 'startup', session.state.id, execution.id),
        nonce: session.historyNonce, environment: this.dependencies.environment ?? process.env,
      })
      this.requireEnabled()
      if (session.closeRequested || session.state.status !== 'running' || !prepared.initialInput) throw new Error('terminal_not_running')
      const write = session.stdinQueue.then(async () => {
        this.requireEnabled()
        if (session.closeRequested || session.state.status !== 'running') throw new Error('terminal_not_running')
        execution.status = 'running'
        session.commandSubmitted = true
        session.inputSubmitted = true
        await session.attachment!.writeStdin(prepared.initialInput!)
      })
      session.stdinQueue = write.catch(() => {})
      await write
    } catch (error) {
      execution.status = 'unknown'
      session.state.inputState = session.commandSubmitted ? 'unknown' : 'idle'
      session.state.error = errorText(error)
      execution.outputEnd = session.state.outputBytes
      this.notifyChanged()
      throw error
    }
    this.notifyChanged()
    return this.getState()
  }

  async create(input: TerminalWorkbenchCreateRequest & { command?: string; title?: string; shell?: TerminalShell; conversationId?: string | null; execution?: Omit<NonNullable<TerminalWorkbenchSession['execution']>, 'id'> }, authority?: { assertCurrent(): void; signal: AbortSignal }): Promise<TerminalWorkbenchState> {
    this.requireEnabled()
    authority?.assertCurrent()
    const cwd = await realpath(input.cwd || os.homedir())
    if (!(await stat(cwd)).isDirectory()) throw new Error('terminal_cwd_not_directory')
    const resolvedShell = input.shell ?? await (this.dependencies.resolveShell ?? resolveDefaultTerminalShell)()
    const shell = this.dependencies.describeShell ? await this.dependencies.describeShell(resolvedShell) : resolvedShell
    const { executablePath } = shell
    const id = randomUUID()
    const historyNonce = randomBytes(16).toString('hex')
    const isPowerShell = isPowerShellExecutableName(executablePath)
    const integratedHistory = input.command === undefined && isPowerShell && !shell.argv.some(arg => /^-(?:command|encodedcommand|file)$/iu.test(arg))
    const persistent = input.execution || input.command === undefined && shell.id && !isPowerShell
      ? await preparePersistentTerminalCommand({ shell, command: input.execution?.command, directory: path.join(this.dependencies.storageRoot, 'startup', id), nonce: historyNonce, environment: this.dependencies.environment ?? process.env }) : undefined
    const argv = persistent?.argv ?? (input.command !== undefined ? terminalCommandArgv(shell, input.command) : integratedHistory ? [...shell.argv, '-NoExit', '-Command', powershellHistoryIntegration(historyNonce)] : shell.argv)
    await mkdir(this.dependencies.storageRoot, { recursive: true })
    const output = await open(path.join(this.dependencies.storageRoot, `${id}.vt`), 'wx+')
    let client: UserTerminalProcess
    try {
      this.requireEnabled()
      authority?.assertCurrent()
      client = createUserTerminalProcess(this.dependencies)
    } catch (error) { await output.close(); throw error }
    let finishStartup!: () => void
    const session: Session = {
      state: { id, title: input.title ?? `终端 ${this.sessions.size + 1}`, cwd, workspacePath: cwd, cwdKnown: false, hasRunCommand: Boolean(input.execution || input.command), shell: path.basename(executablePath), shellId: shell.id ?? path.basename(executablePath).replace(/\.exe$/iu, ''), shellName: shell.name ?? path.basename(executablePath), shellVersion: shell.version ?? null, status: 'starting', inputState: integratedHistory || persistent ? 'starting' : 'unknown', createdAt: Date.now(), outputBytes: 0, exitCode: null, error: null, canClose: true, ...(input.execution ? { execution: { ...input.execution, id: `runtime-execution-${id}`, sequence: ++this.executionSequence, status: persistent?.initialInput ? 'starting' : 'running', exitCode: null, outputStart: 0 } } : {}) },
      client, output, writer: new Writable(), writeComplete: Promise.resolve(), stdinQueue: Promise.resolve(), resizeQueue: Promise.resolve(), closeRequested: false, persistedBytes: 0,
      startup: new Promise<void>((resolve) => { finishStartup = resolve }), unsubscribe: [],
      initialInput: persistent?.initialInput,
      shell, historyNonce, conversationId: input.execution?.sessionId ?? input.conversationId,
      commandSubmitted: false, inputSubmitted: false, tracksPrompt: Boolean(integratedHistory || persistent),
      programStatus: new TerminalProgramStatusTracker(data => this.replyToTerminal(session, data), historyNonce),
    }
    if (session.state.execution) session.state.executions = [session.state.execution]
    let shellRevision = 0
    const history = integratedHistory || persistent ? new TerminalShellHistory(historyNonce, prompt => {
      shellRevision++
      session.promptHistoryId = prompt.historyId
      const execution = session.state.execution
      // Cancelling a PSReadLine continuation returns a prompt without recording
      // a command. Its exit code still belongs to the previous history entry.
      const interruptedInput = session.interruptRequested === true
        && session.commandHistoryId !== undefined && prompt.historyId === session.commandHistoryId
      if (session.initialInput) {
        const initialInput = session.initialInput
        session.initialInput = undefined
        session.commandHistoryId = prompt.historyId
        session.inputHistoryId = prompt.historyId
        session.state.inputState = 'busy'
        execution!.outputStart = prompt.endOffset
        execution!.status = 'running'
        // The private initial prompt proves this fresh shell is ready. Submit a
        // single source/eval line; interactive programs cannot consume script lines.
        const write = session.stdinQueue.then(async () => {
          if (session.closeRequested || this.disposed) return
          session.commandSubmitted = true
          session.inputSubmitted = true
          await session.attachment!.writeStdin(initialInput)
        })
        session.stdinQueue = write.catch(error => { execution!.status = 'unknown'; session.state.inputState = 'unknown'; session.state.error = errorText(error); this.notifyChanged() })
      } else if (session.commandSubmitted && execution?.status === 'running'
        // A redraw can repeat the initial prompt, even after input was sent.
        // History advances on execution; cancelled line input is the exception.
        && (session.commandHistoryId === undefined || prompt.historyId !== session.commandHistoryId || interruptedInput)) {
        execution.status = interruptedInput || prompt.outcome === 'stopped' || session.interruptRequested && (prompt.exitCode === 130 || prompt.exitCode === -1073741510) ? 'interrupted' : 'completed'
        execution.exitCode = interruptedInput ? null : prompt.exitCode
        execution.outputEnd = prompt.startOffset
        session.state.lastCommand = { command: execution.command, startOffset: execution.outputStart ?? 0, endOffset: prompt.startOffset }
        session.state.inputState = 'idle'
        session.inputSubmitted = false
      } else if (!execution || !['starting', 'running'].includes(execution.status ?? '')) {
        // Input typed directly into the terminal also makes it busy. A repeated
        // prompt from a redraw cannot discard a partially edited command line.
        if (!session.inputSubmitted || session.inputHistoryId === undefined
          || prompt.historyId !== session.inputHistoryId || session.interruptRequested) {
          session.state.inputState = 'idle'
          session.inputSubmitted = false
        }
      }
      const change = session.directoryChange
      if (change && !session.inputSubmitted && (change.acknowledged || session.interruptRequested)) {
        session.directoryChange = undefined
        const actual = session.state.cwdKnown ? realpath(session.state.cwd) : Promise.reject(new Error('terminal_cwd_unknown'))
        void actual.then(cwd => {
          if (!sameShellPath(cwd, change.target)) throw new Error('terminal_directory_change_failed: 目录未切换，请查看终端输出。')
          change.resolve()
        }).catch(error => change.reject(error instanceof Error ? error : new Error(String(error))))
      }
    }, directory => {
      shellRevision++
      const normalized = directory && terminalPlatform.fromShellDirectory(directory)
      const valid = Boolean(normalized && path.isAbsolute(normalized) && !/[\0\r\n]/u.test(normalized))
      session.state.cwdKnown = valid
      if (valid) session.state.cwd = normalized!
    }, receipt => { if (session.directoryChange?.receipt === receipt) session.directoryChange.acknowledged = true }) : undefined
    session.writer = new Writable({ write: (chunk: Buffer, _encoding, callback) => {
      // Only live bytes enter the tracker. readOutput/export/reopening the panel
      // cannot replay status changes or send another probe response.
      const priorProgram = session.programStatus.revision
      session.programStatus.push(chunk)
      if (session.closeRequested || session.state.status === 'exited' || session.state.status === 'error') session.programStatus.endProgram()
      let written = 0
      const write = async () => {
        while (written < chunk.length) {
          const result = await output.write(chunk, written, chunk.length - written, session.state.outputBytes + written)
          if (!result.bytesWritten) throw new Error('terminal_output_write_failed')
          written += result.bytesWritten
        }
        const previousExecutionEnd = session.state.execution?.outputEnd
        const priorShell = shellRevision
        const lastCommand = history?.push(chunk, session.state.outputBytes)
        if (lastCommand && session.state.execution?.outputEnd === previousExecutionEnd) session.state.lastCommand = lastCommand
        session.state.outputBytes += chunk.length
        if (session.state.execution?.status === 'shell_exited') session.state.execution.outputEnd = session.state.outputBytes
        session.persistedBytes += chunk.length
        if (priorShell !== shellRevision || lastCommand || priorProgram !== session.programStatus.revision || session.state.execution?.outputEnd !== previousExecutionEnd) this.notifyChanged()
        else this.scheduleOutput(session.state)
      }
      session.writeComplete = write().then(() => callback(), (error: unknown) => {
        // Stop consuming the native stream on storage failure; its existing
        // backpressure retains subsequent output instead of silently dropping it.
        session.state.error = errorText(error)
        session.directoryChange?.reject(new Error(session.state.error))
        session.directoryChange = undefined
        session.state.status = 'error'
        session.state.inputState = 'unknown'
        session.persistedBytes += written
        session.pendingOutput = Buffer.from(chunk.subarray(written))
        session.state.outputBytes += chunk.length
        this.notifyChanged()
        callback(error instanceof Error ? error : new Error(String(error)))
      })
    } })
    session.writer.on('error', () => { session.attachment?.stdout.pause(); session.attachment?.stderr.pause() })
    this.sessions.set(id, session)
    this.selectedId = id
    // A cancelled creation must also close the eventual PTY if the broker is
    // still starting. Existing terminals survive closing/disabled plugin views.
    const cancelCreation = () => { void this.close(id) }
    authority?.signal.addEventListener('abort', cancelCreation, { once: true })
    this.notifyChanged()
    try {
      const attachment = await client.start({
        id, executablePath, argv, cwd, columns: input.columns, rows: input.rows,
        env: { ...(this.dependencies.environment ?? process.env), ...persistent?.env, [`HBS_TERMINAL_STARTUP_${historyNonce}`]: path.join(this.dependencies.storageRoot, 'startup', id), TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      })
      session.attachment = attachment
      attachment.stdout.pipe(session.writer, { end: false })
      attachment.stderr.pipe(session.writer, { end: false })
      const started = () => { if (!session.closeRequested) { session.state.status = 'running'; this.notifyChanged() } }
      session.unsubscribe.push(attachment.on('spawn_observed', started))
      const terminal = (value: unknown) => {
        session.directoryChange?.reject(new Error('terminal_exited_during_directory_change'))
        session.directoryChange = undefined
        const fact = value && typeof value === 'object' ? value as Record<string, unknown> : {}
        const cleanlyTerminated = fact.finalStateKnown === true && fact.targetProcessSpawnState !== 'not_started'
        session.state.status = cleanlyTerminated ? 'exited' : 'error'
        session.state.inputState = 'unknown'
        session.programStatus.endProgram()
        session.state.exitCode = typeof fact.exitCode === 'number' ? fact.exitCode : null
        const execution = session.state.execution
        if (execution && ['starting', 'running'].includes(execution.status ?? '')) {
          execution.status = cleanlyTerminated ? 'shell_exited' : 'unknown'
          execution.outputEnd = session.state.outputBytes
          // A shell exit is not a per-command completion/exit-code receipt.
          execution.exitCode = null
        }
        if (!cleanlyTerminated) session.state.error = typeof fact.reasonCode === 'string' ? fact.reasonCode : 'terminal_exit_unknown'
        this.notifyChanged()
      }
      session.unsubscribe.push(attachment.on('terminal', terminal))
      const failed = (error: unknown) => { session.directoryChange?.reject(new Error(errorText(error))); session.directoryChange = undefined; session.programStatus.endProgram(); session.state.status = 'error'; session.state.inputState = 'unknown'; session.state.error = errorText(error); if (session.state.execution && ['starting', 'running'].includes(session.state.execution.status ?? '')) session.state.execution.status = 'unknown'; this.notifyChanged() }
      session.unsubscribe.push(attachment.on('error', failed), attachment.on('owner_loss', failed))
      if (attachment.terminalFact) terminal(attachment.terminalFact)
      else if (attachment.targetProcessSpawnState === 'started') started()
      if (session.closeRequested || this.disposed) await attachment.terminate({ reasonCode: 'user_terminal_closed', force: true })
    } catch (error) {
      session.state.status = 'error'
      session.state.inputState = 'unknown'
      session.state.error = errorText(error)
      if (session.state.execution && ['starting', 'running'].includes(session.state.execution.status ?? '')) {
        session.state.execution.status = 'unknown'
        session.state.execution.outputEnd = session.state.outputBytes
        session.state.execution.exitCode = null
      }
      client.shutdownOwner()
      this.notifyChanged()
    } finally { authority?.signal.removeEventListener('abort', cancelCreation); finishStartup() }
    try { authority?.assertCurrent() } catch (error) { await this.close(id); throw error }
    return this.getState()
  }

  async input(id: string, data: string, assertCurrent?: () => void, executionId?: string): Promise<void> {
    this.requireEnabled()
    const session = this.session(id)
    if (session.state.status !== 'running' || !session.attachment) throw new Error('terminal_not_running')
    // The distributed console host also negotiates focus reports. Neither these
    // nor cursor/device replies represent typing into a prompt or acknowledging a result.
    const terminalResponse = /^\x1b\[[0-9;?>]*[cRnIO]$/u.test(data)
    if ((session.initialInput || session.state.execution?.status === 'starting') && !terminalResponse) throw new Error('terminal_execution_starting')
    const write = session.stdinQueue.then(async () => {
      assertCurrent?.()
      this.requireEnabled()
      if (session.closeRequested || session.state.status !== 'running') throw new Error('terminal_not_running')
      if (executionId !== undefined && (session.state.execution?.id !== executionId || session.state.execution.status !== 'running')) {
        throw new Error('terminal_execution_not_running：这条命令已经结束，继续输入未发送。')
      }
      if (!terminalResponse) { session.programStatus.acknowledge(); this.notifyChanged() }
      if (!terminalResponse && session.tracksPrompt) {
        if (/[\r\n]/u.test(data)) session.state.hasRunCommand = true
        if (session.state.inputState === 'idle') {
          session.inputHistoryId = session.promptHistoryId
          session.interruptRequested = false
        }
        session.inputSubmitted = true
        session.state.inputState = 'busy'
        if (data.includes('\x03')) session.interruptRequested = true
        this.notifyChanged()
      }
      await session.attachment!.writeStdin(data)
    })
    session.stdinQueue = write.catch(() => {})
    await write
  }

  private replyToTerminal(session: Session, data: string): void {
    const reply = session.client.encodeReply(data)
    session.stdinQueue = session.stdinQueue.then(async () => {
      if (this.disposed || session.closeRequested || !session.attachment || !['starting', 'running'].includes(session.state.status)) return
      await session.attachment.writeStdin(reply)
    }).catch(error => {
      if (this.disposed || session.closeRequested || session.attachment?.terminalFact) return
      session.state.error = `terminal_protocol_reply_failed: ${errorText(error)}`
      this.notifyChanged()
    })
  }
  async resize(id: string, columns: number, rows: number, assertCurrent?: () => void): Promise<void> {
    this.requireEnabled()
    const session = this.session(id)
    if (session.attachment && session.state.status === 'running') {
      const resize = session.resizeQueue.then(async () => {
        assertCurrent?.()
        this.requireEnabled()
        if (!session.closeRequested && session.state.status === 'running') {
          try { await session.attachment!.resizeTerminal({ columns, rows }) }
          catch (error) {
            // A resize has no remaining effect after an authenticated exit.
            if (session.attachment!.terminalFact?.finalStateKnown !== true) throw error
          }
        }
      })
      session.resizeQueue = resize.catch(() => {})
      await resize
    }
  }
  async close(id: string): Promise<TerminalWorkbenchState> {
    const session = this.session(id)
    if (session.closeRequested || session.state.status === 'exited' || (!session.attachment && session.state.status === 'error')) return this.getState()
    session.closeRequested = true
    session.directoryChange?.reject(new Error('terminal_closed_during_directory_change'))
    session.directoryChange = undefined
    session.programStatus.endProgram()
    session.state.status = 'closing'
    session.state.inputState = 'unknown'
    this.notifyChanged()
    if (session.attachment) {
      try { await session.attachment.terminate({ reasonCode: 'user_terminal_closed', force: true }) }
      catch (error) { session.client.shutdownOwner(); session.state.status = 'error'; session.state.error = errorText(error); this.notifyChanged() }
    }
    return this.getState()
  }
  async remove(id: string): Promise<TerminalWorkbenchState> {
    const session = this.session(id)
    if (!session.removal) {
      session.removal = (async () => {
        await this.close(id)
        // A request to close during startup must also close the eventual PTY.
        await session.startup
        if (session.attachment) {
          await this.waitForExit(session)
          // Do not discard output still held in memory after a disk write failure.
          if (session.writer.errored) throw new Error('terminal_output_not_persisted')
        }
        await Promise.all([session.stdinQueue, session.resizeQueue])
        const drain = new AbortController()
        try {
          const streams = session.attachment ? [session.attachment.stdout, session.attachment.stderr] : []
          await Promise.all([
            finished(session.writer, { cleanup: true }),
            Promise.all(streams.map((stream) => finished(stream, { readable: true, writable: false, cleanup: true, signal: drain.signal })))
              .then(() => { session.writer.end() }),
          ])
        } finally { drain.abort() }
        await session.output.close()
        for (const unsubscribe of session.unsubscribe.splice(0)) unsubscribe()
        session.client.shutdownOwner()
        this.sessions.delete(id)
        if (this.selectedId === id) this.selectedId = this.sessions.keys().next().value
        this.notifyChanged()
      })()
    }
    try { await session.removal }
    catch (error) { session.removal = undefined; throw error }
    return this.getState()
  }
  private waitForExit(session: Session): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('terminal_owner_closed'))
    const attachment = session.attachment!
    if (session.state.status === 'exited' || attachment.terminalFact?.finalStateKnown === true) return Promise.resolve()
    if (session.state.status === 'error' || attachment.terminalFact || attachment.observation === 'unknown') return Promise.reject(new Error('terminal_exit_unknown'))
    return new Promise<void>((resolve, reject) => {
      const listeners: Array<() => void> = []
      const settle = (error?: unknown) => {
        session.cancelExitWait = undefined
        for (const unsubscribe of listeners.splice(0)) unsubscribe()
        if (error) reject(new Error(errorText(error))); else resolve()
      }
      session.cancelExitWait = () => settle('terminal_owner_closed')
      listeners.push(
        attachment.on('terminal', () => settle(session.state.status === 'exited' ? undefined : 'terminal_exit_unknown')),
        attachment.on('error', settle),
        attachment.on('owner_loss', () => settle('terminal_exit_unknown')),
      )
    })
  }
  async readOutput(id: string, offset: number): Promise<TerminalWorkbenchOutput> {
    const session = this.session(id)
    const totalBytes = session.state.outputBytes
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > totalBytes) throw new Error('terminal_output_offset_invalid')
    // Transport pages preserve the complete append-only source on disk.
    const data = Buffer.alloc(Math.min(64 * 1024, totalBytes - offset))
    const fileLength = Math.max(0, Math.min(data.length, session.persistedBytes - offset))
    const { bytesRead } = fileLength ? await session.output.read(data, 0, fileLength, offset) : { bytesRead: 0 }
    let copied = bytesRead
    if (session.pendingOutput && offset + copied >= session.persistedBytes) {
      copied += session.pendingOutput.copy(data, copied, offset + copied - session.persistedBytes, offset + data.length - session.persistedBytes)
    }
    return { id, offset, nextOffset: offset + copied, totalBytes, data: new Uint8Array(data.subarray(0, copied)) }
  }
  async exportOutput(id: string, destination: string, assertCurrent?: () => void): Promise<void> {
    const session = this.session(id)
    await session.writeComplete
    assertCurrent?.()
    const length = session.state.outputBytes
    const [sourceStat, destinationStat] = await Promise.all([session.output.stat(), stat(destination).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null
      throw error
    })])
    if (destinationStat && sourceStat.dev === destinationStat.dev && sourceStat.ino === destinationStat.ino) {
      if (session.pendingOutput?.length) throw new Error('terminal_export_requires_another_file_after_storage_failure')
      return
    }
    assertCurrent?.()
    const target = await open(destination, 'w')
    try {
      let offset = 0
      while (offset < length) {
        assertCurrent?.()
        const page = await this.readOutput(id, offset)
        assertCurrent?.()
        if (!page.data.length) throw new Error('terminal_output_changed_during_export')
        const data = Buffer.from(page.data.subarray(0, length - offset))
        let written = 0
        while (written < data.length) { const result = await target.write(data, written, data.length - written); if (!result.bytesWritten) throw new Error('terminal_export_write_failed'); written += result.bytesWritten }
        offset += data.length
      }
    } finally { await target.close() }
  }
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    clearTimeout(this.outputTimer); this.outputTimer = undefined; this.pendingOffsets.clear(); this.outputListeners.clear()
    this.listeners.clear()
    for (const session of this.sessions.values()) { session.cancelExitWait?.(); session.client.shutdownOwner() }
    await Promise.all([...this.sessions.values()].map(async (session) => {
      await session.startup
      if (session.removal) await session.removal.catch(() => {})
      if (!this.sessions.has(session.state.id)) return
      for (const unsubscribe of session.unsubscribe.splice(0)) unsubscribe()
      await session.writeComplete
      session.writer.destroy()
      await session.output.close()
    }))
  }
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : typeof error === 'object' && error && 'reasonCode' in error ? String(error.reasonCode) : String(error) }
function sameShellPath(left: string, right: string): boolean {
  return terminalPlatform.pathKey(left) === terminalPlatform.pathKey(right)
}
