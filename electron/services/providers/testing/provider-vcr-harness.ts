// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import {
  RecoveryPolicyError,
  createVcrReplayMismatchRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'

export type ProviderVcrMode = 'off' | 'record' | 'replay' | 'verify' | 'update'

export interface RuntimeVcrJsonOptions<T> {
  namespace: string
  operation: string
  request: Record<string, unknown>
  provider?: string
  model?: string
  create: () => T
}

export interface RuntimeVcrStreamOptions<T> {
  namespace: string
  operation: string
  request: Record<string, unknown>
  provider?: string
  model?: string
  create: () => AsyncIterable<T>
}

export interface ProviderVcrOptions {
  provider?: string
  model?: string
  operation: string
  request: Record<string, unknown>
  create: () => Promise<unknown>
}

interface ProviderVcrFixture {
  version: 1
  kind: 'hongbaoshu.vcr'
  id: string
  namespace: string
  provider?: string
  model?: string
  operation: string
  requestHash: string
  request: unknown
  response:
    | { type: 'stream'; chunks: unknown[] }
    | { type: 'json'; value: unknown }
}

const PROVIDER_VCR_VERSION = 1
const PROVIDER_VCR_KIND = 'hongbaoshu.vcr'

function normalizeMode(value: string | undefined): ProviderVcrMode {
  const mode = value?.trim().toLowerCase()
  return mode === 'record' || mode === 'replay' || mode === 'verify' || mode === 'update' ? mode : 'off'
}

export function getProviderVcrMode(): ProviderVcrMode {
  return normalizeMode(process.env.HBS_VCR_MODE ?? process.env.HONGBAOSHU_VCR_MODE)
}

function getProviderVcrDirectory() {
  const configured = process.env.HBS_VCR_DIR ?? process.env.HONGBAOSHU_VCR_DIR
  return configured?.trim()
    ? path.resolve(configured)
    : path.join(process.cwd(), '.hongbaoshu', 'vcr-fixtures', 'provider')
}

function envFlag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

export function isProviderVcrReplayRequired(): boolean {
  return envFlag('HBS_VCR_REQUIRE_REPLAY')
    || envFlag('HONGBAOSHU_VCR_REQUIRE_REPLAY')
    || envFlag('HBS_VCR_CI')
}

function getProviderVcrWorkspaceRoot() {
  const configured = process.env.HBS_VCR_WORKSPACE_ROOT
    ?? process.env.HONGBAOSHU_VCR_WORKSPACE_ROOT
  return path.resolve(configured?.trim() || process.cwd())
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value))
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue)
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  return Object.keys(value as Record<string, unknown>)
    .sort()
    .reduce<Record<string, unknown>>((memo, key) => {
      memo[key] = stableValue((value as Record<string, unknown>)[key])
      return memo
    }, {})
}

function normalizePathLikeText(value: string) {
  return value.replace(/\\/g, '/')
}

function replaceAllText(value: string, search: string, replacement: string) {
  return search ? value.split(search).join(replacement) : value
}

function pathTokenReplacements(): Array<{ placeholder: string; value: string }> {
  const workspaceRoot = normalizePathLikeText(getProviderVcrWorkspaceRoot())
  const home = normalizePathLikeText(os.homedir())
  return [
    { placeholder: '[VCR_WORKSPACE]', value: workspaceRoot },
    { placeholder: '[VCR_HOME]', value: home },
  ]
    .filter((item) => item.value.length > 2)
    .sort((left, right) => right.value.length - left.value.length)
}

function dehydrateText(value: string): string {
  const pathStable = pathTokenReplacements().reduce(
    (memo, item) => replaceAllText(memo, item.value, item.placeholder),
    normalizePathLikeText(value),
  )
  return pathStable
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, '[UUID]')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z\b/g, '[TIMESTAMP]')
    .replace(/\b\d{10,13}\b/g, '[NUM]')
}

function hydrateText(value: string): string {
  return pathTokenReplacements()
    .reduce((memo, item) => replaceAllText(memo, item.placeholder, item.value), value)
    .replace(/\[UUID\]/g, () => randomUUID())
}

