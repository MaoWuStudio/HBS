// SPDX-License-Identifier: MPL-2.0
import { CONFIGURE_PROVIDER_TOOL_NAME, CONFIGURE_PROVIDER_DESCRIPTION } from '../contracts/providerManagement'
import { CONFIGURE_AGENT_TOOL_NAME, CONFIGURE_AGENT_DESCRIPTION } from '../contracts/agentManagement'
import { MODEL_LIBRARY_TOOL, MODEL_LIBRARY_DESCRIPTION } from '../contracts/modelLibraryManagement'
import { MANAGE_LOCAL_MODELS_TOOL_NAME, MANAGE_LOCAL_MODELS_DESCRIPTION } from '../contracts/localModelManagement'
import { MANAGE_PLUGINS_TOOL_NAME, MANAGE_PLUGINS_DESCRIPTION } from '../contracts/pluginManagement'
import { DESKTOP_BUILTIN_TOOL_DESCRIPTIONS } from './desktopBuiltinToolDescriptions'
import { resolveBuiltinToolWireAlias } from './builtinToolWireNames'
import { SKILL_TOOL_DESCRIPTIONS, SKILL_TOOL_NAMES } from '../assets/skillToolContract'
import { BROWSER_TOOL_DESCRIPTION, BROWSER_TOOL_NAME, PRESENT_BROWSER_TOOL_NAME, PRESENT_BROWSER_TOOL_DESCRIPTION } from '../browser/browserTool'
import { COMPUTER_USE_TOOL_DESCRIPTIONS, COMPUTER_USE_TOOL_NAMES } from '../computer-use/computerUseTools'
import {
  createNativeBuiltinRuntimeToolName,
} from '../commands/nativeRuntimeToolNameContract'
import { EXEC_COMMAND_MODEL_DESCRIPTION, WRITE_STDIN_MODEL_DESCRIPTION } from '../commands/unifiedExecToolContract'
import { AGENT_TASK_TOOL_DESCRIPTIONS, AGENT_TASK_TOOL_NAMES } from '../agents/agentTaskTools'
import { DELIVER_ARTIFACT_MODEL_DESCRIPTION, DELIVER_ARTIFACT_TOOL_NAME } from '../chat/chatArtifactDelivery'
import { PUBLISH_UI_MODEL_DESCRIPTION, PUBLISH_UI_TOOL_NAME } from '../chat/chatUiArtifactDelivery'
import {
  GENERATE_IMAGE_MODEL_DESCRIPTION,
  GENERATE_IMAGE_TOOL_NAME,
  TRANSCRIBE_MEDIA_MODEL_DESCRIPTION,
  TRANSCRIBE_MEDIA_TOOL_NAME,
} from '../contracts/modalityRouting'
import { GET_CHAT_GOAL_DESCRIPTION, GET_CHAT_GOAL_TOOL_NAME, CREATE_CHAT_GOAL_DESCRIPTION, CREATE_CHAT_GOAL_TOOL_NAME, UPDATE_CHAT_GOAL_DESCRIPTION, UPDATE_CHAT_GOAL_TOOL_NAME } from '../chat/chatGoalTools'
import { STAGE_WORKFLOW_TOOL_DESCRIPTIONS, STAGE_WORKFLOW_TOOL_NAMES } from '../workflows/stageWorkflows'
import {
  PLAN_PERSISTENCE_NATIVE_TOOL_NAMES,
} from '../plans/planToolContract'
import type { RuntimeCapabilityActionKind, RuntimeCapabilityRisk } from '../runtime/runtimeCapability'
import { TODO_WRITE_TOOL_NAME } from '../runtime/runtimeTodoContracts'
import { UPDATE_SETTINGS_TOOL_NAME } from '../settings/settingsOperations'
import { CONFIGURE_SERVICE_TOOL_NAME, CONFIGURE_SERVICE_DESCRIPTION } from '../contracts/serviceConnections'
import { MANAGE_SKILLS_TOOL_NAME, MANAGE_SKILLS_DESCRIPTION } from '../contracts/skillManagement'
import { EXTRACT_KEYFRAMES_DESCRIPTION, EXTRACT_KEYFRAMES_TOOL_NAME } from './extractKeyframes'
import {
  DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE,
  type DedicatedRuntimeToolSchemaReference,
} from './dedicatedRuntimeToolSchemaReference'

export interface RuntimeBuiltinToolCatalogEntry {
  risk: RuntimeCapabilityRisk
  description?: string
  domain?: RuntimeBuiltinToolDomain
  subdomain?: RuntimeBuiltinToolSubdomain
  actionKind?: RuntimeCapabilityActionKind
  destructive?: boolean
  concurrencySafe?: boolean
  cliPlanMutation?: boolean
}

export type RuntimeBuiltinToolDomain = 'document' | 'runtime' | 'source'
export type RuntimeBuiltinToolSubdomain =
  | 'document.output'
  | 'runtime'
  | 'source.patch_pack'

interface RuntimeBuiltinToolCatalogItem extends RuntimeBuiltinToolCatalogEntry {
  name: string
}

interface RuntimeBuiltinToolNamespaceCatalogItem extends RuntimeBuiltinToolCatalogEntry {
  namespace: string
}

