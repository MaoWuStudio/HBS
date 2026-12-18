// SPDX-License-Identifier: MPL-2.0
import {
  agentToolList,
  normalizeAgentProfiles,
  normalizePersonaSamplingParameters,
  type AgentProfile,
  type PersonaSamplingParameters,
} from '@shared/agents/agentProfiles'
import {
  hashPromptModuleContent,
  normalizePromptModuleManifest,
} from '@shared/prompts/promptModuleManifest'
import type {
  AssetPackageAssetLink,
  AssetPackageImportSnapshot,
  AssetPackageItemKind,
  AssetPackageRecord,
  PromptModuleAsset,
  ToolPresetAsset,
  WorkspacePolicyAsset,
} from '@shared/assets/assetContracts'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'

export const PERSONA_PRESET_PACKAGE_KIND = 'hongbaoshu.personaPresetPackage'
export const PERSONA_PRESET_PACKAGE_SCHEMA_VERSION = 1

export type PersonaPresetImportSource = 'hongbaoshu' | 'sillytavern'
export type TextTransformPhase = 'before-model' | 'after-model' | 'display-only' | 'after-tool'
export type TextTransformRisk = 'low' | 'medium' | 'high'
export type PromptPackGroupHint =
  | 'agent'
  | 'frontend'
  | 'language'
  | 'length'
  | 'perspective'
  | 'style'
  | 'tail'
  | 'world'
  | 'general'

export type PromptPackSourceSlot =
  | 'main'
  | 'enhanceDefinitions'
  | 'nsfw'
  | 'jailbreak'
  | 'worldInfoBefore'
  | 'personaDescription'
  | 'charPersonality'
  | 'charDescription'
  | 'dialogueExamples'
  | 'scenario'
  | 'worldInfoAfter'
  | 'chatHistory'
  | 'agentSystemPrompt'
  | 'agentResults'
  | 'custom'

export interface PromptPackPromptSummary {
  identifier: string
  name: string
  enabled: boolean
  ordered: boolean
  orderIndex: number | null
  role: string
  sourceSlot: PromptPackSourceSlot
  groupHint: PromptPackGroupHint
  contentLength: number
  hasContent: boolean
  systemPrompt: boolean
  injection?: {
    position: unknown
    depth: unknown
    order: unknown
    trigger: string
  }
}

export interface PromptPackExtensionSummary {
  extensionKeys: string[]
  regexScriptCount: number
  promptOnlyRegexCount: number
  markdownOnlyRegexCount: number
  tavernHelperScriptCount: number
  tauriTavernAgentProfileCount: number
  tauriTavernToolAllowCount: number
  tauriTavernWorkspaceRoots: {
    visible: string[]
    writable: string[]
  }
  tauriTavernArtifactCount: number
}

export interface PromptPackAnalysis {
  sourceFormat: 'sillytavern'
  packageName: string
  promptCount: number
  orderedPromptCount: number
  enabledPromptCount: number
  disabledPromptCount: number
  emptyPromptCount: number
  roleCounts: Record<string, number>
  groupCounts: Record<PromptPackGroupHint, number>
  enabledGroupCounts: Record<PromptPackGroupHint, number>
  prompts: PromptPackPromptSummary[]
  extensions: PromptPackExtensionSummary
  externalSettingKeys: string[]
  warnings: string[]
}

export interface TauriTavernArtifactCandidate {
  id: string
  kind: string
  path: string
  target: string
  required: boolean
  assemblyOrder: number | null
}

export interface TauriTavernAgentProfileCandidate {
  id: string
  name: string
  sourceKind: 'tauritavern.agentProfile'
  toolPreset?: ToolPresetAsset
  workspacePolicy?: WorkspacePolicyAsset
  artifacts: TauriTavernArtifactCandidate[]
  visibleRoots: string[]
  writableRoots: string[]
  maxCallsPerRun?: number
  maxRounds?: number
  skillPolicy?: {
    visible: string[]
    deny: string[]
    maxReadCharsPerCall?: number
    maxReadCharsPerRun?: number
  }
  instructionSummary: {
    hasAgentSystemPrompt: boolean
    contentLength: number
    recommendedPlacement: 'synthetic-protocol'
  }
  warnings: string[]
}

export interface TextTransformPreview {
  id: string
  name: string
  engine: 'regex' | 'script'
  phase: TextTransformPhase
  pattern?: string
  replacement?: string
  enabled: boolean
  riskLevel: TextTransformRisk
  source: 'sillytavern' | 'hongbaoshu'
  metadata?: Record<string, unknown>
}

export interface PersonaPresetPackage {
  kind: typeof PERSONA_PRESET_PACKAGE_KIND
  schemaVersion: typeof PERSONA_PRESET_PACKAGE_SCHEMA_VERSION
  package: {
    id: string
    name: string
    version: string
    source: 'local' | 'community' | 'imported'
    exportedAt: string
  }
  agentProfile: AgentProfile
  promptModules: PromptModuleAsset[]
  textTransforms?: TextTransformPreview[]
  externalSettings?: Record<string, unknown>
}

export interface PersonaPresetImportDraft {
  sourceFormat: PersonaPresetImportSource
  packageId: string
  packageName: string
  packageRecord: AssetPackageRecord
  agentProfile: AgentProfile
  promptModules: PromptModuleAsset[]
  textTransforms: TextTransformPreview[]
  externalSettings: Record<string, unknown>
  promptPackAnalysis?: PromptPackAnalysis
  tauriTavernAgentProfiles?: TauriTavernAgentProfileCandidate[]
  warnings: string[]
}

const ignoredSillyTavernKeys = new Set([
  'prompts',
  'prompt_order',
  'extensions',
  'extensions_settings',
])

