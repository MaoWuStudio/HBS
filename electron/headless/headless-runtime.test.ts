// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { currentFileBatchService } from '../services/tools/workspace-files/file-batch-service'
import { currentSkillManagementService } from '../services/assets/skill-management'
import { currentPluginManagementService } from '../services/extensions/plugin-management'
import { currentServiceConfigurationService } from '../services/config/service-configuration'
import { currentAppSettingsService } from '../services/config/app-settings-service'
import { closeDatabase, createSession } from '../services/persistence/database/app-database'
import { createHbsHarnessSettingsToolRegistrations, resolveManagementTools } from '../services/harness/tool-bindings/settings-tools'
import { installHeadlessTools } from './install-headless-tools'
import {
  isPathWithinDirectory,
  resolveHeadlessRuntimePaths,
  runHeadlessLifecycle,
  sha256File,
  writeJsonFileAtomic,
  type HbsHeadlessCompletionReceipt,
  type HeadlessSignalSource,
} from './lifecycle'
import { createNativeUsageSummary, openNativeEventLog, writeNativeRunResult } from './native-output'
import { parseHeadlessRunConfig } from './run-config'

const host = await vi.hoisted(async () => {
  const { mkdirSync, mkdtempSync } = await import('node:fs')
  const nodePath = await import('node:path')
  const parent = nodePath.resolve('.tmp/test-artifacts')
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(nodePath.join(parent, 'headless-tools-'))
  const state = nodePath.join(root, 'state')
  const appPath = nodePath.join(root, 'app')
  mkdirSync(appPath)
  mkdirSync(state)
  return { root, state, appPath, handle: vi.fn(), on: vi.fn(), preferencesChanged: vi.fn() }
})

vi.mock('electron', async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events')
  const { createElectronMock } = await import('../test-support/electron-mock')
  const appEmitter = new NodeEventEmitter()
  return createElectronMock({
    app: {
      getPath: () => host.state,
      getAppPath: () => host.appPath,
      on: appEmitter.on.bind(appEmitter),
      once: appEmitter.once.bind(appEmitter),
      off: appEmitter.off.bind(appEmitter),
      addListener: appEmitter.addListener.bind(appEmitter),
      removeListener: appEmitter.removeListener.bind(appEmitter),
      removeAllListeners: appEmitter.removeAllListeners.bind(appEmitter),
      emit: appEmitter.emit.bind(appEmitter),
    },
    ipcMain: { handle: host.handle, on: host.on },
  }).electronMock
})

vi.mock('../services/harness/sessions/chat-turn-control-service', () => ({
  currentChatTurnControlService: () => ({ preferencesChanged: host.preferencesChanged }),
}))

describe('headless tool installation', () => {
  it('installs and applies Host settings without registering desktop channels', async () => {
    try {
      installHeadlessTools()
      expect(currentFileBatchService()).toBeDefined()
      expect(currentSkillManagementService()).toBeDefined()
      expect(currentPluginManagementService()).toBeDefined()
      expect(currentServiceConfigurationService()).toBeDefined()
      const settings = currentAppSettingsService()!
      const tools = resolveManagementTools(true, () => true)
      expect(tools.names.length).toBeGreaterThan(1)
      expect(createHbsHarnessSettingsToolRegistrations(tools.flags).map(tool => tool.definition.name))
        .toEqual(tools.names.map(resolveBuiltinToolWireAlias))
      createSession({ id: 'headless', title: 'Test', createdAt: 1, updatedAt: 1 })
      const result = await settings.execute({ changes: [{ key: 'conversation.runningSendMode', value: 'steer' }] }, {
        sessionId: 'headless', invocationId: 'test', assertCurrent: () => {}, approve: async () => ({ approved: true }),
      })
      expect(result.status, result.message).toBe('changed')
      expect(host.preferencesChanged).toHaveBeenCalledOnce()
      expect(host.handle).not.toHaveBeenCalled()
      expect(host.on).not.toHaveBeenCalled()
    } finally {
      ;(app as EventEmitter).emit('will-quit')
      await closeDatabase()
      fs.rmSync(host.root, { recursive: true, force: true })
    }
  })
})

