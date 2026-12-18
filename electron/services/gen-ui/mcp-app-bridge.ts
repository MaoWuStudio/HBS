// SPDX-License-Identifier: MPL-2.0

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dialog, shell, type BrowserWindow } from 'electron'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import type {
  ChatDeliveredUiArtifact,
  GenUiMcpCallToolRequest,
  GenUiMcpListResourcesRequest,
  GenUiMcpOpenLinkRequest,
  GenUiMcpReadResourceRequest,
  GenUiMcpSessionRef,
  McpAppInitialToolFeed,
} from '@shared/chat/chatUiArtifactDelivery'
import type { McpDiscoveredItem, McpToolCallResult } from '@shared/extensions/mcp'
import {
  isAllowedMcpAppHtmlMimeType,
  isMcpToolAppCallable,
  MCP_APPS_HTML_MAX_BYTES,
  mergeMcpAppCsp,
  normalizeMcpAppResourceMeta,
  type McpToolUiDescriptor,
} from '@shared/extensions/mcpApps'
import {
  HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
} from '@shared/permissions/permissionProfiles'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import {
  createHostMcpAssetProvenance,
  resolveHostMcpServerToolBinding,
  revalidateHostMcpServerToolBinding,
  type HostMcpServerToolBinding,
} from '../harness/mcp/mcp-host-asset-registry'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { inspectMcpServer } from '../tools/mcp/mcp-server-inspector'
import { callManagedMcpTool } from '../tools/mcp/mcp-server-lifecycle'
import {
  isHbsMcpToolApprovalRemembered,
  rememberHbsMcpToolApprovalForSession,
  type HbsMcpToolPersistentApprovalScope,
} from '../tools/mcp/mcp-tool-approval-memory'
import {
  hbsMcpApprovalCanBeRemembered,
  hbsMcpToolRequiresApproval,
  resolveHbsMcpToolApprovalMode,
} from '../tools/mcp/mcp-tool-approval-policy'
import { activeHbsEnvironmentProfileId } from '../tools/permissions/environment-permission-snapshot'
import { hashGenUiSessionId, sealMcpAppHtmlBundle } from './gen-ui-bundle-store'
import { allocateGenUiArtifactIdentity, writeGenUiState } from './gen-ui-state-store'

const MAX_PERSISTED_FEED_BYTES = 128 * 1024

interface StoredMcpAppSessionBinding {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly artifactId: string
  readonly revision: number
  readonly serverId: string
  readonly serverName: string
  readonly manifestPath: string
  readonly workspacePath: string | null
  readonly toolName: string
  readonly resourceUri: string
  readonly initialFeed: McpAppInitialToolFeed
  readonly createdAt: number
}

interface StoredMcpAppSessionFile {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly bindings: Record<string, StoredMcpAppSessionBinding>
}

export type McpAppUserApprovalDecision = 'allow_once' | 'allow_session' | 'deny'

export interface McpAppBridgePorts {
  callTool?: typeof callManagedMcpTool
  inspectTools?: (
    binding: HostMcpServerToolBinding,
    signal?: AbortSignal,
  ) => Promise<readonly McpDiscoveredItem[]>
  resolveBinding?: (record: StoredMcpAppSessionBinding) => HostMcpServerToolBinding
  confirmToolApproval?: (input: {
    serverName: string
    toolName: string
    arguments: Record<string, unknown>
    canRememberForSession: boolean
  }) => Promise<McpAppUserApprovalDecision>
  confirmResourceApproval?: (input: {
    serverName: string
    action: 'read' | 'list'
    uri?: string
  }) => Promise<McpAppUserApprovalDecision>
  confirmOpenLink?: (input: { url: string }) => Promise<boolean>
  openExternalUrl?: (url: string) => Promise<void>
}

const MAX_MCP_APP_RESOURCE_CONTENT_BYTES = 16 * 1024 * 1024
const OPEN_LINK_RATE_WINDOW_MS = 10_000
const OPEN_LINK_MAX_PER_WINDOW = 5
const rememberedResourceApprovals = new Set<string>()
const openLinkTimestamps: number[] = []

let testPortsOverride: McpAppBridgePorts | null = null

export function setMcpAppBridgePortsForTests(ports: McpAppBridgePorts | null): void {
  testPortsOverride = ports
  rememberedResourceApprovals.clear()
  openLinkTimestamps.length = 0
}

function bindingKey(artifactId: string, revision: number): string {
  return `${artifactId}@${revision}`
}