export function createPersonaPresetPackage(input: {
  profile: AgentProfile
  promptModules: PromptModuleAsset[]
  packageName?: string
  exportedAt?: string
}): PersonaPresetPackage {
  const exportedAt = input.exportedAt ?? new Date().toISOString()
  const packageId = `persona.${sanitizeId(input.profile.id)}`
  return {
    kind: PERSONA_PRESET_PACKAGE_KIND,
    schemaVersion: PERSONA_PRESET_PACKAGE_SCHEMA_VERSION,
    package: {
      id: packageId,
      name: input.packageName ?? input.profile.name,
      version: '0.1.0',
      source: 'local',
      exportedAt,
    },
    agentProfile: {
      ...input.profile,
      promptModuleRefs: cloneRefs(input.profile.promptModuleRefs),
      disabledPromptModuleRefs: cloneRefs(input.profile.disabledPromptModuleRefs),
      toolPresetRefs: cloneRefs(input.profile.toolPresetRefs),
      skillRefs: cloneRefs(input.profile.skillRefs),
      mcpRefs: cloneRefs(input.profile.mcpRefs),
      knowledgeRefs: cloneRefs(input.profile.knowledgeRefs),
      tools: { ...input.profile.tools },
      ...(normalizePersonaSamplingParameters(input.profile.samplingParameters)
        ? { samplingParameters: normalizePersonaSamplingParameters(input.profile.samplingParameters) }
        : {}),
    },
    promptModules: input.promptModules.map((asset) =>
      normalizePromptModuleManifest({
        ...asset,
        originPackage: asset.originPackage ?? packageId,
      }, exportedAt),
    ),
  }
}

export function parsePersonaPresetImport(raw: unknown, fileName = 'import.json'): PersonaPresetImportDraft {
  if (isHongBaoShuPackage(raw)) {
    return parseHongBaoShuPackage(raw, fileName)
  }
  if (isSillyTavernPreset(raw)) {
    return parseSillyTavernPreset(raw as Record<string, unknown>, fileName)
  }
  const card = readCharacterCardData(raw)
  if (card) return parseSillyTavernCharacterCard(raw as Record<string, unknown>, card, fileName)
  throw new Error('无法识别预设文件格式。支持 HongBaoShu persona package、SillyTavern Chat Completion preset 与 JSON 角色卡。')
}

function readCharacterCardData(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const wrapped = record.spec === 'chara_card_v2' || record.spec === 'chara_card_v3'
  const data = wrapped ? record.data : record
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const card = data as Record<string, unknown>
  return typeof card.name === 'string' && (wrapped || ['description', 'personality', 'scenario'].some((field) => typeof card[field] === 'string')) ? card : null
}

function parseSillyTavernCharacterCard(raw: Record<string, unknown>, card: Record<string, unknown>, fileName: string): PersonaPresetImportDraft {
  const packageName = readString(card.name) || stripJsonExtension(fileName)
  const packageId = `sillytavern.character.${sanitizeId(packageName)}`
  const version = readString(card.character_version) || '0.1.0'
  const now = new Date().toISOString()
  const promptModules: PromptModuleAsset[] = []
  for (const [field, label] of [['description', '角色描述'], ['personality', '性格'], ['scenario', '场景'], ['system_prompt', '角色提示词']] as const) {
    const body = card[field]
    if (typeof body !== 'string' || !body.trim()) continue
    promptModules.push(normalizePromptModuleManifest({ id: `${packageId}.${field}`, kind: 'prompt-module', schemaVersion: 1, version, name: `${packageName} · ${label}`, description: `来自角色卡的 ${field}。`, source: 'imported', scope: 'global', enabled: true, inlineContent: body, tokenBudgetHint: estimateTextTokens(body), originPackage: packageId, createdAt: now, updatedAt: now, metadata: { sourceCharacterField: field } }, now))
  }
  const agentProfile = normalizeAgentProfiles([{ id: packageId, name: packageName, kind: 'coordinator', defaultForChat: false, systemPrompt: '', promptModuleRefs: promptModules.map((module) => ({ kind: 'prompt-module', id: module.id })), disabledPromptModuleRefs: [], tools: defaultTools(), toolPresetRefs: [], skillRefs: [], mcpRefs: [], knowledgeRefs: [] }])[0]
  const packageRecord = createImportPackageRecord({ packageId, packageName, sourceFormat: 'sillytavern', packageKind: 'persona-preset', version, upstreamRef: { type: 'local-file', path: fileName }, agentProfile, promptModules, textTransforms: [], externalSettings: {}, tauriTavernAgentProfiles: [] })
  packageRecord.metadata = { ...packageRecord.metadata, sourceCharacterCard: raw }
  return {
    sourceFormat: 'sillytavern', packageId, packageName, packageRecord, agentProfile, promptModules, textTransforms: [], externalSettings: {}, warnings: [
      '角色描述、性格、场景与角色提示词已转为普通模块。开场消息、示例对话、尾部指令、设定集及扩展保留在来源包中，不会自动发送或执行。',
      ...(promptModules.some((module) => /\{\{[^}]+\}\}/u.test(module.inlineContent ?? '')) ? ['正文中的 SillyTavern 变量保持原文，可在模块编辑器中调整。'] : []),
      ...(typeof card.creator_notes === 'string' && card.creator_notes.trim() ? [`作者备注：${card.creator_notes}`] : []),
    ],
  }
}

function parseHongBaoShuPackage(raw: PersonaPresetPackage, fileName: string): PersonaPresetImportDraft {
  const packageInfo = raw.package ?? {
    id: `persona.${sanitizeId(fileName)}`,
    name: stripJsonExtension(fileName),
  }
  const [agentProfile] = normalizeAgentProfiles([raw.agentProfile])
  const promptModules = (raw.promptModules ?? []).map((asset) =>
    normalizePromptModuleManifest({
      ...asset,
      source: asset.source === 'official' ? 'imported' : asset.source,
      originPackage: asset.originPackage ?? packageInfo.id,
    }),
  )
  const textTransforms = Array.isArray(raw.textTransforms) ? raw.textTransforms : []
  const externalSettings = raw.externalSettings ?? {}
  const packageId = packageInfo.id || `persona.${sanitizeId(fileName)}`
  const packageName = packageInfo.name || stripJsonExtension(fileName)
  const packageRecord = createImportPackageRecord({
    packageId,
    packageName,
    sourceFormat: 'hongbaoshu',
    packageKind: 'persona-preset',
    version: packageInfo.version || '0.1.0',
    upstreamRef: { type: 'local-file', path: fileName },
    agentProfile,
    promptModules,
    textTransforms,
    externalSettings,
    tauriTavernAgentProfiles: [],
  })
  return {
    sourceFormat: 'hongbaoshu',
    packageId,
    packageName,
    packageRecord,
    agentProfile,
    promptModules,
    textTransforms,
    externalSettings,
    tauriTavernAgentProfiles: [],
    warnings: [],
  }
}

