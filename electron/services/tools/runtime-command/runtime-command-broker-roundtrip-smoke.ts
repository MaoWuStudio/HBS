// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { access, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { finished } from 'node:stream/promises'

import { expect, it } from 'vitest'

import { buildRuntimeCommandBrokerEnvironment } from './runtime-command-broker-environment'
import {
  createProductionRuntimeCommandBrokerPathResolver,
  createRuntimeCommandBrokerClient,
  RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS,
  type RuntimeCommandBrokerAttachment,
} from './runtime-command-broker-client'
import type { RuntimeCommandBrokerEnvelope } from './runtime-command-broker-protocol'
import { deriveRuntimeCommandBrokerEndpointRef } from './runtime-command-execution-credential'

type TerminalEnvelope = Extract<RuntimeCommandBrokerEnvelope, { type: 'terminal' }>

function asTerminalEnvelope(value: unknown): TerminalEnvelope | undefined {
  if (!value || typeof value !== 'object') return undefined
  return (value as { type?: unknown }).type === 'terminal'
    ? value as TerminalEnvelope
    : undefined
}

function describeBrokerFailure(value: unknown): string {
  if (value instanceof Error) return value.message
  if (value && typeof value === 'object') {
    const reasonCode = (value as { reasonCode?: unknown }).reasonCode
    if (typeof reasonCode === 'string') return reasonCode
  }
  return 'runtime_command_broker_smoke_failed'
}

function waitForLiveTerminal(
  attachment: RuntimeCommandBrokerAttachment,
  timeoutMs: number,
): Promise<TerminalEnvelope> {
  return new Promise((resolve, reject) => {
    let settled = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    const unsubscribers: Array<() => void> = []
    const cleanup = () => {
      if (timeout) clearTimeout(timeout)
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe()
    }
    const succeed = (value: TerminalEnvelope) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const fail = (value: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(describeBrokerFailure(value)))
    }

    unsubscribers.push(
      attachment.on('terminal', (value) => {
        const terminal = asTerminalEnvelope(value)
        if (terminal) succeed(terminal)
        else fail('runtime_command_broker_smoke_non_live_terminal')
      }),
      attachment.on('error', fail),
      attachment.on('owner_loss', fail),
    )

    const observed = asTerminalEnvelope(attachment.terminalFact)
    if (observed) {
      succeed(observed)
      return
    }

    timeout = setTimeout(() => {
      void attachment.terminate({
        reasonCode: 'runtime_command_smoke_timeout',
        force: true,
      }).catch(() => undefined).finally(() => {
        fail('runtime_command_broker_smoke_timeout')
      })
    }, timeoutMs)
  })
}

