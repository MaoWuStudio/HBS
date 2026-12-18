// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'path'
import { serializeCanonicalJson, type JsonValue } from '@hongbaoshu/harness-core'
import { resolveHeadlessBrowserMcpBinding } from '../../browser/headless-browser-mcp'
import { getExtensionManager } from '../../extensions/extension-manager-instance'

import type { McpServerAsset } from '@shared/assets/assetContracts'
import { resolveMcpAssetEnvironment } from '../../assets/mcp-asset-credentials'
import { loadConfig } from '../../config/config-store'
import type { HbsEnvironmentPermissionSnapshot } from '../../tools/permissions/environment-permission-snapshot'
import { resolveBoundedHostMcpManifest } from '../../tools/mcp/mcp-host-manifest-resolver'
import {
  bindHostMcpProcessDefinition,
  type HostMcpAssetProvenance,
  type HostMcpFilesystemIdentity,
} from '../../tools/mcp/mcp-process-definition-authority'
import { bindMcpProtocolPolicy, resolveMcpProtocolPolicy } from '../../tools/mcp/mcp-protocol-policy'
import { resolveRemoteMcpUrl } from '../../tools/mcp/mcp-remote-json-rpc-client'
import { resolveHostMcpTrustedRuntime } from '../../tools/mcp/mcp-trusted-runtime-authority'
import type { AssetScanEntry } from '../../workspace/assets/asset-scanner'
import { resolveLegacyAppBaseDir, resolveProfileAssetRoot } from '../../workspace/local-space/local-space'
import { applyHostMcpServerOverride, readMcpAuthenticationConfiguration } from '../../tools/mcp/mcp-authentication-config'

export interface HostMcpServerAssetBinding {
  asset: McpServerAsset
  scope: AssetScanEntry['scope']
  manifestPath: string
  contentHash: string
  workspacePath: string | null
  processDefinitionDigest: string
  cwdIdentity: HostMcpFilesystemIdentity
  executableIdentity: HostMcpFilesystemIdentity
  entryArtifactIdentities: HostMcpFilesystemIdentity[]
  readonly browserComponentId?: string
  environment?: Readonly<HbsEnvironmentPermissionSnapshot>
  sessionId?: string
}

export interface HostMcpProcessSnapshot {
  executable: string
  argv: string[]
  cwd?: string
  manifestPath: string
  contentHash: string
  scope: string
  risk: 'unsandboxed-local-process-full-access'
  processDefinitionDigest: string
  entryArtifacts: string[]
}

export function createHostMcpAssetProvenance(
  binding: Pick<HostMcpServerAssetBinding, 'manifestPath' | 'contentHash' | 'scope' | 'processDefinitionDigest' | 'sessionId'>,
): HostMcpAssetProvenance {
  return {
    manifestPath: binding.manifestPath,
    contentHash: binding.contentHash,
    scope: binding.scope,
    processDefinitionDigest: binding.processDefinitionDigest,
    ...(binding.sessionId ? { processEnvironmentSessionId: binding.sessionId } : {}),
  }
}

/** Safe process detail: intentionally excludes the MCP environment map. */
export function createHostMcpProcessSnapshot(
  binding: HostMcpServerAssetBinding,
): HostMcpProcessSnapshot {
  return {
    executable: binding.asset.command?.trim() ?? '',
    argv: [...(binding.asset.args ?? [])],
    cwd: binding.cwdIdentity.canonicalPath,
    manifestPath: binding.manifestPath,
    contentHash: binding.contentHash,
    scope: binding.scope,
    risk: 'unsandboxed-local-process-full-access',
    processDefinitionDigest: binding.processDefinitionDigest,
    entryArtifacts: binding.entryArtifactIdentities.map((identity) => identity.canonicalPath),
  }
}

export function isSameHostMcpServerAssetBinding(
  left: HostMcpServerAssetBinding,
  right: HostMcpServerAssetBinding,
) {
  return left.manifestPath === right.manifestPath
    && left.contentHash === right.contentHash
    && left.scope === right.scope
    && (left.workspacePath ?? null) === (right.workspacePath ?? null)
    && (left.sessionId ?? null) === (right.sessionId ?? null)
    && (left.environment?.environmentDigest ?? null)
      === (right.environment?.environmentDigest ?? null)
    && left.processDefinitionDigest === right.processDefinitionDigest
    && resolveMcpProtocolPolicy(left.asset) === resolveMcpProtocolPolicy(right.asset)
    && JSON.stringify({
      id: left.asset.id,
      transport: left.asset.transport,
      command: left.asset.command,
      args: left.asset.args ?? [],
      cwd: left.asset.cwd ?? null,
      launch: left.asset.launch ?? null,
      env: left.asset.env ?? {},
      startupTimeoutMs: left.asset.startupTimeoutMs ?? null,
      toolTimeoutMs: left.asset.toolTimeoutMs ?? null,
    }) === JSON.stringify({
      id: right.asset.id,
      transport: right.asset.transport,
      command: right.asset.command,
      args: right.asset.args ?? [],
      cwd: right.asset.cwd ?? null,
      launch: right.asset.launch ?? null,
      env: right.asset.env ?? {},
      startupTimeoutMs: right.asset.startupTimeoutMs ?? null,
      toolTimeoutMs: right.asset.toolTimeoutMs ?? null,
    })
}