export function dehydrateProviderVcrValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return dehydrateText(value)
  }
  if (Array.isArray(value)) {
    return value.map(dehydrateProviderVcrValue)
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  return Object.keys(value as Record<string, unknown>)
    .sort()
    .reduce<Record<string, unknown>>((memo, key) => {
      memo[key] = dehydrateProviderVcrValue((value as Record<string, unknown>)[key])
      return memo
    }, {})
}

function hydrateProviderVcrValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return hydrateText(value)
  }
  if (Array.isArray(value)) {
    return value.map(hydrateProviderVcrValue)
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  return Object.keys(value as Record<string, unknown>).reduce<Record<string, unknown>>((memo, key) => {
    memo[key] = hydrateProviderVcrValue((value as Record<string, unknown>)[key])
    return memo
  }, {})
}

function requestHash(input: {
  provider?: string
  model?: string
  operation: string
  request: Record<string, unknown>
}) {
  return createHash('sha256')
    .update(stableStringify(dehydrateProviderVcrValue(input)))
    .digest('hex')
    .slice(0, 16)
}

function fixtureId(input: { namespace?: string; provider?: string; model?: string; operation: string; hash: string }) {
  const namespace = (input.namespace ?? 'provider').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase()
  const provider = (input.provider ?? 'provider').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase()
  const model = (input.model ?? 'model').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase()
  const operation = input.operation.replace(/[^a-z0-9_-]+/gi, '-').toLowerCase()
  return `${namespace}-${provider}-${model}-${operation}-${input.hash}`
}

function fixturePath(id: string) {
  return path.join(getProviderVcrDirectory(), `${id}.json`)
}

function readFixture(id: string): ProviderVcrFixture | null {
  const filePath = fixturePath(id)
  if (!existsSync(filePath)) {
    return null
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as ProviderVcrFixture
  return parsed?.version === PROVIDER_VCR_VERSION && parsed.kind === PROVIDER_VCR_KIND ? parsed : null
}

function writeFixture(fixture: ProviderVcrFixture) {
  const directory = getProviderVcrDirectory()
  mkdirSync(directory, { recursive: true })
  writeFileSync(fixturePath(fixture.id), `${JSON.stringify(fixture, null, 2)}\n`, 'utf8')
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return value !== null
    && typeof value === 'object'
    && Symbol.asyncIterator in value
}

async function collectAsyncIterable(value: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of value) {
    chunks.push(chunk)
  }
  return chunks
}

async function* replayChunks(chunks: unknown[]) {
  for (const chunk of chunks) {
    yield hydrateProviderVcrValue(chunk)
  }
}

function mismatchError(input: {
  fixtureId: string
  phase: string
  expected?: unknown
  actual?: unknown
  reason?: string
}) {
  const expected = input.expected === undefined ? undefined : stableStringify(input.expected)
  const actual = input.actual === undefined ? undefined : stableStringify(input.actual)
  return new RecoveryPolicyError(createVcrReplayMismatchRecoveryPolicy({
    fixtureId: input.fixtureId,
    phase: input.phase,
    expected,
    actual,
    reason: input.reason,
  }))
}

function assertLiveVcrModeAllowed(input: {
  mode: ProviderVcrMode
  fixtureId: string
  currentRequest: unknown
}) {
  if (!isProviderVcrReplayRequired() || input.mode === 'replay') {
    return
  }
  throw mismatchError({
    fixtureId: input.fixtureId,
    phase: 'ci_replay_guard',
    actual: {
      mode: input.mode,
      request: input.currentRequest,
    },
    reason: 'VCR is configured to require replay-only execution, but the current mode would call the live runtime/provider.',
  })
}

function assertFixtureRequestMatches(fixture: ProviderVcrFixture, input: {
  fixtureId: string
  requestHash: string
  request: unknown
}) {
  if (fixture.requestHash !== input.requestHash) {
    throw mismatchError({
      fixtureId: input.fixtureId,
      phase: 'request_hash',
      expected: fixture.requestHash,
      actual: input.requestHash,
      reason: 'VCR fixture request hash does not match the current provider request.',
    })
  }
  const expected = dehydrateProviderVcrValue(fixture.request)
  const actual = dehydrateProviderVcrValue(input.request)
  if (stableStringify(expected) !== stableStringify(actual)) {
    throw mismatchError({
      fixtureId: input.fixtureId,
      phase: 'request',
      expected,
      actual,
      reason: 'VCR fixture request does not match the current provider request.',
    })
  }
}