function parseSillyTavernPreset(raw: Record<string, unknown>, fileName: string): PersonaPresetImportDraft {
  const packageName = stripJsonExtension(fileName)
  const packageId = `sillytavern.${sanitizeId(packageName)}`
  const promptPackAnalysis = analyzeSillyTavernPromptPack(raw, packageName)
  const promptRecords = Array.isArray(raw.prompts)
    ? raw.prompts.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : []
  const orderEntries = collectSillyTavernOrder(raw.prompt_order)
  const enabledByIdentifier = new Map(orderEntries.map((item) => [item.identifier, item.enabled]))
  const orderedIdentifiers = orderEntries.map((item) => item.identifier)
  const promptByIdentifier = new Map<string, Record<string, unknown>>()

  promptRecords.forEach((prompt, index) => {
    const identifier = readString(prompt.identifier) || readString(prompt.name) || `prompt-${index + 1}`
    promptByIdentifier.set(identifier, prompt)
  })

  const identifiers = [
    ...orderedIdentifiers,
    ...promptRecords
      .map((prompt, index) => readString(prompt.identifier) || readString(prompt.name) || `prompt-${index + 1}`)
      .filter((identifier) => !orderedIdentifiers.includes(identifier)),
  ]
  const usedModuleIds = new Set<string>()
  const promptModules: PromptModuleAsset[] = []
  const promptModuleRefs: Array<{ kind: 'prompt-module'; id: string }> = []
  const disabledPromptModuleRefs: Array<{ kind: 'prompt-module'; id: string }> = []

  identifiers.forEach((identifier, index) => {
    const prompt = promptByIdentifier.get(identifier)
    if (!prompt) {
      return
    }
    const content = readString(prompt.content)
    if (!content.trim()) {
      return
    }
    const name = readString(prompt.name) || identifier
    const id = uniqueModuleId(`${packageId}.${sanitizeId(identifier || name)}`, usedModuleIds)
    const enabled = enabledByIdentifier.has(identifier)
      ? Boolean(enabledByIdentifier.get(identifier))
      : prompt.enabled !== false
    const sourceSlot = inferSillyTavernSourceSlot(identifier)
    const groupHint = inferSillyTavernPromptGroup(identifier, name)
    const module = normalizePromptModuleManifest({
      id,
      kind: 'prompt-module',
      schemaVersion: 1,
      version: '0.1.0',
      name,
      description: `从 SillyTavern 预设 ${packageName} 的 prompt「${name}」转换。`,
      source: 'imported',
      scope: 'global',
      enabled: true,
      tokenBudgetHint: estimateTokens(content),
      originPackage: packageId,
      tags: [
        'sillytavern',
        groupHint,
        sourceSlot,
        readString(prompt.role),
        readString(prompt.system_prompt) === 'true' ? 'system' : 'prompt',
      ].filter(Boolean),
      inlineContent: content,
      metadata: {
        sillyTavernIdentifier: identifier,
        sillyTavernRole: readString(prompt.role),
        sillyTavernSystemPrompt: Boolean(prompt.system_prompt),
        sourceFormat: 'sillytavern',
        sourceSlot,
        sourceOrder: index,
        sourceEnabled: enabled,
        sourceInjection: readSillyTavernInjection(prompt),
        groupHint,
        activation: inferPromptModuleActivation(sourceSlot, groupHint),
      },
    })
    promptModules.push(module)
    promptModuleRefs.push({ kind: 'prompt-module', id })
    if (!enabled) {
      disabledPromptModuleRefs.push({ kind: 'prompt-module', id })
    }
  })

  const textTransforms = collectSillyTavernTextTransforms(raw, packageId)
  const externalSettings = collectSillyTavernExternalSettings(raw)
  const mappedSampling = mapSillyTavernSamplingParameters(raw)
  const agentProfile: AgentProfile = {
    id: uniqueModuleId(packageId, new Set()),
    name: packageName,
    role: 'SillyTavern 导入预设',
    kind: 'coordinator',
    active: true,
    defaultForChat: false,
    channel: 'general',
    model: readString(raw.claude_model) || readString(raw.openai_model) || readString(raw.google_model) || 'sonnet',
    backendType: undefined,
    apiProvider: null,
    scenario: '从 SillyTavern Chat Completion preset 转换。扩展与非采样路由参数保存在来源包中。',
    systemPrompt: '',
    reasoningPreference: 'mid',
    ...(mappedSampling ? { samplingParameters: mappedSampling } : {}),
    promptModuleRefs,
    disabledPromptModuleRefs,
    tools: defaultTools(),
    toolPresetRefs: [],
    skillRefs: [],
    mcpRefs: [],
    knowledgeRefs: [],
  }
  const tauriTavernAgentProfiles = collectTauriTavernAgentProfileCandidates(raw, packageId, packageName)
  const packageRecord = createImportPackageRecord({
    packageId,
    packageName,
    sourceFormat: 'sillytavern',
    packageKind: 'prompt-pack',
    version: '0.1.0',
    upstreamRef: { type: 'local-file', path: fileName },
    agentProfile,
    promptModules,
    textTransforms,
    externalSettings,
    tauriTavernAgentProfiles,
  })
  const warnings = [
    ...(!promptModules.length ? ['没有找到可转换的 prompt 正文。'] : []),
    ...(mappedSampling
      ? ['已将预设中的采样参数（Temperature / Top P / Top K / 惩罚项 / 最大输出 Token）映射至人格采样配置。']
      : Object.keys(externalSettings).length
        ? ['检测到 SillyTavern 模型与扩展配置；保存在来源包元数据中，不接管连接设置。']
        : []),
    ...(textTransforms.length
      ? ['检测到 SillyTavern regex；当前只进入预检，不启用、不执行。']
      : []),
    ...(tauriTavernAgentProfiles.length
      ? ['检测到 TauriTavern Agent Profile；当前转换为候选 tool-preset / workspace policy / artifact 摘要，不自动启用。']
      : []),
    ...collectSillyTavernScriptWarnings(raw),
  ]

  return {
    sourceFormat: 'sillytavern',
    packageId,
    packageName,
    packageRecord,
    agentProfile: normalizeAgentProfiles([agentProfile])[0],
    promptModules,
    textTransforms,
    externalSettings,
    promptPackAnalysis,
    tauriTavernAgentProfiles,
    warnings,
  }
}