function resolveMcpAppBindingsDir(): string {
  const dir = path.join(resolveAppStorageBaseDir(), 'ui-state', 'mcp-apps')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function sessionBindingsPath(sessionId: string): string {
  return path.join(resolveMcpAppBindingsDir(), `${hashGenUiSessionId(sessionId)}.json`)
}

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

const backedUpCorruptMcpAppFileSignatures = new Map<string, string>()

function preserveCorruptBindingsBackup(filePath: string): string | null {
  try {
    const resolved = path.resolve(filePath)
    const stat = fs.lstatSync(resolved)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    const rawBytes = fs.readFileSync(resolved)
    const signature = `${stat.size}:${stat.mtimeMs}:${rawBytes.subarray(0, 64).toString('hex')}`
    if (backedUpCorruptMcpAppFileSignatures.get(resolved) === signature) {
      return null
    }
    const timestamp = Date.now()
    const baseCandidate = `${resolved}.corrupt.${timestamp}.json`
    const backupPath = fs.existsSync(baseCandidate)
      ? `${resolved}.corrupt.${timestamp}-${randomUUID().slice(0, 8)}.json`
      : baseCandidate
    const temp = path.join(path.dirname(resolved), `.tmp-corrupt-${randomUUID()}.json`)
    try {
      fs.writeFileSync(temp, rawBytes)
      fs.renameSync(temp, backupPath)
    } catch (error) {
      fs.rmSync(temp, { force: true })
      throw error
    }
    backedUpCorruptMcpAppFileSignatures.set(resolved, signature)
    console.warn(`[MCP Apps] 会话绑定文件损坏或版本未知，已备份至: ${backupPath}`)
    return backupPath
  } catch (error) {
    console.warn('[MCP Apps] 备份损坏会话绑定文件失败:', error)
    return null
  }
}

function readSessionBindingsFile(sessionId: string): StoredMcpAppSessionFile | null {
  const filePath = sessionBindingsPath(sessionId)
  let raw: string
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
    return null
  }
  try {
    const parsed: unknown = JSON.parse(stripUtf8Bom(raw))
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.bindings)) {
      preserveCorruptBindingsBackup(filePath)
      return null
    }
    return parsed as unknown as StoredMcpAppSessionFile
  } catch {
    preserveCorruptBindingsBackup(filePath)
    return null
  }
}

function readSessionBindingsForMutation(sessionId: string): Record<string, StoredMcpAppSessionBinding> {
  const filePath = sessionBindingsPath(sessionId)
  let raw: string
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return {}
    throw new Error('mcp_app_bindings_unavailable')
  }
  try {
    const parsed: unknown = JSON.parse(stripUtf8Bom(raw))
    if (!isRecord(parsed)) {
      preserveCorruptBindingsBackup(filePath)
      return {}
    }
    if (parsed.schemaVersion !== 1 || !isRecord(parsed.bindings)) {
      preserveCorruptBindingsBackup(filePath)
      return isRecord(parsed.bindings)
        ? { ...(parsed.bindings as Record<string, StoredMcpAppSessionBinding>) }
        : {}
    }
    return { ...(parsed.bindings as Record<string, StoredMcpAppSessionBinding>) }
  } catch {
    preserveCorruptBindingsBackup(filePath)
    return {}
  }
}

