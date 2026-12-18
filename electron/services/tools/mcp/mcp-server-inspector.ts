// SPDX-License-Identifier: MPL-2.0
import { realpathSync, statSync } from 'fs'
import path from 'path'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from '@shared/commands/runtimeCommandLimits'
import {
  resolveMcpStartupTimeoutMs,
  type McpServerAdvertisedCapabilities,
  type McpServerInspectionResult,
  type McpToolCallResult,
} from '@shared/extensions/mcp'
import {
  assertHostMcpProcessDefinitionBinding,
  type HostMcpAssetProvenance,
} from './mcp-process-definition-authority'
export { buildMcpServerEnvironment } from './mcp-server-environment'
import {
  launchHostMcpContainedProcess,
  type HostMcpProcessContainmentDependencies,
  type McpStdioProcess,
} from './mcp-process-containment'
import {
  createRemoteMcpJsonRpcClient,
  type RemoteMcpJsonRpcClient,
} from './mcp-remote-json-rpc-client'

import { connectStdioMcpClient } from './mcp-stdio-transport'
import { terminateMcpProcessAndWait } from './mcp-process-lifecycle'
export { createStdioMcpClient, type McpStdioClientOptions } from './mcp-stdio-transport'
export { terminateProcess, terminateMcpProcessAndWait } from './mcp-process-lifecycle'
import { MCP_REISSUED_CALL_MESSAGE, MCP_UNKNOWN_COMPLETION_MESSAGE, type HostMcpClient } from './mcp-client'
import { resolveMcpProtocolPolicy } from './mcp-protocol-policy'
import { describeMcpFailure } from './mcp-diagnostics'
import { resolveHostMcpToolTimeoutMs } from './mcp-tool-timeout-preferences'
import { requestOptionalList, prepareMcpToolCall } from './mcp-catalog'
export { requestOptionalList, prepareMcpToolCall, normalizeDiscoveredItems } from './mcp-catalog'

type JsonRecord = Record<string, unknown>

export interface McpCapabilityDiscoverySelection {
  discoverCapabilities?: boolean
  discoverTools?: boolean
  discoverResources?: boolean
  discoverPrompts?: boolean
}

const MAX_MCP_COMMAND_CHARS = 32_767
function emptyResult(asset: McpServerAsset, status: McpServerInspectionResult['status'], startedAt: string, errors: string[]): McpServerInspectionResult {
  return {
    serverId: asset.id,
    ok: false,
    status,
    startedAt,
    durationMs: 0,
    tools: [],
    resources: [],
    prompts: [],
    errors,
  }
}

function emptyToolCallResult(
  asset: McpServerAsset,
  toolName: string,
  status: McpToolCallResult['status'],
  startedAt: string,
  errors: string[],
): McpToolCallResult {
  return {
    serverId: asset.id,
    toolName,
    ok: false,
    status,
    startedAt,
    durationMs: 0,
    errors,
  }
}

export function normalizeMcpToolCallResult(value: unknown): JsonRecord {
  if (!isJsonRecord(value)) throw new Error('mcp_tool_result_invalid')
  return value
}

function isJsonRecord(value: unknown): value is JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function normalizeServerInfo(value: unknown): McpServerInspectionResult['serverInfo'] {
  if (!value || typeof value !== 'object') {
    return undefined
  }
  const record = value as Record<string, unknown>
  const serverInfo = record.serverInfo
  if (!serverInfo || typeof serverInfo !== 'object') {
    return undefined
  }
  const infoRecord = serverInfo as Record<string, unknown>
  return {
    ...(typeof infoRecord.name === 'string'
      ? { name: infoRecord.name }
      : {}),
    ...(typeof infoRecord.version === 'string'
      ? { version: infoRecord.version }
      : {}),
  }
}

export function normalizeProtocolVersion(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') {
    return undefined
  }
  const protocolVersion = (value as Record<string, unknown>).protocolVersion
  return typeof protocolVersion === 'string' ? protocolVersion : undefined
}

export function normalizeServerInstructions(value: unknown): string | undefined {
  if (!isJsonRecord(value)) return undefined
  return typeof value.instructions === 'string' ? value.instructions : undefined
}

function normalizeCapabilityFlag(capabilities: Record<string, unknown>, key: keyof McpServerAdvertisedCapabilities) {
  if (!Object.prototype.hasOwnProperty.call(capabilities, key)) {
    return undefined
  }
  const value = capabilities[key]
  return value !== false && value !== null
}

