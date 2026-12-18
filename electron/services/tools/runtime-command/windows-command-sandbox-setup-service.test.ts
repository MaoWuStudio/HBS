// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import * as fileSystem from 'node:fs'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultWindowsSandboxStateRoot } from './provider-neutral-windows-command-launcher'
import {
  verifyRuntimeCommandBrokerWorker,
  type RuntimeCommandBrokerPathResolver,
} from './runtime-command-broker-client'
import type { RuntimeCommandBrokerWorkerAuthority } from './runtime-command-native-bundle-authority'
import {
  prepareWindowsCommandSandboxProtectedRunner,
  windowsCommandSandboxProtectedBinRoot,
  type WindowsCommandSandboxProtectedRunnerAuthority,
} from './windows-command-sandbox-protected-runner'
import { createWindowsCommandSandboxSetupService } from './windows-command-sandbox-setup-service'

describe('Windows command sandbox setup service', () => {
  it('publishes preparing and completion from the real setup flight, and never retries ownership collisions', async () => {
    let ready = false
    const runSelfTest = vi.fn(async () => { ready = true })
    const service = createWindowsCommandSandboxSetupService({ platform: 'win32', pathResolver: fakePathResolver(), runSelfTest,
      inspectHelper: async () => ({ schemaVersion: 1, ok: true, ready, errorCode: null, issueCodes: ready ? [] : ['marker_missing'] }),
    })
    const events: string[] = []
    const unsubscribe = service.subscribe(state => events.push(state.status))
    await service.ensure({ implementation: 'elevated', privateDesktop: true })
    expect(events).toEqual(['preparing', 'ready'])
    const firstRevision = service.readState({ implementation: 'elevated', privateDesktop: true })!.revision
    await service.ensure({ implementation: 'elevated', privateDesktop: true })
    expect(service.readState({ implementation: 'elevated', privateDesktop: true })!.revision).toBe(firstRevision)
    unsubscribe()
    const collisionSetup = vi.fn()
    const collision = createWindowsCommandSandboxSetupService({ platform: 'win32', pathResolver: fakePathResolver(), runSelfTest: collisionSetup,
      inspectHelper: async () => ({ schemaVersion: 1, ok: true, ready: false, errorCode: null, issueCodes: ['unowned_object_collision'] }),
    })
    await collision.start({ implementation: 'elevated', privateDesktop: true }).completion
    expect(collision.readState({ implementation: 'elevated', privateDesktop: true })).toMatchObject({ status: 'failed', canRetry: false, reason: '本机命令隔离资源未通过归属或权限检查，需要手动处理。' })
    expect(collisionSetup).not.toHaveBeenCalled()
  })

  it('publishes a fresh revision for each new unstarted-command failure', () => {
    const service = createWindowsCommandSandboxSetupService({ platform: 'win32', pathResolver: fakePathResolver() })
    const options = { implementation: 'elevated' as const, privateDesktop: true }
    service.recordFailure(options, { setupIssueCodes: ['runtime_acl_application_failed'], windowsErrorCode: 5 })
    const first = service.readState(options)
    expect(first).toMatchObject({ status: 'failed', reason: '命令隔离所需的文件夹访问权限未准备好。' })
    service.recordFailure(options, { setupIssueCodes: ['runtime_acl_application_failed'], windowsErrorCode: 5 })
    expect(service.readState(options)!.revision).toBeGreaterThan(first!.revision)
  })
  it.each([
    { codes: ['elevation_required'], error: undefined, reason: '准备命令隔离需要管理员授权。', retry: true },
    { codes: ['elevation_required'], error: 1223, reason: '管理员授权已取消。', retry: true },
    { codes: ['setup_busy'], error: undefined, reason: '另一次命令隔离准备尚未结束。', retry: false },
    { codes: ['marker_missing'], error: undefined, reason: '命令隔离准备未完成。', retry: true },
    { codes: ['unowned_object_collision'], error: undefined, reason: '本机命令隔离资源未通过归属或权限检查，需要手动处理。', retry: false },
  ])('derives readable failure and retry availability from $codes', ({ codes, error, reason, retry }) => {
    const service = createWindowsCommandSandboxSetupService({ platform: 'win32', pathResolver: fakePathResolver() })
    const options = { implementation: 'elevated' as const, privateDesktop: true }
    service.recordFailure(options, { setupIssueCodes: [...codes, 'raw-private-path'], windowsErrorCode: error })
    const state = service.readState(options)
    expect(state).toMatchObject({ status: 'failed', reason, canRetry: retry })
    expect(JSON.stringify(state)).not.toMatch(/raw-private-path|setupIssueCodes|windowsErrorCode/)
  })

  it('reports the unelevated implementation ready without probing or elevating', async () => {
    const inspectHelper = vi.fn()
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      inspectHelper,
    })
    await expect(service.inspect({ implementation: 'unelevated' })).resolves.toEqual({
      implementation: 'unelevated',
      status: 'ready',
      issueCodes: [],
    })
    expect(inspectHelper).not.toHaveBeenCalled()
  })

  it('projects only safe issue codes from the fresh bounded elevated inspection', async () => {
    const inspectHelper = vi.fn(async (_authority, payloadBase64: string) => {
      const payload = JSON.parse(Buffer.from(payloadBase64, 'base64').toString('utf8'))
      expect(payload).toEqual({
        stateRoot: expect.stringMatching(/HongBaoShu\\windows-sandbox$/),
        ownerAccount: expect.any(String),
        firewall: { proxyPorts: [], allowLocalBinding: false },
        aclRequirements: [
          { path: PROTECTED_BIN_ROOT, principal: { kind: 'sandbox_group' }, access: 'allow_read' },
          { path: PROTECTED_RUNNER_PATH, principal: { kind: 'sandbox_group' }, access: 'allow_read' },
        ],
      })
      return {
        schemaVersion: 1,
        ok: true,
        ready: false,
        errorCode: null,
        issueCodes: ['marker_missing'],
      }
    })
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper,
    })
    await expect(service.inspect({ implementation: 'elevated' })).resolves.toEqual({
      implementation: 'elevated',
      status: 'not_configured',
      issueCodes: ['marker_missing'],
    })
  })

  it('accepts the native first-run marker and protected-runner diagnostics together', async () => {
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => ({
        schemaVersion: 1,
        ok: true,
        ready: false,
        errorCode: null,
        issueCodes: ['marker_missing', 'root_acl_invalid'],
      }),
    })

    await expect(service.inspect({ implementation: 'elevated' })).resolves.toEqual({
      implementation: 'elevated',
      status: 'not_configured',
      issueCodes: ['marker_missing', 'root_acl_invalid'],
    })
  })

  it('keeps late inspections bound to the injected native authority resolver', async () => {
    const workerPath = path.win32.join(NATIVE_ROOT, 'hbs-runtime-command-broker.exe')
    const prepareWorkerPath = vi.fn(async () => fakeAuthority())
    const revalidateWorkerPath = vi.fn(async () => undefined)
    const prepareProtectedRunner = vi.fn(async () => fakeProtectedRunnerAuthority())
    const inspectHelper = vi.fn(async () => ({
      schemaVersion: 1,
      ok: true,
      ready: true,
      errorCode: null,
      issueCodes: [],
    }))
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: {
        ...fakePathResolver(),
        resolveWorkerPath: () => workerPath,
        prepareWorkerPath,
        revalidateWorkerPath,
        prepareProtectedRunner,
      },
      inspectHelper,
    })

    await expect(service.inspect({ implementation: 'elevated' })).resolves.toMatchObject({
      status: 'ready',
    })
    await expect(service.inspect({ implementation: 'elevated' })).resolves.toMatchObject({
      status: 'ready',
    })
    expect(prepareWorkerPath).toHaveBeenCalledTimes(2)
    expect(prepareWorkerPath).toHaveBeenNthCalledWith(1, workerPath)
    expect(prepareWorkerPath).toHaveBeenNthCalledWith(2, workerPath)
    expect(revalidateWorkerPath).toHaveBeenCalledTimes(2)
    expect(prepareProtectedRunner).toHaveBeenCalledTimes(2)
    expect(inspectHelper).toHaveBeenCalledTimes(2)
  })

  it('rejects an unbound protected runner before invoking the setup helper', async () => {
    const inspectHelper = vi.fn()
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      protectedRunnerPreparer: async () => ({
        ...fakeProtectedRunnerAuthority(),
        runnerPath: RUNNER_PATH,
      }),
      inspectHelper,
    })

    await expect(service.inspect({ implementation: 'elevated' })).resolves.toEqual({
      implementation: 'elevated',
      status: 'unavailable',
      issueCodes: ['windows_command_sandbox_protected_runner_authority_invalid'],
    })
    expect(inspectHelper).not.toHaveBeenCalled()
  })

  it('binds every unmanaged loopback listener and local-binding mode into setup', async () => {
    const inspectHelper = vi.fn(async (_authority, payloadBase64: string) => {
      const payload = JSON.parse(Buffer.from(payloadBase64, 'base64').toString('utf8'))
      expect(payload.firewall).toEqual({
        proxyPorts: [3128, 8081, 9000],
        allowLocalBinding: true,
      })
      return {
        schemaVersion: 1,
        ok: true,
        ready: true,
        errorCode: null,
        issueCodes: [],
      }
    })
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper,
    })

    await expect(service.inspect({
      implementation: 'elevated',
      offlineProxySettings: {
        proxyPorts: [3128, 8081, 9000],
        allowLocalBinding: true,
      },
    })).resolves.toMatchObject({ status: 'ready' })
    expect(inspectHelper).toHaveBeenCalledOnce()
  })

  it.each([
    'marker_invalid',
    'marker_ownership_mismatch',
    'unowned_object_collision',
    'control_directory_unsafe',
    'control_acl_invalid',
  ])('classifies %s as manual recovery and never starts automatic setup', async (issueCode) => {
    const runSelfTest = vi.fn()
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => ({
        schemaVersion: 1,
        ok: true,
        ready: false,
        errorCode: null,
        issueCodes: [issueCode],
      }),
      runSelfTest,
    })
    await expect(service.start({
      implementation: 'elevated',
      privateDesktop: true,
    }).completion).resolves.toEqual({
      status: 'failed',
      readiness: {
        implementation: 'elevated',
        status: 'manual_recovery_required',
        issueCodes: [issueCode],
      },
      errorCode: 'windows_command_sandbox_manual_recovery_required',
    })
    expect(runSelfTest).not.toHaveBeenCalled()
  })

  it('preserves allowlisted native setup diagnostics from a failed self-test', async () => {
    const runSelfTest = vi.fn(async () => {
      throw Object.assign(new Error('runtime_sandbox_setup_unavailable'), {
        reasonCode: 'runtime_sandbox_setup_unavailable',
        windowsErrorCode: 5,
        setupIssueCodes: ['unowned_object_collision'],
      })
    })
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => ({
        schemaVersion: 1,
        ok: true,
        ready: false,
        errorCode: null,
        issueCodes: ['marker_missing'],
      }),
      runSelfTest,
    })
    await expect(service.start({
      implementation: 'elevated',
      privateDesktop: true,
    }).completion).resolves.toEqual({
      status: 'failed',
      readiness: {
        implementation: 'elevated',
        status: 'manual_recovery_required',
        issueCodes: ['marker_missing', 'unowned_object_collision'],
      },
      errorCode: 'runtime_sandbox_setup_unavailable',
      windowsErrorCode: 5,
    })
    expect(runSelfTest).toHaveBeenCalledOnce()
  })

  it('retains setup error diagnostics and does not misclassify them as manual recovery', async () => {
    const runSelfTest = vi.fn(async () => {
      throw Object.assign(new Error('runtime_sandbox_setup_unavailable'), {
        reasonCode: 'runtime_sandbox_setup_unavailable',
        setupIssueCodes: ['account_validation_failed'],
      })
    })
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => ({
        schemaVersion: 1,
        ok: true,
        ready: false,
        errorCode: null,
        issueCodes: ['marker_missing'],
      }),
      runSelfTest,
    })
    await expect(service.start({
      implementation: 'elevated',
      privateDesktop: true,
    }).completion).resolves.toEqual({
      status: 'failed',
      readiness: {
        implementation: 'elevated',
        status: 'unavailable',
        issueCodes: ['account_validation_failed', 'marker_missing'],
      },
      errorCode: 'runtime_sandbox_setup_unavailable',
    })
  })

  it('keeps a fresh manual-recovery inspection above transient terminal diagnostics', async () => {
    let inspection = 0
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => ({
        schemaVersion: 1,
        ok: true,
        ready: false,
        errorCode: null,
        issueCodes: [inspection++ === 0 ? 'marker_missing' : 'control_acl_invalid'],
      }),
      runSelfTest: async () => {
        throw Object.assign(new Error('runtime_sandbox_setup_failed'), {
          reasonCode: 'runtime_sandbox_setup_failed',
          setupIssueCodes: ['account_validation_failed'],
        })
      },
    })

    await expect(service.start({
      implementation: 'elevated',
      privateDesktop: true,
    }).completion).resolves.toEqual({
      status: 'failed',
      readiness: {
        implementation: 'elevated',
        status: 'manual_recovery_required',
        issueCodes: ['account_validation_failed', 'control_acl_invalid'],
      },
      errorCode: 'runtime_sandbox_setup_failed',
    })
  })

  it('does not downgrade an unavailable fresh inspection to marker missing', async () => {
    let inspection = 0
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => {
        if (inspection++ > 0) throw new Error('sandbox_readiness_unavailable')
        return {
          schemaVersion: 1,
          ok: true,
          ready: false,
          errorCode: null,
          issueCodes: ['marker_missing'],
        }
      },
      runSelfTest: async () => {
        throw Object.assign(new Error('runtime_sandbox_setup_not_ready'), {
          setupIssueCodes: ['marker_missing'],
        })
      },
    })

    await expect(service.start({
      implementation: 'elevated',
      privateDesktop: true,
    }).completion).resolves.toEqual({
      status: 'failed',
      readiness: {
        implementation: 'elevated',
        status: 'unavailable',
        issueCodes: ['marker_missing', 'sandbox_readiness_unavailable'],
      },
      errorCode: 'runtime_sandbox_setup_not_ready',
    })
  })

  it('treats owner SID lookup failure as transient unavailable without running setup', async () => {
    const runSelfTest = vi.fn()
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => ({
        schemaVersion: 1,
        ok: true,
        ready: false,
        errorCode: null,
        issueCodes: ['owner_sid_unavailable'],
      }),
      runSelfTest,
    })
    await expect(service.start({
      implementation: 'elevated',
      privateDesktop: true,
    }).completion).resolves.toEqual({
      status: 'failed',
      readiness: {
        implementation: 'elevated',
        status: 'unavailable',
        issueCodes: ['owner_sid_unavailable'],
      },
      errorCode: 'windows_command_sandbox_readiness_unavailable',
    })
    expect(runSelfTest).not.toHaveBeenCalled()
  })

  it('singleflights the fixed Host self-test and does not retry a failed logon', async () => {
    const failure = Object.assign(new Error('runtime_sandbox_runner_logon_failed'), {
      windowsErrorCode: 1385,
    })
    const runSelfTest = vi.fn(async () => {
      throw failure
    })
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      runSelfTest,
    })
    const first = service.start({ implementation: 'unelevated', privateDesktop: true })
    const second = service.start({ implementation: 'unelevated', privateDesktop: true })
    expect(second).toBe(first)
    await expect(first.completion).resolves.toEqual({
      status: 'failed',
      readiness: {
        implementation: 'unelevated',
        status: 'ready',
        issueCodes: [],
      },
      errorCode: 'runtime_sandbox_runner_logon_failed',
      windowsErrorCode: 1385,
    })
    expect(runSelfTest).toHaveBeenCalledTimes(1)
  })

  it('singleflights concurrent pre-dispatch readiness after independent read-only probes', async () => {
    let ready = false
    let releaseSelfTest: (() => void) | undefined
    const selfTestGate = new Promise<void>((resolve) => {
      releaseSelfTest = resolve
    })
    const runSelfTest = vi.fn(async () => {
      await selfTestGate
      ready = true
    })
    const inspectHelper = vi.fn(async () => ({
      schemaVersion: 1,
      ok: true,
      ready,
      errorCode: null,
      issueCodes: ready ? [] : ['marker_missing'],
    }))
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper,
      runSelfTest,
    })

    const first = service.ensure({ implementation: 'elevated', privateDesktop: true })
    const second = service.ensure({ implementation: 'elevated', privateDesktop: true })
    await vi.waitFor(() => expect(runSelfTest).toHaveBeenCalledTimes(1))
    releaseSelfTest?.()

    await expect(Promise.all([first, second])).resolves.toEqual([
      {
        status: 'ready',
        readiness: { implementation: 'elevated', status: 'ready', issueCodes: [] },
      },
      {
        status: 'ready',
        readiness: { implementation: 'elevated', status: 'ready', issueCodes: [] },
      },
    ])
    expect(runSelfTest).toHaveBeenCalledTimes(1)
  })

  it('singleflights machine provisioning across private and shared desktop validation', async () => {
    let ready = false
    let releaseProvisioning: (() => void) | undefined
    const provisioningGate = new Promise<void>((resolve) => {
      releaseProvisioning = resolve
    })
    const runSelfTest = vi.fn(async () => {
      if (!ready) {
        await provisioningGate
        ready = true
      }
    })
    const inspectHelper = vi.fn(async () => ({
      schemaVersion: 1,
      ok: true,
      ready,
      errorCode: null,
      issueCodes: ready ? [] : ['marker_missing'],
    }))
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper,
      runSelfTest,
    })

    const privateDesktop = service.start({ implementation: 'elevated', privateDesktop: true })
    const sharedDesktop = service.start({ implementation: 'elevated', privateDesktop: false })
    await vi.waitFor(() => expect(runSelfTest).toHaveBeenCalledTimes(1))
    releaseProvisioning?.()

    await expect(Promise.all([privateDesktop.completion, sharedDesktop.completion])).resolves.toEqual([
      {
        status: 'ready',
        readiness: { implementation: 'elevated', status: 'ready', issueCodes: [] },
      },
      {
        status: 'ready',
        readiness: { implementation: 'elevated', status: 'ready', issueCodes: [] },
      },
    ])
    expect(runSelfTest).toHaveBeenCalledTimes(2)
    expect(runSelfTest).toHaveBeenCalledWith({ implementation: 'elevated', privateDesktop: true })
    expect(runSelfTest).toHaveBeenCalledWith({ implementation: 'elevated', privateDesktop: false })
  })

  it('fails closed on malformed readiness output', async () => {
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => ({
        schemaVersion: 1,
        ok: true,
        ready: true,
        errorCode: null,
        issueCodes: [],
        detail: 'unknown fields are not part of the authenticated projection',
      }),
    })
    await expect(service.inspect({ implementation: 'elevated' })).resolves.toEqual({
      implementation: 'elevated',
      status: 'unavailable',
      issueCodes: ['windows_command_sandbox_readiness_output_invalid'],
    })
  })

  it.each([
    {
      schemaVersion: 1,
      ok: true,
      ready: false,
      errorCode: null,
      issueCodes: ['unknown_issue'],
    },
    {
      schemaVersion: 1,
      ok: true,
      ready: false,
      errorCode: 'io_failed',
      issueCodes: ['marker_missing'],
    },
    {
      schemaVersion: 1,
      ok: true,
      ready: false,
      errorCode: null,
      issueCodes: ['setup_incomplete', 'marker_missing'],
    },
  ])('rejects invalid inspect protocol combinations without projecting them', async (output) => {
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => output,
    })
    await expect(service.inspect({ implementation: 'elevated' })).resolves.toEqual({
      implementation: 'elevated',
      status: 'unavailable',
      issueCodes: ['windows_command_sandbox_readiness_output_invalid'],
    })
  })

  it('projects a known helper failure without leaking helper detail', async () => {
    const service = createWindowsCommandSandboxSetupService({
      platform: 'win32',
      pathResolver: fakePathResolver(),
      inspectHelper: async () => ({
        schemaVersion: 1,
        ok: false,
        ready: false,
        errorCode: 'io_failed',
        issueCodes: [],
      }),
    })
    await expect(service.inspect({ implementation: 'elevated' })).resolves.toEqual({
      implementation: 'elevated',
      status: 'unavailable',
      issueCodes: ['io_failed'],
    })
  })
})