it('starts the staged standalone broker and authenticates pipe plus receipt roundtrips', async () => {
  expect(process.platform).toBe('win32')

  const repoRoot = path.resolve(process.cwd())
  const artifactRoot = path.join(repoRoot, '.tmp', 'test-artifacts')
  const runRoot = path.join(
    artifactRoot,
    `runtime-command-broker-roundtrip-${randomUUID()}`,
  )
  if (path.dirname(runRoot) !== artifactRoot) {
    throw new Error('runtime command broker smoke artifact root is invalid')
  }
  const cwd = path.join(runRoot, 'workspace')
  const stagedWorkerPath = path.join(
    repoRoot,
    'build',
    'runtime-command-broker',
    `win32-${process.arch}`,
    'hbs-runtime-command-broker.exe',
  )
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
  if (!systemRoot) throw new Error('runtime_command_broker_smoke_system_root_missing')
  const system32 = path.win32.join(systemRoot, 'System32')
  const commandProcessor = path.win32.join(system32, 'cmd.exe')
  const productionPaths = createProductionRuntimeCommandBrokerPathResolver({
    isPackaged: false,
    moduleDir: path.join(repoRoot, 'electron', 'services'),
    localAppData: runRoot,
  })
  const paths = {
    ...productionPaths,
    resolveWorkerPath: () => stagedWorkerPath,
  }
  const client = createRuntimeCommandBrokerClient({ paths, responseTimeoutMs: 5_000 })
  const recoveryClient = createRuntimeCommandBrokerClient({ paths, responseTimeoutMs: 5_000 })
  let attachment: RuntimeCommandBrokerAttachment | undefined

  try {
    await mkdir(cwd, { recursive: true })
    const id = randomUUID()
    const commandId = `runtime-command-smoke-${id}`
    const executionId = `runtime-execution-${id}`
    const marker = `HBS_RUNTIME_COMMAND_BROKER_SMOKE_${id.replaceAll('-', '_')}`
    const leaseToken = randomBytes(32).toString('base64')
    const leaseTokenHash = createHash('sha256')
      .update(Buffer.from(leaseToken, 'base64'))
      .digest('hex')
    const environment = buildRuntimeCommandBrokerEnvironment({
      targetAccess: 'explicit-full-access',
      sourceEnv: process.env,
      executablePath: commandProcessor,
      workspaceRoot: runRoot,
      controlledPath: system32,
      platform: 'win32',
    })
    attachment = await client.start({
      commandId,
      executionId,
      leaseToken,
      leaseEpoch: 1,
      executablePath: commandProcessor,
      targetExecutablePath: commandProcessor,
      argv: ['/d', '/q', '/c', `echo ${marker}`],
      cwd,
      env: environment,
      foregroundTimeoutMs: 15_000,
      backgroundLeaseMs: 15_000,
      hardSafetyTimeoutMs: 15_000,
      deadlineAtMs: Date.now() + RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS,
      maxOutputBytes: 64 * 1_024,
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    attachment.stdout.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    attachment.stderr.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })

    const terminal = await waitForLiveTerminal(attachment, 20_000)
    await Promise.all([
      finished(attachment.stdout, { cleanup: true }),
      finished(attachment.stderr, { cleanup: true }),
    ])
    const stdout = Buffer.concat(stdoutChunks)
    const stderr = Buffer.concat(stderrChunks)

    expect(stdout.toString('utf8').replaceAll('\r\n', '\n')).toBe(`${marker}\n`)
    expect(stderr).toHaveLength(0)
    expect(terminal).toMatchObject({
      type: 'terminal',
      schemaVersion: 1,
      commandId,
      executionId,
      leaseTokenHash,
      leaseEpoch: 1,
      controlVersion: 3,
      ownershipState: 'settled',
      state: 'settled',
      observation: 'terminal_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
      outputBytes: stdout.length + stderr.length,
      outputTruncated: false,
    })
    expect(terminal.brokerEventSequence).toBeGreaterThanOrEqual(3)

    client.shutdownOwner()
    const recovered = await recoveryClient.reconnect({
      commandId,
      executionId,
      leaseToken,
      leaseEpoch: 1,
      controlVersion: 2,
      liveControlVersions: [2],
      terminalControlVersions: [3],
      brokerEndpointRef: deriveRuntimeCommandBrokerEndpointRef(executionId),
    })
    expect('attachment' in recovered).toBe(false)
    expect(recovered.snapshot).toMatchObject({
      schemaVersion: 1,
      commandId,
      executionId,
      leaseTokenHash,
      leaseEpoch: 1,
      controlVersion: 3,
      ownershipState: 'settled',
      observation: 'terminal_observed',
      targetProcessSpawnState: 'started',
      finalStateKnown: true,
      reasonCode: 'runtime_command_completed',
      exitCode: 0,
      signal: null,
      outputBytes: stdout.length + stderr.length,
      outputTruncated: false,
    })
  } finally {
    attachment?.shutdownOwner()
    client.shutdownOwner()
    recoveryClient.shutdownOwner()
    await rm(runRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })
    await expect(access(runRoot)).rejects.toThrow()
  }
})