async function createFixtureFromLiveResult(input: {
  fixtureId: string
  namespace: string
  provider?: string
  model?: string
  operation: string
  requestHash: string
  request: unknown
  liveResult: unknown
}): Promise<{ fixture: ProviderVcrFixture; result: unknown }> {
  if (isAsyncIterable(input.liveResult)) {
    const chunks = await collectAsyncIterable(input.liveResult)
    return {
      fixture: {
        version: PROVIDER_VCR_VERSION,
        kind: PROVIDER_VCR_KIND,
        id: input.fixtureId,
        namespace: input.namespace,
        provider: input.provider,
        model: input.model,
        operation: input.operation,
        requestHash: input.requestHash,
        request: dehydrateProviderVcrValue(input.request),
        response: {
          type: 'stream',
          chunks: dehydrateProviderVcrValue(chunks) as unknown[],
        },
      },
      result: replayChunks(chunks),
    }
  }
  return {
    fixture: {
      version: PROVIDER_VCR_VERSION,
      kind: PROVIDER_VCR_KIND,
      id: input.fixtureId,
      namespace: input.namespace,
      provider: input.provider,
      model: input.model,
      operation: input.operation,
      requestHash: input.requestHash,
      request: dehydrateProviderVcrValue(input.request),
      response: {
        type: 'json',
        value: dehydrateProviderVcrValue(input.liveResult),
      },
    },
    result: input.liveResult,
  }
}

function replayFixture(fixture: ProviderVcrFixture): unknown {
  if (fixture.response.type === 'stream') {
    return replayChunks(fixture.response.chunks)
  }
  return hydrateProviderVcrValue(fixture.response.value)
}

function assertFixtureResponseMatches(input: {
  fixtureId: string
  fixture: ProviderVcrFixture
  liveFixture: ProviderVcrFixture
}) {
  const expected = input.fixture.response
  const actual = input.liveFixture.response
  if (stableStringify(expected) !== stableStringify(actual)) {
    throw mismatchError({
      fixtureId: input.fixtureId,
      phase: 'response',
      expected,
      actual,
      reason: 'VCR replay output did not match the live provider output.',
    })
  }
}

export async function runProviderVcr(options: ProviderVcrOptions): Promise<unknown> {
  return runRuntimeVcr({
    namespace: 'provider',
    provider: options.provider,
    model: options.model,
    operation: options.operation,
    request: options.request,
    create: options.create,
  })
}

async function runRuntimeVcr(options: ProviderVcrOptions & { namespace: string }): Promise<unknown> {
  const mode = getProviderVcrMode()
  const requireReplay = isProviderVcrReplayRequired()
  if (mode === 'off' && !requireReplay) return await options.create()

  const hash = requestHash({
    provider: options.provider,
    model: options.model,
    operation: options.operation,
    request: options.request,
  })
  const id = fixtureId({
    namespace: options.namespace,
    provider: options.provider,
    model: options.model,
    operation: options.operation,
    hash,
  })
  const currentRequest = dehydrateProviderVcrValue(options.request)

  assertLiveVcrModeAllowed({ mode, fixtureId: id, currentRequest })

  if (mode === 'replay') {
    const fixture = readFixture(id)
    if (!fixture) {
      throw mismatchError({
        fixtureId: id,
        phase: 'fixture_lookup',
        actual: currentRequest,
        reason: `VCR replay fixture not found: ${id}`,
      })
    }
    assertFixtureRequestMatches(fixture, {
      fixtureId: id,
      requestHash: hash,
      request: currentRequest,
    })
    return replayFixture(fixture)
  }

  const liveResult = await options.create()
  const { fixture: liveFixture, result } = await createFixtureFromLiveResult({
    fixtureId: id,
    namespace: options.namespace,
    provider: options.provider,
    model: options.model,
    operation: options.operation,
    requestHash: hash,
    request: options.request,
    liveResult,
  })

  if (mode === 'verify') {
    const fixture = readFixture(id)
    if (!fixture) {
      throw mismatchError({
        fixtureId: id,
        phase: 'fixture_lookup',
        actual: liveFixture.response,
        reason: `VCR verify fixture not found: ${id}`,
      })
    }
    assertFixtureRequestMatches(fixture, {
      fixtureId: id,
      requestHash: hash,
      request: currentRequest,
    })
    assertFixtureResponseMatches({
      fixtureId: id,
      fixture,
      liveFixture,
    })
    return result
  }

  if (mode === 'update') {
    writeFixture(liveFixture)
    return result
  }

  writeFixture(liveFixture)
  return result
}

