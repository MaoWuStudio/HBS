// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { ComposerMcpCatalog, ComposerMcpQuery, ComposerMcpResult, ComposerMcpSource } from '@shared/extensions/composerMcp'
import { resolveMcpStartupTimeoutMs, type McpDiscoveredItem } from '@shared/extensions/mcp'
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { projectEnvironmentMcpRuntimeCapabilities } from '@shared/runtime/runtimeCapabilityRegistry'
import { resolveSessionRuntimeAssembly, type SessionRuntimeAssemblyResult } from '../agents/agent-runtime-assembly'
import { createRuntimeWorkspaceAssetLease } from '../agents/runtime-asset-inventory'
import { getSessionSecurityInstanceId } from '../../persistence/database/app-database'
import {
  createHostMcpAssetProvenance,
  hostMcpToolBindingIdentity,
  resolveHostMcpServerConfiguration,
  resolveHostMcpServerToolBinding,
  revalidateHostMcpServerToolBinding,
  type HostMcpServerToolBinding,
} from './mcp-host-asset-registry'
import { bindDiscoveredHbsMcpCapability, isDiscoveredHbsMcpCapability } from '../chat/hbs-harness-mcp-tools'
import { composerToolRequests, selectDirectMcp } from '../chat/composer-mcp-request'
import { ComposerMcpError, getComposerPrompt, projectComposerPrompts } from '../../tools/mcp/mcp-composer-prompt'
import { normalizeAdvertisedCapabilities, spawnMcpServerProcess } from '../../tools/mcp/mcp-server-inspector'
import { terminateMcpProcessAndWait } from '../../tools/mcp/mcp-process-lifecycle'
import { requestOptionalList } from '../../tools/mcp/mcp-catalog'
import { resolveMcpProtocolPolicy } from '../../tools/mcp/mcp-protocol-policy'
import { resolveHostMcpToolTimeoutMs } from '../../tools/mcp/mcp-tool-timeout-preferences'
import { connectStdioMcpClient } from '../../tools/mcp/mcp-stdio-transport'
import { createRemoteMcpJsonRpcClient } from '../../tools/mcp/mcp-remote-json-rpc-client'
import type { McpClientConnection } from '../../tools/mcp/mcp-client'

type Scope = Extract<ComposerMcpQuery, { type: 'servers' | 'catalog' | 'prompt' }>
type Operation = Exclude<Scope, { type: 'servers' }>
const changed = '当前会话、服务或目录已变更，请重新选择。'

function sessionFor(query: Scope) {
  const session = query.sessionId ? getSessionSecurityInstanceId(query.sessionId) : null
  if (query.sessionId && !session) throw new ComposerMcpError(changed)
  const lease = query.workspacePath ? createRuntimeWorkspaceAssetLease(query.workspacePath, query.sessionId) : null
  try {
    const workspacePath = lease?.workspace.path ?? null
    const runtime = resolveSessionRuntimeAssembly(query.sessionId ?? undefined, { workspacePath, persistMetadata: false })
    // A restricted surface cannot inspect a service-wide Prompt list under a narrower tool grant.
    if (
      !runtime ||
      runtime.extensionAgent ||
      runtime.secretarySession ||
      !isRuntimeContextSourceActive(runtime.runtimeContextPolicy, 'tools')
    )
      return null
    return { runtime, workspacePath, session }
  } finally {
    lease?.release()
  }
}

function composerSources(query: Scope, session: ReturnType<typeof sessionFor>): ComposerMcpSource[] {
  if (!session) return []
  const { runtime, workspacePath } = session
  return runtime.mcpServerAssets.flatMap((asset): ComposerMcpSource[] => {
    if (
      !asset.enabled ||
      runtime.capabilityPolicy?.mcpDisabled.includes(asset.id) ||
      (asset.transport !== 'stdio' && asset.transport !== 'http') ||
      (query.type !== 'servers' && asset.id !== query.serverId)
    )
      return []
    try {
      const config = resolveHostMcpServerConfiguration({ serverId: asset.id, workspacePath })
      if (
        !config.asset.enabled ||
        config.asset.transport !== asset.transport ||
        (config.scope === 'workspace' && asset.transport === 'stdio')
      )
        return []
      const revision = createHash('sha256')
        .update(
          JSON.stringify([
            session.session,
            workspacePath,
            config.scope,
            config.manifestPath,
            config.contentHash,
            runtime.agentID,
            runtime.mcpToolRestriction,
            runtime.toolPreferences,
          ]),
        )
        .digest('hex')
      return [{ id: asset.id, name: asset.name, transport: asset.transport, revision }]
    } catch {
      return []
    } // One broken manifest must not hide healthy peers.
  })
}