export function normalizeAdvertisedCapabilities(value: unknown): McpServerAdvertisedCapabilities | undefined {
  if (!value || typeof value !== 'object') {
    return undefined
  }
  const capabilities = (value as Record<string, unknown>).capabilities
  if (!capabilities || typeof capabilities !== 'object') {
    return undefined
  }
  const record = capabilities as Record<string, unknown>
  const advertised: McpServerAdvertisedCapabilities = {}
  const tools = normalizeCapabilityFlag(record, 'tools')
  const resources = normalizeCapabilityFlag(record, 'resources')
  const prompts = normalizeCapabilityFlag(record, 'prompts')
  if (tools !== undefined) advertised.tools = tools
  if (resources !== undefined) advertised.resources = resources
  if (prompts !== undefined) advertised.prompts = prompts
  return Object.keys(advertised).length > 0 ? advertised : undefined
}

export function shouldRequestCapabilityList(
  advertisedCapabilities: McpServerAdvertisedCapabilities | undefined,
  key: keyof McpServerAdvertisedCapabilities,
) {
  return advertisedCapabilities ? advertisedCapabilities[key] === true : true
}

export function resolveCwd(asset: McpServerAsset, workspacePath?: string | null): string | undefined {
  const cwd = asset.cwd?.trim() || workspacePath?.trim()
  if (!cwd) {
    return undefined
  }
  const resolved = path.resolve(cwd)
  try {
    const canonical = realpathSync.native(resolved)
    if (!statSync(canonical).isDirectory()) throw new Error('not a directory')
    return canonical
  } catch {
    throw new Error('mcp_cwd_not_found')
  }
}

export function resolveMcpCapabilityDiscoveryPlan(
  advertisedCapabilities: McpServerAdvertisedCapabilities | undefined,
  selection: Readonly<McpCapabilityDiscoverySelection> = {},
) {
  const discover = selection.discoverCapabilities !== false
  return Object.freeze({
    tools: discover && selection.discoverTools !== false
      && shouldRequestCapabilityList(advertisedCapabilities, 'tools'),
    resources: discover
      && selection.discoverResources !== false
      && shouldRequestCapabilityList(advertisedCapabilities, 'resources'),
    prompts: discover
      && selection.discoverPrompts !== false
      && shouldRequestCapabilityList(advertisedCapabilities, 'prompts'),
  })
}

export function normalizeMcpProcessArgv(value: unknown): string[] {
  if (
    !Array.isArray(value)
    || value.some((argument) => typeof argument !== 'string' || argument.includes('\0'))
  ) {
    throw new Error('mcp_process_definition_invalid')
  }
  return value
}

export async function spawnMcpServerProcess(
  asset: McpServerAsset,
  workspacePath?: string | null,
  authorization?: {
    hostAssetProvenance?: HostMcpAssetProvenance | null
    timeoutMs?: number
    signal?: AbortSignal
  },
  containmentDependencies: HostMcpProcessContainmentDependencies = {},
): Promise<McpStdioProcess> {
  const currentProcessDefinition = assertHostMcpProcessDefinitionBinding({
    asset,
    workspacePath,
    expectedDigest: authorization?.hostAssetProvenance?.processDefinitionDigest,
    sessionId: authorization?.hostAssetProvenance?.processEnvironmentSessionId,
  })
  const command = currentProcessDefinition.asset.command?.trim()
  if (!command) {
    throw new Error('stdio MCP server command is empty')
  }
  if (command.length > MAX_MCP_COMMAND_CHARS || command.includes('\0')) {
    throw new Error('mcp_process_definition_invalid')
  }
  if (!path.isAbsolute(command)) {
    throw new Error('mcp_executable_absolute_path_required')
  }
  const executablePath = currentProcessDefinition.executableIdentity.canonicalPath
  const args = normalizeMcpProcessArgv(currentProcessDefinition.asset.args ?? [])

  // Caller-selected request/start budgets do not impose a process lifetime.
  const requestedTimeoutMs = authorization?.timeoutMs ?? resolveMcpStartupTimeoutMs(asset)
  if (!Number.isSafeInteger(requestedTimeoutMs) || requestedTimeoutMs < 1 || requestedTimeoutMs > RUNTIME_COMMAND_MAX_TIMEOUT_MS) {
    throw new Error('mcp_startup_timeout_invalid')
  }
  return await launchHostMcpContainedProcess({
    executablePath,
    argv: args,
    cwd: currentProcessDefinition.cwdIdentity.canonicalPath,
    env: currentProcessDefinition.effectiveEnv,
    controlledPath: currentProcessDefinition.controlledPath,
    startupTimeoutMs: requestedTimeoutMs,
    entryArtifactIdentities: currentProcessDefinition.entryArtifactIdentities,
    signal: authorization?.signal,
  }, containmentDependencies)
}