export type CanonicalToolExposure = 'model-visible' | 'dispatch-only' | 'internal'
export type CanonicalToolKind =
  | 'read'
  | 'write'
  | 'edit'
  | 'delete'
  | 'move'
  | 'glob'
  | 'grep'
  | 'execute'
  | 'web-search'
  | 'web-fetch'
  | 'ask-user'
  | 'plan'
  | 'todo'
  | 'background-task'
  | 'other'

export interface CanonicalExternalToolSchemaReference {
  toolName: RuntimeKnownBuiltinToolName
  schemaSource: 'provider-tool-catalog.session'
}

export type CanonicalToolSchema =
  | DedicatedRuntimeToolSchemaReference
  | CanonicalExternalToolSchemaReference

export interface CanonicalToolRegistryEntry extends RuntimeBuiltinToolCatalogEntry {
  capabilityId: string
  kind: CanonicalToolKind
  logicalName: RuntimeKnownBuiltinToolName
  wireName: string
  schema: CanonicalToolSchema | null
  exposure: CanonicalToolExposure
  catalog: 'builtin' | 'internal'
  claudeHostManaged: boolean
  defaultMounted: boolean
  nativeDispatchable: boolean
  observation: boolean
}

const CLI_PLAN_MUTATION_TOOL_NAMES = [
  'create_plan',
  'modify_plan',
  'update_plan_step',
  'plan_apply_patch',
  'add_annotation',
] as const

