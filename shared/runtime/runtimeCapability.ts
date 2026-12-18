// SPDX-License-Identifier: MPL-2.0
import type { AssetKind, AssetSource, AssetStoreScope } from '../assets/assetContracts'
import type { McpToolUiDescriptor } from '../extensions/mcpApps'
import type { RuntimeTaintRef } from './runtimeTaintRef'

export type RuntimeCapabilityKind = 'builtin.tool' | 'tool-preset.tool' | 'mcp.tool'
export type RuntimeCapabilityRisk = 'low' | 'medium' | 'high'
export type RuntimeCapabilityActionKind = 'read' | 'write' | 'command' | 'network' | 'mcp'

export const RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_VERSION = '2026-06-02.runtime-capability-schema-signature.v0' as const
export type RuntimeCapabilitySchemaSignatureAlgorithm = 'stable-json-fnv1a64'
export type RuntimeCapabilitySchemaSignatureState = 'present' | 'absent'
export type RuntimeCapabilityProvenanceSource =
  | 'builtin'
  | 'tool-preset'
  | 'mcp-runtime'
  | 'mcp-inspection'
  | 'mcp-hint'
  | 'extension-manifest'
  | 'unknown'
export type RuntimeCapabilityProvenanceSignatureState =
  | 'verified'
  | 'valid-signature'
  | 'invalid-signature'
  | 'unknown-key'
  | 'hash-only'
  | 'self-reported'
  | 'unsigned'
  | 'mismatch'
  | 'unknown'
export type RuntimeCapabilityTrustLevel =
  | 'builtin'
  | 'official'
  | 'local'
  | 'workspace'
  | 'community'
  | 'imported'
  | 'external'
  | 'untrusted'
  | 'unknown'
export type RuntimeCapabilityAuditState =
  | 'ready'
  | 'disabled'
  | 'unmounted'
  | 'not_inspected'
  | 'inspection_failed'
  | 'unsupported'
  | 'unresolved'

export interface RuntimeCapabilitySourceRef {
  kind: AssetKind | 'builtin'
  id: string
  name: string
  scope?: AssetStoreScope
  manifestPath?: string
  source?: AssetSource | 'builtin'
}

export interface RuntimeCapabilityAudit {
  inspectable: boolean
  executable: boolean
  state: RuntimeCapabilityAuditState
  reason: string
  warnings: string[]
}

export interface RuntimeCapabilitySchemaSignature {
  schemaVersion: typeof RUNTIME_CAPABILITY_SCHEMA_SIGNATURE_VERSION
  algorithm: RuntimeCapabilitySchemaSignatureAlgorithm
  state: RuntimeCapabilitySchemaSignatureState
  signature: string
}

export interface RuntimeCapabilityProvenance {
  source: RuntimeCapabilityProvenanceSource
  revision?: string
  signatureState: RuntimeCapabilityProvenanceSignatureState
  trustLevel: RuntimeCapabilityTrustLevel
  manifestRef?: string
  manifestHashRef?: string
  signatureRef?: string
  keyRef?: string
  issuerRef?: string
  verifiedAt?: string
  verifierRef?: string
  sourceId?: string
  discoveredAt?: string
}

export interface RuntimeCapabilityEntry {
  id: string
  kind: RuntimeCapabilityKind
  name: string
  description?: string
  actionKind?: RuntimeCapabilityActionKind
  destructive?: boolean
  concurrencySafe?: boolean
  sourceRef: RuntimeCapabilitySourceRef
  enabled: boolean
  mounted: boolean
  risk: RuntimeCapabilityRisk
  trust: AssetSource | 'builtin' | 'unknown'
  workspaceScoped: boolean
  inputSchema?: unknown
  /** Host-discovered MCP annotations retained for HBS approval review. */
  mcpAnnotations?: Readonly<{
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }>
  /** Normalized MCP Apps (`io.modelcontextprotocol/ui`) descriptor when the tool binds a `ui://` resource. */
  mcpUi?: McpToolUiDescriptor
  schemaSignature?: RuntimeCapabilitySchemaSignature
  provenance?: RuntimeCapabilityProvenance
  taintRefs?: RuntimeTaintRef[]
  labels: string[]
  audit: RuntimeCapabilityAudit
}
