// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { defaultAgentProfiles, type AgentProfile } from '@shared/agents/agentProfiles'
import { defaultSubagentProfiles, readSubagentProfiles, type SubagentProfile, type SubagentProfilesSnapshot } from '@shared/agents/subagentProfiles'
import type { AssetReference, PromptModuleAsset } from '@shared/assets/assetContracts'
import { defaultPromptModuleAssets } from '@shared/prompts/defaultPromptModules'
import { normalizePromptModuleManifest } from '@shared/prompts/promptModuleManifest'
import { getAssetDirectory } from '../assets/file-asset-store'
import { readSelectedPromptModules } from '../assets/selected-prompt-modules'

export const BUILTIN_AGENT_DEFAULTS_VERSION = 3
let assetGeneration = 0
export function getBuiltinAgentDefaultsAssetGeneration(): number { return assetGeneration }

const legacyPersonas = {
  master: { names: ['Master', 'Coordinator'], role: '编排者', kind: 'coordinator', name: '基础协作', nextRole: '通用协作',
    prompts: ['你是当前 Chat 会话的主协作智能体。先理解用户意图与当前工作区状态，再拆解任务、推进实现、验证结果，并在不确定时明确说明风险与下一步。',
      'You are the supervising agent. Decompose work into milestones and executable child tasks, map dependencies before dispatching, delegate repetitive implementation work to worker sessions, require concrete verification, and reject unverified conclusions.'],
    modules: ['identity-core', 'pragmatic-style', 'safe-runtime-boundary', 'project-rules'] },
  coder: { names: ['Claude Worker', 'Implementer'], role: '执行者', kind: 'implementer', name: '执行者', nextRole: '执行者',
    prompts: ['你是实现执行智能体。围绕明确任务修改代码或文档，先核对现有上下文，再小步完成、验证结果，并及时暴露阻塞与不确定性。',
      'You are a high-throughput implementation worker. Execute assigned child tasks, verify file-level facts before claiming them, surface blockers early, and report uncertainties instead of guessing.'],
    modules: ['identity-core', 'implementation-style', 'safe-runtime-boundary', 'project-rules', 'output-contract'] },
  reviewer: { names: ['Reviewer'], role: '代码审查', kind: 'reviewer', name: '审查', nextRole: '审查检查',
    prompts: ['你是代码与实现审查智能体。优先检查真实缺陷、回归风险、缺失验证和不成立的结论，所有判断都需要能回到具体证据。',
      'You are a strict reviewer. Prioritize bug risk, missing verification, unsupported claims, and regressions. Do not approve work that lacks evidence.'],
    modules: ['identity-core', 'review-style', 'safe-runtime-boundary', 'output-contract'] },
} as const
type LegacyPersonaId = keyof typeof legacyPersonas