const HONGBAOSHU_BUILTIN_TOOL_CATALOG_ITEMS = [
  { name: BROWSER_TOOL_NAME, risk: 'medium', actionKind: 'network', description: BROWSER_TOOL_DESCRIPTION },
  { name: PRESENT_BROWSER_TOOL_NAME, risk: 'low', actionKind: 'read', description: PRESENT_BROWSER_TOOL_DESCRIPTION },
  { name: 'window_manage', risk: 'medium', actionKind: 'command', description: COMPUTER_USE_TOOL_DESCRIPTIONS.window_manage },
  { name: 'observe', risk: 'low', actionKind: 'read', description: COMPUTER_USE_TOOL_DESCRIPTIONS.observe },
  { name: 'inspect_visual', risk: 'low', actionKind: 'read', description: COMPUTER_USE_TOOL_DESCRIPTIONS.inspect_visual },
  { name: 'act', risk: 'medium', actionKind: 'write', description: COMPUTER_USE_TOOL_DESCRIPTIONS.act },
  ...AGENT_TASK_TOOL_NAMES.map(name => ({ name, risk: 'low' as const, actionKind: name === 'wait_agent' ? 'read' as const : 'write' as const, description: AGENT_TASK_TOOL_DESCRIPTIONS[name] })),
  ...STAGE_WORKFLOW_TOOL_NAMES.map(name => ({ name, risk: 'low' as const, actionKind: name === 'wait_workflow' ? 'read' as const : 'write' as const, description: STAGE_WORKFLOW_TOOL_DESCRIPTIONS[name] })),
  { name: GET_CHAT_GOAL_TOOL_NAME, risk: 'low', actionKind: 'read', description: GET_CHAT_GOAL_DESCRIPTION },
  { name: CREATE_CHAT_GOAL_TOOL_NAME, risk: 'low', actionKind: 'write', description: CREATE_CHAT_GOAL_DESCRIPTION },
  { name: UPDATE_CHAT_GOAL_TOOL_NAME, risk: 'low', actionKind: 'write', description: UPDATE_CHAT_GOAL_DESCRIPTION },
  { name: UPDATE_SETTINGS_TOOL_NAME, risk: 'medium', actionKind: 'write', description: 'Read or update application settings through their Host owners. The session tool schema provides the registered keys and approval rules.' },
  { name: CONFIGURE_SERVICE_TOOL_NAME, risk: 'medium', actionKind: 'write', description: CONFIGURE_SERVICE_DESCRIPTION },
  { name: CONFIGURE_PROVIDER_TOOL_NAME, risk: 'medium', actionKind: 'write', description: CONFIGURE_PROVIDER_DESCRIPTION },
  { name: CONFIGURE_AGENT_TOOL_NAME, risk: 'medium', actionKind: 'write', description: CONFIGURE_AGENT_DESCRIPTION },
  { name: MODEL_LIBRARY_TOOL, risk: 'medium', actionKind: 'write', description: MODEL_LIBRARY_DESCRIPTION },
  { name: MANAGE_LOCAL_MODELS_TOOL_NAME, risk: 'medium', actionKind: 'command', description: MANAGE_LOCAL_MODELS_DESCRIPTION },
  { name: MANAGE_PLUGINS_TOOL_NAME, risk: 'medium', actionKind: 'write', description: MANAGE_PLUGINS_DESCRIPTION },
  { name: MANAGE_SKILLS_TOOL_NAME, risk: 'medium', actionKind: 'write', description: MANAGE_SKILLS_DESCRIPTION },
  ...SKILL_TOOL_NAMES.map(name => ({ name, risk: 'low' as const, actionKind: 'read' as const, concurrencySafe: true, description: SKILL_TOOL_DESCRIPTIONS[name] })),
  {
    name: 'glob_files',
    risk: 'low',
    actionKind: 'read',
    concurrencySafe: true,
    description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.glob_files,
  },
  {
    name: 'search_files',
    risk: 'low',
    actionKind: 'read',
    concurrencySafe: true,
    description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.search_files,
  },
  {
    name: 'list_files',
    risk: 'low',
    actionKind: 'read',
    concurrencySafe: true,
    description: 'List entries in a known directory for browsing; use glob_files for filename patterns and search_files for file contents.',
  },
  {
    name: 'file_read',
    risk: 'low',
    actionKind: 'read',
    concurrencySafe: true,
    description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.file_read,
  },
  {
    name: 'view_image',
    risk: 'low',
    actionKind: 'read',
    concurrencySafe: true,
    description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.view_image,
  },
  {
    name: 'media_read', risk: 'low', actionKind: 'read', concurrencySafe: true,
    description: 'Read audio or video with the current model. A path alone opens the entire source. Reuse an available video reference for the same version. Time and track selection target analysis and may still upload the whole file.',
  },
  { name: 'get_resource_index', risk: 'low', actionKind: 'read', concurrencySafe: true },
  { name: DELIVER_ARTIFACT_TOOL_NAME, risk: 'low', actionKind: 'read', concurrencySafe: true, description: DELIVER_ARTIFACT_MODEL_DESCRIPTION },
  { name: 'live_watch', risk: 'medium', actionKind: 'read', description: 'Watch changes during other work. For ongoing interaction start observe_clip with delivery=collect, read by watch_id between batches. Missing reports leave outcomes unknown. Stop clears evidence.' },
  { name: 'inspect_runtime', risk: 'low', actionKind: 'read', description: 'List active interactive views in this conversation or inspect a supported state, frame or picked object.' },
  { name: 'control_runtime', risk: 'low', actionKind: 'write', description: 'Control one live sandboxed interactive view by its advertised actions. Invokes only the registered simulation callback.' },
  { name: PUBLISH_UI_TOOL_NAME, risk: 'low', actionKind: 'read', concurrencySafe: true, description: PUBLISH_UI_MODEL_DESCRIPTION },
  { name: 'generate_audio', risk: 'medium', actionKind: 'write', concurrencySafe: false, description: '根据文字生成独立 WAV 音效、环境声或纯配乐。需要选型、定时或分轨时用 skills_read 读取 hbs-audio-generation。' },
  { name: 'generate_3d', risk: 'medium', actionKind: 'write', concurrencySafe: true, description: '生成本地 GLB 模型。文字 prompt、单图 sourceImage、混元公开多视图 viewUrls 三选一。复杂造型、参考图准备或批注迭代时用 skills_read 读取 hbs-3d-generation。' },
  { name: 'generate_video', risk: 'medium', actionKind: 'write', concurrencySafe: true, description: '根据文字和可选参考帧生成视频并保存本地。仅在指定项目路径时填写 saveToPath。复杂运镜、首尾帧过渡或多镜头主体一致性要求下用 skills_read 读取 hbs-video-generation。' },
  { name: GENERATE_IMAGE_TOOL_NAME, risk: 'medium', actionKind: 'write', concurrencySafe: true, description: GENERATE_IMAGE_MODEL_DESCRIPTION },
  { name: 'probe_media', risk: 'low' },
  { name: TRANSCRIBE_MEDIA_TOOL_NAME, risk: 'low', actionKind: 'read', concurrencySafe: true, description: TRANSCRIBE_MEDIA_MODEL_DESCRIPTION },
  { name: 'extract_ocr_text', risk: 'low' },
  {
    name: EXTRACT_KEYFRAMES_TOOL_NAME,
    risk: 'low',
    actionKind: 'read',
    concurrencySafe: true,
    description: EXTRACT_KEYFRAMES_DESCRIPTION,
  },
  { name: 'convert_document_structure', risk: 'low' },
  { name: 'batch_process_resources', risk: 'low' },
  { name: 'create_compatible_copy', risk: 'low' },
  { name: 'ensure_media_compatible', risk: 'low' },
  {
    name: 'file_write',
    risk: 'high',
    actionKind: 'write',
    description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.file_write,
    destructive: true,
  },
  {
    name: 'file_edit',
    risk: 'high',
    actionKind: 'write',
    description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.file_edit,
    destructive: true,
  },
  { name: 'create_destructive_action_candidate', risk: 'low', actionKind: 'read' },
  {
    name: 'file_move',
    risk: 'high',
    actionKind: 'write',
    description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.file_move,
    destructive: true,
  },
  {
    name: 'file_delete',
    risk: 'high',
    actionKind: 'write',
    description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.file_delete,
    destructive: true,
  },
  {
    name: 'run_command',
    risk: 'high',
    actionKind: 'command',
    concurrencySafe: true,
    description: EXEC_COMMAND_MODEL_DESCRIPTION,
    destructive: true,
  },
  {
    name: 'task_output',
    risk: 'low',
    actionKind: 'read',
    concurrencySafe: true,
    description: WRITE_STDIN_MODEL_DESCRIPTION,
  },
  { name: 'web_fetch', risk: 'low', actionKind: 'network', description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.web_fetch },
  { name: 'web_search', risk: 'low', actionKind: 'network', description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.web_search },
  { name: 'runtime.list_domains', risk: 'low', domain: 'runtime', subdomain: 'runtime', actionKind: 'read', concurrencySafe: true },
  { name: 'runtime.get_status', risk: 'low', domain: 'runtime', subdomain: 'runtime', actionKind: 'read', concurrencySafe: true },
  { name: 'ask_user_question', risk: 'low', actionKind: 'read', description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.ask_user_question },
  { name: 'list_plans', risk: 'low', actionKind: 'read' },
  { name: 'read_plan', risk: 'low', actionKind: 'read' },
  { name: 'create_plan', risk: 'low', actionKind: 'write', cliPlanMutation: true },
  { name: 'modify_plan', risk: 'low', actionKind: 'write', cliPlanMutation: true },
  { name: 'update_plan_step', risk: 'medium', actionKind: 'write', cliPlanMutation: true },
  { name: 'plan_apply_patch', risk: 'low', actionKind: 'write', cliPlanMutation: true },
  { name: 'add_annotation', risk: 'low', actionKind: 'write', cliPlanMutation: true },
  { name: 'todo_write', risk: 'low', actionKind: 'read' },
] as const satisfies readonly RuntimeBuiltinToolCatalogItem[]

