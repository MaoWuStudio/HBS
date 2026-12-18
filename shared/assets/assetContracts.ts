// SPDX-License-Identifier: MPL-2.0
import type { PersonaSamplingParameters } from '../agents/agentProfiles'

export const ASSET_KINDS = [
  'agent-profile',
  'prompt-module',
  'tool-preset',
  'mcp-server',
  'skill',
  'knowledge-pack',
  'workspace-policy',
  'plan-template',
  'personal-command',
  'prompt-pack',
] as const

export type AssetKind = (typeof ASSET_KINDS)[number]

export type AssetScope = 'global' | 'workspace' | 'session' | 'agent'
export type AssetSource = 'official' | 'local' | 'community' | 'imported'

export interface AssetReference {
  kind: AssetKind
  id: string
}

export interface AssetEnvelope {
  id: string
  kind: AssetKind
  schemaVersion: number
  version: string
  name: string
  description?: string
  source: AssetSource
  scope: AssetScope
  enabled: boolean
  tags?: string[]
  extends?: AssetReference[]
  createdAt?: string
  updatedAt?: string
  metadata?: Record<string, unknown>
}

export interface AgentProfileAsset extends AssetEnvelope {
  kind: 'agent-profile'
  persona?: string
  defaultModel?: string
  promptModuleRefs?: AssetReference[]
  disabledPromptModuleRefs?: AssetReference[]
  toolPresetRefs?: AssetReference[]
  skillRefs?: AssetReference[]
  mcpRefs?: AssetReference[]
  knowledgeRefs?: AssetReference[]
  workspacePolicyRef?: AssetReference | null
  runtimeCommandProfile?: string | null
}

export interface PromptModuleAsset extends AssetEnvelope {
  modelMatchers?: string[]
  activationScope?: 'referenced' | 'global'
  sceneMatchers?: string[]
  tagMatchers?: string[]
  samplingParameters?: PersonaSamplingParameters
  disabledPromptBlockIds?: string[]
  kind: 'prompt-module'
  contentRef?: string
  inlineContent?: string
  contentHash?: string
  originPackage?: string
  tokenBudgetHint?: number
}

export interface ToolPresetAsset extends AssetEnvelope {
  kind: 'tool-preset'
  toolNames: string[]
  readOnly?: boolean
  workspaceConstraints?: string[]
}

/**
 * Main-owned stdio launch declaration. Historical assets without this field
 * remain readable/editable, but are intentionally not executable until they
 * are migrated to a launch kind whose startup inputs HBS can prove.
 */
export type McpStdioLaunchContract =
  | {
      /**
       * Legacy/read-only migration shape. This is not runnable until Main has
       * an independently trusted PE provenance source.
       */
      kind: 'native-executable'
      /** Main-owned runtime registry selector; never an executable path. */
      runtimeId?: string
    }
  | {
      kind: 'node-script'
      /** Main-owned runtime registry selector; never an executable path. */
      runtimeId?: string
      /** The current contract is deliberately limited to argv[0]. */
      scriptArgIndex: 0
    }

export type McpToolApprovalMode = 'auto' | 'prompt' | 'writes' | 'approve'

export interface McpServerToolApprovalConfig {
  approvalMode?: McpToolApprovalMode
  approval_mode?: McpToolApprovalMode
}

export interface McpServerAsset extends AssetEnvelope {
  kind: 'mcp-server'
  /** Runtime supports stdio / http. Other values remain readable for explicit unsupported diagnostics. */
  transport: 'stdio' | 'http' | 'sse' | 'ws' | 'custom'
  command?: string
  args?: string[]
  launch?: McpStdioLaunchContract
  env?: Record<string, string>
  /** Explicitly classified non-secret environment values. */
  plainEnv?: Record<string, string>
  /** Environment name to a Host-owned global MCP credential id. */
  envCredentialRefs?: Record<string, string>
  /** Renderer projection only; original unclassified values remain on the Host. */
  legacyEnvKeys?: string[]
  cwd?: string
  /** Streamable HTTP endpoint; its SSE response is part of http. */
  url?: string
  httpHeaders?: Record<string, string>
  http_headers?: Record<string, string>
  bearerTokenEnvVar?: string
  bearer_token_env_var?: string
  /** Public authentication recipe; credential values stay in the Host store. */
  authentication?: import('../contracts/serviceConnections').McpRemoteAuthentication
  defaultToolsApprovalMode?: McpToolApprovalMode
  default_tools_approval_mode?: McpToolApprovalMode
  tools?: Record<string, McpServerToolApprovalConfig>
  capabilityHints?: string[]
  healthPolicy?: string
  /** Per-server startup/probe request timeout. Defaults to the SDK's 60 seconds. */
  startupTimeoutMs?: number
  /** Per-server request timeout for discovery and tool calls. Defaults to the SDK's 60 seconds. */
  toolTimeoutMs?: number
  workspaceScoped?: boolean
}