function createImportPackageRecord(input: {
  packageId: string
  packageName: string
  sourceFormat: PersonaPresetImportSource
  packageKind: AssetPackageRecord['packageKind']
  version: string
  upstreamRef?: AssetPackageRecord['upstreamRef']
  agentProfile: AgentProfile
  promptModules: PromptModuleAsset[]
  textTransforms: TextTransformPreview[]
  externalSettings: Record<string, unknown>
  tauriTavernAgentProfiles: TauriTavernAgentProfileCandidate[]
}): AssetPackageRecord {
  const assetLinks: AssetPackageAssetLink[] = [
    createPackageAssetLink('agent-profile', input.agentProfile.id, {
      originRole: 'generated',
      metadata: {
        sourceFormat: input.sourceFormat,
      },
    }),
    ...input.promptModules.map((module) =>
      createPackageAssetLink('prompt-module', module.id, {
        originRole: 'base',
        sourceHash: module.contentHash,
        currentHash: module.contentHash,
        metadata: {
          originPackage: module.originPackage ?? input.packageId,
        },
      }),
    ),
    ...input.textTransforms.map((transform) =>
      createPackageAssetLink('text-transform', transform.id, {
        originRole: 'base',
        sourceHash: hashPromptModuleContent(`${transform.pattern ?? ''}\n${transform.replacement ?? ''}`),
        metadata: {
          engine: transform.engine,
          phase: transform.phase,
          riskLevel: transform.riskLevel,
        },
      }),
    ),
    ...Object.keys(input.externalSettings).map((key) =>
      createPackageAssetLink('external-setting', `${input.packageId}.external.${sanitizeId(key)}`, {
        originRole: 'candidate',
        metadata: {
          key,
        },
      }),
    ),
    ...input.tauriTavernAgentProfiles.flatMap((profile) => [
      createPackageAssetLink('tauritavern-agent-profile', profile.id, {
        originRole: 'candidate',
        metadata: {
          visibleRoots: profile.visibleRoots,
          writableRoots: profile.writableRoots,
        },
      }),
      ...(profile.toolPreset
        ? [createPackageAssetLink('tool-preset', profile.toolPreset.id, {
            originRole: 'generated',
            metadata: {
              sourceProfileId: profile.id,
            },
          })]
        : []),
      ...(profile.workspacePolicy
        ? [createPackageAssetLink('workspace-policy', profile.workspacePolicy.id, {
            originRole: 'generated',
            metadata: {
              sourceProfileId: profile.id,
            },
          })]
        : []),
      ...profile.artifacts.map((artifact) =>
        createPackageAssetLink('artifact-candidate', artifact.id, {
          originRole: 'candidate',
          metadata: {
            sourceProfileId: profile.id,
            path: artifact.path,
            target: artifact.target,
          },
        }),
      ),
    ]),
  ]

  return {
    id: input.packageId,
    kind: 'prompt-pack',
    schemaVersion: 1,
    packageKind: input.packageKind,
    name: input.packageName,
    description: `Imported ${input.sourceFormat} ${input.packageKind}.`,
    sourceFormat: input.sourceFormat,
    source: 'imported',
    scope: 'global',
    enabled: true,
    version: input.version,
    lifecycleState: 'candidate',
    tags: [input.sourceFormat, input.packageKind],
    ...(input.upstreamRef ? { upstreamRef: input.upstreamRef } : {}),
    assetLinks,
    adoptionSummary: summarizePackageAssetLinks(assetLinks),
    deletePolicy: {
      defaultStrategy: 'remove-package-assets',
      preserveModified: true,
      preserveReferenced: true,
      allowForceRemove: true,
    },
    importSnapshot: createPromptModuleImportSnapshot(input.sourceFormat, input.promptModules),
    metadata: {
      importMode: 'candidate-only',
      lifecycleModel: 'import-adopt-activate',
    },
  }
}

function createPromptModuleImportSnapshot(
  sourceFormat: PersonaPresetImportSource,
  promptModules: PromptModuleAsset[],
): AssetPackageImportSnapshot {
  return {
    capturedAt: new Date().toISOString(),
    sourceFormat,
    promptModules: promptModules.map((module) => ({
      id: module.id,
      name: module.name,
      version: module.version,
      ...(module.description ? { description: module.description } : {}),
      source: module.source,
      scope: module.scope,
      enabled: module.enabled !== false,
      ...(module.tags?.length ? { tags: [...module.tags] } : {}),
      ...(typeof module.inlineContent === 'string' ? { inlineContent: module.inlineContent } : {}),
      ...(module.contentHash ? { contentHash: module.contentHash } : {}),
      ...(module.originPackage ? { originPackage: module.originPackage } : {}),
      ...(typeof module.tokenBudgetHint === 'number' ? { tokenBudgetHint: module.tokenBudgetHint } : {}),
      ...(module.metadata ? { metadata: { ...module.metadata } } : {}),
    })),
  }
}

function createPackageAssetLink(
  kind: AssetPackageItemKind,
  id: string,
  options?: Partial<Omit<AssetPackageAssetLink, 'item' | 'status' | 'overlayState'>>,
): AssetPackageAssetLink {
  return {
    item: { kind, id },
    originRole: options?.originRole ?? 'base',
    status: 'candidate',
    overlayState: 'clean',
    ...(options?.sourceHash ? { sourceHash: options.sourceHash } : {}),
    ...(options?.currentHash ? { currentHash: options.currentHash } : {}),
    ...(options?.adoptedBy ? { adoptedBy: options.adoptedBy } : {}),
    ...(options?.updatedAt ? { updatedAt: options.updatedAt } : {}),
    ...(options?.metadata ? { metadata: options.metadata } : {}),
  }
}

function summarizePackageAssetLinks(assetLinks: AssetPackageAssetLink[]): AssetPackageRecord['adoptionSummary'] {
  return {
    candidateCount: assetLinks.filter((link) => link.status === 'candidate').length,
    adoptedCount: assetLinks.filter((link) => link.status === 'adopted').length,
    enabledCount: assetLinks.filter((link) => link.status === 'enabled').length,
    detachedCount: assetLinks.filter((link) => link.status === 'detached').length,
    modifiedCount: assetLinks.filter((link) => link.overlayState === 'modified' || link.overlayState === 'forked').length,
    removedCount: assetLinks.filter((link) => link.status === 'removed').length,
  }
}