const RUNTIME_INTERNAL_BUILTIN_TOOL_CATALOG_ITEMS = [
  { name: 'architecture.drift.detect', risk: 'low', actionKind: 'read' },
  { name: 'architecture.drift.report', risk: 'low', actionKind: 'read' },
  { name: 'code.context.build', risk: 'low', actionKind: 'read' },
  { name: 'code.graph.callees', risk: 'low', actionKind: 'read' },
  { name: 'code.graph.callers', risk: 'low', actionKind: 'read' },
  { name: 'code.graph.impact', risk: 'low', actionKind: 'read' },
  { name: 'code.symbol.search', risk: 'low', actionKind: 'read' },
  {
    name: 'document.register_output',
    risk: 'low',
    domain: 'document',
    subdomain: 'document.output',
    actionKind: 'command',
  },
  { name: 'command_status', risk: 'low', actionKind: 'command' },
  { name: 'extend_background_command', risk: 'low', actionKind: 'command' },
  {
    name: 'inspect_background_command',
    risk: 'low',
    actionKind: 'read',
    concurrencySafe: true,
  },
  { name: 'inspect_destructive_action_coverage', risk: 'low', actionKind: 'read' },
  { name: 'move_plan_step', risk: 'high', actionKind: 'write' },
  { name: 'respond_plan_approval', risk: 'low', actionKind: 'write' },
  { name: 'exit_plan_mode', risk: 'low', actionKind: 'read' },
  { name: 'request_orchestrator_review', risk: 'low', actionKind: 'read' },
  {
    name: 'source.patch_pack.create',
    risk: 'low',
    domain: 'source',
    subdomain: 'source.patch_pack',
    actionKind: 'write',
    destructive: true,
  },
  {
    name: 'source.patch_pack.apply',
    risk: 'low',
    domain: 'source',
    subdomain: 'source.patch_pack',
    actionKind: 'write',
    destructive: true,
  },
] as const satisfies readonly RuntimeBuiltinToolCatalogItem[]

const RUNTIME_BUILTIN_TOOL_NAMESPACE_CATALOG_ITEMS = [
  {
    namespace: 'source.patch_pack',
    risk: 'low',
    domain: 'source',
    subdomain: 'source.patch_pack',
    actionKind: 'write',
    destructive: true,
  },
] as const satisfies readonly RuntimeBuiltinToolNamespaceCatalogItem[]

export type HongBaoShuBuiltinToolName = typeof HONGBAOSHU_BUILTIN_TOOL_CATALOG_ITEMS[number]['name']
export type RuntimeKnownBuiltinToolName =
  | HongBaoShuBuiltinToolName
  | typeof RUNTIME_INTERNAL_BUILTIN_TOOL_CATALOG_ITEMS[number]['name']

const CLAUDE_HOST_MANAGED_BUILTIN_TOOL_NAME_ORDER = [
  BROWSER_TOOL_NAME,
  PRESENT_BROWSER_TOOL_NAME,
  ...COMPUTER_USE_TOOL_NAMES,
  DELIVER_ARTIFACT_TOOL_NAME,
  GENERATE_IMAGE_TOOL_NAME,
  'generate_video',
  'generate_3d',
  'generate_audio',
  TRANSCRIBE_MEDIA_TOOL_NAME,
  'glob_files',
  'search_files',
  'list_files',
  'file_read',
  'view_image',
  EXTRACT_KEYFRAMES_TOOL_NAME,
  'file_write',
  'file_edit',
  'create_destructive_action_candidate',
  'file_move',
  'file_delete',
  'run_command',
  'task_output',
  'web_fetch',
  'web_search',
] as const satisfies readonly HongBaoShuBuiltinToolName[]

