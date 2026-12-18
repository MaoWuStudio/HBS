// SPDX-License-Identifier: MPL-2.0
import type { ResolvedAgentAssetAssembly } from '../agents/agentAssetAssembly'
import type { McpServerAsset, ToolPresetAsset } from '../assets/assetContracts'
import { assessMcpAssetEligibility } from '../assets/mcpAssetEligibility'
import type { McpDiscoveredItem, McpServerInspectionMetadata, McpServerRuntimeSnapshot } from '../extensions/mcp'
import { isMcpToolModelVisible, normalizeMcpToolUiMeta } from '../extensions/mcpApps'
import type { RuntimeCapabilityAudit, RuntimeCapabilityEntry, RuntimeCapabilityProvenance, RuntimeCapabilityRisk } from './runtimeCapability'
import type { RuntimeTaintRef, RuntimeTaintTrust } from './runtimeTaintRef'
import { attachRuntimeCapabilitySchemaSignature } from './runtimeCapabilitySchemaSignature'
import { resolveRuntimeCapabilityMetadataBackfill } from './runtimeCapabilityMetadataBackfill'
import { getBuiltinToolCatalogEntry } from '../tools/canonicalToolRegistry'
import {
  verifyRuntimeCapabilityManifestSignature,
  type RuntimeCapabilityManifestDefaultSignatureState,
  type RuntimeCapabilityTrustedSignatureRoot,
} from './runtimeCapabilitySignatureVerifier'

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const result: string[] = []

  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }

  return result
}

function sanitizeCapabilityName(value: string) {
  return value.trim().replace(/\s+/g, '_')
}

function taintTrustFromAssetSource(source: ToolPresetAsset['source'] | McpServerAsset['source'] | undefined): RuntimeTaintTrust {
  if (source === 'official' || source === 'local') return 'workspace'
  if (source === 'community' || source === 'imported') return 'external'
  return 'untrusted'
}

function createManifestTaintRef(input: {
  kind: 'extension' | 'mcp'
  assetId: string
  manifestRef: string
  trust: RuntimeTaintTrust
}): RuntimeTaintRef {
  return {
    id: `taint:${input.kind}:${input.assetId}:${input.manifestRef}`,
    source: input.kind === 'extension' ? 'extension' : 'mcp',
    trust: input.trust,
    deniedFlows: [
      'tool_args',
      'path',
      'plugin_enable',
      'control',
    ],
  }
}

function createToolPresetProvenance(
  asset: ToolPresetAsset,
  manifestPath: string,
  trustedRoots?: RuntimeCapabilityTrustedSignatureRoot[],
): RuntimeCapabilityProvenance {
  const verification = verifyRuntimeCapabilityManifestSignature({
    asset,
    manifestPath,
    provenanceSource: 'tool-preset',
    defaultSignatureState: 'hash-only',
    observedAt: asset.updatedAt,
    trustedRoots,
  })
  return {
    source: 'tool-preset',
    revision: asset.version,
    signatureState: verification.signatureState,
    trustLevel: verification.trustLevel,
    ...(verification.manifestRef !== undefined ? { manifestRef: verification.manifestRef } : {}),
    ...(verification.manifestHashRef !== undefined ? { manifestHashRef: verification.manifestHashRef } : {}),
    ...(verification.signatureRef !== undefined ? { signatureRef: verification.signatureRef } : {}),
    ...(verification.keyRef !== undefined ? { keyRef: verification.keyRef } : {}),
    ...(verification.issuerRef !== undefined ? { issuerRef: verification.issuerRef } : {}),
    ...(verification.verifiedAt !== undefined ? { verifiedAt: verification.verifiedAt } : {}),
    ...(verification.verifierRef !== undefined ? { verifierRef: verification.verifierRef } : {}),
    sourceId: asset.id,
    ...(asset.updatedAt ? { discoveredAt: asset.updatedAt } : {}),
  }
}