export interface HostRemoteMcpServerAssetBinding {
  asset: McpServerAsset
  scope: AssetScanEntry['scope']
  manifestPath: string
  contentHash: string
  workspacePath: string | null
  processDefinitionDigest: string
  environment?: Readonly<HbsEnvironmentPermissionSnapshot>
  sessionId?: string
}

export type HostMcpServerToolBinding = (HostMcpServerAssetBinding | HostRemoteMcpServerAssetBinding) & {
  readonly resourceMethod?: import('@shared/tools/mcpResourceTools').McpResourceMethod
}

/** Public observation identity includes source changes as well as the executable/transport definition. */
export function hostMcpToolBindingIdentity(binding: HostMcpServerToolBinding): string {
  return createHash('sha256').update(JSON.stringify([binding.manifestPath, binding.contentHash, binding.processDefinitionDigest])).digest('hex')
}

function getProfileAssetRoot() {
  return resolveProfileAssetRoot({
    config: loadConfig(['localSpace']).localSpace,
    legacyBaseDir: resolveLegacyAppBaseDir(),
  })
}

function normalizeWorkspacePath(value?: string | null): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  return path.resolve(value.trim())
}

function cloneMcpServerAsset(asset: McpServerAsset): McpServerAsset {
  return {
    ...asset,
    ...(Array.isArray(asset.args) ? { args: [...asset.args] } : {}),
    ...(asset.launch ? { launch: { ...asset.launch } } : {}),
    ...(asset.env ? { env: { ...asset.env } } : {}),
    ...(asset.plainEnv ? { plainEnv: { ...asset.plainEnv } } : {}),
    ...(asset.envCredentialRefs ? { envCredentialRefs: { ...asset.envCredentialRefs } } : {}),
    ...(asset.httpHeaders ? { httpHeaders: { ...asset.httpHeaders } } : {}),
    ...(asset.http_headers ? { http_headers: { ...asset.http_headers } } : {}),
    ...(asset.authentication ? { authentication: structuredClone(asset.authentication) } : {}),
    ...(asset.tools
      ? {
          tools: Object.fromEntries(Object.entries(asset.tools).map(([name, config]) => (
            [name, { ...config }]
          ))),
        }
      : {}),
    ...(Array.isArray(asset.capabilityHints) ? { capabilityHints: [...asset.capabilityHints] } : {}),
    ...(Array.isArray(asset.tags) ? { tags: [...asset.tags] } : {}),
    ...(asset.metadata ? { metadata: structuredClone(asset.metadata) } : {}),
  }
}

function resolveExtensionMcpForExecution(serverId: string) {
  const manager = getExtensionManager()
  try {
    return manager.resolveMcpAsset(serverId)
  } catch (error) {
    if (error instanceof Error && error.message === 'mcp_plugin_executable_not_supported_by_host_runtime') {
      const fallback = manager.resolveMcpAsset(serverId, { configurationOnly: true })
      if (fallback?.asset.env?.PLUGIN_DATA) {
        try { mkdirSync(fallback.asset.env.PLUGIN_DATA, { recursive: true }) } catch { /* validated by cwd/process binding */ }
      }
      return fallback
    }
    throw error
  }
}

function applyManifestOverrides<T extends { asset: McpServerAsset; manifestPath: string; contentHash: string }>(selected: T): T {
  const { asset, override } = applyHostMcpServerOverride(selected.manifestPath, cloneMcpServerAsset(selected.asset))
  if (!override) return { ...selected, asset }
  const contentHash = createHash('sha256').update(JSON.stringify([selected.contentHash, override])).digest('hex')
  return { ...selected, asset, contentHash }
}