const RUNTIME_OBSERVATION_TOOL_NAME_ORDER = [
  'glob_files',
  'search_files',
  'list_files',
  'file_read',
  'view_image',
  'live_watch',
  'media_read',
  EXTRACT_KEYFRAMES_TOOL_NAME,
  'inspect_runtime',
  TRANSCRIBE_MEDIA_TOOL_NAME,
  'web_fetch',
  'web_search',
  'runtime.get_status',
  'code.symbol.search',
  'code.graph.callers',
  'code.graph.callees',
  'code.graph.impact',
  'code.context.build',
  'architecture.drift.detect',
  'architecture.drift.report',
] as const satisfies readonly RuntimeKnownBuiltinToolName[]

const RUNTIME_DEFAULT_TOOL_NAME_ORDER = [
  DELIVER_ARTIFACT_TOOL_NAME,
  'file_read',
  'file_write',
  'file_edit',
  'glob_files',
  'search_files',
  'run_command',
  'ask_user_question',
  TODO_WRITE_TOOL_NAME,
] as const satisfies readonly RuntimeKnownBuiltinToolName[]

const RUNTIME_NATIVE_DISPATCHABLE_TOOL_NAME_ORDER = [
  BROWSER_TOOL_NAME,
  PRESENT_BROWSER_TOOL_NAME,
  ...COMPUTER_USE_TOOL_NAMES,
  DELIVER_ARTIFACT_TOOL_NAME,
  GENERATE_IMAGE_TOOL_NAME,
  'generate_video',
  'generate_3d',
  'generate_audio',
  TRANSCRIBE_MEDIA_TOOL_NAME,
  'glob_files',
  'search_files',
  'list_files',
  'file_read',
  'view_image',
  'live_watch',
  'media_read',
  EXTRACT_KEYFRAMES_TOOL_NAME,
  'web_fetch',
  'web_search',
  'ask_user_question',
  'file_write',
  'file_edit',
  'file_move',
  'file_delete',
  'create_destructive_action_candidate',
  'inspect_destructive_action_coverage',
  'run_command',
  'task_output',
  'command_status',
  'inspect_background_command',
  'extend_background_command',
] as const satisfies readonly RuntimeKnownBuiltinToolName[]

function withoutName<T extends RuntimeBuiltinToolCatalogItem>(entry: T): RuntimeBuiltinToolCatalogEntry {
  return {
    risk: entry.risk,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.domain ? { domain: entry.domain } : {}),
    ...(entry.subdomain ? { subdomain: entry.subdomain } : {}),
    ...(entry.actionKind ? { actionKind: entry.actionKind } : {}),
    ...(entry.destructive === true ? { destructive: true } : {}),
    ...(entry.concurrencySafe === true ? { concurrencySafe: true } : {}),
    ...(entry.cliPlanMutation === true ? { cliPlanMutation: true } : {}),
  }
}

function withoutNamespace(entry: RuntimeBuiltinToolNamespaceCatalogItem): RuntimeBuiltinToolCatalogEntry {
  return {
    risk: entry.risk,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.domain ? { domain: entry.domain } : {}),
    ...(entry.subdomain ? { subdomain: entry.subdomain } : {}),
    ...(entry.actionKind ? { actionKind: entry.actionKind } : {}),
    ...(entry.destructive === true ? { destructive: true } : {}),
    ...(entry.concurrencySafe === true ? { concurrencySafe: true } : {}),
  }
}

const HOST_ONLY_LEGACY_TOOL_NAME_SET = new Set<string>([
  'document.register_output',
  ...PLAN_PERSISTENCE_NATIVE_TOOL_NAMES,
])
const ACTIVE_HONGBAOSHU_BUILTIN_TOOL_CATALOG_ITEMS = HONGBAOSHU_BUILTIN_TOOL_CATALOG_ITEMS
  .filter((entry) => !HOST_ONLY_LEGACY_TOOL_NAME_SET.has(entry.name))
const ACTIVE_RUNTIME_INTERNAL_BUILTIN_TOOL_CATALOG_ITEMS = RUNTIME_INTERNAL_BUILTIN_TOOL_CATALOG_ITEMS
  .filter((entry) => !HOST_ONLY_LEGACY_TOOL_NAME_SET.has(entry.name))