function writeSessionBindingsFile(file: StoredMcpAppSessionFile): void {
  const target = sessionBindingsPath(file.sessionId)
  const temp = path.join(path.dirname(target), `.tmp-${randomUUID()}.json`)
  try {
    fs.writeFileSync(temp, JSON.stringify(file, null, 2), 'utf8')
    fs.renameSync(temp, target)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function truncateContentBlocksToBudget(
  blocks: readonly Record<string, unknown>[],
  maxBytes: number,
): Record<string, unknown>[] {
  if (maxBytes <= 64 || blocks.length === 0) return []
  const kept: Record<string, unknown>[] = []
  let usedBytes = 2 // []
  for (const block of blocks) {
    const serialized = JSON.stringify(block)
    const blockBytes = Buffer.byteLength(serialized, 'utf8') + 1
    if (usedBytes + blockBytes <= maxBytes) {
      kept.push(block)
      usedBytes += blockBytes
      continue
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      const remaining = maxBytes - usedBytes - 48
      if (remaining > 32) {
        const sliced = Buffer.from(block.text, 'utf8').subarray(0, remaining).toString('utf8').replace(/\uFFFD$/u, '')
        if (sliced.length > 0) {
          kept.push({ type: 'text', text: `${sliced}…` })
        }
      }
      break
    }
  }
  return kept
}

function boundInitialFeed(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  call: McpToolCallResult,
): McpAppInitialToolFeed {
  const rawResult = isRecord(call.result) ? call.result : null
  const content = Array.isArray(call.content)
    ? call.content.filter(isRecord)
    : Array.isArray(rawResult?.content)
      ? rawResult.content.filter(isRecord)
      : []
  const structuredContent = rawResult?.structuredContent
  const meta = isRecord(rawResult?._meta) ? rawResult._meta : undefined
  const candidate: McpAppInitialToolFeed = {
    toolName,
    arguments: args,
    result: {
      content,
      ...(structuredContent !== undefined ? { structuredContent } : {}),
      ...(call.isError !== undefined ? { isError: call.isError } : {}),
      ...(meta ? { _meta: meta } : {}),
    },
  }
  if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_PERSISTED_FEED_BYTES) {
    return candidate
  }

  const boundedArgs = Buffer.byteLength(JSON.stringify(args), 'utf8') <= 32 * 1024 ? args : {}
  const truncatedMeta: Record<string, unknown> = { ...(meta ?? {}), 'hbs/truncated': true }
  const buildTruncated = (
    nextArgs: Readonly<Record<string, unknown>>,
    nextContent: Record<string, unknown>[],
    includeStructured: boolean,
  ): McpAppInitialToolFeed => ({
    toolName,
    arguments: nextArgs,
    result: {
      content: nextContent,
      ...(includeStructured && structuredContent !== undefined ? { structuredContent } : {}),
      ...(call.isError !== undefined ? { isError: call.isError } : {}),
      _meta: truncatedMeta,
    },
  })

  // Tier 1: Keep bounded arguments and structuredContent if they leave room for truncated content.
  if (structuredContent !== undefined) {
    const shellWithoutContent = buildTruncated(boundedArgs, [], true)
    const remainingForContent = MAX_PERSISTED_FEED_BYTES - Buffer.byteLength(JSON.stringify(shellWithoutContent), 'utf8')
    if (remainingForContent >= 0) {
      const tier1 = buildTruncated(boundedArgs, truncateContentBlocksToBudget(content, remainingForContent), true)
      if (Buffer.byteLength(JSON.stringify(tier1), 'utf8') <= MAX_PERSISTED_FEED_BYTES) {
        return tier1
      }
    }
  }

  // Tier 2: Drop structuredContent and preserve truncated text blocks + bounded arguments.
  const shellWithoutStructured = buildTruncated(boundedArgs, [], false)
  const remainingForTier2 = MAX_PERSISTED_FEED_BYTES - Buffer.byteLength(JSON.stringify(shellWithoutStructured), 'utf8')
  if (remainingForTier2 >= 0) {
    const tier2 = buildTruncated(boundedArgs, truncateContentBlocksToBudget(content, remainingForTier2), false)
    if (Buffer.byteLength(JSON.stringify(tier2), 'utf8') <= MAX_PERSISTED_FEED_BYTES) {
      return tier2
    }
  }

  // Tier 3: Minimal fallback if metadata/toolName alone approaches budget.
  return {
    toolName,
    arguments: {},
    result: {
      content: [],
      ...(call.isError !== undefined ? { isError: call.isError } : {}),
      _meta: { 'hbs/truncated': true },
    },
  }
}

function extractSummaryText(toolName: string, serverName: string, call: McpToolCallResult): string {
  if (Array.isArray(call.content)) {
    for (const block of call.content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        return block.text.trim().slice(0, 280)
      }
    }
  }
  return `${serverName} · ${toolName}`
}

function extractHtmlFromReadResourceResult(
  rawCallResult: McpToolCallResult,
  expectedUri: string,
): { html: string; meta: unknown } | null {
  const rawResult = isRecord(rawCallResult.result) ? rawCallResult.result : null
  const protocolResult = rawResult && isRecord(rawResult._meta) && isRecord(rawResult._meta.resourceProtocolResult)
    ? rawResult._meta.resourceProtocolResult
    : rawResult
  const contents = Array.isArray(protocolResult?.contents)
    ? protocolResult.contents.filter(isRecord)
    : Array.isArray(rawCallResult.content)
      ? rawCallResult.content
          .filter((item): item is Record<string, unknown> => isRecord(item) && item.type === 'resource' && isRecord(item.resource))
          .map((item) => item.resource as Record<string, unknown>)
      : []
  if (contents.length === 0) return null

  const selected = contents.find((entry) => entry.uri === expectedUri) ?? contents[0]!
  if (!isAllowedMcpAppHtmlMimeType(selected.mimeType)) {
    return null
  }
  let html: string | null = null
  if (typeof selected.text === 'string') {
    html = selected.text
  } else if (typeof selected.blob === 'string') {
    const decoded = Buffer.from(selected.blob, 'base64')
    if (decoded.byteLength > MCP_APPS_HTML_MAX_BYTES) return null
    html = decoded.toString('utf8')
  }
  if (!html || !html.trim() || Buffer.byteLength(html, 'utf8') > MCP_APPS_HTML_MAX_BYTES) {
    return null
  }
  return { html, meta: selected._meta }
}