async function inspectRemoteMcpServer(asset: McpServerAsset, options?: {
  discoverCapabilities?: boolean
  discoverTools?: boolean
  discoverResources?: boolean
  discoverPrompts?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  hostAssetProvenance?: HostMcpAssetProvenance | null
  fetchPort?: typeof fetch
  assertCurrent?: () => void
}): Promise<McpServerInspectionResult> {
  const startedAt = new Date().toISOString()
  const startedTime = Date.now()
  const toolErrors: string[] = []
  const discoveryWarnings: string[] = []
  const startupTimeoutMs = resolveMcpStartupTimeoutMs(asset, options?.timeoutMs)
  const toolTimeoutMs = resolveHostMcpToolTimeoutMs(asset, options?.timeoutMs, options?.hostAssetProvenance?.manifestPath)
  let client: RemoteMcpJsonRpcClient
  try {
    client = createRemoteMcpJsonRpcClient(asset, { fetchPort: options?.fetchPort, hostAssetProvenance: options?.hostAssetProvenance, assertCurrent: options?.assertCurrent })
  } catch (error) {
    return emptyResult(asset, 'startup_failed', startedAt, [
      error instanceof Error ? error.message : String(error),
    ])
  }
  try {
    const initializeResult = await client.connect(startupTimeoutMs, options?.signal)

    const advertisedCapabilities = normalizeAdvertisedCapabilities(initializeResult)
    const discoveryPlan = resolveMcpCapabilityDiscoveryPlan(advertisedCapabilities, options)
    const tools = discoveryPlan.tools
      ? await requestOptionalList(client, 'tools/list', 'tools', toolErrors, toolTimeoutMs, options?.signal, discoveryWarnings)
      : []
    const resources = discoveryPlan.resources
      ? await requestOptionalList(client, 'resources/list', 'resources', discoveryWarnings, toolTimeoutMs, options?.signal)
      : []
    const prompts = discoveryPlan.prompts
      ? await requestOptionalList(client, 'prompts/list', 'prompts', discoveryWarnings, toolTimeoutMs, options?.signal)
      : []
    const errors = [...toolErrors, ...discoveryWarnings]
    const capabilityFailed = toolErrors.length > 0
    const instructions = normalizeServerInstructions(initializeResult)
    return {
      serverId: asset.id,
      ok: !capabilityFailed,
      status: capabilityFailed ? 'capability_failed' : 'ok',
      startedAt,
      durationMs: Date.now() - startedTime,
      protocolVersion: normalizeProtocolVersion(initializeResult),
      ...(instructions !== undefined ? { instructions } : {}),
      serverInfo: normalizeServerInfo(initializeResult),
      ...(advertisedCapabilities ? { advertisedCapabilities } : {}),
      tools,
      resources,
      prompts,
      errors,
      catalogExpiresAt: client.catalogExpiresAt,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ...emptyResult(
        asset,
        message.toLowerCase().includes('timed out') ? 'timeout' : 'initialize_failed',
        startedAt,
        [message],
      ),
      diagnostic: describeMcpFailure(error),
      durationMs: Date.now() - startedTime,
    }
  } finally {
    try {
      await client.close()
    } catch (cleanupError) {
      console.warn('[MCP] Client cleanup failed:', cleanupError)
    }
  }
}