export interface SkillAsset extends AssetEnvelope {
  exposureMode?: 'global' | 'explicit-only'
  kind: 'skill'
  /** UI/role discovery mounts. These never grant tool permissions. */
  slots?: string[]
  entry: string
  inputContract?: string
  outputContract?: string
  dependencies?: AssetReference[]
  toolRequirements?: string[]
  mcpRequirements?: string[]
}

export type KnowledgePackType = 'glossary' | 'lore' | 'docs' | 'rules' | 'mixed'

export interface KnowledgePackAsset extends AssetEnvelope {
  kind: 'knowledge-pack'
  packType: KnowledgePackType
  entryIndex?: string
  retrievalPolicy?: string
  renderers?: string[]
  updatePolicy?: string
  citability?: 'required' | 'preferred' | 'optional' | 'none'
}

export interface WorkspacePolicyAsset extends AssetEnvelope {
  kind: 'workspace-policy'
  allowedToolPresets?: AssetReference[]
  blockedToolNames?: string[]
  defaultPromptModules?: AssetReference[]
  defaultKnowledgeRefs?: AssetReference[]
  runtimeConstraints?: string[]
}

export interface PlanTemplateAsset extends AssetEnvelope {
  kind: 'plan-template'
  templateType?: string
  stepDefinitions?: Array<Record<string, unknown>>
  successCriteria?: string[]
  defaultAnnotations?: string[]
  applicableScopes?: AssetScope[]
}

export type AssetStoreScope = 'system' | 'profile' | 'workspace'

export interface AssetInventoryEntry<TAsset extends AssetManifest = AssetManifest> {
  availabilityError?: string
  skillPresentation?: import('./skillCatalog').SkillPresentationProjection
  scope: AssetStoreScope
  kind: AssetKind
  manifestPath: string
  asset: TAsset
}

export interface AssetInventoryError {
  /** Presentation failures do not make the discovered asset identities incomplete. */
  affectsResolution?: false
  scope: AssetStoreScope
  kind: AssetKind
  manifestPath: string
  message: string
}

export interface AssetInventoryResult {
  skillPresentation?: import('./skillCatalog').SkillPresentationSnapshot
  roots: {
    profileRoot: string
    workspaceRoot: string | null
  }
  assets: AssetInventoryEntry[]
  errors: AssetInventoryError[]
}

export interface ResolvedAgentAssetAssemblySnapshot {
  profileId: string
  profileName: string
  resolvedAt: string
  workspacePath?: string | null
  toolPresetRefs: string[]
  resolvedToolPresetIds: string[]
  unresolvedToolPresetIds: string[]
  toolPresetScopes: Record<string, AssetStoreScope>
  permittedTools: string[]
  workspaceConstraints: string[]
  mcpRefs: string[]
  resolvedMcpServerIds: string[]
  unresolvedMcpServerIds: string[]
  unsupportedMcpServerIds: string[]
  mcpServerScopes: Record<string, AssetStoreScope>
  mcpCapabilityHints: string[]
  skillRefs: string[]
  knowledgeRefs: string[]
  promptModuleRefs?: string[]
  resolvedPromptModuleIds?: string[]
  resolvedPromptModules?: Array<{
    id: string
    name: string
    source: AssetSource
    scope: AssetStoreScope | 'builtin'
    originPackage?: string
    contentHash?: string
  }>
  unresolvedPromptModuleIds?: string[]
  disabledPromptModuleIds?: string[]
  baseSystemPromptHash?: string
  promptModuleContentHash?: string
  compiledSystemPromptHash?: string
}