function createMcpProvenance(input: {
  asset: McpServerAsset
  manifestPath: string
  source: 'inspection' | 'runtime' | 'hint'
  metadata: McpServerInspectionMetadata | null
  trustedRoots?: RuntimeCapabilityTrustedSignatureRoot[]
}): RuntimeCapabilityProvenance {
  const defaultSignatureState: RuntimeCapabilityManifestDefaultSignatureState = input.source === 'hint'
    ? 'self-reported'
    : 'hash-only'
  const verification = verifyRuntimeCapabilityManifestSignature({
    asset: input.asset,
    manifestPath: input.manifestPath,
    provenanceSource: input.source === 'runtime'
      ? 'mcp-runtime'
      : input.source === 'inspection'
        ? 'mcp-inspection'
        : 'mcp-hint',
    defaultSignatureState,
    observedAt: input.metadata?.checkedAt ?? input.asset.updatedAt,
    trustedRoots: input.trustedRoots,
  })
  return {
    source: input.source === 'runtime'
      ? 'mcp-runtime'
      : input.source === 'inspection'
        ? 'mcp-inspection'
        : 'mcp-hint',
    revision: input.metadata?.protocolVersion ?? input.asset.version,
    signatureState: verification.signatureState,
    trustLevel: verification.trustLevel,
    ...(verification.manifestRef !== undefined ? { manifestRef: verification.manifestRef } : {}),
    ...(verification.manifestHashRef !== undefined ? { manifestHashRef: verification.manifestHashRef } : {}),
    ...(verification.signatureRef !== undefined ? { signatureRef: verification.signatureRef } : {}),
    ...(verification.keyRef !== undefined ? { keyRef: verification.keyRef } : {}),
    ...(verification.issuerRef !== undefined ? { issuerRef: verification.issuerRef } : {}),
    ...(verification.verifiedAt !== undefined ? { verifiedAt: verification.verifiedAt } : {}),
    ...(verification.verifierRef !== undefined ? { verifierRef: verification.verifierRef } : {}),
    sourceId: input.asset.id,
    ...(input.metadata?.checkedAt ? { discoveredAt: input.metadata.checkedAt } : {}),
  }
}