/** Configuration access deliberately does not require a working executable, credential or enabled server. */
export function resolveHostMcpServerConfiguration(input: { serverId: string; workspacePath?: string | null }) {
  if (!input.serverId.trim() || /[\u0000-\u001f\u007f]/u.test(input.serverId)) throw new Error('mcp_server_id_invalid')
  const workspacePath = normalizeWorkspacePath(input.workspacePath)
  const selected = getExtensionManager().resolveMcpAsset(input.serverId, { configurationOnly: true }) ?? resolveBoundedHostMcpManifest({
    serverId: input.serverId, roots: { profileRoot: getProfileAssetRoot(), ...(workspacePath ? { workspaceRoot: path.join(workspacePath, '.hongbaoshu') } : {}) },
  })
  return applyManifestOverrides(selected)
}

/** Resolve executable MCP authority from Host-owned manifests only. */
export function resolveHostMcpServerAsset(input: {
  serverId: string
  sessionId?: string
  workspacePath?: string | null
  environment?: Readonly<HbsEnvironmentPermissionSnapshot>
  environmentManifestPath?: string
}): HostMcpServerAssetBinding {
  const serverId = input.serverId.trim()
  if (!serverId || /[\u0000-\u001f\u007f]/u.test(serverId)) {
    throw new Error('mcp_server_id_invalid')
  }
  const workspacePath = normalizeWorkspacePath(input.workspacePath)
  return bindStdioAsset(selectExecutionManifest(serverId, workspacePath), workspacePath, input.sessionId)
}

function selectExecutionManifest(serverId: string, workspacePath: string | null) {
  const rawSelected = resolveExtensionMcpForExecution(serverId) ?? resolveBoundedHostMcpManifest({
    serverId,
    roots: {
      profileRoot: getProfileAssetRoot(),
      ...(workspacePath ? { workspaceRoot: path.join(workspacePath, '.hongbaoshu') } : {}),
    },
  })
  return applyManifestOverrides(rawSelected)
}

function bindStdioAsset(
  selected: ReturnType<typeof selectExecutionManifest>, workspacePath: string | null, sessionId?: string,
): HostMcpServerAssetBinding {
  const { asset, source: pluginSource } = resolveHeadlessBrowserMcpBinding(cloneMcpServerAsset(selected.asset), { sessionId, workspacePath })
  const processDefinition = bindHostMcpProcessDefinition(asset, workspacePath, sessionId)
  return {
    asset: bindMcpProtocolPolicy(processDefinition.asset, loadConfig(['mcpProtocolPolicies']).mcpProtocolPolicies),
    scope: selected.scope,
    manifestPath: pluginSource?.manifestPath ?? selected.manifestPath,
    ...(pluginSource ? { browserComponentId: pluginSource.asset.id } : {}),
    contentHash: pluginSource ? createHash('sha256').update(JSON.stringify([selected.contentHash, pluginSource.contentHash])).digest('hex') : selected.contentHash,
    workspacePath,
    processDefinitionDigest: processDefinition.digest,
    ...(sessionId ? { sessionId } : {}),
    cwdIdentity: processDefinition.cwdIdentity,
    executableIdentity: processDefinition.executableIdentity,
    entryArtifactIdentities: processDefinition.entryArtifactIdentities,
  }
}

/** Resolves either a stdio process binding or an exact remote transport binding. */
export function resolveHostMcpServerToolBinding(input: {
  serverId: string
  sessionId?: string
  workspacePath?: string | null
  environment?: Readonly<HbsEnvironmentPermissionSnapshot>
  environmentManifestPath?: string
}): HostMcpServerToolBinding {
  const serverId = input.serverId.trim()
  if (!serverId || /[\u0000-\u001f\u007f]/u.test(serverId)) {
    throw new Error('mcp_server_id_invalid')
  }
  const workspacePath = normalizeWorkspacePath(input.workspacePath)
  const selected = selectExecutionManifest(serverId, workspacePath)
  if (selected.asset.transport === 'stdio') return bindStdioAsset(selected, workspacePath, input.sessionId)
  if (selected.asset.transport !== 'http') {
    throw new Error('mcp_transport_unsupported')
  }
  const url = resolveRemoteMcpUrl(selected.asset).toString()
  const authentication = readMcpAuthenticationConfiguration(selected.manifestPath, selected.asset)
  const processDefinitionDigest = createHash('sha256').update(JSON.stringify({
    manifestPath: selected.manifestPath,
    contentHash: selected.contentHash,
    transport: selected.asset.transport,
    url,
    authentication,
    headers: selected.asset.http_headers ?? selected.asset.httpHeaders ?? {},
    bearerTokenEnvVar: selected.asset.bearer_token_env_var
      ?? selected.asset.bearerTokenEnvVar
      ?? null,
  })).digest('hex')
  return Object.freeze({
    asset: bindMcpProtocolPolicy({ ...cloneMcpServerAsset(selected.asset), ...(authentication ? { authentication } : {}) }, loadConfig(['mcpProtocolPolicies']).mcpProtocolPolicies),
    scope: selected.scope,
    manifestPath: selected.manifestPath,
    contentHash: selected.contentHash,
    workspacePath,
    processDefinitionDigest: `sha256:${processDefinitionDigest}`,
  })
}