const HOST_ONLY_LEGACY_TOOL_CATALOG_ITEMS = [
  ...HONGBAOSHU_BUILTIN_TOOL_CATALOG_ITEMS,
  ...RUNTIME_INTERNAL_BUILTIN_TOOL_CATALOG_ITEMS,
].filter((entry) => HOST_ONLY_LEGACY_TOOL_NAME_SET.has(entry.name))
const MODEL_HIDDEN_FILE_ALIAS_TOOL_NAME_SET = new Set<string>([
  'list_files',
  'create_destructive_action_candidate',
  'inspect_destructive_action_coverage',
])
const MODEL_HIDDEN_COMMAND_ALIAS_TOOL_NAME_SET = new Set<string>([
  'command_status',
  'inspect_background_command',
  'extend_background_command',
])
const NATIVE_DISPATCHABLE_TOOL_NAME_SET = new Set<string>(RUNTIME_NATIVE_DISPATCHABLE_TOOL_NAME_ORDER)
const CLAUDE_HOST_MANAGED_TOOL_NAME_SET = new Set<string>(CLAUDE_HOST_MANAGED_BUILTIN_TOOL_NAME_ORDER)
const DEFAULT_TOOL_NAME_SET = new Set<string>(RUNTIME_DEFAULT_TOOL_NAME_ORDER)
const OBSERVATION_TOOL_NAME_SET = new Set<string>(RUNTIME_OBSERVATION_TOOL_NAME_ORDER)
const EXTERNAL_DEDICATED_MODEL_TOOL_NAME_SET = new Set<string>([
  ...SKILL_TOOL_NAMES,
  PUBLISH_UI_TOOL_NAME,
  'inspect_runtime', 'control_runtime',
  BROWSER_TOOL_NAME,
  PRESENT_BROWSER_TOOL_NAME,
  ...COMPUTER_USE_TOOL_NAMES,
  UPDATE_SETTINGS_TOOL_NAME,
  ...AGENT_TASK_TOOL_NAMES,
  CONFIGURE_SERVICE_TOOL_NAME,
  MANAGE_SKILLS_TOOL_NAME,
  MANAGE_PLUGINS_TOOL_NAME, CONFIGURE_PROVIDER_TOOL_NAME, CONFIGURE_AGENT_TOOL_NAME, MODEL_LIBRARY_TOOL, MANAGE_LOCAL_MODELS_TOOL_NAME,
  ...STAGE_WORKFLOW_TOOL_NAMES,
  GET_CHAT_GOAL_TOOL_NAME,
  CREATE_CHAT_GOAL_TOOL_NAME,
  UPDATE_CHAT_GOAL_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
])

function resolveCanonicalToolExposure(
  logicalName: RuntimeKnownBuiltinToolName,
): CanonicalToolExposure {
  if (
    MODEL_HIDDEN_FILE_ALIAS_TOOL_NAME_SET.has(logicalName)
    || MODEL_HIDDEN_COMMAND_ALIAS_TOOL_NAME_SET.has(logicalName)
  ) {
    return 'dispatch-only'
  }
  if (
    NATIVE_DISPATCHABLE_TOOL_NAME_SET.has(logicalName)
    || EXTERNAL_DEDICATED_MODEL_TOOL_NAME_SET.has(logicalName)
  ) {
    return 'model-visible'
  }
  return 'internal'
}

function resolveCanonicalToolKind(
  logicalName: RuntimeKnownBuiltinToolName,
  entry: RuntimeBuiltinToolCatalogEntry,
): CanonicalToolKind {
  if (logicalName === 'file_read') return 'read'
  if (logicalName === 'file_write') return 'write'
  if (logicalName === 'file_edit') return 'edit'
  if (logicalName === 'file_delete') return 'delete'
  if (logicalName === 'file_move') return 'move'
  if (logicalName === 'glob_files' || logicalName === 'list_files') return 'glob'
  if (logicalName === 'search_files') return 'grep'
  if (logicalName === 'web_search') return 'web-search'
  if (logicalName === 'web_fetch') return 'web-fetch'
  if (logicalName === 'ask_user_question') return 'ask-user'
  if (
    logicalName === 'task_output'
    || logicalName === 'command_status'
    || logicalName === 'inspect_background_command'
    || logicalName === 'extend_background_command'
  ) {
    return 'background-task'
  }
  if (logicalName === TODO_WRITE_TOOL_NAME) return 'todo'
  if (logicalName.includes('plan')) return 'plan'
  if (entry.actionKind === 'command') return 'execute'
  if (entry.actionKind === 'read') return 'read'
  if (entry.actionKind === 'write') return 'write'
  return 'other'
}

function resolveCanonicalCapabilityId(
  logicalName: RuntimeKnownBuiltinToolName,
  kind: CanonicalToolKind,
): string {
  if (logicalName === 'run_command') return 'runtime.command.execute'
  if (logicalName === 'task_output') return 'runtime.command.task_output'
  if (logicalName === TODO_WRITE_TOOL_NAME) return 'runtime.todo.write'
  if (logicalName === 'command_status') return 'runtime.command.status'
  if (logicalName === 'ask_user_question') return 'runtime.user.clarify'
  if (logicalName === 'web_search') return 'runtime.web.search'
  if (logicalName === 'web_fetch') return 'runtime.web.fetch'
  if (kind === 'read' && logicalName === 'file_read') return 'file.read'
  if (kind === 'write' && logicalName === 'file_write') return 'file.write'
  if (kind === 'edit') return 'file.edit'
  if (kind === 'delete') return 'file.delete'
  if (kind === 'move') return 'file.move'
  if (kind === 'glob') return `file.${logicalName === 'list_files' ? 'list' : 'glob'}`
  if (kind === 'grep') return 'file.search'
  return `runtime.tool.${logicalName}`
}

