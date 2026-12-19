// SPDX-License-Identifier: MPL-2.0
import type { McpServerAsset } from '@shared/assets/assetContracts'
import type { McpServerInspectionMetadata, McpServerInspectionResult } from '@shared/extensions/mcp'
import { MCP_RESOURCE_METHODS, mcpResourceToolDefinition } from '@shared/tools/mcpResourceTools'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { projectEnvironmentMcpRuntimeCapabilities } from '@shared/runtime/runtimeCapabilityRegistry'
import { resolveHeadlessBrowserMcpSource } from '../../browser/headless-browser-mcp'
import { bindDiscoveredHbsMcpCapability, isDiscoveredHbsMcpCapability, resolveDiscoveredHbsMcpToolSelection } from '../../harness/chat/hbs-harness-mcp-tools'
import {
  createHostMcpAssetProvenance,
  resolveHostMcpServerToolBinding,
  revalidateHostMcpServerToolBinding,
} from '../../harness/mcp/mcp-host-asset-registry'
import type { HbsEnvironmentPermissionSnapshot } from '../../tools/permissions/environment-permission-snapshot'
import {
  invalidateMcpDiscoveryInspectionCache,
  mcpDiscoveryInspectionCache,
} from '../../tools/mcp/mcp-discovery-inspection-cache'
import { resolveMcpProtocolPolicy } from '../../tools/mcp/mcp-protocol-policy'
import { inspectMcpServer } from '../../tools/mcp/mcp-server-inspector'

function environmentMcpDiscoveryKey(input: Readonly<{
  environmentDigest: string
  manifestPath: string
  scope: string
  transport: string
  contentHash: string
  processDefinitionDigest: string
  serverId: string
  workspacePath?: string
  sessionId?: string
  protocolPolicy: string
}>) {
  return JSON.stringify([
    input.environmentDigest,
    input.manifestPath,
    input.scope,
    input.transport,
    input.contentHash,
    input.processDefinitionDigest,
    input.serverId,
    input.workspacePath ?? null,
    input.sessionId ?? null,
    input.protocolPolicy,
    'tools-only',
  ])
}

export interface ChatMcpServiceFailureSummary {
  readonly status: 'needs-auth' | 'unavailable'
  readonly summary: string
}

export interface ChatEnvironmentMcpCatalog {
  id: string
  name: string
  ready?: RuntimeCapabilityEntry[]
  failure?: ChatMcpServiceFailureSummary
  discovery: Promise<RuntimeCapabilityEntry[]>
}