function isHongBaoShuPackage(value: unknown): value is PersonaPresetPackage {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return record.kind === PERSONA_PRESET_PACKAGE_KIND
    && typeof record.agentProfile === 'object'
    && Array.isArray(record.promptModules)
}

function isSillyTavernPreset(value: unknown): boolean {
  return Boolean(value)
    && typeof value === 'object'
    && Array.isArray((value as Record<string, unknown>).prompts)
    && Array.isArray((value as Record<string, unknown>).prompt_order)
}

function cloneRefs<T>(refs: T[] | undefined): T[] | undefined {
  return refs ? refs.map((ref) => ({ ...(ref as Record<string, unknown>) }) as T) : undefined
}

function sanitizeId(input: string | undefined): string {
  return (input ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.json$/i, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || `asset-${hashPromptModuleContent(input).slice(0, 8)}`
}

function stripJsonExtension(fileName: string): string {
  return fileName.replace(/\.json$/i, '')
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => readString(item))
    .filter(Boolean)
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function isWriteLikeToolName(toolName: string): boolean {
  return /write|edit|replace|append|apply|patch|delete|remove|create|move|rename|save|commit|exec|shell|run/i.test(toolName)
}

function defaultTools(): Record<string, boolean> {
  return Object.fromEntries(agentToolList.map((tool) => [tool, false]))
}

function estimateTokens(content: string): number {
  return estimateTextTokens(content)
}

function uniqueModuleId(baseId: string, used: Set<string>): string {
  let id = sanitizeId(baseId)
  if (!used.has(id)) {
    used.add(id)
    return id
  }
  let index = 2
  while (used.has(`${id}-${index}`)) {
    index += 1
  }
  id = `${id}-${index}`
  used.add(id)
  return id
}

function collectSillyTavernOrder(value: unknown): Array<{ identifier: string; enabled: boolean }> {
  if (!Array.isArray(value) || value.length === 0) return []
  const firstOrder = value
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const order = (item as Record<string, unknown>).order
      return Array.isArray(order) ? order : null
    })
    .find(Boolean)
  if (!firstOrder) return []

  return firstOrder
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const record = item as Record<string, unknown>
      const identifier = readString(record.identifier)
      return identifier ? { identifier, enabled: record.enabled !== false } : null
    })
    .filter((item): item is { identifier: string; enabled: boolean } => Boolean(item))
}

export function analyzeSillyTavernPromptPack(
  raw: Record<string, unknown>,
  packageName = 'SillyTavern preset',
): PromptPackAnalysis {
  const promptRecords = Array.isArray(raw.prompts)
    ? raw.prompts.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : []
  const orderEntries = collectSillyTavernOrder(raw.prompt_order)
  const orderByIdentifier = new Map(orderEntries.map((entry, index) => [entry.identifier, { ...entry, index }]))
  const seenIdentifiers = new Set<string>()
  const roleCounts: Record<string, number> = {}
  const groupCounts = emptyPromptPackGroupCounts()
  const enabledGroupCounts = emptyPromptPackGroupCounts()

  const prompts = promptRecords.map((prompt, index): PromptPackPromptSummary => {
    const identifier = readString(prompt.identifier) || readString(prompt.name) || `prompt-${index + 1}`
    seenIdentifiers.add(identifier)
    const ordered = orderByIdentifier.get(identifier)
    const name = readString(prompt.name) || identifier
    const role = readString(prompt.role) || 'unknown'
    const enabled = ordered ? ordered.enabled : prompt.enabled !== false
    const content = readString(prompt.content)
    const sourceSlot = inferSillyTavernSourceSlot(identifier)
    const groupHint = inferSillyTavernPromptGroup(identifier, name)
    roleCounts[role] = (roleCounts[role] ?? 0) + 1
    groupCounts[groupHint] += 1
    if (enabled) {
      enabledGroupCounts[groupHint] += 1
    }

    return {
      identifier,
      name,
      enabled,
      ordered: Boolean(ordered),
      orderIndex: ordered?.index ?? null,
      role,
      sourceSlot,
      groupHint,
      contentLength: content.length,
      hasContent: Boolean(content.trim()),
      systemPrompt: Boolean(prompt.system_prompt),
      injection: readSillyTavernInjection(prompt),
    }
  })

  for (const [index, entry] of orderEntries.entries()) {
    if (seenIdentifiers.has(entry.identifier)) {
      continue
    }
    const sourceSlot = inferSillyTavernSourceSlot(entry.identifier)
    const groupHint = inferSillyTavernPromptGroup(entry.identifier, entry.identifier)
    groupCounts[groupHint] += 1
    if (entry.enabled) {
      enabledGroupCounts[groupHint] += 1
    }
    prompts.push({
      identifier: entry.identifier,
      name: entry.identifier,
      enabled: entry.enabled,
      ordered: true,
      orderIndex: index,
      role: 'unknown',
      sourceSlot,
      groupHint,
      contentLength: 0,
      hasContent: false,
      systemPrompt: false,
    })
  }

  prompts.sort((left, right) => {
    const leftOrder = left.orderIndex ?? Number.MAX_SAFE_INTEGER
    const rightOrder = right.orderIndex ?? Number.MAX_SAFE_INTEGER
    if (leftOrder !== rightOrder) return leftOrder - rightOrder
    return left.identifier.localeCompare(right.identifier)
  })

  const extensions = collectSillyTavernExtensionSummary(raw)
  const externalSettingKeys = Object.keys(collectSillyTavernExternalSettings(raw)).sort()
  const warnings = [
    ...(extensions.regexScriptCount > 0 ? [`检测到 ${extensions.regexScriptCount} 个 regex；默认只预检，不执行。`] : []),
    ...(extensions.tavernHelperScriptCount > 0 ? [`检测到 ${extensions.tavernHelperScriptCount} 个 Tavern Helper 脚本；默认只预检，不执行。`] : []),
    ...(extensions.tauriTavernAgentProfileCount > 0 ? [`检测到 ${extensions.tauriTavernAgentProfileCount} 个 TauriTavern Agent Profile；应拆成候选 tool-preset / workspace policy / workflow artifact。`] : []),
    ...(externalSettingKeys.length > 0 ? ['检测到模型/采样/provider 设置；应进入 adapter metadata，不直接覆盖鸿宝书运行时。'] : []),
  ]

  return {
    sourceFormat: 'sillytavern',
    packageName,
    promptCount: promptRecords.length,
    orderedPromptCount: orderEntries.length,
    enabledPromptCount: prompts.filter((prompt) => prompt.enabled).length,
    disabledPromptCount: prompts.filter((prompt) => !prompt.enabled).length,
    emptyPromptCount: prompts.filter((prompt) => !prompt.hasContent).length,
    roleCounts,
    groupCounts,
    enabledGroupCounts,
    prompts,
    extensions,
    externalSettingKeys,
    warnings,
  }
}