async function callRemoteMcpTool(
  asset: McpServerAsset,
  toolName: string,
  args: Record<string, unknown> | undefined,
  options?: {
    timeoutMs?: number
    requestMeta?: Readonly<Record<string, unknown>>
    signal?: AbortSignal
    hostAssetProvenance?: HostMcpAssetProvenance | null
    fetchPort?: typeof fetch
    assertCurrent?: () => void
  },
): Promise<McpToolCallResult> {
  const startedAt = new Date().toISOString()
  const startedTime = Date.now()
  if (!toolName) {
    return emptyToolCallResult(asset, toolName, 'tool_call_failed', startedAt, ['MCP tool name is empty'])
  }
  let client: RemoteMcpJsonRpcClient
  try {
    client = createRemoteMcpJsonRpcClient(asset, { fetchPort: options?.fetchPort, hostAssetProvenance: options?.hostAssetProvenance, assertCurrent: options?.assertCurrent, clientName: 'HongBaoShu Runtime' })
  } catch (error) {
    return emptyToolCallResult(asset, toolName, 'startup_failed', startedAt, [
      error instanceof Error ? error.message : String(error),
    ])
  }
  let stage: 'initialize' | 'tool-call' = 'initialize'
  try {
    await client.connect(resolveMcpStartupTimeoutMs(asset, options?.timeoutMs), options?.signal)

    await prepareMcpToolCall(client, resolveHostMcpToolTimeoutMs(asset, options?.timeoutMs, options?.hostAssetProvenance?.manifestPath), options?.signal)
    stage = 'tool-call'
    let reissued = 0
    const raw = await client.request<unknown>('tools/call', {
      name: toolName,
      arguments: args ?? {},
      ...(options?.requestMeta ? { _meta: options.requestMeta } : {}),
    }, resolveHostMcpToolTimeoutMs(asset, options?.timeoutMs, options?.hostAssetProvenance?.manifestPath), options?.signal, { onReissue: () => { reissued += 1 } })
    const result = normalizeMcpToolCallResult(raw)
    const isError = result.isError === true
    return {
      serverId: asset.id,
      toolName,
      ok: !isError,
      status: isError ? 'tool_call_failed' : 'ok',
      startedAt,
      durationMs: Date.now() - startedTime,
      result,
      ...(Array.isArray(result.content) ? { content: result.content } : {}),
      ...(typeof result.isError === 'boolean' ? { isError: result.isError } : {}),
      ...(isError ? { diagnostic: { kind: 'tool' as const, message: 'MCP tool returned isError=true', completion: 'completed' as const } } : {}),
      errors: isError ? ['MCP tool returned isError=true'] : [],
      ...(reissued ? { reissued, warnings: [MCP_REISSUED_CALL_MESSAGE] } : {}),
    }
  } catch (error) {
    const diagnostic = describeMcpFailure(error, stage === 'tool-call')
    const message = diagnostic.message
    return {
      serverId: asset.id,
      toolName,
      ok: false,
      status: message.toLowerCase().includes('timed out')
        ? 'timeout'
        : stage === 'initialize' ? 'initialize_failed' : 'tool_call_failed',
      startedAt,
      durationMs: Date.now() - startedTime,
      diagnostic,
      errors: [message, ...(diagnostic.completion === 'unknown' ? [MCP_UNKNOWN_COMPLETION_MESSAGE] : [])],
    }
  } finally {
    try {
      await client.close()
    } catch (cleanupError) {
      console.warn('[MCP] Client cleanup failed:', cleanupError)
    }
  }
}