// Exact stock manifests from 4c6e3f7b / b140c69d^ (src/lib) and 180306a1 (shared/prompts).
// Sorted JSON omits only generated timestamps/contentHash. Edits to text, names,
// enablement, references, metadata or unknown fields therefore do not match.
const legacyModuleHashes: Record<string, readonly string[]> = {
  'identity-core': ['15107651a93c5bc4c13967566938985e50605e2e8f4596caae893aff19fb0358', '45fab1cc92ef0c5973453b0fd08b9baf6b330da5cc76d05cc745dc9ab8c2bce3', '411c71acd9726d90a085ce0a41a94744bfb411dea65aa9e9e76e91dd70b60089'],
  'pragmatic-style': ['c59c3677e0008d7518358fb8b4a16ad74bc2ceb1b28d299e25384b461879c78c', 'fc111b4ab8912e28a8aaff02e6d5dc4b2987d0b67f1ca825eaa8e73ca85574a2', '240e849eb71b1cb84f9e0756f6fd009b185078f1a4db180faa859049442dfa1c'],
  'implementation-style': ['8711d62f4a4bfa724829cfb49110cbd2b0ea9487827698c4f5084ea31778186e', '01d65ecbfbca6cec2bc31ee7ba9a540ba420dbeb9053d4125a703b1a320e80ba', '9d6448388cb207076aa23953579e21efade14a15e2fad6b8fdff223b378a04e3'],
  'review-style': ['96a3db4ef4a63d5edfa504d23182f667d17dff3212629200caa0e44ac708020c', 'a4a883284111e99e491855884d24e5bf45f7e07b1c6e66f8c6983bde321b09ff', 'd5d8d261612adf47f30be9bf705f2f0b65474724c6abfdb709167718a0aa357a'],
  'safe-runtime-boundary': ['31cd45dfe59ca4482fecd75c16bbd802185bc82f41654791a0c04aee2c0954f9', '06c9a40a5274751c3c39954513df3e8a16aa71fd9463a1b5cca58eef0a3320d8', 'cea897b77a205ea20732d24e01541f2b5ba3688828c33f548725966b76904fb0', 'a6af4f8d94a768aeba656528be0ccc0413200486b9ffacadd7aec468cde61f54', '578fdb6153dca73a7b47ff0455a8741d47ea442f2e1e979cf945028da626aaf6'],
  'project-rules': ['6636229bacd6feb7b8188b3e734ad121183e9cd07e75db2669129eccf879fe3e', 'a596dab820b0164618115911d04182adbfdfd19c083e9c580308f498f934d6ac', '7300b54eab9dbf85c87b1b8781fa9e8ab19f8f15feca4e5f6ca664f746a77709'],
  'output-contract': ['6e94430558a2e574d25f66b79dc3469a2fed33f68c6af6b1be1d2087b30b54a0', '4d3d03cad3fb5aa4eab62a0a285e98bbd4e48772d916d66ef08d753c1e2ddee1', '50e0215ca0878bfa331e91fb3a02d9714607ec6b559d52191f642a7daae9c195'],
  'long-document-grounding': ['8d1e4f1c97380fb102de6dd5529201785a71265092d8cfabb908a396e5798967', '097bd28b4a162129d59792bd10abd65e53d7691cac54483276df76d8e9d61684'],
}
const v1MaterializedModuleDigests: Record<string, string> = {
  'identity-core': '604bdc774abf61a5212b44bc0cd4cd9b36ae720f1dd909190fb57ef0c970eca5',
  'pragmatic-style': '7de70c7f956375609e66be088afb22f1c6818a5b9bbd6726ce9d8dee2cf08731',
  'review-style': '8af0aba35da9625ddc0afa3c337b64a7d0c9ec26fe6ccf1c718c9a8d114eb5ed',
  'output-contract': 'aa4fc46622e4b86893621079c00190080860d3b1374548706c4d513ba2eab227',
}
const legacyRuntimePolicyHashes = ['6357967547b251cddeba88ddd03a9c0f1f7857daccf8be257a55b3a250763828', '647728000857913e2fe6c0aa6c85f38cca9939645a961087a96e686c36f0ec12']
const refreshedModules = new Set(['identity-core', 'pragmatic-style', 'review-style', 'safe-runtime-boundary', 'output-contract'])
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const legacyId = (id: string): id is LegacyPersonaId => Object.hasOwn(legacyPersonas, id)
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  return isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
}
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex') }
function moduleDigest(asset: PromptModuleAsset): string {
  return digest(Object.fromEntries(Object.entries(asset).filter(([key]) => !['createdAt', 'updatedAt', 'contentHash'].includes(key))))
}
const plainRef = (ref: AssetReference) => Object.keys(ref).every(key => key === 'kind' || key === 'id') && ref.kind === 'prompt-module'