function inferSillyTavernSourceSlot(identifier: string): PromptPackSourceSlot {
  if (isPromptPackSourceSlot(identifier)) return identifier
  return 'custom'
}

function isPromptPackSourceSlot(value: string): value is PromptPackSourceSlot {
  return value === 'main'
    || value === 'enhanceDefinitions'
    || value === 'nsfw'
    || value === 'jailbreak'
    || value === 'worldInfoBefore'
    || value === 'personaDescription'
    || value === 'charPersonality'
    || value === 'charDescription'
    || value === 'dialogueExamples'
    || value === 'scenario'
    || value === 'worldInfoAfter'
    || value === 'chatHistory'
    || value === 'agentSystemPrompt'
    || value === 'agentResults'
}

function inferSillyTavernPromptGroup(identifier: string, name: string): PromptPackGroupHint {
  const normalized = `${identifier} ${name}`.toLowerCase()
  if (/agent|workspace|tool|skill|commit|finish|工具/.test(normalized)) return 'agent'
  if (/frontend|前端|快捷|变量|摘要|日期|音乐|小剧场/.test(normalized)) return 'frontend'
  if (/language|cot|汉|漢|语|語|输出语言|思维链/.test(normalized)) return 'language'
  if (/length|字数|[0-9]+-[0-9]+字|[0-9]k|分段/.test(normalized)) return 'length'
  if (/perspective|人称|转述|抢话|主导|user|用户/.test(normalized)) return 'perspective'
  if (/style|文风|风格|写作|描写|白描|小说|散文|轻小说|八股/.test(normalized)) return 'style'
  if (/tail|post|jailbreak|nsfw|开始|后置/.test(normalized)) return 'tail'
  if (/world|lore|角色|世界|情景|persona|char|scenario/.test(normalized)) return 'world'
  return 'general'
}

function inferPromptModuleActivation(
  sourceSlot: PromptPackSourceSlot,
  groupHint: PromptPackGroupHint,
): 'always' | 'manual' | 'provider-scoped' | 'task-scoped' {
  if (sourceSlot === 'agentSystemPrompt' || sourceSlot === 'agentResults' || groupHint === 'agent') return 'provider-scoped'
  if (groupHint === 'frontend' || groupHint === 'tail') return 'manual'
  if (groupHint === 'language' || groupHint === 'length' || groupHint === 'style' || groupHint === 'perspective') return 'task-scoped'
  if (sourceSlot === 'main') return 'always'
  return 'manual'
}

function readSillyTavernInjection(prompt: Record<string, unknown>): PromptPackPromptSummary['injection'] {
  const hasInjection = 'injection_position' in prompt
    || 'injection_depth' in prompt
    || 'injection_order' in prompt
    || 'injection_trigger' in prompt
  if (!hasInjection) return undefined
  return {
    position: prompt.injection_position,
    depth: prompt.injection_depth,
    order: prompt.injection_order,
    trigger: readString(prompt.injection_trigger),
  }
}

function emptyPromptPackGroupCounts(): Record<PromptPackGroupHint, number> {
  return {
    agent: 0,
    frontend: 0,
    language: 0,
    length: 0,
    perspective: 0,
    style: 0,
    tail: 0,
    world: 0,
    general: 0,
  }
}

function collectSillyTavernExtensionSummary(raw: Record<string, unknown>): PromptPackExtensionSummary {
  const extensions = raw.extensions && typeof raw.extensions === 'object'
    ? raw.extensions as Record<string, unknown>
    : {}
  const regexScripts = [
    ...readRegexArray(extensions.regex_scripts),
    ...readRegexArray(readNested(extensions.SPreset, ['RegexBinding', 'regexes'])),
  ]
  const helperScripts = readNested(extensions, ['tavern_helper', 'scripts'])
  const profileRecords = readTauriTavernProfileRecords(raw)
  const visibleRoots = new Set<string>()
  const writableRoots = new Set<string>()
  let toolAllowCount = 0
  let artifactCount = 0

  for (const item of profileRecords) {
    const profile = item.profile
    const allow = readNested(profile, ['tools', 'allow'])
    if (Array.isArray(allow)) {
      toolAllowCount += allow.length
    }
    const visible = readNested(profile, ['workspace', 'visibleRoots'])
    if (Array.isArray(visible)) {
      visible.forEach((root) => {
        const text = readString(root)
        if (text) visibleRoots.add(text)
      })
    }
    const writable = readNested(profile, ['workspace', 'writableRoots'])
    if (Array.isArray(writable)) {
      writable.forEach((root) => {
        const text = readString(root)
        if (text) writableRoots.add(text)
      })
    }
    const artifacts = readNested(profile, ['output', 'artifacts'])
    if (Array.isArray(artifacts)) {
      artifactCount += artifacts.length
    }
  }

  return {
    extensionKeys: Object.keys(extensions).sort(),
    regexScriptCount: regexScripts.length,
    promptOnlyRegexCount: regexScripts.filter((script) => Boolean(script.promptOnly)).length,
    markdownOnlyRegexCount: regexScripts.filter((script) => Boolean(script.markdownOnly)).length,
    tavernHelperScriptCount: Array.isArray(helperScripts) ? helperScripts.length : 0,
    tauriTavernAgentProfileCount: profileRecords.length,
    tauriTavernToolAllowCount: toolAllowCount,
    tauriTavernWorkspaceRoots: {
      visible: [...visibleRoots].sort(),
      writable: [...writableRoots].sort(),
    },
    tauriTavernArtifactCount: artifactCount,
  }
}