export async function deliverMcpAppUiArtifact(input: Readonly<{
  sessionId: string
  workspacePath?: string | null
  binding: HostMcpServerToolBinding
  capability: Readonly<RuntimeCapabilityEntry>
  mcpUi: Readonly<McpToolUiDescriptor>
  toolArguments: Readonly<Record<string, unknown>>
  toolCallResult: McpToolCallResult
  sessionIdentity: string
  isSessionCurrent: () => boolean
  turnId?: string
  callId?: string
  signal?: AbortSignal
}>): Promise<ChatDeliveredUiArtifact | null> {
  try {
    const callTool = testPortsOverride?.callTool ?? callManagedMcpTool
    const resourceCall = await callTool(
      input.binding.asset,
      'resources/read',
      { uri: input.mcpUi.resourceUri },
      {
        resourceMethod: 'resources/read',
        workspacePath: input.workspacePath ?? undefined,
        toolTimeoutPreferencePath: input.binding.manifestPath,
        session: {
          sessionId: input.sessionId,
          identity: input.sessionIdentity,
          isCurrent: input.isSessionCurrent,
        },
        ...(input.turnId ? { turnId: input.turnId } : {}),
        ...(input.callId ? { callId: `${input.callId}:mcp-ui-resource` } : {}),
        hostAssetProvenance: createHostMcpAssetProvenance(input.binding),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    )
    if (!resourceCall.ok || resourceCall.isError) return null
    const extracted = extractHtmlFromReadResourceResult(resourceCall, input.mcpUi.resourceUri)
    if (!extracted) return null

    const resourceMeta = normalizeMcpAppResourceMeta(extracted.meta)
    const effectiveCsp = mergeMcpAppCsp(resourceMeta?.csp, input.mcpUi.csp)
    const assertCurrent = () => {
      input.signal?.throwIfAborted()
      if (!input.isSessionCurrent()) throw new Error('mcp_ui_session_retired')
    }
    const sealed = await sealMcpAppHtmlBundle({
      html: extracted.html,
      ...(effectiveCsp ? { csp: effectiveCsp } : {}),
    }, assertCurrent)
    assertCurrent()

    const serverName = input.binding.asset.name || input.binding.asset.id
    const title = `${serverName} · ${input.capability.name}`
    const summaryText = extractSummaryText(input.capability.name, serverName, input.toolCallResult)
    const allocated = allocateGenUiArtifactIdentity({
      sessionId: input.sessionId,
      title: `mcp-${input.binding.asset.id}-${input.capability.name}`,
    })
    writeGenUiState({
      sessionId: input.sessionId,
      artifactId: allocated.artifactId,
      revision: allocated.revision,
      bundleDigest: sealed.bundleDigest,
      title,
      uiState: null,
      modelSummary: null,
    })

    const record: StoredMcpAppSessionBinding = {
      schemaVersion: 1,
      sessionId: input.sessionId,
      artifactId: allocated.artifactId,
      revision: allocated.revision,
      serverId: input.binding.asset.id,
      serverName,
      manifestPath: input.binding.manifestPath,
      workspacePath: input.workspacePath ?? input.binding.workspacePath ?? null,
      toolName: input.capability.name,
      resourceUri: input.mcpUi.resourceUri,
      initialFeed: boundInitialFeed(input.capability.name, input.toolArguments, input.toolCallResult),
      createdAt: Date.now(),
    }
    const existingBindings = readSessionBindingsForMutation(input.sessionId)
    writeSessionBindingsFile({
      schemaVersion: 1,
      sessionId: input.sessionId,
      bindings: {
        ...existingBindings,
        [bindingKey(allocated.artifactId, allocated.revision)]: record,
      },
    })

    const prefersBorder = resourceMeta?.prefersBorder ?? input.mcpUi.prefersBorder
    const preferredLayout = input.mcpUi.preferredDisplayMode === 'fullscreen' ? 'wide' : 'inline'

    return Object.freeze({
      artifactId: allocated.artifactId,
      revision: allocated.revision,
      bundleDigest: sealed.bundleDigest,
      entry: 'index.html',
      title,
      summaryText,
      preferredLayout,
      bridgeProtocol: 'mcp-apps',
      mcpApp: {
        serverId: input.binding.asset.id,
        serverName,
        toolName: input.capability.name,
        resourceUri: input.mcpUi.resourceUri,
        ...(prefersBorder !== undefined ? { prefersBorder } : {}),
        ...(resourceMeta?.heightHint ? { heightHint: resourceMeta.heightHint } : {}),
        ...(resourceMeta?.minFrameHeight ? { minFrameHeight: resourceMeta.minFrameHeight } : {}),
        ...(resourceMeta?.permissions?.length ? { permissions: resourceMeta.permissions } : {}),
      },
    })
  } catch (error) {
    console.warn('[MCP Apps] Failed to seal ui:// resource; keeping completed tool result:', error)
    return null
  }
}

function requireStoredBinding(ref: GenUiMcpSessionRef): StoredMcpAppSessionBinding {
  if (
    typeof ref.sessionId !== 'string'
    || !ref.sessionId.trim()
    || typeof ref.artifactId !== 'string'
    || !ref.artifactId.trim()
    || typeof ref.revision !== 'number'
    || !Number.isSafeInteger(ref.revision)
    || ref.revision < 1
  ) {
    throw new Error('mcp_app_session_ref_invalid')
  }
  const file = readSessionBindingsFile(ref.sessionId.trim())
  const found = file?.bindings[bindingKey(ref.artifactId.trim(), ref.revision)]
  if (!found) {
    throw new Error('mcp_app_session_binding_not_found')
  }
  return found
}

export function readMcpAppInitialFeed(raw: unknown): McpAppInitialToolFeed | null {
  if (!isRecord(raw)) throw new Error('mcp_app_session_ref_invalid')
  const record = requireStoredBinding(raw as unknown as GenUiMcpSessionRef)
  return record.initialFeed
}

function resolveLiveServerBinding(record: StoredMcpAppSessionBinding): HostMcpServerToolBinding {
  if (testPortsOverride?.resolveBinding) {
    return testPortsOverride.resolveBinding(record)
  }
  const binding = resolveHostMcpServerToolBinding({
    serverId: record.serverId,
    sessionId: record.sessionId,
    workspacePath: record.workspacePath ?? undefined,
    ...(record.manifestPath ? { environmentManifestPath: record.manifestPath } : {}),
  })
  if (!revalidateHostMcpServerToolBinding(binding) || !binding.asset.enabled) {
    throw new Error('mcp_app_server_unavailable')
  }
  return binding
}

async function loadServerDiscoveredTools(
  binding: HostMcpServerToolBinding,
  signal?: AbortSignal,
): Promise<readonly McpDiscoveredItem[]> {
  if (testPortsOverride?.inspectTools) {
    return await testPortsOverride.inspectTools(binding, signal)
  }
  const persisted = binding.asset.metadata?.mcpInspection
  if (isRecord(persisted) && Array.isArray(persisted.discoveredTools) && persisted.discoveredTools.length > 0) {
    return persisted.discoveredTools as McpDiscoveredItem[]
  }
  const inspection = await inspectMcpServer(binding.asset, {
    workspacePath: binding.workspacePath ?? undefined,
    discoverCapabilities: true,
    discoverTools: true,
    discoverResources: false,
    discoverPrompts: false,
    hostAssetProvenance: createHostMcpAssetProvenance(binding),
    ...(signal ? { signal } : {}),
  })
  if (!inspection.ok) {
    throw new Error('mcp_app_tool_catalog_unavailable')
  }
  return inspection.tools
}

function resolvePersistentScope(
  asset: Readonly<McpServerAsset>,
  workspacePath: string | null,
): Readonly<HbsMcpToolPersistentApprovalScope> | undefined {
  if (asset.scope === 'session' || asset.scope === 'agent') return undefined
  if (asset.scope === 'workspace' || asset.workspaceScoped === true) {
    return workspacePath ? Object.freeze({ type: 'project' as const, projectRoot: workspacePath }) : undefined
  }
  return Object.freeze({ type: 'user' as const })
}

async function promptDesktopMcpAppToolApproval(
  windowGetter: () => BrowserWindow | null,
  input: {
    serverName: string
    toolName: string
    arguments: Record<string, unknown>
    canRememberForSession: boolean
  },
): Promise<McpAppUserApprovalDecision> {
  if (testPortsOverride?.confirmToolApproval) {
    return await testPortsOverride.confirmToolApproval(input)
  }
  const win = windowGetter()
  if (!win || win.isDestroyed()) return 'deny'
  const buttons = input.canRememberForSession
    ? ['本次允许', '本会话允许', '拒绝']
    : ['本次允许', '拒绝']
  const cancelId = buttons.length - 1
  const argsPreview = JSON.stringify(input.arguments, null, 2).slice(0, 600)
  const response = await dialog.showMessageBox(win, {
    type: 'question',
    buttons,
    defaultId: 0,
    cancelId,
    noLink: true,
    title: 'MCP 界面工具调用确认',
    message: `允许「${input.serverName}」界面调用工具 ${input.toolName} 吗？`,
    detail: argsPreview && argsPreview !== '{}' ? `调用参数：\n${argsPreview}` : undefined,
  })
  if (response.response === 0) return 'allow_once'
  if (input.canRememberForSession && response.response === 1) return 'allow_session'
  return 'deny'
}

export async function callMcpAppServerTool(
  raw: unknown,
  windowGetter: () => BrowserWindow | null,
): Promise<Record<string, unknown>> {
  if (!isRecord(raw)) throw new Error('mcp_app_call_tool_invalid')
  const req = raw as unknown as GenUiMcpCallToolRequest
  const record = requireStoredBinding(req)
  const toolName = typeof req.name === 'string' ? req.name.trim() : ''
  if (!toolName) throw new Error('mcp_app_tool_name_required')
  const args = req.arguments === undefined ? {} : isRecord(req.arguments) ? req.arguments : null
  if (!args) throw new Error('mcp_app_tool_arguments_invalid')

  const binding = resolveLiveServerBinding(record)
  const tools = await loadServerDiscoveredTools(binding)
  const targetTool = tools.find((entry) => entry.name === toolName)
  if (!targetTool) {
    throw new Error(`mcp_app_tool_not_found:${toolName}`)
  }
  if (!isMcpToolAppCallable((targetTool as Record<string, unknown>)._meta)) {
    throw new Error(`mcp_app_tool_visibility_denied:${toolName}`)
  }

  const mode = resolveHbsMcpToolApprovalMode(binding.asset, toolName)
  const syntheticCapability = {
    mcpAnnotations: targetTool.annotations,
  } as Pick<RuntimeCapabilityEntry, 'mcpAnnotations'> as RuntimeCapabilityEntry
  const needsApproval = hbsMcpToolRequiresApproval({ mode, capability: syntheticCapability })
  const profileId = activeHbsEnvironmentProfileId(
    'environment' in binding ? binding.environment : undefined,
    HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  )
  const fullAccessBypass = mode === 'auto' && profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS
  const persistentScope = resolvePersistentScope(binding.asset, record.workspacePath)
  const remembered = hbsMcpApprovalCanBeRemembered(mode) && isHbsMcpToolApprovalRemembered({
    sessionId: record.sessionId,
    serverId: binding.asset.id,
    toolName,
    ...(persistentScope ? { persistentScope } : {}),
  })

  if (needsApproval && !fullAccessBypass && !remembered) {
    const decision = await promptDesktopMcpAppToolApproval(windowGetter, {
      serverName: record.serverName,
      toolName,
      arguments: args,
      canRememberForSession: hbsMcpApprovalCanBeRemembered(mode),
    })
    if (decision === 'deny') {
      throw new Error('mcp_app_tool_call_denied_by_user')
    }
    if (decision === 'allow_session' && hbsMcpApprovalCanBeRemembered(mode)) {
      rememberHbsMcpToolApprovalForSession({
        sessionId: record.sessionId,
        serverId: binding.asset.id,
        toolName,
      })
    }
  }

  const callTool = testPortsOverride?.callTool ?? callManagedMcpTool
  const sessionIdentity = createHash('sha256')
    .update(`mcp-app:${record.sessionId}:${binding.asset.id}:${binding.manifestPath}`)
    .digest('hex')
  const call = await callTool(binding.asset, toolName, args, {
    workspacePath: record.workspacePath ?? undefined,
    toolTimeoutPreferencePath: binding.manifestPath,
    session: {
      sessionId: record.sessionId,
      identity: sessionIdentity,
      isCurrent: () => revalidateHostMcpServerToolBinding(binding),
    },
    callId: `mcp-app:${randomUUID()}`,
    hostAssetProvenance: createHostMcpAssetProvenance(binding),
  })

  if (!call.ok && !call.isError) {
    throw new Error(call.errors.join('; ') || 'mcp_app_tool_call_failed')
  }
  const rawResult = isRecord(call.result) ? call.result : null
  const content = Array.isArray(call.content)
    ? call.content
    : Array.isArray(rawResult?.content)
      ? rawResult.content
      : []
  return {
    content,
    ...(rawResult?.structuredContent !== undefined ? { structuredContent: rawResult.structuredContent } : {}),
    ...(call.isError !== undefined ? { isError: call.isError } : {}),
    ...(isRecord(rawResult?._meta) ? { _meta: rawResult._meta } : {}),
  }
}

async function promptDesktopMcpAppResourceApproval(
  windowGetter: (() => BrowserWindow | null) | undefined,
  input: {
    serverName: string
    action: 'read' | 'list'
    uri?: string
  },
): Promise<McpAppUserApprovalDecision> {
  if (testPortsOverride?.confirmResourceApproval) {
    return await testPortsOverride.confirmResourceApproval(input)
  }
  const win = windowGetter?.()
  if (!win || win.isDestroyed()) return 'deny'
  const buttons = ['本次允许', '本会话允许', '拒绝']
  const response = await dialog.showMessageBox(win, {
    type: 'question',
    buttons,
    defaultId: 0,
    cancelId: 2,
    noLink: true,
    title: 'MCP 界面资源访问确认',
    message: input.action === 'list'
      ? `允许「${input.serverName}」界面列出服务器资源吗？`
      : `允许「${input.serverName}」界面读取服务器资源吗？`,
    detail: input.uri ? `资源 URI：${input.uri}` : undefined,
  })
  if (response.response === 0) return 'allow_once'
  if (response.response === 1) return 'allow_session'
  return 'deny'
}

async function promptDesktopMcpAppOpenLink(
  windowGetter: (() => BrowserWindow | null) | undefined,
  url: string,
): Promise<boolean> {
  if (testPortsOverride?.confirmOpenLink) {
    return await testPortsOverride.confirmOpenLink({ url })
  }
  const win = windowGetter?.()
  if (!win || win.isDestroyed()) return false
  const response = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['打开链接', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: '打开外部链接确认',
    message: 'MCP 交互界面请求在外部浏览器中打开链接：',
    detail: url,
  })
  return response.response === 0
}

function isForbiddenExternalLinkHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (!lower || lower === 'localhost' || lower.endsWith('.localhost') || lower === '::1' || lower === '::') {
    return true
  }
  if (/^127\./u.test(lower) || /^10\./u.test(lower) || /^0\./u.test(lower) || /^169\.254\./u.test(lower) || /^192\.168\./u.test(lower)) {
    return true
  }
  if (/^172\.(?:1[6-9]|2\d|3[01])\./u.test(lower)) return true
  if (/^(?:fc|fd|fe[89ab])/iu.test(lower)) return true
  return false
}

export async function readMcpAppServerResource(
  raw: unknown,
  windowGetter?: () => BrowserWindow | null,
): Promise<Record<string, unknown>> {
  if (!isRecord(raw)) throw new Error('mcp_app_read_resource_invalid')
  const req = raw as unknown as GenUiMcpReadResourceRequest
  const record = requireStoredBinding(req)
  const uri = typeof req.uri === 'string' ? req.uri.trim() : ''
  if (!uri || uri.length > 2048 || /[\0\r\n]/u.test(uri)) {
    throw new Error('mcp_app_resource_uri_invalid')
  }
  const isUiResource = uri.toLowerCase().startsWith('ui://')
  if (!isUiResource) {
    const approvalKey = `${record.sessionId}:${record.serverId}:read`
    if (!rememberedResourceApprovals.has(approvalKey)) {
      const decision = await promptDesktopMcpAppResourceApproval(windowGetter, {
        serverName: record.serverName,
        action: 'read',
        uri,
      })
      if (decision === 'deny') {
        throw new Error('mcp_app_resource_access_denied_by_user')
      }
      if (decision === 'allow_session') {
        rememberedResourceApprovals.add(approvalKey)
      }
    }
  }
  const binding = resolveLiveServerBinding(record)
  const callTool = testPortsOverride?.callTool ?? callManagedMcpTool
  const sessionIdentity = createHash('sha256')
    .update(`mcp-app:${record.sessionId}:${binding.asset.id}:${binding.manifestPath}`)
    .digest('hex')
  const call = await callTool(binding.asset, 'resources/read', { uri }, {
    resourceMethod: 'resources/read',
    workspacePath: record.workspacePath ?? undefined,
    toolTimeoutPreferencePath: binding.manifestPath,
    session: {
      sessionId: record.sessionId,
      identity: sessionIdentity,
      isCurrent: () => revalidateHostMcpServerToolBinding(binding),
    },
    callId: `mcp-app-read:${randomUUID()}`,
    hostAssetProvenance: createHostMcpAssetProvenance(binding),
  })
  if (!call.ok || call.isError) {
    throw new Error(call.errors.join('; ') || 'mcp_app_read_resource_failed')
  }
  const rawResult = isRecord(call.result) ? call.result : null
  const protocolResult = rawResult && isRecord(rawResult._meta) && isRecord(rawResult._meta.resourceProtocolResult)
    ? rawResult._meta.resourceProtocolResult
    : rawResult
  const contents = Array.isArray(protocolResult?.contents) ? protocolResult.contents : []
  if (Buffer.byteLength(JSON.stringify(contents), 'utf8') > MAX_MCP_APP_RESOURCE_CONTENT_BYTES) {
    throw new Error('mcp_app_resource_too_large')
  }
  return { contents }
}