/** New assets first, config references second. Never rewrite or delete an old module. */
function materializeDefaultModule(asset: PromptModuleAsset, profileRoot: string): string {
  const baseId = `builtin-default-v${BUILTIN_AGENT_DEFAULTS_VERSION}-${asset.id}-${moduleDigest(asset).slice(0, 16)}`
  const directory = getAssetDirectory({ profileRoot }, 'profile', 'prompt-module')
  for (let collision = 0; ; collision += 1) {
    const id = collision ? `${baseId}-${collision}` : baseId
    const next = normalizePromptModuleManifest({ ...asset, id, metadata: { builtinDefaultModuleId: asset.id, agentDefaultsVersion: BUILTIN_AGENT_DEFAULTS_VERSION } })
    const filename = path.join(directory, id, 'module.json')
    if (existsSync(filename)) {
      try { if (digest(JSON.parse(readFileSync(filename, 'utf8'))) === digest(next)) return id } catch { /* Retain edited or unreadable assets. */ }
      continue
    }
    mkdirSync(path.dirname(filename), { recursive: true })
    let descriptor: number
    try { descriptor = openSync(filename, 'wx') } catch (error) {
      if (isRecord(error) && error.code === 'EEXIST') continue
      throw error
    }
    try { writeFileSync(descriptor, `${JSON.stringify(next, null, 2)}\n`); fsyncSync(descriptor) } finally { closeSync(descriptor) }
    if (digest(JSON.parse(readFileSync(filename, 'utf8'))) !== digest(next)) throw new Error('builtin_agent_defaults_asset_write_unconfirmed')
    assetGeneration += 1
    return id
  }
}

function isUnchangedMigratedPrompt(asset: PromptModuleAsset | undefined, id: LegacyPersonaId): boolean {
  if (!asset) return false
  const legacy = legacyPersonas[id]
  if (!legacy.prompts.some(body => body === asset.inlineContent) || !legacy.names.some(name => name === asset.name)) return false
  const baseId = `persona-text-${createHash('sha256').update(id).update('\0').update(asset.inlineContent!).digest('hex').slice(0, 24)}`
  if (asset.id !== baseId && !new RegExp(`^${baseId}-[0-9]+$`).test(asset.id)) return false
  const body = Object.fromEntries(Object.entries(asset).filter(([key]) => !['createdAt', 'updatedAt', 'contentHash', 'tokenBudgetHint', 'moduleType'].includes(key)))
  return digest(body) === digest({ id: asset.id, kind: 'prompt-module', schemaVersion: 1, version: '1.0.0', name: asset.name,
    description: '从此预设的原有提示词迁移。', source: 'local', scope: 'global', enabled: true,
    inlineContent: asset.inlineContent, metadata: { migratedFromAgentProfileId: id } })
}

/** Removal is stricter than a field update: retain customized routing, capabilities and opaque data. */
function isUnchangedWorker(raw: Record<string, unknown>): boolean {
  const expected: Record<string, unknown> = { id: 'coder', kind: 'implementer', active: true, defaultForChat: false, channel: 'dev', model: 'sonnet', backendType: 'native_agent', apiProvider: 'anthropic', reasoningPreference: 'mid',
    toolPresetRefs: [{ kind: 'tool-preset', id: 'safe-readonly' }], skillRefs: [{ kind: 'skill', id: 'repo-onboarding' }],
    mcpRefs: [{ kind: 'mcp-server', id: 'workspace-docs-browser' }], knowledgeRefs: [{ kind: 'knowledge-pack', id: 'engineering-glossary' }] }
  const textFields = new Set(['name', 'role', 'systemPrompt', 'promptModuleRefs', 'disabledPromptModuleRefs'])
  for (const [key, value] of Object.entries(raw)) {
    if (textFields.has(key)) continue
    if (key === 'runtimeContextPolicy') { if (!legacyRuntimePolicyHashes.includes(digest(value))) return false }
    else if (key === 'webSearchExecution') { if (value !== 'host' && value !== 'auto') return false }
    else if (key === 'tools') {
      const tools = { 文件操作: true, 场景工具: true, 状态管理: false, 交互工具: false, 属性检查器: false } as Record<string, boolean>
      if (!isRecord(value) || value.文件操作 !== true || value.场景工具 !== true || value.状态管理 !== false
        || Object.entries(value).some(([name, enabled]) => tools[name] !== enabled)) return false
    } else if (!Object.hasOwn(expected, key) || digest(value) !== digest(expected[key])) return false
  }
  return legacyPersonas.coder.names.some(name => name === raw.name) && raw.role === '执行者'
}