describe('headless lifecycle and path containment', () => {
  const tempRoots: string[] = []

  function makeTempRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-headless-lifecycle-test-'))
    tempRoots.push(dir)
    return dir
  }

  function makeSignalBus(): EventEmitter & HeadlessSignalSource {
    return new EventEmitter() as EventEmitter & HeadlessSignalSource
  }

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('guards the derived events file before opening it and rejects a result aliasing that file', () => {
    const root = makeTempRoot()
    const workdir = path.join(root, 'work')
    const logs = path.join(root, 'logs')
    fs.mkdirSync(workdir)
    fs.mkdirSync(logs)
    const stateDir = path.join(root, 'state')
    const events = path.join(logs, 'native-events.jsonl')
    expect(() => resolveHeadlessRuntimePaths({ workdir, stateDir, outputTrajectoryPath: events })).toThrow(/distinct paths/)
    const target = path.join(workdir, 'task.txt')
    fs.writeFileSync(target, 'preserve')
    if (process.platform === 'win32') fs.symlinkSync(workdir, events, 'junction')
    else fs.symlinkSync(target, events, 'file')
    expect(() => resolveHeadlessRuntimePaths({ workdir, stateDir, outputTrajectoryPath: path.join(logs, 'run-result.json') }))
      .toThrow(/outside the task workspace/)
    expect(fs.readFileSync(target, 'utf8')).toBe('preserve')
    if (process.platform !== 'win32') {
      fs.unlinkSync(target)
      expect(() => resolveHeadlessRuntimePaths({ workdir, stateDir, outputTrajectoryPath: path.join(logs, 'run-result.json') }))
        .toThrow(/outside the task workspace/)
    }
  })

  it('detects workspace children including literal ..-prefixed names and preserves filesystem roots', () => {
    const root = makeTempRoot()
    const workspace = path.join(root, 'workspace')
    fs.mkdirSync(workspace, { recursive: true })
    const fsRoot = path.parse(workspace).root

    expect(isPathWithinDirectory(workspace, workspace)).toBe(true)
    expect(isPathWithinDirectory(workspace, path.join(workspace, 'state'))).toBe(true)
    expect(isPathWithinDirectory(workspace, path.join(workspace, '..state'))).toBe(true)
    expect(isPathWithinDirectory(workspace, path.join(workspace, '..state', 'nested.json'))).toBe(true)
    expect(isPathWithinDirectory(workspace, path.join(workspace, '...triple'))).toBe(true)

    expect(isPathWithinDirectory(workspace, path.join(root, 'workspace-sibling'))).toBe(false)
    expect(isPathWithinDirectory(workspace, path.join(root, '..workspace'))).toBe(false)
    expect(isPathWithinDirectory(workspace, root)).toBe(false)

    expect(isPathWithinDirectory(fsRoot, workspace)).toBe(true)
    expect(isPathWithinDirectory(fsRoot, fsRoot)).toBe(true)
    expect(isPathWithinDirectory(workspace, fsRoot)).toBe(false)
  })

  it('rejects state, trajectory, receipt, or shutdown control paths inside workdir including ..state and symlinks', () => {
    const root = makeTempRoot()
    const workspace = path.join(root, 'app')
    const validState = path.join(root, 'state')
    const validLogs = path.join(root, 'logs')
    fs.mkdirSync(path.join(workspace, '..state'), { recursive: true })
    fs.mkdirSync(validState, { recursive: true })
    fs.mkdirSync(validLogs, { recursive: true })

    expect(() => resolveHeadlessRuntimePaths({
      workdir: workspace,
      stateDir: path.join(workspace, '..state'),
      outputTrajectoryPath: path.join(validLogs, 'trajectory.json'),
    })).toThrow(/outside the task workspace/i)

    expect(() => resolveHeadlessRuntimePaths({
      workdir: workspace,
      stateDir: validState,
      outputTrajectoryPath: path.join(workspace, '..trajectory.json'),
    })).toThrow(/outside the task workspace/i)

    expect(() => resolveHeadlessRuntimePaths({
      workdir: workspace,
      stateDir: validState,
      outputTrajectoryPath: path.join(validLogs, 'trajectory.json'),
      retainHostUntilShutdown: true,
      completionReceiptPath: path.join(workspace, '..state', 'receipt.json'),
    })).toThrow(/outside the task workspace/i)

    expect(() => resolveHeadlessRuntimePaths({
      workdir: workspace,
      stateDir: validState,
      outputTrajectoryPath: path.join(validLogs, 'trajectory.json'),
      retainHostUntilShutdown: true,
      shutdownControlFilePath: path.join(workspace, '..shutdown.ctl'),
    })).toThrow(/outside the task workspace/i)

    const linkIntoWorkspace = path.join(root, 'linked-inside')
    fs.symlinkSync(
      path.join(workspace, '..state'),
      linkIntoWorkspace,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    expect(() => resolveHeadlessRuntimePaths({
      workdir: workspace,
      stateDir: validState,
      outputTrajectoryPath: path.join(linkIntoWorkspace, 'trajectory.json'),
    })).toThrow(/outside the task workspace/i)
  })

  it('keeps the published result digest when retained output becomes read-only before host close', async () => {
    const root = makeTempRoot()
    const workdir = path.join(root, 'work')
    fs.mkdirSync(workdir)
    const outputTrajectoryPath = path.join(root, 'logs', 'run-result.json')
    const outcome = await runHeadlessLifecycle({
      workdir, stateDir: path.join(root, 'state'), outputTrajectoryPath,
      retainHostUntilShutdown: true, inspectOnly: true, signalSource: null,
      createHost: async () => ({ sessionId: 'retained', async run() {}, async stop() {}, async close() {} }),
      captureWorkspaceEvidence: () => ({}),
      writeTrajectory: () => writeJsonFileAtomic(outputTrajectoryPath, {}),
      writeResultReceipt(receipt) {
        if (receipt.phase === 'host_closed') throw Object.assign(new Error('Read-only output'), { code: 'EROFS' })
        writeJsonFileAtomic(outputTrajectoryPath, { lifecycle: receipt })
      },
      onRetainedReady: (_receipt, controller) => { void controller.requestShutdown() },
    })
    const record = JSON.parse(fs.readFileSync(outputTrajectoryPath, 'utf8'))
    expect(record.lifecycle.phase).toBe('turn_completed')
    expect(outcome.receipt).toMatchObject({ phase: 'host_closed', ok: true, trajectorySha256: sha256File(outputTrajectoryPath) })
    expect(JSON.parse(fs.readFileSync(outcome.receipt.hostStateFile, 'utf8'))).toEqual(outcome.receipt)
  })

  it('separates turn completion from host close in retained mode and handles repeated shutdown idempotently', async () => {
    const root = makeTempRoot()
    const workdir = path.join(root, 'app')
    const stateDir = path.join(root, 'state')
    const trajectoryPath = path.join(root, 'logs', 'trajectory.json')
    const receiptPath = path.join(root, 'logs', 'hbs-completion-receipt.json')
    const controlPath = path.join(stateDir, 'run', 'host-shutdown.ctl')
    fs.mkdirSync(workdir, { recursive: true })

    const events: string[] = []
    let backgroundServiceAlive = false
    let aiProducersQuiesced = false
    let stopCalls = 0
    let closeCalls = 0
    const signals = makeSignalBus()

    let resolveVerifierWindow!: () => void
    const verifierWindowReady = new Promise<void>((resolve) => { resolveVerifierWindow = resolve })
    let retainedController!: { requestShutdown(reason?: string): Promise<void> }
    let publishedReceipt!: HbsHeadlessCompletionReceipt

    const lifecyclePromise = runHeadlessLifecycle({
      workdir,
      stateDir,
      outputTrajectoryPath: trajectoryPath,
      retainHostUntilShutdown: true,
      completionReceiptPath: receiptPath,
      shutdownControlFilePath: controlPath,
      runId: 'run-retained-001',
      pollIntervalMs: 15,
      signalSource: signals,
      pid: 42424,
      readPrompt: () => 'Start background service',
      createHost: async () => ({
        sessionId: 'hbs-headless-session-1',
        async run(prompt: string) {
          events.push(`run:${prompt}`)
          backgroundServiceAlive = true
          return { ok: true }
        },
        async stop() {
          stopCalls += 1
          aiProducersQuiesced = true
          events.push('stop')
        },
        async close() {
          closeCalls += 1
          backgroundServiceAlive = false
          events.push('close')
        },
      }),
      captureWorkspaceEvidence: () => ({ aliveAtCapture: backgroundServiceAlive }),
      installObserver: () => {
        events.push('observer:installed')
        return () => { events.push('observer:released') }
      },
      writeTrajectory: (hostRef, state) => {
        events.push(`trajectory:${state.status}`)
        writeJsonFileAtomic(trajectoryPath, {
          sessionId: hostRef.sessionId,
          status: state.status, failure: state.failure, interruption: state.interruption,
        })
      },
      onRetainedReady: (receipt, controller) => {
        publishedReceipt = receipt
        retainedController = controller
        resolveVerifierWindow()
      },
    })

    await verifierWindowReady

    expect(stopCalls).toBe(1)
    expect(aiProducersQuiesced).toBe(true)
    expect(closeCalls).toBe(0)
    expect(backgroundServiceAlive).toBe(true)
    expect(events).toEqual([
      'observer:installed',
      'trajectory:running',
      'run:Start background service',
      'stop',
      'observer:released',
      'trajectory:finished',
    ])

    const onDiskDuringVerifier = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as HbsHeadlessCompletionReceipt
    expect(onDiskDuringVerifier).toMatchObject({
      schemaVersion: 1,
      agent: 'hbs-harness',
      runId: 'run-retained-001',
      phase: 'turn_completed',
      ok: true,
      turnOk: true,
      retained: true,
      pid: 42424,
      sessionId: 'hbs-headless-session-1',
      trajectoryPath: path.resolve(trajectoryPath),
      trajectorySha256: sha256File(trajectoryPath),
    })
    expect(publishedReceipt).toEqual(onDiskDuringVerifier)
    expect(fs.existsSync(path.join(stateDir, 'run', 'host.pid'))).toBe(true)

    fs.writeFileSync(controlPath, 'shutdown\n', 'utf8')
    signals.emit('SIGTERM')
    await Promise.all([
      retainedController.requestShutdown('verifier_done_1'),
      retainedController.requestShutdown('verifier_done_2'),
    ])

    const outcome = await lifecyclePromise
    expect(outcome.ok).toBe(true)
    expect(outcome.exitCode).toBe(0)
    expect(closeCalls).toBe(1)
    expect(backgroundServiceAlive).toBe(false)
    expect(outcome.receipt.phase).toBe('host_closed')
    expect(outcome.receipt.retained).toBe(false)
    expect(outcome.receipt.turnOk).toBe(true)
    expect(typeof outcome.receipt.closedAt).toBe('string')
    expect(fs.existsSync(path.join(stateDir, 'run', 'host.pid'))).toBe(false)
    expect(fs.existsSync(controlPath)).toBe(false)
  })

  it('closes immediately in ordinary one-shot CLI mode when retainHostUntilShutdown is false', async () => {
    const root = makeTempRoot()
    const workdir = path.join(root, 'app')
    const stateDir = path.join(root, 'state')
    const trajectoryPath = path.join(root, 'logs', 'trajectory.json')
    fs.mkdirSync(workdir, { recursive: true })

    const order: string[] = []
    const outcome = await runHeadlessLifecycle({
      workdir,
      stateDir,
      outputTrajectoryPath: trajectoryPath,
      retainHostUntilShutdown: false,
      signalSource: null,
      readPrompt: () => 'One-shot task',
      createHost: async () => ({
        sessionId: 'hbs-oneshot',
        async run() { order.push('run'); return { ok: true } },
        async stop() { order.push('stop') },
        async close() { order.push('close') },
      }),
      captureWorkspaceEvidence: () => ({}),
      writeTrajectory: (hostRef, state) => {
        order.push(`trajectory:${state.status}`)
        writeJsonFileAtomic(trajectoryPath, {
          sessionId: hostRef.sessionId,
          status: state.status,
        })
      },
    })

    expect(outcome.ok).toBe(true)
    expect(outcome.exitCode).toBe(0)
    expect(outcome.receipt.phase).toBe('host_closed')
    expect(outcome.receipt.retained).toBe(false)
    expect(order).toEqual(['trajectory:running', 'run', 'stop', 'trajectory:finished', 'close'])
  })

  it.each(['SIGTERM', 'SIGINT', 'shutdown_control_file'] as const)(
    'honors %s at the recovery boundary without another dispatch',
    async (interruption) => {
      const root = makeTempRoot()
      const workdir = path.join(root, 'app')
      const outputTrajectoryPath = path.join(root, 'logs', 'trajectory.json')
      const shutdownControlFilePath = path.join(root, 'logs', 'shutdown')
      fs.mkdirSync(workdir)
      const signals = makeSignalBus()
      const failed = { ok: false, errorCode: 'provider_hosted_activity_incomplete' }
      const resume = vi.fn(async () => ({ ok: true }))
      const prepareRecovery = vi.fn(() => ({ kind: 'resume' as const, run: resume }))
      const outcome = await runHeadlessLifecycle({
        workdir, outputTrajectoryPath, shutdownControlFilePath,
        stateDir: path.join(root, 'state'),
        signalSource: signals,
        pollIntervalMs: 60_000,
        readPrompt: () => 'Task',
        createHost: async () => ({
          sessionId: 'halted',
          async run() {
            if (interruption === 'shutdown_control_file') fs.writeFileSync(shutdownControlFilePath, '')
            else setImmediate(() => signals.emit(interruption))
            return failed
          },
          prepareRecovery,
          async stop() {},
          async close() {},
        }),
        captureWorkspaceEvidence: () => ({}),
        writeTrajectory: (_host, state) => writeJsonFileAtomic(outputTrajectoryPath, state),
      })

      expect(prepareRecovery).not.toHaveBeenCalled()
      expect(resume).not.toHaveBeenCalled()
      expect(outcome.receipt).toMatchObject({ phase: 'cancelled', ok: false, interruption })
      expect(JSON.parse(fs.readFileSync(outputTrajectoryPath, 'utf8'))).toMatchObject({ result: failed, interruption })
    },
  )

  it('stops an active recovery and never prepares another one after interruption', async () => {
    const root = makeTempRoot()
    const workdir = path.join(root, 'app')
    const outputTrajectoryPath = path.join(root, 'logs', 'trajectory.json')
    fs.mkdirSync(workdir)
    const signals = makeSignalBus()
    const failed = { ok: false, errorCode: 'provider_hosted_activity_incomplete' }
    let finishRecovery: (() => void) | undefined
    const prepareRecovery = vi.fn(() => ({
      kind: 'resume' as const,
      async run() {
        const stopped = new Promise<void>(resolve => { finishRecovery = resolve })
        signals.emit('SIGTERM')
        await stopped
        return failed
      },
    }))
    const stop = vi.fn(async () => { finishRecovery?.() })
    const outcome = await runHeadlessLifecycle({
      workdir, outputTrajectoryPath, stateDir: path.join(root, 'state'),
      signalSource: signals,
      readPrompt: () => 'Task',
      createHost: async () => ({
        sessionId: 'halted-recovery',
        async run() { return failed },
        prepareRecovery, stop,
        async close() {},
      }),
      captureWorkspaceEvidence: () => ({}),
      writeTrajectory: (_host, state) => writeJsonFileAtomic(outputTrajectoryPath, state),
    })

    expect(stop).toHaveBeenCalled()
    expect(prepareRecovery).toHaveBeenCalledTimes(1)
    expect(outcome.receipt).toMatchObject({ phase: 'cancelled', ok: false, interruption: 'SIGTERM' })
  })

  it('cleans up immediately and never retains on startup failure, turn failure, or mid-turn cancellation', async () => {
    const root = makeTempRoot()
    const workdir = path.join(root, 'app')
    fs.mkdirSync(workdir, { recursive: true })

    const startupReceiptPath = path.join(root, 'logs-1', 'receipt.json')
    const startupOutcome = await runHeadlessLifecycle({
      workdir,
      stateDir: path.join(root, 'state-1'),
      outputTrajectoryPath: path.join(root, 'logs-1', 'trajectory.json'),
      retainHostUntilShutdown: true,
      completionReceiptPath: startupReceiptPath,
      runId: 'run-fail-startup',
      signalSource: null,
      createHost: async () => { throw new Error('headless_selected_credential_missing') },
      captureWorkspaceEvidence: () => ({}),
      writeTrajectory: () => {},
    })
    expect(startupOutcome.ok).toBe(false)
    expect(startupOutcome.exitCode).toBe(1)
    expect(startupOutcome.receipt).toMatchObject({
      runId: 'run-fail-startup',
      phase: 'failed',
      ok: false,
      turnOk: false,
      retained: false,
      failure: 'headless_selected_credential_missing',
    })
    expect(JSON.parse(fs.readFileSync(startupReceiptPath, 'utf8')).ok).toBe(false)

    let failedTurnClosed = false
    const turnFailOutcome = await runHeadlessLifecycle({
      workdir,
      stateDir: path.join(root, 'state-2'),
      outputTrajectoryPath: path.join(root, 'logs-2', 'trajectory.json'),
      retainHostUntilShutdown: true,
      completionReceiptPath: path.join(root, 'logs-2', 'receipt.json'),
      runId: 'run-fail-turn',
      signalSource: null,
      readPrompt: () => 'Fail please',
      createHost: async () => ({
        sessionId: 'hbs-fail-turn',
        async run() { return { ok: false, message: '429 Too Many Requests' } },
        async stop() {},
        async close() { failedTurnClosed = true },
      }),
      captureWorkspaceEvidence: () => ({}),
      writeTrajectory: (hostRef, state) => {
        writeJsonFileAtomic(path.join(root, 'logs-2', 'trajectory.json'), {
          sessionId: hostRef.sessionId,
          status: state.status, failure: state.failure,
        })
      },
    })
    expect(failedTurnClosed).toBe(true)
    expect(turnFailOutcome.ok).toBe(false)
    expect(turnFailOutcome.exitCode).toBe(1)
    expect(turnFailOutcome.receipt).toMatchObject({
      phase: 'failed',
      ok: false,
      turnOk: false,
      retained: false,
      failure: '429 Too Many Requests',
    })

    const signals = makeSignalBus()
    let cancelTurnClosed = false
    let abortRun!: () => void
    let notifyInFlight!: () => void
    const inFlight = new Promise<void>((resolve) => { notifyInFlight = resolve })

    const cancelPromise = runHeadlessLifecycle({
      workdir,
      stateDir: path.join(root, 'state-3'),
      outputTrajectoryPath: path.join(root, 'logs-3', 'trajectory.json'),
      retainHostUntilShutdown: true,
      completionReceiptPath: path.join(root, 'logs-3', 'receipt.json'),
      runId: 'run-cancelled',
      signalSource: signals,
      readPrompt: () => 'Long turn',
      createHost: async () => ({
        sessionId: 'hbs-cancel-turn',
        async run() {
          notifyInFlight()
          await new Promise<void>((resolve) => { abortRun = resolve })
          return { ok: false }
        },
        async stop() { abortRun?.() },
        async close() { cancelTurnClosed = true },
      }),
      captureWorkspaceEvidence: () => ({}),
      writeTrajectory: (hostRef, state) => {
        writeJsonFileAtomic(path.join(root, 'logs-3', 'trajectory.json'), {
          sessionId: hostRef.sessionId,
          status: state.status, interruption: state.interruption,
        })
      },
    })

    await inFlight
    signals.emit('SIGTERM')
    const cancelledOutcome = await cancelPromise
    expect(cancelTurnClosed).toBe(true)
    expect(cancelledOutcome.ok).toBe(false)
    expect(cancelledOutcome.exitCode).toBe(1)
    expect(cancelledOutcome.receipt).toMatchObject({
      runId: 'run-cancelled',
      phase: 'cancelled',
      ok: false,
      turnOk: false,
      retained: false,
      interruption: 'SIGTERM',
    })
  })
})