export async function listMcpAppServerResources(
  raw: unknown,
  windowGetter?: () => BrowserWindow | null,
): Promise<Record<string, unknown>> {
  if (!isRecord(raw)) throw new Error('mcp_app_list_resources_invalid')
  const req = raw as unknown as GenUiMcpListResourcesRequest
  const record = requireStoredBinding(req)
  if (req.cursor !== undefined && typeof req.cursor !== 'string') {
    throw new Error('mcp_app_cursor_invalid')
  }
  const approvalKey = `${record.sessionId}:${record.serverId}:list`
  if (!rememberedResourceApprovals.has(approvalKey)) {
    const decision = await promptDesktopMcpAppResourceApproval(windowGetter, {
      serverName: record.serverName,
      action: 'list',
    })
    if (decision === 'deny') {
      throw new Error('mcp_app_resource_access_denied_by_user')
    }
    if (decision === 'allow_session') {
      rememberedResourceApprovals.add(approvalKey)
    }
  }
  const binding = resolveLiveServerBinding(record)
  const callTool = testPortsOverride?.callTool ?? callManagedMcpTool
  const sessionIdentity = createHash('sha256')
    .update(`mcp-app:${record.sessionId}:${binding.asset.id}:${binding.manifestPath}`)
    .digest('hex')
  const call = await callTool(
    binding.asset,
    'resources/list',
    req.cursor ? { cursor: req.cursor } : {},
    {
      resourceMethod: 'resources/list',
      workspacePath: record.workspacePath ?? undefined,
      toolTimeoutPreferencePath: binding.manifestPath,
      session: {
        sessionId: record.sessionId,
        identity: sessionIdentity,
        isCurrent: () => revalidateHostMcpServerToolBinding(binding),
      },
      callId: `mcp-app-list:${randomUUID()}`,
      hostAssetProvenance: createHostMcpAssetProvenance(binding),
    },
  )
  if (!call.ok || call.isError) {
    throw new Error(call.errors.join('; ') || 'mcp_app_list_resources_failed')
  }
  const rawResult = isRecord(call.result) ? call.result : null
  const protocolResult = rawResult && isRecord(rawResult._meta) && isRecord(rawResult._meta.resourceProtocolResult)
    ? rawResult._meta.resourceProtocolResult
    : rawResult
  return {
    resources: Array.isArray(protocolResult?.resources) ? protocolResult.resources : [],
    ...(typeof protocolResult?.nextCursor === 'string' ? { nextCursor: protocolResult.nextCursor } : {}),
  }
}