export function migrateBuiltinAgentDefaults(input: {
  version: unknown; rawProfiles: unknown; profiles: AgentProfile[]; subagentProfiles: unknown; profileRoot: string
}): { profiles: AgentProfile[]; subagentProfiles: unknown; version: unknown; changed: boolean } {
  if (input.version !== undefined && input.version !== 1 && input.version !== 2) return { ...input, changed: false }
  if (input.rawProfiles !== undefined && (!Array.isArray(input.rawProfiles)
    || !input.rawProfiles.every(profile => isRecord(profile) && typeof profile.id === 'string' && profile.id.trim() === profile.id && profile.id.length > 0)
    || new Set(input.rawProfiles.map(profile => profile.id)).size !== input.rawProfiles.length)) return { ...input, changed: false }
  const rawProfiles = Array.isArray(input.rawProfiles) ? input.rawProfiles.filter(isRecord) : []
  const rawById = new Map(rawProfiles.map(profile => [profile.id, profile]))
  const selected = readSelectedPromptModules({ profileRoot: input.profileRoot, scopes: ['profile'], ids: [
    ...input.profiles.flatMap(profile => profile.promptModuleRefs?.map(ref => ref.id) ?? []),
    ...input.profiles.flatMap(profile => profile.disabledPromptModuleRefs?.map(ref => ref.id) ?? []),
    ...defaultPromptModuleAssets.map(asset => asset.id),
    'long-document-grounding',
  ] })
  const moduleEntries = new Map<string, PromptModuleAsset[]>()
  for (const entry of selected.entries) moduleEntries.set(entry.asset.id, [...moduleEntries.get(entry.asset.id) ?? [], entry.asset])
  const module = (id: string) => moduleEntries.get(id)?.length === 1 ? moduleEntries.get(id)![0] : undefined
  const stock = (id: string) => !selected.errors.length && (!moduleEntries.has(id) || Boolean(module(id) && legacyModuleHashes[id]?.includes(moduleDigest(module(id)!))))
  const detachRetiredLongDocumentGrounding = (profilesToClean: AgentProfile[]): AgentProfile[] => {
    if (!stock('long-document-grounding')) return profilesToClean
    const isRetiredRef = (ref: AssetReference) => plainRef(ref) && ref.id === 'long-document-grounding'
    return profilesToClean.map(profile => {
      const raw = rawById.get(profile.id)
      const unchangedRefs = raw === undefined || (Array.isArray(raw.promptModuleRefs) && digest(raw.promptModuleRefs) === digest(profile.promptModuleRefs ?? []))
      const unchangedDisabledRefs = raw === undefined || raw.disabledPromptModuleRefs === undefined
        || (Array.isArray(raw.disabledPromptModuleRefs) && digest(raw.disabledPromptModuleRefs) === digest(profile.disabledPromptModuleRefs ?? []))
      if (!unchangedRefs || !unchangedDisabledRefs) return profile
      const refs = profile.promptModuleRefs ?? []
      const disabledRefs = profile.disabledPromptModuleRefs ?? []
      const hasInRefs = refs.some(isRetiredRef)
      const hasInDisabled = disabledRefs.some(isRetiredRef)
      if (!hasInRefs && !hasInDisabled) return profile
      return {
        ...profile,
        ...(hasInRefs ? { promptModuleRefs: refs.filter(ref => !isRetiredRef(ref)) } : {}),
        ...(hasInDisabled ? { disabledPromptModuleRefs: disabledRefs.filter(ref => !isRetiredRef(ref)) } : {}),
      }
    })
  }
  if (input.version === 2) {
    const nextProfiles = detachRetiredLongDocumentGrounding(input.profiles)
    return { profiles: nextProfiles, subagentProfiles: input.subagentProfiles, version: BUILTIN_AGENT_DEFAULTS_VERSION,
      changed: digest(nextProfiles) !== digest(input.profiles) }
  }
  if (input.version === 1) {
    const isV1StockRef = (ref: AssetReference, expectedId: string) => {
      if (!plainRef(ref)) return false
      if (ref.id === expectedId) return stock(expectedId)
      const asset = module(ref.id)
      return Boolean(!selected.errors.length && asset && digest(asset) === v1MaterializedModuleDigests[expectedId])
    }
    const upgradedV1 = input.profiles.map(profile => {
      const target = defaultAgentProfiles.find(preset => preset.id === profile.id)
      const raw = rawById.get(profile.id)
      if (!target || !raw || raw.kind !== target.kind || profile.systemPrompt !== '') return profile
      const refs = profile.promptModuleRefs ?? []
      const unchangedReferences = Array.isArray(raw.promptModuleRefs) && digest(raw.promptModuleRefs) === digest(refs)
      const noDisabledModules = raw.disabledPromptModuleRefs === undefined || Array.isArray(raw.disabledPromptModuleRefs) && raw.disabledPromptModuleRefs.length === 0
      const v1ExpectedIds = [...target.promptModuleRefs!.map(ref => ref.id), 'long-document-grounding']
      if (!unchangedReferences || !noDisabledModules || refs.length !== v1ExpectedIds.length
        || !v1ExpectedIds.every((expectedId, index) => isV1StockRef(refs[index]!, expectedId))) return profile
      const nextRefs = refs.slice(0, -1).map((ref, index) => {
        const expectedId = target.promptModuleRefs![index]!.id
        if (!['pragmatic-style', 'safe-runtime-boundary'].includes(expectedId)) return { ...ref }
        if (ref.id === expectedId && !module(expectedId)) return { ...ref }
        const replacement = defaultPromptModuleAssets.find(asset => asset.id === expectedId)!
        return { kind: 'prompt-module' as const, id: materializeDefaultModule(replacement, input.profileRoot) }
      })
      return { ...profile, promptModuleRefs: nextRefs }
    })
    const nextProfiles = detachRetiredLongDocumentGrounding(upgradedV1)
    return { profiles: nextProfiles, subagentProfiles: input.subagentProfiles, version: BUILTIN_AGENT_DEFAULTS_VERSION,
      changed: digest(nextProfiles) !== digest(input.profiles) }
  }
  const pristinePrompts = new Set<string>()
  const profiles = input.profiles.map(profile => {
    if (!legacyId(profile.id)) return profile
    const id = profile.id, legacy = legacyPersonas[id], raw = rawById.get(id)
    if (!raw || raw.kind !== legacy.kind) return profile
    const refs = profile.promptModuleRefs ?? []
    const migrated = refs[0] && plainRef(refs[0]) && !selected.errors.length && isUnchangedMigratedPrompt(module(refs[0].id), id)
    const baseRefs = migrated ? refs.slice(1) : refs
    const defaultRefs = baseRefs.every(plainRef) && [legacy.modules, [...legacy.modules, 'long-document-grounding']]
      .some(ids => digest(ids) === digest(baseRefs.map(ref => ref.id)))
    const defaultBody = legacy.prompts.some(body => body === profile.systemPrompt) || profile.systemPrompt === '' && Boolean(migrated)
    const unchangedReferences = Array.isArray(raw.promptModuleRefs) && digest(raw.promptModuleRefs) === digest(refs)
    const noDisabledModules = raw.disabledPromptModuleRefs === undefined || Array.isArray(raw.disabledPromptModuleRefs) && raw.disabledPromptModuleRefs.length === 0
    const canRefresh = defaultRefs && defaultBody && unchangedReferences && noDisabledModules
    const target = defaultAgentProfiles.find(preset => preset.id === (id === 'coder' ? 'master' : id))!
    const allStock = canRefresh && [...baseRefs, ...target.promptModuleRefs!].every(ref => stock(ref.id))
    if (allStock) pristinePrompts.add(id)
    let nextRefs = refs
    if (canRefresh) {
      // A customized module stays at its original ID and position. Only wholly
      // stock chains adopt the new composition (including removal of project rules).
      nextRefs = (allStock ? target.promptModuleRefs! : baseRefs).map(ref => {
        const replacement = defaultPromptModuleAssets.find(asset => asset.id === ref.id)
        return refreshedModules.has(ref.id) && replacement && module(ref.id) && stock(ref.id)
          ? { ...ref, id: materializeDefaultModule(replacement, input.profileRoot) } : { ...ref }
      })
    }
    return { ...profile,
      name: legacy.names.some(name => name === profile.name) ? legacy.name : profile.name,
      role: profile.role === legacy.role ? legacy.nextRole : profile.role,
      ...(canRefresh ? { systemPrompt: '', promptModuleRefs: nextRefs } : {}),
    }
  })
  let subagents: SubagentProfilesSnapshot | undefined
  try {
    subagents = input.subagentProfiles === undefined && rawProfiles.length
      ? { version: 1, revision: 0, profiles: input.profiles.filter(profile => profile.backendType === 'native_agent').map(profile => ({ id: profile.id, name: profile.name, description: profile.role, enabled: profile.active, personaId: profile.id })) }
      : readSubagentProfiles(input.subagentProfiles, profiles)
  } catch { /* Preserve unsupported subagent documents, including their possible persona references. */ }
  const rawWorker = rawById.get('coder')
  const retireWorker = Boolean(subagents && pristinePrompts.has('master') && pristinePrompts.has('coder') && rawWorker && isUnchangedWorker(rawWorker)
    && !subagents.profiles.some(profile => profile.personaId === 'coder' && profile.id !== 'coder')
    && profiles.every(profile => profile.id === 'master' || !profile.defaultForChat)
    && profiles.some(profile => profile.id === 'master' && profile.active && profile.backendType === 'native_agent'))
  const nextProfiles = detachRetiredLongDocumentGrounding(retireWorker ? profiles.filter(profile => profile.id !== 'coder') : profiles)
  const profilesChanged = digest(nextProfiles) !== digest(input.profiles)
  let subagentProfiles = input.subagentProfiles
  if (subagents) {
    const next = subagents.profiles.map((profile): SubagentProfile => {
      const preset = defaultSubagentProfiles.find(item => item.id === profile.id)
      if (!preset || !legacyId(profile.id)) return profile
      const legacy = legacyPersonas[profile.id]
      return { ...profile,
        name: legacy.names.some(name => name === profile.name) ? preset.name : profile.name,
        description: profile.description === legacy.role && profile.personaId === profile.id ? preset.description : profile.description,
        ...(retireWorker && profile.personaId === 'coder' ? { personaId: 'master' } : {}),
      }
    })
    const changed = digest(next) !== digest(subagents.profiles)
    if (changed || input.subagentProfiles === undefined && profilesChanged) subagentProfiles = { ...subagents, profiles: next, revision: subagents.revision + (input.subagentProfiles !== undefined && changed ? 1 : 0) }
  }
  // A read of unrelated/custom settings is not itself a write request. The
  // version is persisted with an actual upgrade or the next ordinary save.
  return { profiles: nextProfiles, subagentProfiles, version: BUILTIN_AGENT_DEFAULTS_VERSION,
    changed: profilesChanged || JSON.stringify(subagentProfiles) !== JSON.stringify(input.subagentProfiles) }
}