export function runJsonVcrSync<T>(options: RuntimeVcrJsonOptions<T>): T {
  const mode = getProviderVcrMode()
  const requireReplay = isProviderVcrReplayRequired()
  if (mode === 'off' && !requireReplay) return options.create()

  const hash = requestHash({
    provider: options.provider,
    model: options.model,
    operation: options.operation,
    request: options.request,
  })
  const id = fixtureId({
    namespace: options.namespace,
    provider: options.provider,
    model: options.model,
    operation: options.operation,
    hash,
  })
  const currentRequest = dehydrateProviderVcrValue(options.request)

  assertLiveVcrModeAllowed({ mode, fixtureId: id, currentRequest })

  if (mode === 'replay') {
    const fixture = readFixture(id)
    if (!fixture) {
      throw mismatchError({
        fixtureId: id,
        phase: 'fixture_lookup',
        actual: currentRequest,
        reason: `VCR replay fixture not found: ${id}`,
      })
    }
    assertFixtureRequestMatches(fixture, {
      fixtureId: id,
      requestHash: hash,
      request: currentRequest,
    })
    if (fixture.response.type !== 'json') {
      throw mismatchError({
        fixtureId: id,
        phase: 'response_type',
        expected: 'json',
        actual: fixture.response.type,
        reason: 'VCR fixture response type is not JSON.',
      })
    }
    return hydrateProviderVcrValue(fixture.response.value) as T
  }

  const liveResult = options.create()
  const liveFixture: ProviderVcrFixture = {
    version: PROVIDER_VCR_VERSION,
    kind: PROVIDER_VCR_KIND,
    id,
    namespace: options.namespace,
    provider: options.provider,
    model: options.model,
    operation: options.operation,
    requestHash: hash,
    request: dehydrateProviderVcrValue(options.request),
    response: {
      type: 'json',
      value: dehydrateProviderVcrValue(liveResult),
    },
  }

  if (mode === 'verify') {
    const fixture = readFixture(id)
    if (!fixture) {
      throw mismatchError({
        fixtureId: id,
        phase: 'fixture_lookup',
        actual: liveFixture.response,
        reason: `VCR verify fixture not found: ${id}`,
      })
    }
    assertFixtureRequestMatches(fixture, {
      fixtureId: id,
      requestHash: hash,
      request: currentRequest,
    })
    assertFixtureResponseMatches({
      fixtureId: id,
      fixture,
      liveFixture,
    })
    return liveResult
  }

  if (mode === 'update') {
    writeFixture(liveFixture)
    return liveResult
  }

  writeFixture(liveFixture)
  return liveResult
}

export async function* runVcrAsyncIterable<T>(options: RuntimeVcrStreamOptions<T>): AsyncGenerator<T> {
  const result = await runRuntimeVcr({
    namespace: options.namespace,
    provider: options.provider,
    model: options.model,
    operation: options.operation,
    request: options.request,
    create: async () => options.create(),
  })
  if (!isAsyncIterable(result)) {
    throw mismatchError({
      fixtureId: `${options.namespace}-${options.operation}`,
      phase: 'response_type',
      expected: 'stream',
      actual: typeof result,
      reason: 'VCR expected an async iterable stream response.',
    })
  }
  for await (const chunk of result) {
    yield chunk as T
  }
}