function createCanonicalToolRegistryEntry(
  item: RuntimeBuiltinToolCatalogItem,
  catalog: CanonicalToolRegistryEntry['catalog'],
): CanonicalToolRegistryEntry {
  const logicalName = item.name as RuntimeKnownBuiltinToolName
  const metadata = withoutName(item)
  const kind = resolveCanonicalToolKind(logicalName, metadata)
  const exposure = resolveCanonicalToolExposure(logicalName)
  const nativeDispatchable = NATIVE_DISPATCHABLE_TOOL_NAME_SET.has(logicalName)
  const wireName = createNativeBuiltinRuntimeToolName(resolveBuiltinToolWireAlias(logicalName))
  // Catalog readers need a reference, not the parameter factories. Dedicated
  // consumers resolve it; contract tests require every reference to exist.
  const schema = exposure !== 'model-visible'
    ? null
    : EXTERNAL_DEDICATED_MODEL_TOOL_NAME_SET.has(logicalName)
        ? Object.freeze({
            toolName: logicalName,
            schemaSource: 'provider-tool-catalog.session' as const,
          })
        : nativeDispatchable ? Object.freeze({
            toolName: logicalName,
            schemaSource: DEDICATED_RUNTIME_TOOL_SCHEMA_SOURCE,
          }) : null
  return Object.freeze({
    ...metadata,
    capabilityId: resolveCanonicalCapabilityId(logicalName, kind),
    kind,
    logicalName,
    wireName,
    schema,
    exposure,
    catalog,
    claudeHostManaged: CLAUDE_HOST_MANAGED_TOOL_NAME_SET.has(logicalName),
    defaultMounted: DEFAULT_TOOL_NAME_SET.has(logicalName),
    nativeDispatchable,
    observation: OBSERVATION_TOOL_NAME_SET.has(logicalName),
  })
}

export const CANONICAL_TOOL_REGISTRY = Object.freeze([
  ...ACTIVE_HONGBAOSHU_BUILTIN_TOOL_CATALOG_ITEMS.map((entry) => (
    createCanonicalToolRegistryEntry(entry, 'builtin')
  )),
  ...ACTIVE_RUNTIME_INTERNAL_BUILTIN_TOOL_CATALOG_ITEMS.map((entry) => (
    createCanonicalToolRegistryEntry(entry, 'internal')
  )),
]) as readonly CanonicalToolRegistryEntry[]

const CANONICAL_TOOL_REGISTRY_BY_LOGICAL_NAME = new Map(
  CANONICAL_TOOL_REGISTRY.map((entry) => [entry.logicalName, entry]),
)
const CANONICAL_TOOL_REGISTRY_BY_WIRE_NAME = (() => {
  const entries = new Map<string, CanonicalToolRegistryEntry>()
  for (const entry of CANONICAL_TOOL_REGISTRY) {
    const existing = entries.get(entry.wireName)
    if (existing) {
      throw new Error(
        `Canonical tool wire-name collision: "${existing.logicalName}" and "${entry.logicalName}" both project to "${entry.wireName}".`,
      )
    }
    entries.set(entry.wireName, entry)
  }
  for (const [alias, logicalName] of [
    // Retained transcripts and caller configuration can contain earlier names.
    // Declarations and Core dispatch still expose only each entry's wireName.
    ['write_stdin', 'task_output'],
    ['delete', 'file_delete'],
    ['shell_command', 'run_command'],
    ['run_command', 'run_command'],
    ['task_output', 'task_output'],
  ] as const) {
    const entry = CANONICAL_TOOL_REGISTRY_BY_LOGICAL_NAME.get(logicalName)
    if (entry && !entries.has(alias)) entries.set(alias, entry)
  }
  return entries
})()

export const HONGBAOSHU_BUILTIN_TOOL_NAMES = CANONICAL_TOOL_REGISTRY
  .filter((entry) => entry.catalog === 'builtin')
  .map((entry) => entry.logicalName) as readonly HongBaoShuBuiltinToolName[]

export const RUNTIME_INTERNAL_BUILTIN_TOOL_NAMES = CANONICAL_TOOL_REGISTRY
  .filter((entry) => entry.catalog === 'internal')
  .map((entry) => entry.logicalName) as readonly Exclude<
    RuntimeKnownBuiltinToolName,
    HongBaoShuBuiltinToolName
  >[]

export const CLAUDE_HOST_MANAGED_BUILTIN_TOOL_NAMES = projectCanonicalMembership(
  CLAUDE_HOST_MANAGED_BUILTIN_TOOL_NAME_ORDER,
  (entry) => entry.claudeHostManaged,
) as readonly HongBaoShuBuiltinToolName[]

export const RUNTIME_OBSERVATION_TOOL_NAMES = projectCanonicalMembership(
  RUNTIME_OBSERVATION_TOOL_NAME_ORDER,
  (entry) => entry.observation,
) as readonly RuntimeKnownBuiltinToolName[]

export const RUNTIME_DEFAULT_TOOL_NAMES = projectCanonicalMembership(
  RUNTIME_DEFAULT_TOOL_NAME_ORDER,
  (entry) => entry.defaultMounted,
) as readonly RuntimeKnownBuiltinToolName[]

export const RUNTIME_NATIVE_DISPATCHABLE_TOOL_NAMES = projectCanonicalMembership(
  RUNTIME_NATIVE_DISPATCHABLE_TOOL_NAME_ORDER,
  (entry) => entry.nativeDispatchable,
) as readonly RuntimeKnownBuiltinToolName[]

function projectCanonicalMembership<TName extends RuntimeKnownBuiltinToolName>(
  order: readonly TName[],
  includes: (entry: CanonicalToolRegistryEntry) => boolean,
): TName[] {
  return order.filter((name) => {
    const entry = CANONICAL_TOOL_REGISTRY_BY_LOGICAL_NAME.get(name)
    return Boolean(entry && includes(entry))
  })
}