function sanitizeMcpDiagnosticText(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : String(raw ?? '')
  const collapsed = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [REDACTED]')
    .replace(/\b(sk|rk|pk|ghp|gho|xoxb|xoxp|AIza)[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED]')
    .replace(/([?&](?:api_?key|access_?token|token|secret|password|auth|sig|signature)=)[^&\s]+/giu, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/giu, '$1[REDACTED]@')
    .replace(/\s+/gu, ' ')
    .trim()
  return collapsed.slice(0, 220) || 'connection error'
}

function summarizeMcpInspectionFailure(
  serverName: string,
  inspection: Pick<McpServerInspectionResult, 'ok' | 'status' | 'errors'>,
): ChatMcpServiceFailureSummary | undefined {
  if (inspection.ok) return undefined
  const detail = sanitizeMcpDiagnosticText(inspection.errors[0] ?? inspection.status)
  if (
    String(inspection.status) === 'needs-auth'
    || /\b(?:needs[-_ ]auth|oauth|401|unauthorized|unauthenticated|authentication required)\b/iu.test(detail)
  ) {
    return Object.freeze({
      status: 'needs-auth',
      summary: `MCP service "${serverName}" requires authentication (${detail}). Ask the user to sign in or configure credentials in Service Connections (连接管理).`,
    })
  }
  return Object.freeze({
    status: 'unavailable',
    summary: `MCP service "${serverName}" is currently unavailable (${detail}). Check Service Connections or runtime dependencies.`,
  })
}

function summarizeMcpExceptionFailure(
  serverName: string,
  error: unknown,
): ChatMcpServiceFailureSummary {
  const detail = sanitizeMcpDiagnosticText(error)
  const isAuth = /\b(?:needs[-_ ]auth|oauth|401|unauthorized|unauthenticated|authentication required)\b/iu.test(detail)
  return Object.freeze({
    status: isAuth ? 'needs-auth' : 'unavailable',
    summary: isAuth
      ? `MCP service "${serverName}" requires authentication (${detail}). Ask the user to sign in or configure credentials in Service Connections (连接管理).`
      : `MCP service "${serverName}" could not be bound or connected (${detail}). Check Service Connections or runtime dependencies.`,
  })
}

function sortCapabilitiesById(entries: readonly RuntimeCapabilityEntry[]): RuntimeCapabilityEntry[] {
  return [...entries].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
}

function requestedMightTargetServer(requested: readonly string[] | undefined, serverId: string): boolean {
  if (!requested) return true
  if (requested.length === 0) return false
  return requested.some((name) => (
    (!/^mcp_[0-9a-f]{32}$/u.test(name) && !name.startsWith('mcp:'))
    || name.includes(`:${serverId}:`)
  ))
}

export function projectChatMcpCatalog(
  discovery: readonly ChatEnvironmentMcpCatalog[],
  project: (entries: RuntimeCapabilityEntry[]) => RuntimeCapabilityEntry[],
  requested?: readonly string[],
  keepMountedServices = false,
  inheritedServiceIds?: readonly string[],
) {
  const ready = project(sortCapabilitiesById(discovery.flatMap(server => server.ready ?? [])))
  const unresolved = discovery.filter(server => server.ready === undefined)
  const failedRelevant = discovery.filter(server => server.failure !== undefined && requestedMightTargetServer(requested, server.id))
  const match = (entries: RuntimeCapabilityEntry[], names: readonly string[]) => {
    const matched = new Set(resolveDiscoveredHbsMcpToolSelection(entries, names))
    return entries.filter(entry => matched.has(entry.name))
  }
  const inheritedServices = new Set(inheritedServiceIds)
  const preserveDirectory = keepMountedServices && (requested === undefined || inheritedServices.size > 0)
  if (!preserveDirectory && requested && !unresolved.length && !failedRelevant.length) return { ready: match(ready, requested) }

  const exact = requested ? new Set(requested) : undefined
  const matchesExact = (entry: RuntimeCapabilityEntry) => exact?.has(entry.name) || exact?.has(entry.id)
  const readySelection = requested ? ready.filter(matchesExact) : ready
  const missing = requested?.filter(name => !readySelection.some(entry => entry.id === name || entry.name === name))
  // An exact qualified name is bound by the chosen server's own catalog. A
  // legacy bare alias can only resolve once its uniqueness is known.
  const bare = missing?.filter(name => !/^mcp_[0-9a-f]{32}$/u.test(name) && !name.startsWith('mcp:')) ?? []
  // Keep the service entry point across cold and warm turns without widening explicit selections.
  if (!preserveDirectory && missing?.length === 0) return { ready: readySelection }
  const pendingSet = new Set<ChatEnvironmentMcpCatalog>(preserveDirectory || bare.length ? discovery : [...unresolved, ...failedRelevant])
  const candidates = discovery.filter(server => pendingSet.has(server) && (inheritedServiceIds === undefined || inheritedServices.has(server.id)))
  if (!candidates.length) return { ready: readySelection }
  return {
    ready: readySelection,
    pending: {
      servers: candidates.map(({ id, name, failure }) => ({
        id,
        name,
        ...(!preserveDirectory && failure ? { status: failure.status, statusSummary: failure.summary } : {}),
      })),
      diagnose: async (serverId: string): Promise<ChatMcpServiceFailureSummary | undefined> => {
        const server = candidates.find(entry => entry.id === serverId)
        if (!server) return undefined
        await server.discovery
        return server.failure
      },
      resolve: async (serverId: string) => {
        const server = candidates.find(entry => entry.id === serverId)
        if (!server) return []
        const raw = sortCapabilitiesById(await server.discovery)
        const entries = project(raw)
        if (!requested) return entries
        const selected = entries.filter(matchesExact)
        if (!bare.length || discovery.some(item => item !== server && item.ready === undefined)) return selected
        const all = project(sortCapabilitiesById(discovery.flatMap(item => item === server ? raw : item.ready ?? [])))
        const resolved = new Set(match(all, bare).map(entry => entry.id))
        return entries.filter(entry => matchesExact(entry) || resolved.has(entry.id))
      },
    },
  }
}

/** Freeze the parent's selected, discovered leaves when a child or workflow is dispatched.
 * Discovery was started concurrently before parent inference. A failed server grants no leaves. */
export async function resolveDelegatedMcpToolNames(allowed: readonly string[], mounted: readonly string[], catalog: {
  readonly servers: readonly { readonly id: string }[]
  readonly resolve: (serverId: string) => Promise<RuntimeCapabilityEntry[]>
}): Promise<string[]> {
  const results = await Promise.allSettled(catalog.servers.filter(server => mounted.includes(server.id)).map(async ({ id }) =>
    (await catalog.resolve(id)).filter(entry => entry.sourceRef.id === id && isDiscoveredHbsMcpCapability(entry)).map(entry => entry.name)))
  return [...new Set([...allowed, ...results.flatMap(result => result.status === 'fulfilled' ? result.value : [])])]
}

export function startChatEnvironmentMcpDiscovery(input: Readonly<{
  sessionId?: string
  environment?: Readonly<HbsEnvironmentPermissionSnapshot>
  mountedAssets?: readonly McpServerAsset[]
  workspacePath?: string
  allowWorkspaceStdio?: boolean
  signal?: AbortSignal
}>) {
  const catalog: ChatEnvironmentMcpCatalog[] = []
  const seen = new Set<string>()
  const seenComponents = new Set<string>()
  for (const server of input.mountedAssets ?? []) {
    if (!server.enabled || seen.has(server.id)) continue
    seen.add(server.id)
    if (input.signal?.aborted) break
    try {
      const binding = resolveHostMcpServerToolBinding({
        serverId: server.id,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        workspacePath: input.workspacePath,
        environment: input.environment,
      })
      if (!binding.asset.enabled) continue
      if (binding.scope === 'workspace' && binding.asset.transport !== 'http' && !input.allowWorkspaceStdio) {
        throw new Error('mcp_workspace_process_sandbox_unavailable')
      }
      // Only a Host-verified historical alias may share a component identity.
      // Same URL/command or package-authored metadata never merges independent servers.
      const browserComponent = binding.environment ? undefined
        : 'cwdIdentity' in binding ? binding.browserComponentId : resolveHeadlessBrowserMcpSource(binding.asset)?.asset.id
      const component = browserComponent ? `browser-component:${browserComponent}` : `server:${binding.asset.id}`
      if (seenComponents.has(component)) continue
      seenComponents.add(component)
      const key = environmentMcpDiscoveryKey({
        environmentDigest: binding.environment?.environmentDigest ?? 'mounted-profile',
        manifestPath: binding.manifestPath,
        scope: binding.scope,
        transport: binding.asset.transport,
        contentHash: binding.contentHash,
        processDefinitionDigest: binding.processDefinitionDigest,
        serverId: binding.asset.id,
        sessionId: input.sessionId,
        protocolPolicy: resolveMcpProtocolPolicy(binding.asset),
        workspacePath: input.workspacePath,
      })
      const cached = mcpDiscoveryInspectionCache.read(key)
      const identity = { id: binding.asset.id, name: binding.asset.name }
      if (cached) {
        // The lookup and projection use the binding just resolved on this stack.
        const ready = projectInspection(binding, cached)
        const failure = summarizeMcpInspectionFailure(binding.asset.name, cached)
        catalog.push({
          ...identity,
          ready,
          ...(failure ? { failure } : {}),
          discovery: Promise.resolve(ready),
        })
        continue
      }
      const pending = mcpDiscoveryInspectionCache.getOrLoad({
        key,
        serverId: binding.asset.id,
        ...(input.signal ? { signal: input.signal } : {}),
        load: async (signal) => await inspectMcpServer(binding.asset, {
          workspacePath: input.workspacePath,
          discoverCapabilities: true,
          assertCurrent: () => { if (!revalidateHostMcpServerToolBinding(binding)) throw new Error('mcp_asset_authority_changed') },
          discoverTools: true,
          discoverResources: false,
          discoverPrompts: false,
          hostAssetProvenance: createHostMcpAssetProvenance(binding),
          signal,
        }),
      })
      const entry: ChatEnvironmentMcpCatalog = {
        ...identity,
        discovery: pending.then((inspection) => {
          const failure = summarizeMcpInspectionFailure(binding.asset.name, inspection)
          if (failure) entry.failure = failure
          // Discovery may outlive the installation or its process definition.
          if (revalidateHostMcpServerToolBinding(binding)) {
            entry.ready = projectInspection(binding, inspection)
          } else {
            invalidateMcpDiscoveryInspectionCache(binding.asset.id)
            entry.ready = []
          }
          return entry.ready
        }).catch((error) => {
          entry.failure = summarizeMcpExceptionFailure(binding.asset.name, error)
          entry.ready = []
          return entry.ready
        }),
      }
      catalog.push(entry)
    } catch (error) {
      // Record a sanitized failure summary so mounted unauthenticated/broken servers
      // surface accurate diagnostics instead of silently vanishing.
      catalog.push({
        id: server.id,
        name: server.name,
        ready: [],
        failure: summarizeMcpExceptionFailure(server.name, error),
        discovery: Promise.resolve([]),
      })
    }
  }
  return catalog
}

function projectInspection(
  binding: ReturnType<typeof resolveHostMcpServerToolBinding>,
  inspection: McpServerInspectionResult,
): RuntimeCapabilityEntry[] {
  const metadata: McpServerInspectionMetadata = {
    checkedAt: inspection.startedAt,
    ok: inspection.ok,
    status: inspection.status,
    durationMs: inspection.durationMs,
    ...(inspection.protocolVersion ? { protocolVersion: inspection.protocolVersion } : {}),
    ...(inspection.instructions !== undefined ? { instructions: inspection.instructions } : {}),
    ...(inspection.serverInfo ? { serverInfo: inspection.serverInfo } : {}),
    ...(inspection.advertisedCapabilities ? { advertisedCapabilities: inspection.advertisedCapabilities } : {}),
    discoveredTools: [...inspection.tools],
    discoveredResources: [...inspection.resources],
    discoveredPrompts: [...inspection.prompts],
    errors: [...inspection.errors],
    ...(inspection.errors[0] ? { lastError: inspection.errors[0] } : {}),
    ...(inspection.stderr ? { stderr: inspection.stderr } : {}),
  }
  const capabilities = projectEnvironmentMcpRuntimeCapabilities({
    asset: binding.asset, manifestPath: binding.manifestPath, inspection: metadata, scope: binding.scope,
  }).map(capability => bindDiscoveredHbsMcpCapability(capability, binding))
  if (inspection.ok && inspection.advertisedCapabilities?.resources === true) {
    for (const method of MCP_RESOURCE_METHODS) {
      const entries = projectEnvironmentMcpRuntimeCapabilities({
        asset: binding.asset, manifestPath: binding.manifestPath,
        inspection: { ...metadata, discoveredTools: [mcpResourceToolDefinition(method)] }, scope: binding.scope,
      })
      for (const capability of entries) {
        // Resource methods cannot collide with an equally named remote tool.
        capabilities.push(bindDiscoveredHbsMcpCapability({ ...capability, id: `${capability.id}:protocol-resource` }, { ...binding, resourceMethod: method }))
      }
    }
  }
  return capabilities
}

export async function discoverChatEnvironmentMcpCapabilities(
  input: Parameters<typeof startChatEnvironmentMcpDiscovery>[0],
): Promise<RuntimeCapabilityEntry[]> {
  return (await Promise.all(startChatEnvironmentMcpDiscovery(input).map(server => server.discovery))).flat()
}
