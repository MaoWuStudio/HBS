// SPDX-License-Identifier: MPL-2.0
import { app, session, BrowserWindow } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { execFileSync } from 'node:child_process'
import {
  resolveHeadlessRuntimePaths,
  runHeadlessLifecycle,
} from './lifecycle'
import { createNativeUsageSummary, openNativeEventLog, writeNativeRunResult, type HeadlessNativeResult } from './native-output'
import { parseHeadlessRunConfig, parseHeadlessThinkingLevel } from './run-config'

const fatal = (error: unknown) => { console.error(error instanceof Error ? error.stack : String(error)); app.exit(1) }
process.on('uncaughtException', fatal)
process.on('unhandledRejection', fatal)
const entryIndex = process.argv.findIndex((value, index) => index > 0 && (value === app.getAppPath() || value === __filename))
const defaultStateDir = process.env.HBS_STATE_DIR?.trim() || path.join(os.homedir(), '.local', 'state', 'hbs-headless')
const args = parseArgs({ args: process.argv.slice(entryIndex >= 0 ? entryIndex + 1 : 2).filter(value => value !== '--no-sandbox' && value !== '--ozone-platform=headless' && value !== '--headless'), options: {
  workdir: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' },
  'thinking-level': { type: 'string' }, 'run-config': { type: 'string' }, 'output-dir': { type: 'string' }, prompt: { type: 'string' },
  'prompt-file': { type: 'string' }, 'trajectory-path': { type: 'string' }, 'output-trajectory': { type: 'string' },
  'state-dir': { type: 'string', default: defaultStateDir }, 'credential-id': { type: 'string' },
  'vertex-project': { type: 'string' }, 'vertex-location': { type: 'string' },
  'inspect-only': { type: 'boolean', default: false },
  'retain-host-until-shutdown': { type: 'boolean', default: false },
  'completion-receipt': { type: 'string' },
  'shutdown-control-file': { type: 'string' },
  'run-id': { type: 'string' },
} }).values
if (process.platform !== 'linux') throw new Error('hbs-headless requires Linux')
const configSource = args['run-config']
const runConfig = configSource ? parseHeadlessRunConfig(JSON.parse(configSource.trimStart().startsWith('{')
  ? configSource : fs.readFileSync(configSource, 'utf8'))) : {}
const provider = args.provider ?? runConfig.provider
const model = args.model ?? runConfig.model
const thinkingLevel = parseHeadlessThinkingLevel(args['thinking-level'] ?? runConfig.thinkingLevel ?? 'high')
if (!args.workdir || !provider || !model) throw new Error('Required: --workdir and a provider/model via CLI or --run-config')
const selection = { provider, model, thinkingLevel }

const requestedTrajectoryPath = args['trajectory-path'] ?? args['output-trajectory']
const runtimePaths = resolveHeadlessRuntimePaths({
  workdir: args.workdir,
  stateDir: args['state-dir'],
  outputTrajectoryPath: requestedTrajectoryPath ?? path.join(args['output-dir'] ?? path.join(args['state-dir'], 'logs', ['run', process.pid, Date.now()].join('-')), 'run-result.json'),
  retainHostUntilShutdown: args['retain-host-until-shutdown'],
  completionReceiptPath: args['completion-receipt'],
  shutdownControlFilePath: args['shutdown-control-file'],
})
const { workdir, stateDir: state, outputTrajectoryPath: output } = runtimePaths
app.setPath('userData', fs.realpathSync(state))
app.setPath('sessionData', path.join(state, 'chromium'))
app.commandLine.appendSwitch('disable-gpu')
app.commandLine.appendSwitch('ozone-platform', 'headless')
app.on('window-all-closed', () => { /* This host never owns a desktop window. */ })
let desktopWindowAttempts = 0
app.on('browser-window-created', (_event, window) => { desktopWindowAttempts++; window.destroy(); throw new Error('headless_desktop_window_created') })

function workspaceEvidence() {
  const git: Array<{ directory: string; status: string | null; error?: string }> = []
  const internalPaths: string[] = []
  const scanErrors: string[] = []
  const pending = [workdir]
  while (pending.length) {
    const directory = pending.pop()!
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(directory, { withFileTypes: true }) }
    catch { scanErrors.push(directory); continue }
    if (directory === workdir || entries.some(entry => entry.name === '.git')) {
      try { git.push({ directory, status: execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }) }
      catch { git.push({ directory, status: null, error: 'not_a_readable_git_worktree' }) }
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name)
      if (/^(?:\.hbs|\.hongbaoshu$|\.gcp$|application_default_credentials\.json$)/u.test(entry.name)) internalPaths.push(file)
      if (entry.isDirectory()) pending.push(file)
    }
  }
  return { git, internalPaths, scanErrors }
}