function collectTauriTavernAgentProfileCandidates(
  raw: Record<string, unknown>,
  packageId: string,
  packageName: string,
): TauriTavernAgentProfileCandidate[] {
  const profileRecords = readTauriTavernProfileRecords(raw)
  const usedIds = new Set<string>()

  return profileRecords.map(({ source, profile, index }) => {
    const sourceId = readString(source.id) || readString(profile.id) || `agent-${index + 1}`
    const displayName = readString(source.name)
      || readString(profile.name)
      || readString(readNested(profile, ['meta', 'name']))
      || `TauriTavern Agent ${index + 1}`
    const candidateId = uniqueModuleId(`${packageId}.tauritavern.${sanitizeId(sourceId || displayName)}`, usedIds)
    const toolNames = readStringArray(readNested(profile, ['tools', 'allow']))
    const deniedToolNames = readStringArray(readNested(profile, ['tools', 'deny']))
    const visibleRoots = readStringArray(readNested(profile, ['workspace', 'visibleRoots']))
    const writableRoots = readStringArray(readNested(profile, ['workspace', 'writableRoots']))
    const maxCallsPerRun = readNumber(readNested(profile, ['limits', 'maxCallsPerRun']))
      ?? readNumber(profile.maxCallsPerRun)
    const maxRounds = readNumber(readNested(profile, ['limits', 'maxRounds']))
      ?? readNumber(profile.maxRounds)
    const skillPolicy = collectTauriTavernSkillPolicy(profile)
    const artifacts = collectTauriTavernArtifactCandidates(profile, candidateId)
    const agentSystemPrompt = readString(readNested(profile, ['instructions', 'agentSystemPrompt']))
      || readString(readNested(profile, ['prompts', 'agentSystemPrompt']))
      || readString(profile.agentSystemPrompt)
    const hasWriteTool = toolNames.some(isWriteLikeToolName)

    const toolPreset: ToolPresetAsset | undefined = toolNames.length
      ? {
          id: `${candidateId}.tool-preset`,
          kind: 'tool-preset',
          schemaVersion: 1,
          version: '0.1.0',
          name: `${displayName} tools`,
          description: `从 TauriTavern Agent Profile「${displayName}」预检转换的候选工具预设。`,
          source: 'imported',
          scope: 'global',
          enabled: false,
          toolNames,
          readOnly: !hasWriteTool,
          workspaceConstraints: [
            ...visibleRoots.map((root) => `visibleRoot:${root}`),
            ...writableRoots.map((root) => `writableRoot:${root}`),
          ],
          tags: ['tauritavern', 'tool-preset', 'candidate'],
          metadata: {
            sourceFormat: 'tauritavern.agentProfile',
            sourcePackage: packageName,
            sourceProfileId: sourceId,
            deniedToolNames,
            maxCallsPerRun: maxCallsPerRun ?? null,
            maxRounds: maxRounds ?? null,
          },
        }
      : undefined

    const workspacePolicy: WorkspacePolicyAsset | undefined = (
      toolPreset
      || visibleRoots.length
      || writableRoots.length
      || maxCallsPerRun
      || maxRounds
    )
      ? {
          id: `${candidateId}.workspace-policy`,
          kind: 'workspace-policy',
          schemaVersion: 1,
          version: '0.1.0',
          name: `${displayName} workspace policy`,
          description: `从 TauriTavern Agent Profile「${displayName}」预检转换的候选工作区策略。`,
          source: 'imported',
          scope: 'global',
          enabled: false,
          allowedToolPresets: toolPreset ? [{ kind: 'tool-preset', id: toolPreset.id }] : [],
          blockedToolNames: deniedToolNames,
          runtimeConstraints: [
            ...visibleRoots.map((root) => `visibleRoot:${root}`),
            ...writableRoots.map((root) => `writableRoot:${root}`),
            ...(maxCallsPerRun ? [`maxCallsPerRun:${maxCallsPerRun}`] : []),
            ...(maxRounds ? [`maxRounds:${maxRounds}`] : []),
          ],
          tags: ['tauritavern', 'workspace-policy', 'candidate'],
          metadata: {
            sourceFormat: 'tauritavern.agentProfile',
            sourcePackage: packageName,
            sourceProfileId: sourceId,
          },
        }
      : undefined

    return {
      id: candidateId,
      name: displayName,
      sourceKind: 'tauritavern.agentProfile',
      ...(toolPreset ? { toolPreset } : {}),
      ...(workspacePolicy ? { workspacePolicy } : {}),
      artifacts,
      visibleRoots,
      writableRoots,
      ...(maxCallsPerRun ? { maxCallsPerRun } : {}),
      ...(maxRounds ? { maxRounds } : {}),
      ...(skillPolicy ? { skillPolicy } : {}),
      instructionSummary: {
        hasAgentSystemPrompt: Boolean(agentSystemPrompt),
        contentLength: agentSystemPrompt.length,
        recommendedPlacement: 'synthetic-protocol',
      },
      warnings: [
        ...(!toolNames.length ? ['该 profile 没有声明 tools.allow；不会生成可启用工具能力。'] : []),
        ...(hasWriteTool && !writableRoots.length ? ['检测到写入类工具，但没有 workspace.writableRoots。'] : []),
        ...(agentSystemPrompt ? ['agentSystemPrompt 只作为 synthetic-protocol 候选，不会自动注入。'] : []),
      ],
    }
  })
}

function readTauriTavernProfileRecords(raw: Record<string, unknown>): Array<{
  source: Record<string, unknown>
  profile: Record<string, unknown>
  index: number
}> {
  const agentProfiles = readNested(raw.extensions, ['tauritavern', 'agentProfiles', 'items'])
  if (!Array.isArray(agentProfiles)) return []
  return agentProfiles
    .map((item, index) => {
      if (!item || typeof item !== 'object') return null
      const source = item as Record<string, unknown>
      const profile = source.profile && typeof source.profile === 'object'
        ? source.profile as Record<string, unknown>
        : source
      return { source, profile, index }
    })
    .filter((item): item is { source: Record<string, unknown>; profile: Record<string, unknown>; index: number } => Boolean(item))
}