const NATIVE_ROOT = path.win32.join('C:\\HBS', 'native')
const RUNNER_PATH = path.win32.join(NATIVE_ROOT, 'hbs-runtime-command-runner.exe')
const PROTECTED_BIN_ROOT = windowsCommandSandboxProtectedBinRoot(defaultWindowsSandboxStateRoot())
const PROTECTED_RUNNER_PATH = path.win32.join(
  PROTECTED_BIN_ROOT,
  'a'.repeat(64),
  'hbs-runtime-command-runner.exe',
)

function fakePathResolver(): RuntimeCommandBrokerPathResolver {
  return {
    resolveWorkerPath: () => path.win32.join(NATIVE_ROOT, 'hbs-runtime-command-broker.exe'),
    resolvePipeName: () => '\\\\.\\pipe\\unused',
    resolveReceiptPath: () => path.win32.join('C:\\HBS', 'unused.json'),
    prepareWorkerPath: async () => fakeAuthority(),
    revalidateWorkerPath: async () => undefined,
    prepareProtectedRunner: async () => fakeProtectedRunnerAuthority(),
  }
}

function fakeProtectedRunnerAuthority(): WindowsCommandSandboxProtectedRunnerAuthority {
  return {
    binRoot: PROTECTED_BIN_ROOT,
    runnerPath: PROTECTED_RUNNER_PATH,
    runnerSha256: 'a'.repeat(64),
    expectedRunnerIdentity: {
      volumeSerialNumber: '1'.repeat(16),
      fileId: '2'.repeat(32),
      linkCount: 1,
      sha256: 'a'.repeat(64),
      byteLength: 1_024,
    },
  }
}