async function main() {
  await app.whenReady()
  const proxy = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY
  if (proxy) await session.defaultSession.setProxy({ mode: 'fixed_servers', proxyRules: proxy })
  const { createHbsHost } = await import('../services/harness/host/create-hbs-host')
  const { installHeadlessTools } = await import('./install-headless-tools')
  const { installNativeRuntimeObserver } = await import('../services/providers/diagnostics/native-runtime-observer')
  const eventsFile = path.join(path.dirname(output), 'native-events.jsonl')
  const usage = createNativeUsageSummary()
  const diagnosticErrors: string[] = []
  let native: HeadlessNativeResult = {
    ...selection, agent: 'hbs-harness', sessionId: null, session: null, workspaceBefore: null, workspaceAfter: null,
    status: 'running', diagnosticErrors, workdir, stateDirectory: fs.realpathSync(state), runtimeVersions: process.versions,
    nativeCore: '@hongbaoshu/harness-core', nativeHost: 'electron-main',
  }

  const eventLog = openNativeEventLog(eventsFile)
  const outcome = await runHeadlessLifecycle({
    workdir,
    stateDir: state,
    outputTrajectoryPath: output,
    retainHostUntilShutdown: args['retain-host-until-shutdown'],
    completionReceiptPath: runtimePaths.completionReceiptPath,
    shutdownControlFilePath: runtimePaths.shutdownControlFilePath,
    runId: args['run-id'],
    inspectOnly: args['inspect-only'],
    readPrompt: () => {
      const prompt = args['prompt-file'] ? fs.readFileSync(args['prompt-file'], 'utf8') : args.prompt
      if (!prompt) throw new Error('Provide --prompt or --prompt-file')
      return prompt
    },
    createHost: () => createHbsHost({
      installHostTools: installHeadlessTools,
      workdir,
      ...runConfig, ...selection,
      credentialId: args['credential-id'] ?? runConfig.credentialId,
      vertexProject: args['vertex-project'] ?? runConfig.vertexProject ?? process.env.GOOGLE_CLOUD_PROJECT,
      vertexLocation: args['vertex-location'] ?? runConfig.vertexLocation,
      logsDirectory: path.dirname(output),
    }),
    captureWorkspaceEvidence: () => {
      const evidence = workspaceEvidence()
      if (native.workspaceBefore === null) native = { ...native, workspaceBefore: evidence }
      return evidence
    },
    installObserver: () => installNativeRuntimeObserver('*', {
      record: (observation) => {
        usage.record(observation)
        eventLog.record(observation)
      },
      failed: () => { diagnosticErrors.push('native_observation_write_failed') },
    }),
    writeTrajectory: (host, info) => {
      native = { ...native, sessionId: host.sessionId, session: host.snapshot(), capabilities: host.capabilitySnapshot(),
        startedAt: info.startedAt, status: info.status, result: info.result, failure: info.failure,
        interruption: info.interruption, workspaceBefore: info.workspaceBefore,
        workspaceAfter: info.workspaceAfter ?? null,
        rendererWindows: BrowserWindow.getAllWindows().length, desktopWindowAttempts }
      writeNativeRunResult(output, native, usage, null)
    },
    writeResultReceipt: receipt => writeNativeRunResult(output, {
      ...native, startedAt: receipt.startedAt, completedAt: receipt.completedAt, failure: receipt.failure, interruption: receipt.interruption,
    }, usage, receipt),
    onRetainedReady: (receipt) => {
      console.log(JSON.stringify({
        ok: true,
        retained: true,
        phase: receipt.phase,
        resultPath: output, eventsPath: eventsFile, trajectory: output,
        receipt: runtimePaths.completionReceiptPath,
        sessionId: receipt.sessionId,
        pid: receipt.pid,
      }))
    },
  }).finally(() => eventLog.close())

  if (!outcome.ok && outcome.receipt.failure) {
    console.error(outcome.receipt.failure)
  }
  console.log(JSON.stringify({
    ok: outcome.ok,
    retained: false,
    phase: outcome.receipt.phase,
    resultPath: output, eventsPath: eventsFile, trajectory: output,
    sessionId: outcome.receipt.sessionId,
    failure: outcome.receipt.failure,
  }))
  app.exit(outcome.exitCode)
}

void main().catch(fatal)