function collectTauriTavernArtifactCandidates(
  profile: Record<string, unknown>,
  candidateId: string,
): TauriTavernArtifactCandidate[] {
  const artifacts = readNested(profile, ['output', 'artifacts'])
  if (!Array.isArray(artifacts)) return []
  return artifacts
    .map((item, index) => {
      if (!item || typeof item !== 'object') return null
      const record = item as Record<string, unknown>
      const rawPath = readString(record.path)
      const target = readString(record.target) || rawPath
      if (!rawPath && !target) return null
      return {
        id: readString(record.id) || `${candidateId}.artifact.${index + 1}`,
        kind: readString(record.kind) || 'artifact',
        path: rawPath || target,
        target,
        required: record.required !== false,
        assemblyOrder: readNumber(record.assemblyOrder) ?? readNumber(record.order) ?? null,
      }
    })
    .filter((item): item is TauriTavernArtifactCandidate => Boolean(item))
}

function collectTauriTavernSkillPolicy(
  profile: Record<string, unknown>,
): TauriTavernAgentProfileCandidate['skillPolicy'] | undefined {
  const skills = readNested(profile, ['skills'])
  if (!skills || typeof skills !== 'object') return undefined
  const record = skills as Record<string, unknown>
  const visible = readStringArray(record.visible)
  const deny = readStringArray(record.deny)
  const maxReadCharsPerCall = readNumber(record.maxReadCharsPerCall)
  const maxReadCharsPerRun = readNumber(record.maxReadCharsPerRun)
  if (!visible.length && !deny.length && !maxReadCharsPerCall && !maxReadCharsPerRun) {
    return undefined
  }
  return {
    visible,
    deny,
    ...(maxReadCharsPerCall ? { maxReadCharsPerCall } : {}),
    ...(maxReadCharsPerRun ? { maxReadCharsPerRun } : {}),
  }
}

function collectSillyTavernTextTransforms(raw: Record<string, unknown>, packageId: string): TextTransformPreview[] {
  const extensions = raw.extensions
  if (!extensions || typeof extensions !== 'object') return []
  const extensionRecord = extensions as Record<string, unknown>
  const rawScripts = [
    ...readRegexArray(extensionRecord.regex_scripts),
    ...readRegexArray(readNested(extensionRecord.SPreset, ['RegexBinding', 'regexes'])),
  ]
  const used = new Set<string>()
  const byId = new Map<string, TextTransformPreview>()

  rawScripts.forEach((script, index) => {
    const name = readString(script.scriptName) || `Regex ${index + 1}`
    const idSeed = readString(script.id) || `${name}-${index + 1}`
    const id = uniqueModuleId(`${packageId}.regex.${sanitizeId(idSeed)}`, used)
    const pattern = readString(script.findRegex)
    const replacement = readString(script.replaceString)
    const promptOnly = Boolean(script.promptOnly)
    const markdownOnly = Boolean(script.markdownOnly)
    const riskLevel = inferRegexRisk(pattern, replacement, promptOnly)
    byId.set(readString(script.id) || id, {
      id,
      name,
      engine: 'regex',
      phase: promptOnly ? 'before-model' : markdownOnly ? 'display-only' : 'after-model',
      pattern,
      replacement,
      enabled: false,
      riskLevel,
      source: 'sillytavern',
      metadata: {
        sillyTavernId: readString(script.id),
        placement: script.placement,
        runOnEdit: Boolean(script.runOnEdit),
        minDepth: script.minDepth ?? null,
        maxDepth: script.maxDepth ?? null,
        promptOnly,
        markdownOnly,
        disabledInSource: Boolean(script.disabled),
      },
    })
  })

  return [...byId.values()]
}

function readRegexArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : []
}

function readNested(value: unknown, path: string[]): unknown {
  let current = value
  for (const key of path) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

function inferRegexRisk(pattern: string, replacement: string, promptOnly: boolean): TextTransformRisk {
  if (/<script|function\s*\(|=>|SillyTavern|window\.|document\.|\$\(/i.test(replacement)) return 'high'
  if (/<style|<html|<details|<div|<span|<svg/i.test(replacement)) return 'medium'
  if (promptOnly || pattern.length > 400 || replacement.length > 1200) return 'medium'
  return 'low'
}

function mapSillyTavernSamplingParameters(raw: Record<string, unknown>): PersonaSamplingParameters | undefined {
  const temperature = readNumber(raw.temperature)
  const topP = readNumber(raw.top_p)
  const topK = readNumber(raw.top_k)
  const frequencyPenalty = readNumber(raw.frequency_penalty)
  const presencePenalty = readNumber(raw.presence_penalty)
  const maxTokens = readNumber(raw.openai_max_tokens) ?? readNumber(raw.max_tokens) ?? readNumber(raw.genamt)

  return normalizePersonaSamplingParameters({
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined && topP < 1 ? { topP } : {}),
    ...(topK !== undefined && topK >= 1 ? { topK } : {}),
    ...(frequencyPenalty !== undefined && frequencyPenalty !== 0 ? { frequencyPenalty } : {}),
    ...(presencePenalty !== undefined && presencePenalty !== 0 ? { presencePenalty } : {}),
    ...(maxTokens !== undefined && maxTokens >= 1 ? { maxOutputTokens: maxTokens } : {}),
  })
}

function collectSillyTavernExternalSettings(raw: Record<string, unknown>): Record<string, unknown> {
  const settings: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (ignoredSillyTavernKeys.has(key)) continue
    if (
      key.includes('model')
      || key.includes('temperature')
      || key.includes('penalty')
      || key.includes('top_')
      || key.includes('max_')
      || key.includes('reasoning')
      || key.includes('thoughts')
      || key.includes('function_calling')
      || key.includes('image')
      || key.includes('web_search')
      || key.includes('squash')
    ) {
      settings[key] = value
    }
  }
  return settings
}

function collectSillyTavernScriptWarnings(raw: Record<string, unknown>): string[] {
  const scripts = readNested(raw.extensions, ['tavern_helper', 'scripts'])
  if (Array.isArray(scripts) && scripts.length > 0) {
    return [`检测到 ${scripts.length} 个 Tavern Helper 脚本；脚本类扩展当前不导入。`]
  }
  return []
}