describe('headless native output and run config', () => {
  function summarizeNativeUsage(events: Array<Record<string, unknown>>) {
    const summary = createNativeUsageSummary()
    for (const event of events) summary.record(event)
    return summary.snapshot()
  }

  it('counts final answer, compaction and child usage once per native request', () => {
    const events = ['answer', 'compaction', 'child'].flatMap((purpose, index) => [
      { kind: 'model_request', requestKey: purpose, purpose, sessionId: index === 2 ? 'child' : 'parent', request: { modelId: 'm' } },
      { kind: 'model_usage', requestKey: purpose, usage: { inputTokens: 1 }, final: false },
      { kind: 'model_usage', requestKey: purpose, usage: { inputTokens: 100, cachedInputTokens: index ? 80 : 0, outputTokens: 10, reasoningOutputTokens: 3, totalTokens: 110, requestInputTokens: 91, inputTokensScope: 'billing' }, final: true },
    ])
    expect(summarizeNativeUsage(events)).toMatchObject({ requestCount: 3, inputTokens: 300, cachedInputTokens: 160, outputTokens: 30, reasoningOutputTokens: 9, totalTokens: 330, requestInputTokens: 273, cacheWriteInputTokens: null })
  })

  it('does not turn missing usage or incomplete streams into exact totals', () => {
    const events = [
      { kind: 'model_request', requestKey: 'a', request: {} },
      { kind: 'model_usage', requestKey: 'a', usage: { inputTokens: 100, cachedInputTokens: 0 }, final: true },
      { kind: 'model_request', requestKey: 'b', request: {} },
      { kind: 'model_usage', requestKey: 'b', usage: { inputTokens: 20 }, final: false },
    ]
    expect(summarizeNativeUsage(events)).toMatchObject({ inputTokens: null, cachedInputTokens: null, tokenWeightedCacheHitRate: null, finalUsageRequestCount: 1, reportedTotals: { inputTokens: 120, cachedInputTokens: 0 } })
  })

  it('publishes versioned observations and a readable failed-start result with its final receipt', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-artifacts-'))
    try {
      const workspace = path.join(root, 'work')
      fs.mkdirSync(workspace)
      const output = path.join(root, 'logs', 'run-result.json')
      const run = {
        provider: 'p', model: 'm', thinkingLevel: 'low', status: 'running' as const,
        sessionId: null, session: null, workspaceBefore: {}, workspaceAfter: null,
      }
      const outcome = await runHeadlessLifecycle({
        workdir: workspace, stateDir: path.join(root, 'state'),
        outputTrajectoryPath: output, captureWorkspaceEvidence: () => ({}), createHost: async () => { throw new Error('startup failed') },
        writeTrajectory: () => { throw new Error('unexpected host') },
        writeResultReceipt: receipt => writeNativeRunResult(output, run, createNativeUsageSummary(), receipt),
      })
      const result = JSON.parse(fs.readFileSync(output, 'utf8'))
      expect(outcome).toMatchObject({ ok: false, receipt: { phase: 'failed', trajectorySha256: sha256File(output) } })
      expect(result).toMatchObject({
        schemaVersion: 1, status: 'finished', session: null, workspaceBefore: {}, workspaceAfter: null,
        usage: { inputTokens: null }, lifecycle: { phase: 'failed', failure: 'startup failed' },
      })
      expect(result.lifecycle).not.toHaveProperty('trajectorySha256')
      const events = path.join(root, 'logs', 'native-events.jsonl')
      const eventLog = openNativeEventLog(events)
      try {
        eventLog.record({ kind: 'model_request', sessionId: 'parent' })
        eventLog.record({ kind: 'model_usage', sessionId: 'child' })
      } finally { eventLog.close() }
      expect(fs.readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line))).toEqual([
        { schemaVersion: 1, kind: 'model_request', sessionId: 'parent' },
        { schemaVersion: 1, kind: 'model_usage', sessionId: 'child' },
      ])
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it('reads provider, permission, tool toggles and both orchestrator slots from the run config', () => {
    const expected = {
      provider: 'custom', model: 'main', thinkingLevel: 'medium',
      permissionProfileId: ':workspace', approvalPolicy: 'never', tools: { file_read: true, file_write: false },
      orchestrator: { enabled: true, orchestratorModel: { provider: 'custom', model: 'plan' }, executorModel: { provider: 'other', model: 'execute' } },
    }
    expect(parseHeadlessRunConfig({ schemaVersion: 1, ...expected })).toMatchObject(expected)
    expect(() => parseHeadlessRunConfig({ permissionProfileId: ':unknown' })).toThrow()
    expect(() => parseHeadlessRunConfig({ tools: { read: 'false' } })).toThrow()
    expect(() => parseHeadlessRunConfig({ orchestrator: { enabled: true, executorModel: { model: 'missing-provider' } } })).toThrow()
  })
})