export function getCanonicalToolRegistryEntry(
  logicalName: string,
): CanonicalToolRegistryEntry | undefined {
  return CANONICAL_TOOL_REGISTRY_BY_LOGICAL_NAME.get(
    logicalName.trim() as RuntimeKnownBuiltinToolName,
  )
}

export function getCanonicalToolRegistryEntryByWireName(
  wireName: string,
): CanonicalToolRegistryEntry | undefined {
  return CANONICAL_TOOL_REGISTRY_BY_WIRE_NAME.get(wireName.trim())
}

export function resolveCanonicalToolWireName(name: string): string {
  const normalized = name.trim()
  if (!normalized) return normalized
  return getCanonicalToolRegistryEntry(normalized)?.wireName
    ?? getCanonicalToolRegistryEntryByWireName(normalized)?.wireName
    ?? resolveBuiltinToolWireAlias(normalized)
}

function createCatalogMap<TName extends string>(
  entries: readonly CanonicalToolRegistryEntry[],
): Readonly<Record<TName, RuntimeBuiltinToolCatalogEntry>> {
  return Object.freeze(Object.fromEntries(
    entries.map((entry) => [entry.logicalName, Object.freeze({
      risk: entry.risk,
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.domain ? { domain: entry.domain } : {}),
      ...(entry.subdomain ? { subdomain: entry.subdomain } : {}),
      ...(entry.actionKind ? { actionKind: entry.actionKind } : {}),
      ...(entry.destructive === true ? { destructive: true } : {}),
      ...(entry.concurrencySafe === true ? { concurrencySafe: true } : {}),
      ...(entry.cliPlanMutation === true ? { cliPlanMutation: true } : {}),
    })]),
  )) as Readonly<Record<TName, RuntimeBuiltinToolCatalogEntry>>
}

export const HONGBAOSHU_BUILTIN_TOOL_CATALOG = createCatalogMap<HongBaoShuBuiltinToolName>(
  CANONICAL_TOOL_REGISTRY.filter((entry) => entry.catalog === 'builtin'),
)
export const RUNTIME_INTERNAL_BUILTIN_TOOL_CATALOG = createCatalogMap<
  Exclude<RuntimeKnownBuiltinToolName, HongBaoShuBuiltinToolName>
>(CANONICAL_TOOL_REGISTRY.filter((entry) => entry.catalog === 'internal'))
const HOST_ONLY_LEGACY_TOOL_CATALOG = Object.freeze(Object.fromEntries(
  HOST_ONLY_LEGACY_TOOL_CATALOG_ITEMS.map((entry) => [
    entry.name,
    Object.freeze(withoutName(entry)),
  ]),
)) as Readonly<Record<string, RuntimeBuiltinToolCatalogEntry>>
export const RUNTIME_BUILTIN_TOOL_NAMESPACE_CATALOG = Object.freeze(Object.fromEntries(
  RUNTIME_BUILTIN_TOOL_NAMESPACE_CATALOG_ITEMS.map((entry) => [entry.namespace, withoutNamespace(entry)]),
)) as Readonly<Record<typeof RUNTIME_BUILTIN_TOOL_NAMESPACE_CATALOG_ITEMS[number]['namespace'], RuntimeBuiltinToolCatalogEntry>>

export function getBuiltinToolCatalogEntry(toolName: string): RuntimeBuiltinToolCatalogEntry | undefined {
  const name = toolName.trim()
  return HONGBAOSHU_BUILTIN_TOOL_CATALOG[name as HongBaoShuBuiltinToolName]
    ?? RUNTIME_INTERNAL_BUILTIN_TOOL_CATALOG[name as keyof typeof RUNTIME_INTERNAL_BUILTIN_TOOL_CATALOG]
    ?? HOST_ONLY_LEGACY_TOOL_CATALOG[name]
}

export const RUNTIME_NATIVE_PARALLEL_READ_ONLY_TOOL_NAMES = RUNTIME_NATIVE_DISPATCHABLE_TOOL_NAMES.filter((toolName) => {
  const entry = getBuiltinToolCatalogEntry(toolName)
  return entry?.concurrencySafe === true
    && entry.actionKind === 'read'
    && entry.destructive !== true
}) as readonly RuntimeKnownBuiltinToolName[]

export function getBuiltinToolCatalogNamespaceEntry(toolName: string): RuntimeBuiltinToolCatalogEntry | undefined {
  const segments = toolName.trim().split('.').filter(Boolean)
  for (let length = segments.length - 1; length > 0; length -= 1) {
    const namespace = segments.slice(0, length).join('.')
    const entry = RUNTIME_BUILTIN_TOOL_NAMESPACE_CATALOG[
      namespace as keyof typeof RUNTIME_BUILTIN_TOOL_NAMESPACE_CATALOG
    ]
    if (entry) {
      return entry
    }
  }
  return undefined
}

export function getCliPlanMutationToolNames(): readonly HongBaoShuBuiltinToolName[] {
  return CLI_PLAN_MUTATION_TOOL_NAMES.filter((toolName) => (
    !HOST_ONLY_LEGACY_TOOL_NAME_SET.has(toolName)
  )) as readonly HongBaoShuBuiltinToolName[]
}