const MCP_INSPECTION_STATUSES = new Set<McpServerInspectionMetadata['status']>([
  'ok',
  'unsupported',
  'not_configured',
  'startup_failed',
  'initialize_failed',
  'capability_failed',
  'timeout',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0
    ? value
    : null
}

function normalizeMcpInputSchema(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error('mcp_discovery_payload_invalid')
  return value
}

function normalizePersistedDiscoveredItems(
  value: unknown,
  key: 'tools' | 'resources' | 'prompts',
  errors: string[],
): McpDiscoveredItem[] {
  if (!Array.isArray(value)) throw new Error('mcp_discovery_payload_invalid')

  return Object.freeze(value.flatMap((item, index): McpDiscoveredItem[] => {
    try {
      if (!isPlainRecord(item)) throw new Error('mcp_discovery_payload_invalid')
      if (typeof item.name !== 'string') throw new Error('mcp_discovery_payload_invalid')
      const name = item.name

      const description = item.description === undefined || item.description === null
        ? null
        : typeof item.description === 'string' ? item.description : null
      if (item.description !== undefined && item.description !== null && description === null) {
        throw new Error('mcp_discovery_payload_invalid')
      }

      let annotations: McpDiscoveredItem['annotations'] | undefined
      if (item.annotations !== undefined && item.annotations !== null) {
        if (!isPlainRecord(item.annotations)) throw new Error('mcp_discovery_payload_invalid')
        const annotationRecord: Record<string, unknown> = { ...item.annotations }
        for (const annotationKey of [
          'readOnlyHint',
          'destructiveHint',
          'idempotentHint',
          'openWorldHint',
        ] as const) {
          if (annotationRecord[annotationKey] === null) {
            delete annotationRecord[annotationKey]
          } else if (
            annotationRecord[annotationKey] !== undefined
            && typeof annotationRecord[annotationKey] !== 'boolean'
          ) {
            throw new Error('mcp_discovery_payload_invalid')
          }
        }
        annotations = Object.freeze({
          ...annotationRecord,
          ...(typeof annotationRecord.readOnlyHint === 'boolean'
            ? { readOnlyHint: annotationRecord.readOnlyHint }
            : {}),
          ...(typeof annotationRecord.destructiveHint === 'boolean'
            ? { destructiveHint: annotationRecord.destructiveHint }
            : {}),
          ...(typeof annotationRecord.idempotentHint === 'boolean'
            ? { idempotentHint: annotationRecord.idempotentHint }
            : {}),
          ...(typeof annotationRecord.openWorldHint === 'boolean'
            ? { openWorldHint: annotationRecord.openWorldHint }
            : {}),
        })
      }

      const inputSchema = key === 'tools'
        ? normalizeMcpInputSchema(item.inputSchema)
        : undefined
      return [Object.freeze({
        ...item,
        name,
        ...(description !== null ? { description } : {}),
        ...(inputSchema !== undefined ? { inputSchema } : {}),
        ...(annotations !== undefined ? { annotations } : {}),
      })]
    } catch {
      errors.push(`${key}/list incomplete: invalid persisted item ${index + 1}`)
      return []
    }
  })) as McpDiscoveredItem[]
}

/**
 * Validate persisted discovery item by item. Invalid entries never become
 * capabilities, while other verified declarations retain their own evidence.
 */
export function normalizeMcpInspectionMetadata(value: unknown): McpServerInspectionMetadata | null {
  try {
    if (!isPlainRecord(value)) return null
    const checkedAt = nonEmptyString(value.checkedAt)
    const status = typeof value.status === 'string' && MCP_INSPECTION_STATUSES.has(
      value.status as McpServerInspectionMetadata['status'],
    )
      ? value.status as McpServerInspectionMetadata['status']
      : null
    if (
      !checkedAt
      || !status
      || typeof value.ok !== 'boolean'
      || (value.ok !== (status === 'ok'))
      || typeof value.durationMs !== 'number'
      || !Number.isFinite(value.durationMs)
      || value.durationMs < 0
    ) return null

    const protocolVersion = value.protocolVersion === undefined || value.protocolVersion === null
      ? null
      : typeof value.protocolVersion === 'string' ? value.protocolVersion : null
    if (value.protocolVersion !== undefined && value.protocolVersion !== null && protocolVersion === null) return null
    const instructions = value.instructions === undefined || value.instructions === null
      ? null
      : typeof value.instructions === 'string' ? value.instructions : null
    if (value.instructions !== undefined && value.instructions !== null && instructions === null) return null

    let serverInfo: McpServerInspectionMetadata['serverInfo'] | undefined
    if (value.serverInfo !== undefined && value.serverInfo !== null) {
      if (!isPlainRecord(value.serverInfo)) return null
      const name = value.serverInfo.name === undefined || value.serverInfo.name === null
        ? null
        : typeof value.serverInfo.name === 'string' ? value.serverInfo.name : null
      const version = value.serverInfo.version === undefined || value.serverInfo.version === null
        ? null
        : typeof value.serverInfo.version === 'string' ? value.serverInfo.version : null
      if (
        (value.serverInfo.name !== undefined && value.serverInfo.name !== null && name === null)
        || (value.serverInfo.version !== undefined && value.serverInfo.version !== null && version === null)
      ) return null
      serverInfo = Object.freeze({
        ...(name !== null ? { name } : {}),
        ...(version !== null ? { version } : {}),
      })
    }

    let advertisedCapabilities: McpServerInspectionMetadata['advertisedCapabilities'] | undefined
    if (value.advertisedCapabilities !== undefined && value.advertisedCapabilities !== null) {
      if (!isPlainRecord(value.advertisedCapabilities)) return null
      for (const capability of ['tools', 'resources', 'prompts'] as const) {
        if (
          value.advertisedCapabilities[capability] !== undefined
          && value.advertisedCapabilities[capability] !== null
          && typeof value.advertisedCapabilities[capability] !== 'boolean'
        ) return null
      }
      advertisedCapabilities = Object.freeze({
        ...(typeof value.advertisedCapabilities.tools === 'boolean'
          ? { tools: value.advertisedCapabilities.tools }
          : {}),
        ...(typeof value.advertisedCapabilities.resources === 'boolean'
          ? { resources: value.advertisedCapabilities.resources }
          : {}),
        ...(typeof value.advertisedCapabilities.prompts === 'boolean'
          ? { prompts: value.advertisedCapabilities.prompts }
          : {}),
      })
    }

    if (!Array.isArray(value.errors) || value.errors.some((error) => typeof error !== 'string')) return null
    const errors = [...value.errors] as string[]
    const lastError = value.lastError === undefined || value.lastError === null
      ? null
      : typeof value.lastError === 'string' ? value.lastError : null
    const stderr = value.stderr === undefined || value.stderr === null
      ? null
      : typeof value.stderr === 'string' ? value.stderr : null
    if (
      (value.lastError !== undefined && value.lastError !== null && lastError === null)
      || (value.stderr !== undefined && value.stderr !== null && stderr === null)
    ) return null

    const itemErrors: string[] = []
    const discoveredTools = normalizePersistedDiscoveredItems(value.discoveredTools, 'tools', itemErrors)
    const discoveredResources = normalizePersistedDiscoveredItems(value.discoveredResources, 'resources', itemErrors)
    const discoveredPrompts = normalizePersistedDiscoveredItems(value.discoveredPrompts, 'prompts', itemErrors)
    errors.push(...itemErrors)
    return Object.freeze({
      checkedAt,
      ok: value.ok && itemErrors.length === 0,
      status: value.ok && itemErrors.length > 0 ? 'capability_failed' : status,
      durationMs: value.durationMs,
      ...(protocolVersion !== null ? { protocolVersion } : {}),
      ...(instructions !== null ? { instructions } : {}),
      ...(serverInfo !== undefined ? { serverInfo } : {}),
      ...(advertisedCapabilities !== undefined ? { advertisedCapabilities } : {}),
      discoveredTools,
      discoveredResources,
      discoveredPrompts,
      errors: Object.freeze(errors as string[]) as string[],
      ...(lastError !== null ? { lastError } : {}),
      ...(stderr !== null ? { stderr } : {}),
    })
  } catch {
    return null
  }
}

function readMcpInspectionMetadata(asset: McpServerAsset): McpServerInspectionMetadata | null {
  return normalizeMcpInspectionMetadata(asset.metadata?.mcpInspection)
}

function mcpInspectionMetadataFromRuntimeSnapshot(runtime: McpServerRuntimeSnapshot | undefined): McpServerInspectionMetadata | null {
  if (!runtime || !runtime.ok || runtime.status !== 'running') {
    return null
  }

  return normalizeMcpInspectionMetadata({
    checkedAt: runtime.lastHealthCheckAt ?? runtime.startedAt ?? new Date(0).toISOString(),
    ok: true,
    status: 'ok',
    durationMs: runtime.durationMs ?? 0,
    ...(runtime.protocolVersion ? { protocolVersion: runtime.protocolVersion } : {}),
    ...(runtime.instructions !== undefined ? { instructions: runtime.instructions } : {}),
    ...(runtime.serverInfo ? { serverInfo: runtime.serverInfo } : {}),
    ...(runtime.advertisedCapabilities ? { advertisedCapabilities: runtime.advertisedCapabilities } : {}),
    discoveredTools: runtime.discoveredTools,
    discoveredResources: runtime.discoveredResources,
    discoveredPrompts: runtime.discoveredPrompts,
    errors: [],
    ...(runtime.error ? { lastError: runtime.error } : {}),
  })
}

function riskFromToolPreset(asset: ToolPresetAsset): RuntimeCapabilityRisk {
  if (asset.readOnly) return 'low'
  return 'high'
}

function riskFromBuiltinTool(toolName: string): RuntimeCapabilityRisk {
  return getBuiltinToolCatalogEntry(toolName)?.risk ?? 'high'
}

function isTrustedMcpSource(asset: McpServerAsset) {
  return asset.source === 'local' || asset.source === 'official'
}

function riskFromMcpTool(asset: McpServerAsset, item: McpDiscoveredItem): RuntimeCapabilityRisk {
  if (!isTrustedMcpSource(asset)) {
    return 'high'
  }
  if (item.annotations?.destructiveHint === true) {
    return 'high'
  }
  if (item.annotations?.openWorldHint === true) {
    return 'high'
  }
  if (item.annotations?.readOnlyHint === true) {
    return 'low'
  }
  return 'medium'
}

function auditForRuntimeTool(params: {
  enabled: boolean
  mounted: boolean
  sourceName: string
}): RuntimeCapabilityAudit {
  if (!params.enabled) {
    return {
      inspectable: false,
      executable: false,
      state: 'disabled',
      reason: `${params.sourceName} 已停用。`,
      warnings: [],
    }
  }
  if (!params.mounted) {
    return {
      inspectable: false,
      executable: false,
      state: 'unmounted',
      reason: `${params.sourceName} 未挂载到当前默认人格。`,
      warnings: [],
    }
  }
  return {
    inspectable: false,
    executable: true,
    state: 'ready',
    reason: `${params.sourceName} 已挂载并可由 Runtime dispatcher 调用。`,
    warnings: [],
  }
}

function auditForMcpTool(asset: McpServerAsset, metadata: McpServerInspectionMetadata | null, discovered: boolean): RuntimeCapabilityAudit {
  const eligibility = assessMcpAssetEligibility(asset)
  if (!eligibility.runnable && eligibility.reasonCode === 'mcp_asset_disabled') {
    return {
      inspectable: true,
      executable: false,
      state: 'disabled',
      reason: 'MCP server 已停用。',
      warnings: [],
    }
  }
  if (!eligibility.runnable) {
    return {
      inspectable: true,
      executable: false,
      state: 'unsupported',
      reason: `MCP server 当前不可运行：${eligibility.reasonCode}。`,
      warnings: [],
    }
  }
  if (!metadata) {
    return {
      inspectable: true,
      executable: false,
      state: 'not_inspected',
      reason: discovered ? '缺少 MCP 检测元数据。' : '仅来自 capabilityHints，尚未经过 tools/list 发现。',
      warnings: ['先在外部连接器详情中执行“发现能力”。'],
    }
  }
  if (!metadata.ok && !(metadata.status === 'capability_failed' && discovered)) {
    return {
      inspectable: true,
      executable: false,
      state: 'inspection_failed',
      reason: metadata.lastError ?? metadata.errors[0] ?? `MCP 检测状态为 ${metadata.status}。`,
      warnings: metadata.errors,
    }
  }
  if (!discovered) {
    return {
      inspectable: true,
      executable: false,
      state: 'not_inspected',
      reason: '该条目来自 capabilityHints，不是 MCP tools/list 返回的工具。',
      warnings: ['capabilityHints 只作为人工摘要，不作为执行依据。'],
    }
  }
  return {
    inspectable: true,
    executable: true,
    state: 'ready',
    reason: 'MCP tool 已发现并可由托管 MCP runtime 调用。',
    warnings: metadata.errors,
  }
}

function createToolPresetCapability(
  asset: ToolPresetAsset,
  scope: RuntimeCapabilityEntry['sourceRef']['scope'],
  manifestPath: string,
  toolName: string,
  trustedRoots?: RuntimeCapabilityTrustedSignatureRoot[],
): RuntimeCapabilityEntry {
  const catalogEntry = getBuiltinToolCatalogEntry(toolName)
  const risk = riskFromToolPreset(asset)
  const provenance = createToolPresetProvenance(asset, manifestPath, trustedRoots)
  const metadata = resolveRuntimeCapabilityMetadataBackfill({
    name: toolName,
    kind: 'tool-preset.tool',
  })
  const description = catalogEntry?.description ?? asset.description
  const labels = uniqueStrings([
    asset.readOnly ? 'read-only' : null,
    ...(asset.workspaceConstraints ?? []),
  ])

  return attachRuntimeCapabilitySchemaSignature({
    id: `tool-preset:${scope}:${asset.id}:${sanitizeCapabilityName(toolName)}`,
    kind: 'tool-preset.tool',
    name: toolName,
    ...(description !== undefined ? { description } : {}),
    sourceRef: {
      kind: 'tool-preset',
      id: asset.id,
      name: asset.name,
      scope,
      manifestPath,
      source: asset.source,
    },
    enabled: asset.enabled,
    mounted: true,
    risk,
    trust: asset.source,
    ...(metadata ?? {}),
    workspaceScoped: asset.scope === 'workspace',
    inputSchema: { toolName },
    provenance,
    taintRefs: [createManifestTaintRef({
      kind: 'extension',
      assetId: asset.id,
      manifestRef: provenance.manifestRef ?? provenance.manifestHashRef ?? 'manifest-fnv1a64:0000000000000000',
      trust: taintTrustFromAssetSource(asset.source),
    })],
    labels,
    audit: auditForRuntimeTool({
      enabled: asset.enabled,
      mounted: true,
      sourceName: asset.name,
    }),
  })
}

export function createBuiltinCapability(toolName: string): RuntimeCapabilityEntry {
  const catalogEntry = getBuiltinToolCatalogEntry(toolName)
  const risk = riskFromBuiltinTool(toolName)
  const declaredBuiltin = Boolean(catalogEntry)
  const metadata = declaredBuiltin
    ? resolveRuntimeCapabilityMetadataBackfill({
        name: toolName,
        kind: 'builtin.tool',
      })
    : null
  const audit = declaredBuiltin
    ? auditForRuntimeTool({
        enabled: true,
        mounted: true,
        sourceName: 'Profile Tools',
      })
    : {
        inspectable: false,
        executable: false,
        state: 'unsupported' as const,
        reason: 'Profile Tools 未声明该 builtin capability；需要先加入 Runtime builtin catalog。',
        warnings: [],
      }

  return attachRuntimeCapabilitySchemaSignature({
    id: `builtin:profile-tools:${sanitizeCapabilityName(toolName)}`,
    kind: 'builtin.tool',
    name: toolName,
    sourceRef: {
      kind: 'builtin',
      id: 'profile-tools',
      name: 'Profile Tools',
      source: 'builtin',
    },
    enabled: declaredBuiltin,
    mounted: declaredBuiltin,
    risk,
    trust: 'builtin',
    ...(metadata ?? {}),
    ...(catalogEntry?.description ? { description: catalogEntry.description } : {}),
    workspaceScoped: false,
    inputSchema: { toolName },
    provenance: {
      source: 'builtin',
      revision: 'profile-tools',
      signatureState: 'verified',
      trustLevel: 'builtin',
      sourceId: 'profile-tools',
    },
    taintRefs: [],
    labels: declaredBuiltin ? ['builtin-profile-tools'] : ['builtin-profile-tools', 'unregistered-builtin-tool'],
    audit,
  })
}

function createMcpCapability(
  asset: McpServerAsset,
  scope: RuntimeCapabilityEntry['sourceRef']['scope'],
  manifestPath: string,
  item: McpDiscoveredItem,
  metadata: McpServerInspectionMetadata | null,
  discovered: boolean,
  source: 'inspection' | 'runtime' | 'hint',
  provenance: RuntimeCapabilityProvenance,
): RuntimeCapabilityEntry {
  const risk = riskFromMcpTool(asset, item)
  const manifestRef = provenance.manifestRef ?? provenance.manifestHashRef ?? 'manifest-fnv1a64:0000000000000000'
  const capabilityMetadata = resolveRuntimeCapabilityMetadataBackfill({
    name: item.name,
    kind: 'mcp.tool',
    destructiveHint: item.annotations?.destructiveHint === true,
  })
  const mcpUi = discovered ? normalizeMcpToolUiMeta((item as Record<string, unknown>)._meta) : null

  return attachRuntimeCapabilitySchemaSignature({
    id: `mcp:${scope}:${asset.id}:${encodeURIComponent(JSON.stringify(item.name).slice(1, -1))}`,
    kind: 'mcp.tool',
    name: item.name,
    ...(item.description !== undefined ? { description: item.description } : {}),
    sourceRef: {
      kind: 'mcp-server',
      id: asset.id,
      name: asset.name,
      scope,
      manifestPath,
      source: asset.source,
    },
    enabled: asset.enabled,
    mounted: true,
    risk,
    trust: asset.source,
    ...(capabilityMetadata ?? {}),
    workspaceScoped: asset.workspaceScoped ?? asset.scope === 'workspace',
    ...(item.inputSchema ? { inputSchema: item.inputSchema } : {}),
    ...(item.annotations
      ? { mcpAnnotations: Object.freeze({ ...item.annotations }) }
      : {}),
    ...(mcpUi ? { mcpUi } : {}),
    provenance,
    taintRefs: [createManifestTaintRef({
      kind: source === 'hint' ? 'extension' : 'mcp',
      assetId: asset.id,
      manifestRef,
      trust: taintTrustFromAssetSource(asset.source),
    })],
    labels: uniqueStrings([
      'mcp',
      source === 'runtime' ? 'runtime-live' : discovered ? 'discovered' : 'hint',
      mcpUi ? 'mcp-app' : null,
      item.annotations?.readOnlyHint ? 'read-only' : null,
      item.annotations?.destructiveHint ? 'destructive' : null,
      item.annotations?.openWorldHint ? 'open-world' : null,
      asset.transport,
      asset.workspaceScoped ? 'workspace-scoped' : null,
    ]),
    audit: auditForMcpTool(asset, metadata, discovered),
  })
}

/** Projects a Main-inspected Environment capability-root MCP server into the current Turn surface. */
function backgroundOperation(asset: Readonly<McpServerAsset>, name:string) {
  const reserved = asset.metadata?.backgroundOperations
  return Array.isArray(reserved) && reserved.includes(name)
}

export function projectEnvironmentMcpRuntimeCapabilities(input: Readonly<{
  asset: Readonly<McpServerAsset>
  manifestPath: string
  inspection: Readonly<McpServerInspectionMetadata>
  scope?: RuntimeCapabilityEntry['sourceRef']['scope']
}>): RuntimeCapabilityEntry[] {
  const provenance = createMcpProvenance({ asset: input.asset as McpServerAsset, manifestPath: input.manifestPath,
    source: 'runtime', metadata: input.inspection as McpServerInspectionMetadata })
  return input.inspection.discoveredTools
    .filter((tool) => !backgroundOperation(input.asset,tool.name) && isMcpToolModelVisible((tool as Record<string, unknown>)._meta))
    .map((tool) => createMcpCapability(
      input.asset as McpServerAsset,
      input.scope ?? 'workspace',
      input.manifestPath,
      tool,
      input.inspection as McpServerInspectionMetadata,
      true,
      'runtime',
      provenance,
    ))
}

function createRejectedMcpInspectionCapability(
  asset: McpServerAsset,
  scope: RuntimeCapabilityEntry['sourceRef']['scope'],
  manifestPath: string,
): RuntimeCapabilityEntry {
  const reasonCode = 'mcp_inspection_metadata_invalid_or_limit_exceeded'
  return attachRuntimeCapabilitySchemaSignature({
    id: `mcp-inspection-rejected:${scope}:${asset.id}`,
    kind: 'mcp.tool',
    name: `mcp-inspection-rejected:${asset.id}`,
    description: 'MCP inspection metadata was quarantined before capability projection.',
    sourceRef: {
      kind: 'mcp-server',
      id: asset.id,
      name: asset.name,
      scope,
      manifestPath,
      source: asset.source,
    },
    enabled: false,
    mounted: true,
    risk: 'high',
    trust: asset.source,
    actionKind: 'mcp',
    workspaceScoped: asset.workspaceScoped ?? asset.scope === 'workspace',
    provenance: {
      source: 'mcp-inspection',
      signatureState: 'unknown',
      trustLevel: 'untrusted',
      sourceId: asset.id,
    },
    taintRefs: [{
      id: `taint:mcp-inspection-rejected:${sanitizeCapabilityName(asset.id)}`,
      source: 'mcp',
      trust: 'untrusted',
      deniedFlows: [
        'tool_args',
        'path',
        'plugin_enable',
        'control',
      ],
    }],
    labels: ['mcp', 'inspection-rejected', reasonCode],
    audit: {
      inspectable: true,
      executable: false,
      state: 'inspection_failed',
      reason: reasonCode,
      warnings: ['整份 MCP inspection snapshot 已隔离；没有工具 schema 进入 Provider surface。'],
    },
  })
}

function createUnresolvedCapability(kind: 'tool-preset' | 'mcp-server', id: string): RuntimeCapabilityEntry {
  const metadata = resolveRuntimeCapabilityMetadataBackfill({
    name: `${kind}:${id}`,
    kind: kind === 'mcp-server' ? 'mcp.tool' : 'tool-preset.tool',
  }) ?? {
    actionKind: kind === 'mcp-server' ? 'mcp' as const : 'command' as const,
  }

  return attachRuntimeCapabilitySchemaSignature({
    id: `unresolved:${kind}:${id}`,
    kind: kind === 'tool-preset' ? 'tool-preset.tool' : 'mcp.tool',
    name: `${kind}:${id}`,
    sourceRef: {
      kind,
      id,
      name: id,
    },
    enabled: false,
    mounted: false,
    risk: 'medium',
    trust: 'unknown',
    ...metadata,
    workspaceScoped: false,
    provenance: {
      source: 'unknown',
      signatureState: 'unknown',
      trustLevel: 'unknown',
      sourceId: id,
    },
    taintRefs: [{
      id: `taint:unresolved:${kind}:${sanitizeCapabilityName(id)}`,
      source: kind === 'mcp-server' ? 'mcp' : 'extension',
      trust: 'untrusted',
      deniedFlows: [
        'tool_args',
        'path',
        'plugin_enable',
        'control',
      ],
    }],
    labels: ['unresolved'],
    audit: {
      inspectable: kind === 'mcp-server',
      executable: false,
      state: 'unresolved',
      reason: `当前人格引用的 ${kind} manifest 未找到或已停用。`,
      warnings: [],
    },
  })
}

export function projectRuntimeCapabilities(
  assembly: ResolvedAgentAssetAssembly,
  options?: {
    mcpRuntimeSnapshots?: McpServerRuntimeSnapshot[]
    trustedSignatureRoots?: RuntimeCapabilityTrustedSignatureRoot[]
  },
): RuntimeCapabilityEntry[] {
  const entries: RuntimeCapabilityEntry[] = []
  const projectedProfileToolNames = new Set<string>()
  const runtimeByServerId = new Map(
    (options?.mcpRuntimeSnapshots ?? []).map((runtime) => [runtime.serverId, runtime]),
  )

  if (assembly.toolPresets.length > 0) {
    for (const entry of assembly.toolPresets) {
      for (const toolName of uniqueStrings(entry.asset.toolNames)) {
        projectedProfileToolNames.add(toolName)
        entries.push(createToolPresetCapability(
          entry.asset,
          entry.scope,
          entry.manifestPath,
          toolName,
          options?.trustedSignatureRoots,
        ))
      }
    }
  }
  for (const toolName of assembly.snapshot.permittedTools) {
    if (projectedProfileToolNames.has(toolName)) {
      continue
    }
    entries.push(createBuiltinCapability(toolName))
  }

  for (const entry of assembly.mcpServers) {
    const runtime = runtimeByServerId.get(entry.asset.id)
    const runtimeMetadata = mcpInspectionMetadataFromRuntimeSnapshot(runtime)
    const persistedInspectionPresent = Boolean(
      entry.asset.metadata
      && Object.hasOwn(entry.asset.metadata, 'mcpInspection')
      && entry.asset.metadata.mcpInspection !== undefined,
    )
    const persistedMetadata = readMcpInspectionMetadata(entry.asset)
    const runningRuntimePresent = Boolean(runtime?.ok && runtime.status === 'running')
    if (
      (runningRuntimePresent && !runtimeMetadata)
      || (!runningRuntimePresent && persistedInspectionPresent && !persistedMetadata)
    ) {
      entries.push(createRejectedMcpInspectionCapability(
        entry.asset,
        entry.scope,
        entry.manifestPath,
      ))
      continue
    }
    const metadata = runningRuntimePresent ? runtimeMetadata : persistedMetadata
    const runtimeTools = runtimeMetadata?.discoveredTools ?? []
    const discoveredTools = metadata?.discoveredTools ?? []
    const toolSource: 'inspection' | 'runtime' = runtimeTools.length > 0 ? 'runtime' : 'inspection'
    const hintTools = discoveredTools.length > 0
      ? []
      : uniqueStrings(entry.asset.capabilityHints ?? []).filter(name=>!backgroundOperation(entry.asset,name)).map((name) => ({ name }))
    const modelVisibleTools = discoveredTools.filter((item) => !backgroundOperation(entry.asset,item.name) && isMcpToolModelVisible((item as Record<string, unknown>)._meta))
    const mcpTools = [
      ...modelVisibleTools.map((item) => ({ item, discovered: true, source: toolSource })),
      ...hintTools.map((item) => ({ item, discovered: false, source: 'hint' as const })),
    ]

    if (!mcpTools.length) continue
    // All tools from this asset share one manifest observation. Do not hash its
    // full retained catalog again for every individual tool declaration.
    const provenance = createMcpProvenance({ asset: entry.asset, manifestPath: entry.manifestPath,
      source: mcpTools[0]!.source, metadata, trustedRoots: options?.trustedSignatureRoots })
    for (const { item, discovered, source } of mcpTools) {
      entries.push(createMcpCapability(
        entry.asset,
        entry.scope,
        entry.manifestPath,
        item,
        metadata,
        discovered,
        source,
        provenance,
      ))
    }
  }

  for (const id of assembly.snapshot.unresolvedToolPresetIds) {
    entries.push(createUnresolvedCapability('tool-preset', id))
  }
  for (const id of assembly.snapshot.unresolvedMcpServerIds) {
    entries.push(createUnresolvedCapability('mcp-server', id))
  }

  return entries
}