export interface AssetBindingRecord {
  bindingId: string
  targetType: 'profile' | 'workspace' | 'session' | 'view'
  targetId: string
  assetId: string
  enabled: boolean
  priority?: number
  origin?: 'builtin' | 'user' | 'workspace' | 'extension'
  updatedAt?: string
}

export interface AssetRecord {
  assetId: string
  kind: AssetKind
  name: string
  scope: AssetScope
  source: AssetSource
  version: string
  enabled: boolean
  workspaceId?: string | null
  filePath: string
  contentHash?: string
  updatedAt?: string
}

export type AssetPackageKind =
  | 'persona-preset'
  | 'prompt-pack'
  | 'workflow-pack'
  | 'mixed'

export type AssetPackageLifecycleState =
  | 'candidate'
  | 'installed'
  | 'partially-adopted'
  | 'adopted'
  | 'disabled'
  | 'removed'

export type AssetPackageItemKind =
  | AssetKind
  | 'text-transform'
  | 'tauritavern-agent-profile'
  | 'artifact-candidate'
  | 'external-setting'

export type AssetPackageItemStatus =
  | 'candidate'
  | 'adopted'
  | 'enabled'
  | 'disabled'
  | 'detached'
  | 'removed'

export type AssetPackageOverlayState =
  | 'clean'
  | 'modified'
  | 'forked'
  | 'conflicted'
  | 'unknown'

export type AssetPackageDeleteStrategy =
  | 'remove-package-assets'
  | 'preserve-modified'
  | 'detach-referenced'
  | 'custom'

export interface AssetPackageItemReference {
  kind: AssetPackageItemKind
  id: string
}

export interface AssetPackageUpstreamRef {
  type: 'local-file' | 'git' | 'remote' | 'community' | 'builtin'
  path?: string
  url?: string
  ref?: string
  commit?: string
  version?: string
  contentHash?: string
  checkedAt?: string
}

export interface AssetPackageAssetLink {
  item: AssetPackageItemReference
  originRole: 'base' | 'candidate' | 'generated' | 'overlay'
  status: AssetPackageItemStatus
  overlayState: AssetPackageOverlayState
  sourceHash?: string
  currentHash?: string
  adoptedBy?: AssetPackageItemReference[]
  updatedAt?: string
  metadata?: Record<string, unknown>
}

export interface AssetPackageAdoptionSummary {
  candidateCount: number
  adoptedCount: number
  enabledCount: number
  detachedCount: number
  modifiedCount: number
  removedCount: number
}

export interface AssetPackageDeletePolicy {
  defaultStrategy: AssetPackageDeleteStrategy
  preserveModified: boolean
  preserveReferenced: boolean
  allowForceRemove: boolean
}

export interface AssetPackagePromptModuleSnapshot extends Pick<PromptModuleAsset,
  'activationScope' | 'modelMatchers' | 'sceneMatchers' | 'tagMatchers' | 'samplingParameters' | 'disabledPromptBlockIds'> {
  id: string
  name: string
  version: string
  description?: string
  source: AssetSource
  scope: AssetScope
  enabled: boolean
  tags?: string[]
  inlineContent?: string
  contentHash?: string
  originPackage?: string
  tokenBudgetHint?: number
  metadata?: Record<string, unknown>
}

export interface AssetPackageImportSnapshot {
  capturedAt: string
  sourceFormat: string
  promptModules: AssetPackagePromptModuleSnapshot[]
}

export interface AssetPackageRecord extends AssetEnvelope {
  kind: 'prompt-pack'
  schemaVersion: 1
  packageKind: AssetPackageKind
  sourceFormat: string
  lifecycleState: AssetPackageLifecycleState
  upstreamRef?: AssetPackageUpstreamRef
  assetLinks: AssetPackageAssetLink[]
  adoptionSummary: AssetPackageAdoptionSummary
  deletePolicy: AssetPackageDeletePolicy
  importSnapshot?: AssetPackageImportSnapshot
}

export type PromptPackAsset = AssetPackageRecord

export type AssetManifest =
  | AgentProfileAsset
  | PromptModuleAsset
  | ToolPresetAsset
  | McpServerAsset
  | SkillAsset
  | KnowledgePackAsset
  | WorkspacePolicyAsset
  | PlanTemplateAsset
  | import('../commands/personalCommands').PersonalCommandAsset
  | PromptPackAsset