export async function inspectMcpServer(asset: McpServerAsset, options?: {
  workspacePath?: string | null
  discoverCapabilities?: boolean
  discoverTools?: boolean
  discoverResources?: boolean
  discoverPrompts?: boolean
  timeoutMs?: number
  hostAssetProvenance?: HostMcpAssetProvenance | null
  processContainment?: HostMcpProcessContainmentDependencies
  signal?: AbortSignal
  fetchPort?: typeof fetch
  assertCurrent?: () => void
}): Promise<McpServerInspectionResult> {
  const startedAt = new Date().toISOString()
  const startedTime = Date.now()
  const toolErrors: string[] = []
  const discoveryWarnings: string[] = []
  const startupTimeoutMs = resolveMcpStartupTimeoutMs(asset, options?.timeoutMs)
  const toolTimeoutMs = resolveHostMcpToolTimeoutMs(asset, options?.timeoutMs, options?.hostAssetProvenance?.manifestPath)

  if (asset.transport === 'http') {
    return await inspectRemoteMcpServer(asset, options)
  }
  if (asset.transport !== 'stdio') {
    return emptyResult(asset, 'unsupported', startedAt, [`HBS supports stdio and Streamable HTTP here. Unsupported transport: ${asset.transport}`])
  }
  let connected: Awaited<ReturnType<typeof connectStdioMcpClient>>
  let startupClient: HostMcpClient | undefined
  try {
    connected = await connectStdioMcpClient((signal, timeoutMs) => spawnMcpServerProcess(asset, options?.workspacePath, {
      hostAssetProvenance: options?.hostAssetProvenance,
      timeoutMs,
      signal,
    }, options?.processContainment), {
      protocolPolicy: resolveMcpProtocolPolicy(asset), assertCurrent: options?.assertCurrent,
      onStarted: (_proc, client) => { startupClient = client },
    }, startupTimeoutMs, options?.signal)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ...emptyResult(asset, message.toLowerCase().includes('timed out') ? 'timeout' : startupClient ? 'initialize_failed' : 'startup_failed', startedAt, [message]),
      durationMs: Date.now() - startedTime,
      diagnostic: describeMcpFailure(error),
      ...(startupClient?.stderr ? { stderr: startupClient.stderr } : {}),
      ...(startupClient?.stdout ? { stdout: startupClient.stdout } : {}),
    }
  }

  const { client, proc, info: initializeResult } = connected
  try {
    const advertisedCapabilities = normalizeAdvertisedCapabilities(initializeResult)
    const discoveryPlan = resolveMcpCapabilityDiscoveryPlan(advertisedCapabilities, options)
    const shouldRequestTools = discoveryPlan.tools
    const shouldRequestResources = discoveryPlan.resources
    const shouldRequestPrompts = discoveryPlan.prompts

    const tools = shouldRequestTools
      ? await requestOptionalList(client, 'tools/list', 'tools', toolErrors, toolTimeoutMs, options?.signal, discoveryWarnings)
      : []
    const resources = shouldRequestResources
      ? await requestOptionalList(client, 'resources/list', 'resources', discoveryWarnings, toolTimeoutMs, options?.signal)
      : []
    const prompts = shouldRequestPrompts
      ? await requestOptionalList(client, 'prompts/list', 'prompts', discoveryWarnings, toolTimeoutMs, options?.signal)
      : []

    const errors = [...toolErrors, ...discoveryWarnings]
    const capabilityFailed = shouldRequestTools && toolErrors.length > 0
    const instructions = normalizeServerInstructions(initializeResult)

    return {
      serverId: asset.id,
      ok: !capabilityFailed,
      status: capabilityFailed ? 'capability_failed' : 'ok',
      startedAt,
      durationMs: Date.now() - startedTime,
      protocolVersion: normalizeProtocolVersion(initializeResult),
      ...(instructions !== undefined ? { instructions } : {}),
      serverInfo: normalizeServerInfo(initializeResult),
      ...(advertisedCapabilities ? { advertisedCapabilities } : {}),
      tools,
      resources,
      prompts,
      errors,
      catalogExpiresAt: client.catalogExpiresAt,
      ...(client.stderr ? { stderr: client.stderr } : {}),
      ...(client.stdout ? { stdout: client.stdout } : {}),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      serverId: asset.id,
      ok: false,
      status: message.toLowerCase().includes('timed out') ? 'timeout' : 'initialize_failed',
      startedAt,
      durationMs: Date.now() - startedTime,
      tools: [],
      resources: [],
      prompts: [],
      errors: [message],
      diagnostic: describeMcpFailure(error),
      ...(client.stderr ? { stderr: client.stderr } : {}),
      ...(client.stdout ? { stdout: client.stdout } : {}),
    }
  } finally {
    try {
      await client.close()
    } catch (cleanupError) {
      console.warn('[MCP] Stdio client cleanup failed:', cleanupError)
    }
    try {
      await terminateMcpProcessAndWait(proc)
    } catch (cleanupError) {
      console.warn('[MCP] Stdio process cleanup failed:', cleanupError)
    }
  }
}