export async function openMcpAppExternalLink(
  raw: unknown,
  windowGetter?: () => BrowserWindow | null,
): Promise<Record<string, never>> {
  if (!isRecord(raw)) throw new Error('mcp_app_open_link_invalid')
  const req = raw as unknown as GenUiMcpOpenLinkRequest
  if (typeof req.url !== 'string' || !req.url.trim()) {
    throw new Error('mcp_app_open_link_invalid')
  }
  let parsed: URL
  try {
    parsed = new URL(req.url.trim())
  } catch {
    throw new Error('mcp_app_open_link_invalid')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('mcp_app_open_link_protocol_forbidden')
  }
  if (parsed.username || parsed.password || isForbiddenExternalLinkHost(parsed.hostname)) {
    throw new Error('mcp_app_open_link_destination_forbidden')
  }
  const now = Date.now()
  while (openLinkTimestamps.length > 0 && now - openLinkTimestamps[0]! > OPEN_LINK_RATE_WINDOW_MS) {
    openLinkTimestamps.shift()
  }
  if (openLinkTimestamps.length >= OPEN_LINK_MAX_PER_WINDOW) {
    throw new Error('mcp_app_open_link_rate_limited')
  }
  const approved = await promptDesktopMcpAppOpenLink(windowGetter, parsed.toString())
  if (!approved) {
    throw new Error('mcp_app_open_link_denied_by_user')
  }
  openLinkTimestamps.push(now)
  const opener = testPortsOverride?.openExternalUrl ?? ((url: string) => shell.openExternal(url))
  await opener(parsed.toString())
  return {}
}

export function cleanupDeletedSessionsMcpAppData(deletedSessionIds: readonly string[]): void {
  try {
    const dir = path.join(resolveAppStorageBaseDir(), 'ui-state', 'mcp-apps')
    if (!fs.existsSync(dir)) return
    for (const sessionId of deletedSessionIds) {
      const trimmed = sessionId.trim()
      if (!trimmed) continue
      fs.rmSync(path.join(dir, `${hashGenUiSessionId(trimmed)}.json`), { force: true })
    }
  } catch {
    // Isolate cleanup failures from session deletion commits.
  }
}