export function projectComposerTools(
  binding: HostMcpServerToolBinding,
  tools: McpDiscoveredItem[],
  runtime: Pick<SessionRuntimeAssemblyResult, 'mcpToolRestriction' | 'toolPreferences' | 'capabilityPolicy'>,
) {
  const counts = new Map<string, number>()
  for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
  const entries = projectEnvironmentMcpRuntimeCapabilities({
    asset: binding.asset,
    manifestPath: binding.manifestPath,
    scope: binding.scope,
    inspection: {
      ok: true,
      checkedAt: new Date().toISOString(),
      durationMs: 0,
      status: 'ok',
      discoveredTools: tools.filter((tool) => tool.name.trim() && counts.get(tool.name) === 1),
      discoveredResources: [],
      discoveredPrompts: [],
      errors: [],
    },
  }).map((entry) => bindDiscoveredHbsMcpCapability(entry, binding))
  const projected = selectDirectMcp(entries, runtime).filter(isDiscoveredHbsMcpCapability)
  const requests = composerToolRequests(projected)
  return projected.map((entry, index) => ({
    name: requests[index]!.toolName!,
    description: entry.description,
    request: requests[index]!,
  }))
}

/** Local declarations first. Only an explicit, source-bound selection opens an inspector connection. */
export async function runComposerMcp(query: Scope, signal: AbortSignal): Promise<ComposerMcpResult> {
  const admitted = () => {
    signal.throwIfAborted()
    const scope = sessionFor(query)
    const sources = composerSources(query, scope)
    if (query.type !== 'servers' && (!scope || sources.length !== 1 || sources[0]?.revision !== query.revision))
      throw new ComposerMcpError(changed)
    return { scope, sources }
  }
  const { scope, sources } = admitted()
  if (query.type === 'servers') return { type: 'servers', servers: sources }
  if (!scope) throw new ComposerMcpError(changed)
  const { runtime, workspacePath } = scope
  const binding = resolveHostMcpServerToolBinding({
    serverId: query.serverId,
    sessionId: query.sessionId ?? undefined,
    workspacePath,
  })
  if (!binding.asset.enabled || (binding.scope === 'workspace' && binding.asset.transport !== 'http'))
    throw new ComposerMcpError(changed)
  const allowPrompts = !runtime.mcpToolRestriction?.serverIds.includes(query.serverId)
  if (query.type === 'prompt' && !allowPrompts) throw new ComposerMcpError('此工作面仅允许指定工具。')
  const assertCurrent = () => {
    admitted()
    if (!revalidateHostMcpServerToolBinding(binding)) throw new ComposerMcpError(changed)
  }
  const { asset } = binding
  const dirty = new Set<string>()
  const options = {
    assertCurrent,
    onListChanged: (kind: string) => {
      dirty.add(kind)
    },
    protocolPolicy: resolveMcpProtocolPolicy(asset),
    hostAssetProvenance: createHostMcpAssetProvenance(binding),
  }
  const startup = resolveMcpStartupTimeoutMs(asset)
  const run = async (client: McpClientConnection, info: Record<string, unknown>, operation: Operation) => {
    assertCurrent()
    const capabilities = normalizeAdvertisedCapabilities(info)
    const bindingDigest = hostMcpToolBindingIdentity(binding)
    const timeoutMs = resolveHostMcpToolTimeoutMs(asset, undefined, binding.manifestPath)
    if (operation.type === 'prompt') {
      if (!capabilities?.prompts) throw new ComposerMcpError('此服务未声明提示模板。')
      return getComposerPrompt(client, operation, {
        signal,
        timeoutMs,
        bindingDigest,
        assertCurrent: () => {
          assertCurrent()
          if (dirty.has('prompts')) throw new ComposerMcpError(changed)
        },
      })
    }
    const errors: string[] = [],
      warnings: string[] = []
    const tools = capabilities?.tools
      ? await requestOptionalList(client, 'tools/list', 'tools', errors, timeoutMs, signal, warnings)
      : []
    const promptErrors: string[] = []
    const prompts =
      allowPrompts && capabilities?.prompts
        ? await requestOptionalList(client, 'prompts/list', 'prompts', promptErrors, timeoutMs, signal, warnings)
        : []
    assertCurrent()
    if (dirty.has('tools') || dirty.has('prompts')) throw new ComposerMcpError(changed)
    const catalog: ComposerMcpCatalog = {
      server: { serverId: asset.id, bindingDigest },
      tools: errors.length ? [] : projectComposerTools(binding, tools, runtime),
      prompts: promptErrors.length ? [] : projectComposerPrompts(prompts, warnings, bindingDigest),
      warnings: [
        ...(errors.length ? ['工具清单读取不完整，请重新加载。'] : []),
        ...(promptErrors.length ? ['提示模板清单读取不完整，请重新加载。'] : []),
        ...(warnings.length ? ['部分声明无效，已跳过。'] : []),
      ],
    }
    return { type: 'catalog' as const, catalog }
  }
  if (asset.transport === 'http') {
    const client = createRemoteMcpJsonRpcClient(asset, options)
    try {
      return await run(client, await client.connect(startup, signal), query)
    } finally {
      await client.close()
    }
  }
  const { client, info, proc } = await connectStdioMcpClient(
    (launchSignal, timeoutMs) =>
      spawnMcpServerProcess(asset, workspacePath, {
        hostAssetProvenance: options.hostAssetProvenance,
        signal: launchSignal,
        timeoutMs,
      }),
    options,
    startup,
    signal,
  )
  try {
    return await run(client, info, query)
  } finally {
    try {
      await client.close()
    } finally {
      await terminateMcpProcessAndWait(proc)
    }
  }
}