/**
 * Stable source identity for historical model-visible declarations only.
 * Execution bindings retain their separate process-scoped provenance and checks.
 */
export function resolveHostMcpToolDeclarationSource(input: Readonly<{
  serverId: string
  sessionId?: string
  workspacePath?: string | null
}>): Readonly<{ manifestPath: string; contentHash: string; configurationDigest: string }> {
  const binding = resolveHostMcpServerToolBinding(input)
  return mcpDeclarationSource(binding)
}

/** Consumers that already hold an execution binding must inspect that same binding. */
export function mcpDeclarationSource(binding: HostMcpServerToolBinding) {
  // The process binding has already validated and canonicalized this launch.
  const runtime = 'executableIdentity' in binding
    && binding.asset.launch?.runtimeId
    && (binding.asset.launch.kind === 'node-script' || binding.asset.launch.kind === 'native-executable')
    ? resolveHostMcpTrustedRuntime({
        runtimeId: binding.asset.launch.runtimeId,
        expectedKind: binding.asset.launch.kind === 'node-script' ? 'node-runtime' : 'native-executable',
      })
    : undefined
  const fileContentIdentity = (identity: HostMcpFilesystemIdentity) => ({
    canonicalPath: identity.canonicalPath,
    sha256: identity.sha256,
  })
  const configuration = {
    scope: binding.scope,
    workspacePath: binding.workspacePath,
    manifestPath: binding.manifestPath,
    contentHash: binding.contentHash,
    asset: binding.asset,
    protocolPolicy: resolveMcpProtocolPolicy(binding.asset),
    ...('executableIdentity' in binding ? {
      // Explicit Host/server configuration can change a server's catalog. Keep
      // its resolved values in the hash only; ambient environment is not
      // declaration identity and stays with the execution binding.
      configuredEnvironment: {
        ...resolveMcpAssetEnvironment(binding.asset),
      },
      executable: fileContentIdentity(binding.executableIdentity),
      entryArtifacts: binding.entryArtifactIdentities.map(fileContentIdentity),
    } : {}),
    ...(runtime === undefined ? {} : { runtime: {
      runtimeId: runtime.runtimeId, kind: runtime.kind, source: runtime.source,
      version: runtime.version, startupEnv: runtime.startupEnv,
    } }),
  }
  const canonical = serializeCanonicalJson(JSON.parse(JSON.stringify(configuration)) as JsonValue)
  // A capability also pins its installation lineage, effective code and authorization separately.
  // Only a cosmetic package update or restart can retain this proof. Never use it to authorize execution.
  const semantic = { ...configuration, contentHash: undefined, asset: { ...binding.asset, name: undefined, version: undefined } }
  const implementationDigest = createHash('sha256')
    .update(serializeCanonicalJson(JSON.parse(JSON.stringify(semantic)) as JsonValue)).digest('hex')
  return Object.freeze({
    manifestPath: binding.manifestPath,
    contentHash: binding.contentHash,
    implementationDigest,
    configurationDigest: `sha256:${createHash('sha256').update(canonical).digest('hex')}`,
  })
}

export function revalidateHostMcpServerToolBinding(
  binding: Readonly<HostMcpServerToolBinding>,
): boolean {
  try {
    const current = resolveHostMcpServerToolBinding({
      serverId: binding.asset.id,
      ...(binding.sessionId ? { sessionId: binding.sessionId } : {}),
      workspacePath: binding.workspacePath,
      ...(binding.environment ? { environment: binding.environment } : {}),
      ...(binding.environment ? { environmentManifestPath: binding.manifestPath } : {}),
    })
    return current.manifestPath === binding.manifestPath
      && current.contentHash === binding.contentHash
      && current.scope === binding.scope
      && current.processDefinitionDigest === binding.processDefinitionDigest
      && current.asset.transport === binding.asset.transport
      && resolveMcpProtocolPolicy(current.asset) === resolveMcpProtocolPolicy(binding.asset)
  } catch {
    return false
  }
}