export async function callMcpTool(asset: McpServerAsset, toolName: string, args?: Record<string, unknown>, options?: {
  workspacePath?: string | null
  timeoutMs?: number
  hostAssetProvenance?: HostMcpAssetProvenance | null
  processContainment?: HostMcpProcessContainmentDependencies
  /** Main-owned HBS request metadata; never sourced from tool arguments or the Renderer. */
  requestMeta?: Readonly<Record<string, unknown>>
  signal?: AbortSignal
  fetchPort?: typeof fetch
  assertCurrent?: () => void
}): Promise<McpToolCallResult> {
  const startedAt = new Date().toISOString()
  const startedTime = Date.now()
  const startupTimeoutMs = resolveMcpStartupTimeoutMs(asset, options?.timeoutMs)
  const toolTimeoutMs = resolveHostMcpToolTimeoutMs(asset, options?.timeoutMs, options?.hostAssetProvenance?.manifestPath)

  if (asset.transport === 'http') {
    return await callRemoteMcpTool(asset, toolName, args, options)
  }

  if (!toolName) {
    return emptyToolCallResult(asset, toolName, 'tool_call_failed', startedAt, ['MCP tool name is empty'])
  }
  if (asset.transport !== 'stdio') {
    return emptyToolCallResult(asset, toolName, 'unsupported', startedAt, [`HBS supports stdio and Streamable HTTP here. Unsupported transport: ${asset.transport}`])
  }
  const command = asset.command?.trim()
  if (!command) {
    return emptyToolCallResult(asset, toolName, 'not_configured', startedAt, ['stdio MCP server command is empty'])
  }

  let connected: Awaited<ReturnType<typeof connectStdioMcpClient>>
  let startupClient: HostMcpClient | undefined
  try {
    connected = await connectStdioMcpClient((signal, timeoutMs) => spawnMcpServerProcess(asset, options?.workspacePath, {
      hostAssetProvenance: options?.hostAssetProvenance,
      timeoutMs,
      signal,
    }, options?.processContainment), {
      clientName: 'HongBaoShu Runtime', protocolPolicy: resolveMcpProtocolPolicy(asset), assertCurrent: options?.assertCurrent,
      onStarted: (_proc, client) => { startupClient = client },
    }, startupTimeoutMs, options?.signal)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ...emptyToolCallResult(asset, toolName, message.toLowerCase().includes('timed out') ? 'timeout' : startupClient ? 'initialize_failed' : 'startup_failed', startedAt, [message]),
      durationMs: Date.now() - startedTime,
      diagnostic: describeMcpFailure(error),
      ...(startupClient?.stderr ? { stderr: startupClient.stderr } : {}),
      ...(startupClient?.stdout ? { stdout: startupClient.stdout } : {}),
    }
  }

  const { client, proc } = connected
  let stage: 'initialize' | 'tool-call' = 'initialize'

  try {
    await prepareMcpToolCall(client, toolTimeoutMs, options?.signal)
    stage = 'tool-call'

    const rawCallResult = await client.request<unknown>('tools/call', {
      name: toolName,
      arguments: args ?? {},
      ...(options?.requestMeta ? { _meta: options.requestMeta } : {}),
    }, toolTimeoutMs, options?.signal)
    const callResult = normalizeMcpToolCallResult(rawCallResult)
    const isError = callResult.isError === true

    return {
      serverId: asset.id,
      toolName,
      ok: !isError,
      status: isError ? 'tool_call_failed' : 'ok',
      startedAt,
      durationMs: Date.now() - startedTime,
      result: callResult,
      ...(Array.isArray(callResult.content) ? { content: callResult.content } : {}),
      ...(typeof callResult.isError === 'boolean' ? { isError: callResult.isError } : {}),
      ...(isError ? { diagnostic: { kind: 'tool' as const, message: 'MCP tool returned isError=true', completion: 'completed' as const } } : {}),
      errors: isError ? ['MCP tool returned isError=true'] : [],
      ...(client.stderr ? { stderr: client.stderr } : {}),
      ...(client.stdout ? { stdout: client.stdout } : {}),
    }
  } catch (error) {
    const diagnostic = describeMcpFailure(error, stage === 'tool-call')
    const message = diagnostic.message
    const status: McpToolCallResult['status'] = message.toLowerCase().includes('timed out')
      ? 'timeout'
      : stage === 'initialize'
        ? 'initialize_failed'
        : 'tool_call_failed'
    return {
      serverId: asset.id,
      toolName,
      ok: false,
      status,
      startedAt,
      durationMs: Date.now() - startedTime,
      diagnostic,
      errors: [message, ...(diagnostic.completion === 'unknown' ? [MCP_UNKNOWN_COMPLETION_MESSAGE] : [])],
      ...(client.stderr ? { stderr: client.stderr } : {}),
      ...(client.stdout ? { stdout: client.stdout } : {}),
    }
  } finally {
    try {
      await client.close()
    } catch (cleanupError) {
      console.warn('[MCP] Stdio client cleanup failed:', cleanupError)
    }
    try {
      await terminateMcpProcessAndWait(proc)
    } catch (cleanupError) {
      console.warn('[MCP] Stdio process cleanup failed:', cleanupError)
    }
  }
}