function fakeAuthority(): RuntimeCommandBrokerWorkerAuthority {
  return {
    runnerPath: RUNNER_PATH,
    runnerSha256: 'a'.repeat(64),
    setupPath: path.win32.join(NATIVE_ROOT, 'hbs-windows-sandbox-setup.exe'),
    setupSha256: 'b'.repeat(64),
  } as RuntimeCommandBrokerWorkerAuthority
}

describe.runIf(process.platform === 'win32')('Windows command sandbox protected runner', () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts')
  let runDirectory = ''

  function createFixture(root: string, bytes: Buffer) {
    const hbsRoot = path.join(root, 'HongBaoShu')
    const stateRoot = path.join(hbsRoot, 'windows-sandbox')
    const sourceRoot = path.join(root, 'native-source')
    const sourceRunnerPath = path.join(sourceRoot, 'hbs-runtime-command-runner.exe')
    mkdirSync(sourceRoot, { recursive: true })
    writeFileSync(sourceRunnerPath, bytes)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    return {
      bytes,
      hbsRoot,
      stateRoot,
      sha256,
      input: { stateRoot, sourceRunnerPath, expectedRunnerSha256: sha256 },
    }
  }

  beforeEach(() => {
    mkdirSync(artifactRoot, { recursive: true })
    runDirectory = mkdtempSync(path.join(artifactRoot, 'protected-runner-'))
  })

  afterEach(async () => {
    if (!runDirectory) return
    const target = path.resolve(runDirectory)
    if (path.dirname(target) !== artifactRoot) throw new Error('Unexpected protected-runner fixture cleanup target')
    await rm(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    runDirectory = ''
  }, 30_000)

  it('atomically materializes, reuses, and converges concurrent writers on a digest-addressed runner outside state', async () => {
    const fixture = createFixture(path.join(runDirectory, 'reuse'), Buffer.from('runner-v1'))
    const first = await prepareWindowsCommandSandboxProtectedRunner(fixture.input)
    const second = await prepareWindowsCommandSandboxProtectedRunner(fixture.input)

    expect(first.binRoot).toBe(path.join(fixture.hbsRoot, 'windows-sandbox-bin'))
    expect(first.runnerPath).toBe(path.join(first.binRoot, fixture.sha256, 'hbs-runtime-command-runner.exe'))
    expect(first.runnerPath.startsWith(`${fixture.stateRoot}${path.sep}`)).toBe(false)
    expect(readFileSync(first.runnerPath)).toEqual(fixture.bytes)
    expect(second).toEqual(first)
    expect(readdirSync(path.dirname(first.runnerPath)).filter((name) => name.startsWith('.hbs-runner-'))).toEqual([])

    const concurrent = createFixture(path.join(runDirectory, 'concurrent'), Buffer.from('runner-v2'))
    const authorities = await Promise.all(Array.from({ length: 4 }, () => prepareWindowsCommandSandboxProtectedRunner(concurrent.input)))
    expect(new Set(authorities.map((authority) => authority.runnerPath)).size).toBe(1)
    expect(new Set(authorities.map((authority) => authority.expectedRunnerIdentity.fileId)).size).toBe(1)
    expect(readFileSync(authorities[0]!.runnerPath)).toEqual(concurrent.bytes)
    expect(readdirSync(path.dirname(authorities[0]!.runnerPath)).filter((name) => name.startsWith('.hbs-runner-'))).toEqual([])
  })

  it('waits through a transient two-link window and fails closed on persistent extra links, corrupt destinations, or source drift', async () => {
    const transient = createFixture(path.join(runDirectory, 'publication-window'), Buffer.from('runner-v2b'))
    const first = await prepareWindowsCommandSandboxProtectedRunner(transient.input)
    const transientLink = path.join(path.dirname(first.runnerPath), '.publisher-link')
    linkSync(first.runnerPath, transientLink)
    expect(statSync(first.runnerPath).nlink).toBe(2)
    const releasePublisher = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        try { unlinkSync(transientLink); resolve() } catch (error) { reject(error) }
      }, 75)
    })
    try {
      expect(await prepareWindowsCommandSandboxProtectedRunner(transient.input)).toEqual(first)
    } finally {
      await releasePublisher
    }

    const persistent = createFixture(path.join(runDirectory, 'persistent-link'), Buffer.from('runner-v2c'))
    const persistentAuth = await prepareWindowsCommandSandboxProtectedRunner(persistent.input)
    const unexpectedLink = path.join(path.dirname(persistentAuth.runnerPath), '.unexpected-link')
    linkSync(persistentAuth.runnerPath, unexpectedLink)
    try {
      await expect(prepareWindowsCommandSandboxProtectedRunner(persistent.input))
        .rejects.toThrow('windows_command_sandbox_protected_runner_file_invalid')
    } finally {
      unlinkSync(unexpectedLink)
    }

    const corrupt = createFixture(path.join(runDirectory, 'corrupt'), Buffer.from('runner-v3'))
    const destination = path.join(windowsCommandSandboxProtectedBinRoot(corrupt.stateRoot), corrupt.sha256, 'hbs-runtime-command-runner.exe')
    mkdirSync(path.dirname(destination), { recursive: true })
    writeFileSync(destination, Buffer.from('tampered'))
    await expect(prepareWindowsCommandSandboxProtectedRunner(corrupt.input))
      .rejects.toThrow('windows_command_sandbox_protected_runner_digest_mismatch')
    expect(readFileSync(destination)).toEqual(Buffer.from('tampered'))

    const mismatch = createFixture(path.join(runDirectory, 'source-mismatch'), Buffer.from('runner-v4'))
    await expect(prepareWindowsCommandSandboxProtectedRunner({ ...mismatch.input, expectedRunnerSha256: '0'.repeat(64) }))
      .rejects.toThrow('windows_command_sandbox_protected_runner_source_changed')
    const versionRoot = path.join(windowsCommandSandboxProtectedBinRoot(mismatch.stateRoot), '0'.repeat(64))
    expect(readdirSync(versionRoot).filter((name) => name.startsWith('.hbs-runner-'))).toEqual([])
  })
})

