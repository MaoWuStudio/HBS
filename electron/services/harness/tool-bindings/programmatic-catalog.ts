// SPDX-License-Identifier: MPL-2.0
import type { HarnessTool, HarnessToolDefinition, JsonValue } from '@hongbaoshu/harness-core'
import { secretaryCatalogNames } from '../../secretary/secretary-tool-disclosure'
import { createLocalSearch } from '@shared/tools/localDiscovery'
import { toolDiscoveryTerms } from '@shared/tools/toolDiscoveryTerms'
import type { DiscoveryRule } from '@shared/extensions/pluginDiscovery'
import { describeProgrammaticToolOutput, PROGRAMMATIC_TOOL_MODEL_DEFINITIONS } from '@shared/tools/programmaticToolModelDefinitions'
import { TOOL_USER_PRESENTATION, toolCatalogSearchText } from '@shared/tools/toolUserPresentation'
import { resolveBuiltinToolLogicalName, resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'
import type { EffectiveCapabilityPolicy } from '@shared/workspace/capabilityPolicy'
import { canChooseToolTiming, isDefaultDirectTool } from '@shared/workspace/toolDisclosure'
import { isLiveLeanDirectTool } from './live-call-tool'

export interface HbsToolDisclosureOptions {
  readonly capabilityPolicy?: EffectiveCapabilityPolicy
  readonly directSkillsList?: boolean
  readonly promotedTool?: string
  readonly promotedTools?: ReadonlySet<string> | readonly string[]
  readonly liveCallId?: string
  readonly liveLeanDisclosure?: boolean
  readonly activeModel?: { provider: string; model?: string | undefined }
  readonly discoveryRules?: readonly DiscoveryRule[]
}

function toolPreference(policy: EffectiveCapabilityPolicy | undefined, name: string) {
  if (!policy) return undefined
  const logical = getCanonicalToolRegistryEntryByWireName(name)?.logicalName ?? resolveBuiltinToolLogicalName(name)
  if (!Object.hasOwn(policy.tools, logical)) return undefined
  const mode = policy.tools[logical]
  return mode === 'off' || canChooseToolTiming(logical) ? mode : undefined
}

export function toolPolicyAllows(policy: EffectiveCapabilityPolicy | undefined, name: string, catalogAvailable = true): boolean {
  const mode = toolPreference(policy, name)
  // Do not promote a user's lookup-only declaration when a scene forbids the catalog.
  return mode !== 'off' && (mode !== 'lookup' || (catalogAvailable && toolPreference(policy, 'access_tool_catalog') !== 'off'))
}

/** Every other admitted leaf, including a newly installed one, is discoverable on demand. */
export function isProgrammaticToolCandidate(
  tool: Pick<HarnessTool, 'name'>,
  options: HbsToolDisclosureOptions = {},
): boolean {
  const name = resolveBuiltinToolLogicalName(tool.name)
  const mode = toolPreference(options.capabilityPolicy, tool.name)
  if (mode === 'lookup') return true
  if (mode === 'start' || mode === 'off') return false
  if (options.promotedTools) {
    const promoted = options.promotedTools
    const contains = (key: string) => 'has' in promoted ? promoted.has(key) : promoted.includes(key)
    if (contains(name) || contains(tool.name)) return false
  }
  const direct = options.liveLeanDisclosure ? isLiveLeanDirectTool(name) : isDefaultDirectTool(name)
  return !direct && options.promotedTool !== tool.name
    && !(name === 'skills_list' && options.directSkillsList)
}

export function secretaryDeferredTools(names: readonly string[], settingsCatalog: boolean, options: HbsToolDisclosureOptions) {
  const defaults = new Set(secretaryCatalogNames(names, settingsCatalog))
  return names.filter(name => {
    if (options.promotedTools && toolPreference(options.capabilityPolicy, name) === 'lookup') return true
    return defaults.has(name) && isProgrammaticToolCandidate({ name }, options)
  })
}

function describeDeferredTools(tools: readonly Pick<HarnessTool, 'name'>[], mountedMcp: boolean): string {
  // The mounted service's live inventory is read through the catalog. Explicitly
  // bound remote tools without a service directory are listed by their exact name.
  const names = [...new Set(tools.map(tool => tool.name).filter(name => !mountedMcp || !name.startsWith('mcp_')))].sort()
  return names.map(name => {
    if (name.startsWith('mcp_')) return `${name} (外部 MCP 工具)`
    const logical = resolveBuiltinToolLogicalName(name)
    const label = Object.hasOwn(TOOL_USER_PRESENTATION, logical)
      ? TOOL_USER_PRESENTATION[logical as keyof typeof TOOL_USER_PRESENTATION][0] : undefined
    return label ? `${name} (${label})` : undefined
  }).filter(Boolean).join(', ')
}

/** The preview, request budget and executable binding share the same declarations. */
export function projectToolAccessDefinitions(deferred: readonly Pick<HarnessTool, 'name'>[], runCodeEnabled: boolean,
  options: Readonly<{ mcpServiceAvailable?: boolean; asyncScripts?: boolean }> = {}): HarnessToolDefinition[] {
  const tools: HarnessToolDefinition[] = [{
    name: 'access_tool_catalog',
    description: ['按 query 搜索可用工具，留空列出名称。用 name 读取一项、用 names 一次读取多项完整说明和 inputSchema。执行时传 name 和 arguments 对象，嵌套字段直接传对象，避免重复转义。',
      '需要在应用内安装、配置或交付时，先按操作和资源类型查目录，优先使用匹配的管理工具。未命中可留空列出名称。实时视听模型查 @models 的 live，video 用于视频生成。',
      '普通调用省略选型参数，沿用已有偏好。比较型号或预检时用 query="@models" 只读查询本地候选，arguments 可传 {"purpose":"image"} 或 {"steps":[...]}。空参查看用途和筛选方法。查询不授权、不修改默认值。',
      options.mcpServiceAvailable && 'mcp_*（外部 MCP 工具）可按名称查询；挂载服务仍在发现工具时，用 access_mcp_service 浏览。',
      describeDeferredTools(deferred, options.mcpServiceAvailable === true)].filter(Boolean).join('\n'),
    inputSchema: { type: 'object', properties: {
      query: { type: 'string', description: '工具关键词。主工作面可按需只读查询 @context 上下文余量、@time 时间、@commands 可建议的命令。能用 view_image 时查 @images 找回当前会话历史图片（含压缩前的上传图和工具截图），再用 view_image 查看所需路径。' }, name: { type: 'string' },
      names: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
      arguments: { type: 'object', additionalProperties: true, description: '该工具的参数对象，与 name 同传。' },
      arguments_json: { type: 'string', description: '旧格式，无法传对象时才使用，与 arguments 互斥。' },
    }, additionalProperties: false },
  }]
  if (!runCodeEnabled) return tools
  for (const name of ['run_code', 'read_program_result'] as const) {
    const spec = PROGRAMMATIC_TOOL_MODEL_DEFINITIONS[name]
    const asyncScript = name === 'run_code' && options.asyncScripts
    tools.push({ name: resolveBuiltinToolWireAlias(name), description: spec.description,
      ...(asyncScript && { async: true }), inputSchema: spec.createParameters(!!asyncScript) })
  }
  return tools
}


function parameterText(schema: HarnessTool['inputSchema']): string {
  const pending: unknown[] = [schema], text: string[] = []
  while (pending.length) {
    const value = pending.pop()
    if (Array.isArray(value)) { pending.push(...value); continue }
    if (!value || typeof value !== 'object') continue
    for (const [key, child] of Object.entries(value)) {
      if ((key === 'description' || key === 'title' || key === 'const') && typeof child === 'string') text.push(child)
      if ((key === 'enum' || key === 'required') && Array.isArray(child)) text.push(...child.filter((item): item is string => typeof item === 'string'))
      if (key === 'properties' && child && typeof child === 'object' && !Array.isArray(child)) text.push(...Object.keys(child))
      if (child && typeof child === 'object') pending.push(child)
    }
  }
  return text.join(' ')
}

type Entry = Readonly<{ tool: HarnessTool; namespace: 'hbs' | 'mcp' }>
const byName = (left: Entry, right: Entry) => left.tool.name < right.tool.name ? -1 : left.tool.name > right.tool.name ? 1 : 0

/** One admitted catalog owns both discovery and exact definition reads. Searches
 * score only the lifecycle-active subset supplied by the current Core execution. */
export function createHbsProgrammaticCatalog(leaves: readonly HarnessTool[], rules: readonly DiscoveryRule[] = []) {
  const entries: Entry[] = leaves.filter(tool => tool.executionKind !== 'orchestration' || tool.modelVisibility === 'programmatic')
    .map((tool): Entry => ({ tool, namespace: tool.name.startsWith('mcp_') ? 'mcp' : 'hbs' })).sort(byName)
  const rank = createLocalSearch<Entry>(({ tool }) => {
    const logicalName = resolveBuiltinToolLogicalName(tool.name)
    const terms = Object.hasOwn(toolDiscoveryTerms, logicalName) ? toolDiscoveryTerms[logicalName] : []
    const aliases = rules.find(rule => rule.id === tool.name || rule.id === logicalName)?.aliases ?? []
    return { id: tool.name, aliases: [...terms, ...aliases], summary: toolCatalogSearchText(tool.name),
      body: tool.description, parameters: parameterText(tool.inputSchema) }
  })
  return {
    entries(availableToolNames?: readonly string[]): readonly Entry[] {
      if (availableToolNames === undefined) return entries
      const available = new Set(availableToolNames)
      return entries.filter(entry => available.has(entry.tool.name))
    },
    get(name: unknown, active: readonly Entry[]) {
      const entry = active.find(item => item.tool.name === name)
      if (!entry) return undefined
      return { name: entry.tool.name, description: entry.tool.description ?? '', inputSchema: entry.tool.inputSchema as JsonValue,
        outputDescription: describeProgrammaticToolOutput(entry.tool.name, entry.namespace) }
    },
    search(query: string, active: readonly Entry[]): readonly Entry[] {
      return query.trim() ? rank(active, [query]) : active
    },
  }
}