describe.runIf(process.platform === 'win32')('managed native runtime bundle', () => {
  interface NativeRuntimeArtifactPlan {
    component: string
    componentVersion: string
    binName?: string
    fileName: string
    sourcePath: string
    destinationPath: string
  }
  interface NativeRuntimeBuildPlan {
    platform: string
    arch: 'x64' | 'arm64'
    cargoExecutable: string
    cargoArguments: string[]
    manifestPath: string
    artifacts: NativeRuntimeArtifactPlan[]
    sourcePath: string
    destinationPath: string
    runnerSourcePath: string
    runnerDestinationPath: string
    setupSourcePath: string
    setupDestinationPath: string
    brokerManifestDestinationPath: string
  }
  interface NativeRuntimeBundleManifest {
    schemaVersion: number
    bundleVersion: string
    arch: string
    provenanceRef: string
    artifacts: Array<{ component: string; componentVersion: string; fileName: string; sha256: string }>
  }
  interface NativeRuntimeBuildScript {
    createBuildPlan(input: { platform: string; arch: 'x64' | 'arm64'; hostArch: 'x64' | 'arm64'; homeDirectory: string }): NativeRuntimeBuildPlan
    createNativeRuntimeBundleManifest(plan: NativeRuntimeBuildPlan, bytes: Record<string, Buffer>): NativeRuntimeBundleManifest
  }
  interface NativeRuntimeEnsureScript {
    computeNativeRuntimeSourceFingerprint(fsImpl?: typeof fileSystem): string
    inspectNativeRuntimeBundle(plan: NativeRuntimeBuildPlan, fsImpl: typeof fileSystem): { manifestSha256: string; artifactSha256: Readonly<Record<string, string>> }
    inspectNativeRuntimePlan(plan: NativeRuntimeBuildPlan, options: {
      fsImpl: typeof fileSystem
      spawnSyncImpl: (executablePath: string, args: readonly string[], options: unknown) => unknown
      sourceFingerprint: string
      requireState: boolean
    }): { status: 'ready' | 'stale' | 'skipped'; reasonCode?: string }
  }
  interface ComputerUseSidecarBuildScript {
    computeComputerUseSidecarSourceFingerprint(fsImpl?: typeof fileSystem): string
  }

  const requireModule = createRequire(import.meta.url)
  const buildScript = requireModule(path.resolve('scripts/build/build-runtime-command-broker.cjs')) as NativeRuntimeBuildScript
  const ensureScript = requireModule(path.resolve('scripts/build/ensure-native-runtime.cjs')) as NativeRuntimeEnsureScript
  const sidecarBuildScript = requireModule(path.resolve('scripts/build/build-computer-use-sidecar.cjs')) as ComputerUseSidecarBuildScript
  const artifactFileNames = ['hbs-runtime-command-broker.exe', 'hbs-runtime-command-runner.exe', 'hbs-windows-sandbox-setup.exe', 'conpty.dll', 'OpenConsole.exe'] as const
  const artifactRoot = path.resolve('.tmp/test-artifacts')
  let runDirectory = ''

  function createPortableExecutable(arch: 'x64' | 'arm64', discriminator: number): Buffer {
    const bytes = Buffer.alloc(512)
    bytes.write('MZ', 0, 'binary')
    bytes.writeUInt32LE(0x80, 0x3c)
    bytes.write('PE\0\0', 0x80, 'binary')
    bytes.writeUInt16LE(arch === 'x64' ? 0x8664 : 0xaa64, 0x84)
    bytes.writeUInt32LE(discriminator, 0xa0)
    return bytes
  }

  function createTemporaryPlan(root: string, arch: 'x64' | 'arm64' = 'x64') {
    const initial = buildScript.createBuildPlan({ platform: 'win32', arch, hostArch: arch, homeDirectory: 'C:\\Users\\hbs-native-bundle-test' })
    const artifacts = initial.artifacts.map((artifact) => ({ ...artifact, destinationPath: path.join(root, artifact.fileName) }))
    return {
      ...initial,
      artifacts,
      destinationPath: artifacts[0]!.destinationPath,
      runnerDestinationPath: artifacts[1]!.destinationPath,
      setupDestinationPath: artifacts[2]!.destinationPath,
      brokerManifestDestinationPath: path.join(root, 'hbs-runtime-command-broker.manifest.json'),
    }
  }

  function writeValidBundle(plan: NativeRuntimeBuildPlan, artifactArchitectures: readonly ('x64' | 'arm64')[] = [plan.arch, plan.arch, plan.arch, plan.arch]) {
    mkdirSync(path.dirname(plan.destinationPath), { recursive: true })
    const bytes: Record<string, Buffer> = {}
    for (const [index, artifact] of plan.artifacts.entries()) {
      const artifactBytes = createPortableExecutable(artifactArchitectures[index] ?? plan.arch, index + 1)
      bytes[artifact.fileName] = artifactBytes
      writeFileSync(artifact.destinationPath, artifactBytes)
    }
    const manifest = buildScript.createNativeRuntimeBundleManifest(plan, bytes)
    writeFileSync(plan.brokerManifestDestinationPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    return { bytes, manifest }
  }

  beforeEach(() => {
    mkdirSync(artifactRoot, { recursive: true })
    runDirectory = mkdtempSync(path.join(artifactRoot, 'native-runtime-bundle-'))
  })

  afterEach(async () => {
    if (!runDirectory) return
    const target = path.resolve(runDirectory)
    if (path.dirname(target) !== artifactRoot) throw new Error('Unexpected native-bundle fixture cleanup target')
    await fileSystem.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    runDirectory = ''
  })

  it('verifies build plan, per-artifact digests, settled digest cache, and packaged bundle layout', async () => {
    const plan = createTemporaryPlan(path.join(runDirectory, 'verified'))
    expect(plan.cargoArguments.filter((argument) => argument === '--bin')).toHaveLength(3)
    const { bytes, manifest } = writeValidBundle(plan)
    expect(manifest).toMatchObject({ schemaVersion: 2, bundleVersion: 'hbs-runtime-command-bundle 0.1.0-s15', arch: 'x64' })
    expect(manifest.artifacts.map((artifact) => artifact.fileName)).toEqual(artifactFileNames)
    expect(() => buildScript.createNativeRuntimeBundleManifest({ ...plan, artifacts: plan.artifacts.slice(0, 1) }, {})).toThrow(/bundle manifest input is invalid/)

    await new Promise((resolve) => setTimeout(resolve, 130))
    const authority = await verifyRuntimeCommandBrokerWorker(plan.destinationPath, 'x64')
    expect(authority).toMatchObject({
      runnerPath: fileSystem.realpathSync(plan.runnerDestinationPath),
      setupPath: fileSystem.realpathSync(plan.setupDestinationPath),
      bundleVersion: 'hbs-runtime-command-bundle 0.1.0-s15',
      runnerSha256: createHash('sha256').update(bytes['hbs-runtime-command-runner.exe']!).digest('hex'),
      setupSha256: createHash('sha256').update(bytes['hbs-windows-sandbox-setup.exe']!).digest('hex'),
    })
    expect(authority.runnerIdentity.nlink).toBe(1)
    expect(authority.setupIdentity.nlink).toBe(1)
    expect(await verifyRuntimeCommandBrokerWorker(plan.destinationPath, 'x64', { expectedAuthority: authority })).toEqual(authority)
    await expect(verifyRuntimeCommandBrokerWorker(plan.destinationPath, 'x64', {
      expectedAuthority: { ...authority, setupSha256: '0'.repeat(64) },
    })).rejects.toThrow(/authority changed before spawn/)

    writeFileSync(plan.runnerDestinationPath, createPortableExecutable('x64', 77))
    await expect(verifyRuntimeCommandBrokerWorker(plan.destinationPath, 'x64')).rejects.toThrow(/digest/)

    const authorityBase = path.join(runDirectory, 'packaged', 'resources')
    const packagedPlan = createTemporaryPlan(path.join(authorityBase, 'runtime-command-broker', 'win32-x64'))
    writeValidBundle(packagedPlan)
    const packagedAuthority = await verifyRuntimeCommandBrokerWorker(packagedPlan.destinationPath, 'x64', { source: 'packaged', packagedAuthorityBase: authorityBase })
    expect(packagedAuthority.source).toBe('packaged')
    expect(packagedAuthority.packagedAuthorityBaseIdentity?.realPath.toLowerCase()).toBe(authorityBase.toLowerCase())
    expect(packagedAuthority.userTerminalComponents).toHaveLength(2)
  })

  it('rejects legacy manifests, mixed architectures, multi-link artifacts, and tampered user-terminal components', async () => {
    const legacyPlan = createTemporaryPlan(path.join(runDirectory, 'legacy'))
    const { bytes } = writeValidBundle(legacyPlan)
    writeFileSync(legacyPlan.brokerManifestDestinationPath, JSON.stringify({
      schemaVersion: 1, component: 'runtime-command-broker', componentVersion: 'hbs-runtime-command-broker 0.1.4-s21', arch: 'x64',
      sha256: createHash('sha256').update(bytes['hbs-runtime-command-broker.exe']!).digest('hex'),
    }))
    await expect(verifyRuntimeCommandBrokerWorker(legacyPlan.destinationPath, 'x64')).rejects.toThrow(/identity manifest is invalid/)

    const mixedPlan = createTemporaryPlan(path.join(runDirectory, 'mixed-arch'))
    writeValidBundle(mixedPlan, ['x64', 'x64', 'arm64'])
    await expect(verifyRuntimeCommandBrokerWorker(mixedPlan.destinationPath, 'x64')).rejects.toThrow(/windows-sandbox-setup PE machine does not match x64/)

    const hardLinkPlan = createTemporaryPlan(path.join(runDirectory, 'hard-link'))
    writeValidBundle(hardLinkPlan)
    linkSync(hardLinkPlan.runnerDestinationPath, path.join(path.dirname(hardLinkPlan.runnerDestinationPath), 'runner-alias.exe'))
    await expect(verifyRuntimeCommandBrokerWorker(hardLinkPlan.destinationPath, 'x64')).rejects.toThrow(/worker authority is invalid/)

    for (const fileName of ['conpty.dll', 'OpenConsole.exe'] as const) {
      const plan = createTemporaryPlan(path.join(runDirectory, `vendor-${fileName}`))
      writeValidBundle(plan)
      const authority = await verifyRuntimeCommandBrokerWorker(plan.destinationPath, 'x64')
      const artifact = path.join(path.dirname(plan.destinationPath), fileName)
      fileSystem.unlinkSync(artifact)
      await expect(verifyRuntimeCommandBrokerWorker(plan.destinationPath, 'x64')).rejects.toThrow()
      writeFileSync(artifact, createPortableExecutable('x64', 99))
      await expect(verifyRuntimeCommandBrokerWorker(plan.destinationPath, 'x64')).rejects.toThrow(/digest/)
      writeValidBundle(plan)
      await expect(verifyRuntimeCommandBrokerWorker(plan.destinationPath, 'x64', { expectedAuthority: authority })).rejects.toThrow(/authority changed/)
      linkSync(artifact, path.join(path.dirname(artifact), `alias-${fileName}`))
      await expect(verifyRuntimeCommandBrokerWorker(plan.destinationPath, 'x64')).rejects.toThrow(/authority is invalid/)
    }
  })

  it('enforces readiness schema, executable contract probes, and live source fingerprints', () => {
    const plan = createTemporaryPlan(path.join(runDirectory, 'contract-probes'))
    const { bytes } = writeValidBundle(plan)
    expect(ensureScript.inspectNativeRuntimeBundle(plan, fileSystem).artifactSha256).toEqual(
      Object.fromEntries(artifactFileNames.map((fileName) => [fileName, createHash('sha256').update(bytes[fileName]!).digest('hex')])),
    )
    expect(() => ensureScript.inspectNativeRuntimeBundle({ ...plan, artifacts: plan.artifacts.slice(0, 1) }, fileSystem)).toThrow(/native_runtime_plan_invalid/)

    const contracts = new Map<string, Record<string, unknown>>([
      ['hbs-runtime-command-broker.exe', { component: 'runtime-command-broker', componentVersion: 'hbs-runtime-command-broker 0.1.4-s22', protocolVersion: 1, bootstrapProtocolVersion: 15 }],
      ['hbs-runtime-command-runner.exe', { component: 'windows-sandbox-runner', componentVersion: 'hbs-runtime-command-runner 0.1.0-s10', protocolVersion: 7 }],
      ['hbs-windows-sandbox-setup.exe', { component: 'windows-sandbox-setup', componentVersion: 'hbs-windows-sandbox-setup 0.1.0-s3', protocolVersion: 1 }],
    ])
    const spawnSyncImpl = vi.fn((executablePath: string, args: readonly string[]) => ({
      status: 0, stdout: JSON.stringify(contracts.get(path.win32.basename(executablePath))), stderr: '', args,
    }))
    expect(ensureScript.inspectNativeRuntimePlan(plan, { fsImpl: fileSystem, spawnSyncImpl, sourceFingerprint: '1'.repeat(64), requireState: false }).status).toBe('ready')
    expect(spawnSyncImpl).toHaveBeenCalledTimes(3)
    expect(spawnSyncImpl.mock.calls.every(([, args]) => args.length === 1 && args[0] === '--runtime-contract')).toBe(true)

    contracts.set('hbs-windows-sandbox-setup.exe', { component: 'wrong-setup', componentVersion: 'hbs-windows-sandbox-setup 0.1.0-s3', protocolVersion: 1 })
    expect(ensureScript.inspectNativeRuntimePlan(plan, { fsImpl: fileSystem, spawnSyncImpl, sourceFingerprint: '1'.repeat(64), requireState: false })).toMatchObject({
      status: 'stale', reasonCode: 'native_runtime_setup_contract_mismatch',
    })
    expect(ensureScript.computeNativeRuntimeSourceFingerprint()).toMatch(/^[a-f0-9]{64}$/u)
    expect(sidecarBuildScript.computeComputerUseSidecarSourceFingerprint()).toMatch(/^[a-f0-9]{64}$/u)
  })
})

describe('Windows sandbox real-OS smoke launcher', () => {
  interface WindowsSandboxSmokeOptions {
    readonly platform?: NodeJS.Platform
    readonly arch?: NodeJS.Architecture
    readonly acceptPersistentHostChanges?: boolean
    readonly exists?: (filePath: string) => boolean
    readonly ensure?: () => unknown
    readonly run?: (files: readonly string[]) => number
  }
  const requireModule = createRequire(import.meta.url)
  const smokeModule = requireModule(path.resolve('scripts/smoke/run-windows-sandbox-smoke.cjs')) as {
    readonly runWindowsSandboxSmoke: (options?: WindowsSandboxSmokeOptions) => number
  }
  const originalOptIn = process.env.HBS_WINDOWS_SANDBOX_OS_SMOKE

  beforeEach(() => {
    delete process.env.HBS_WINDOWS_SANDBOX_OS_SMOKE
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    if (originalOptIn === undefined) delete process.env.HBS_WINDOWS_SANDBOX_OS_SMOKE
    else process.env.HBS_WINDOWS_SANDBOX_OS_SMOKE = originalOptIn
    vi.restoreAllMocks()
  })

  it('enforces platform, architecture, persistent-host consent, artifact availability, and spec routing', () => {
    const ensure = vi.fn()
    const run = vi.fn(() => 17)
    expect(smokeModule.runWindowsSandboxSmoke({ platform: 'linux', arch: 'x64', ensure, run })).toBe(0)
    expect(ensure).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()

    expect(() => smokeModule.runWindowsSandboxSmoke({ platform: 'win32', arch: 'ia32', ensure })).toThrow('Windows sandbox smoke does not support architecture: ia32')
    expect(() => smokeModule.runWindowsSandboxSmoke({ platform: 'win32', arch: 'x64', ensure, exists: () => true, run })).toThrow(/requires --accept-persistent-host-changes before any build or test/u)
    expect(() => smokeModule.runWindowsSandboxSmoke({ platform: 'win32', arch: 'x64', acceptPersistentHostChanges: true, ensure, exists: () => false, run })).toThrow('Windows sandbox smoke artifact is unavailable')
    expect(process.env.HBS_WINDOWS_SANDBOX_OS_SMOKE).toBeUndefined()

    ensure.mockClear()
    const exists = vi.fn((filePath: string) => !filePath.endsWith('hbs-network-proxy-host.exe'))
    expect(smokeModule.runWindowsSandboxSmoke({ platform: 'win32', arch: 'x64', acceptPersistentHostChanges: true, ensure, exists, run })).toBe(17)
    expect(ensure).toHaveBeenCalledOnce()
    expect(run).toHaveBeenCalledWith(['electron/services/tools/runtime-command/runtime-command-windows-sandbox-smoke.spec.ts'])
    expect(process.env.HBS_WINDOWS_SANDBOX_OS_SMOKE).toBe('1')
  })
})
