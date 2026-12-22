// SPDX-License-Identifier: MPL-2.0
import type {
  ProviderHostedToolCandidate,
  ProviderHostedToolCapability,
  ProviderHostedToolSupport,
} from '../providers/providerHostedTools'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'

export const TOOL_EXECUTION_PLAN_SCHEMA_VERSION = '2026-09-09.tool-execution-plan.v1' as const

/**
 * 联网搜索由谁执行的用户选择。
 * auto 优先托管搜索，DeepSeek 只用可用的自备搜索。provider / host 显式二选一，off 都不声明。
 */
export type WebSearchExecutionPreference = 'auto' | 'provider' | 'host' | 'off'

export const WEB_SEARCH_EXECUTION_PREFERENCES: readonly WebSearchExecutionPreference[] = Object.freeze([
  'auto',
  'provider',
  'host',
  'off',
])

export function normalizeWebSearchExecutionPreference(value: unknown): WebSearchExecutionPreference | undefined {
  return typeof value === 'string' && (WEB_SEARCH_EXECUTION_PREFERENCES as readonly string[]).includes(value)
    ? value as WebSearchExecutionPreference
    : undefined
}

/** 持久化值无法识别（更新的版本或手工编辑写入）时按托管搜索出现前的行为处理：只走自备搜索，不向供应商声明。 */
export const WEB_SEARCH_EXECUTION_COMPATIBILITY_FALLBACK: WebSearchExecutionPreference = 'host'

export function resolveWebSearchExecutionPreference(value: unknown): WebSearchExecutionPreference {
  return normalizeWebSearchExecutionPreference(value) ?? WEB_SEARCH_EXECUTION_COMPATIBILITY_FALLBACK
}

export type HostedSearchAutoSelection = 'enabled' | 'deferred'

/** The shipped automatic route uses the same request-before-delegation authorization as explicit Provider search. */
export const HOSTED_SEARCH_AUTO_SELECTION: HostedSearchAutoSelection = 'enabled'

export type ToolExecutionPlanSearchRoute = 'hosted' | 'host' | 'none'

export type ToolExecutionPlanReasonCode =
  | 'search_disabled'
  | 'search_not_permitted'
  | 'hosted_supported'
  | 'hosted_unknown_attempt'
  | 'hosted_auto_deferred'
  | 'hosted_not_authorized'
  | 'host_after_hosted_not_authorized'
  | 'hosted_explicit'
  | 'hosted_explicit_unsupported'
  | 'hosted_explicit_unavailable'
  | 'host_preferred_over_unknown_hosted'
  | 'host_after_hosted_unsupported'
  | 'host_only_implementation'
  | 'host_explicit'
  | 'host_explicit_unconfigured'
  | 'no_search_implementation'

export interface ToolExecutionPlanIdentityInput {
  readonly provider?: string | null
  readonly model?: string | null
  readonly endpoint?: string | null
}

export interface ToolExecutionPlanInput {
  readonly preference: WebSearchExecutionPreference
  /** 本轮逻辑上允许联网搜索：web_search 能力条目存在且启用，与某个 Host 实现能否执行无关。 */
  readonly searchPermitted: boolean
  /** 某个 Host 搜索实现已配置且可调用（例如 Brave 密钥就位）。 */
  readonly hostSearchExecutable: boolean
  /** 当前路由的托管候选；adapter 没有托管通道时为 undefined。 */
  readonly hostedCandidate?: ProviderHostedToolCandidate
  /** Host admission of remote search delegation; independent of local workspace and native tool availability. */
  readonly hostedSearchAuthorized?: boolean
  /** auto 模式能否选托管；省略按 enabled，即 §4 原表。Host 侧传 HOSTED_SEARCH_AUTO_SELECTION。 */
  readonly autoHostedSelection?: HostedSearchAutoSelection
  readonly identity: ToolExecutionPlanIdentityInput
}

export interface ToolExecutionPlanHostedSelection {
  readonly capability: ProviderHostedToolCapability
  readonly profileId: string
  readonly wireName: string
  /** unknown 表示按用户选择或无其它实现而尝试，界面据此标注「兼容性未验证」。 */
  readonly compatibility: 'supported' | 'unknown'
  /** 经 profile 选项 schema 验证过的可序列化值；本阶段没有可选项。 */
  readonly options: Readonly<Record<string, unknown>>
}

export interface ToolExecutionPlanExclusion {
  readonly toolName: string
  readonly reason: ToolExecutionPlanReasonCode
}

export interface ToolExecutionPlan {
  readonly schemaVersion: typeof TOOL_EXECUTION_PLAN_SCHEMA_VERSION
  /** 绑定本轮模型、端点主机与偏好的快照标识，不含密钥。 */
  readonly identity: string
  readonly preference: WebSearchExecutionPreference
  readonly search: {
    readonly permitted: boolean
    readonly route: ToolExecutionPlanSearchRoute
    readonly reason: ToolExecutionPlanReasonCode
    readonly hostExecutable: boolean
    readonly hostedSupport?: ProviderHostedToolSupport
  }
  readonly hostedSelections: readonly ToolExecutionPlanHostedSelection[]
  /** 本轮不再向模型声明的 Host 工具及原因。 */
  readonly exclusions: readonly ToolExecutionPlanExclusion[]
}

function endpointHost(endpoint: string | null | undefined): string {
  const trimmed = endpoint?.trim()
  return trimmed ? parseRuntimeUrl(trimmed)?.hostname ?? '' : ''
}

function planIdentity(input: ToolExecutionPlanInput): string {
  return [
    input.identity.provider?.trim().toLowerCase() ?? '',
    input.identity.model?.trim() ?? '',
    endpointHost(input.identity.endpoint),
    input.preference,
  ].join('|')
}

interface SearchDecision {
  readonly route: ToolExecutionPlanSearchRoute
  readonly reason: ToolExecutionPlanReasonCode
  readonly compatibility?: 'supported' | 'unknown'
}

/**
 * 只在这里决定搜索的执行地点。规则来自设计评审 §4 的自动模式表：
 * 已知支持就用托管；明确不支持退回 Host；未知时有 Host 优先 Host，没有 Host 才尝试托管。
 * 显式选择只遵守选择，缺配置或明确不兼容时给出原因，不替用户换路。
 */
function decideSearch(input: ToolExecutionPlanInput): SearchDecision {
  if (input.preference === 'off') return { route: 'none', reason: 'search_disabled' }
  if (!input.searchPermitted) return { route: 'none', reason: 'search_not_permitted' }
  const support = input.hostedCandidate?.evidence.support
  const host = input.hostSearchExecutable
  switch (input.preference) {
    case 'host':
      return host
        ? { route: 'host', reason: 'host_explicit' }
        : { route: 'none', reason: 'host_explicit_unconfigured' }
    case 'provider':
      if (!input.hostedCandidate) return { route: 'none', reason: 'hosted_explicit_unavailable' }
      if (input.hostedSearchAuthorized === false) return { route: 'none', reason: 'hosted_not_authorized' }
      if (support === 'unsupported') return { route: 'none', reason: 'hosted_explicit_unsupported' }
      return { route: 'hosted', reason: 'hosted_explicit', compatibility: support === 'supported' ? 'supported' : 'unknown' }
    case 'auto':
      if (!input.hostedCandidate) {
        return host
          ? { route: 'host', reason: 'host_only_implementation' }
          : { route: 'none', reason: 'no_search_implementation' }
      }
      // DeepSeek 原生搜索可能干扰本地函数选择。两种协议均仅在显式选择 provider 时声明。
      if (input.autoHostedSelection === 'deferred' || input.hostedCandidate.profile.provider === 'deepseek') {
        return { route: host ? 'host' : 'none', reason: 'hosted_auto_deferred' }
      }
      if (input.hostedSearchAuthorized === false) return { route: host ? 'host' : 'none', reason: host ? 'host_after_hosted_not_authorized' : 'hosted_not_authorized' }
      if (support === 'supported') return { route: 'hosted', reason: 'hosted_supported', compatibility: 'supported' }
      if (support === 'unsupported') {
        return host
          ? { route: 'host', reason: 'host_after_hosted_unsupported' }
          : { route: 'none', reason: 'no_search_implementation' }
      }
      return host
        ? { route: 'host', reason: 'host_preferred_over_unknown_hosted' }
        : { route: 'hosted', reason: 'hosted_unknown_attempt', compatibility: 'unknown' }
  }
}

export function compileToolExecutionPlan(input: ToolExecutionPlanInput): ToolExecutionPlan {
  const decision = decideSearch(input)
  const candidate = input.hostedCandidate
  const hostedSelections: ToolExecutionPlanHostedSelection[] = decision.route === 'hosted' && candidate
    ? [{
        capability: candidate.profile.capability,
        profileId: candidate.profile.profileId,
        wireName: candidate.profile.wireName,
        compatibility: decision.compatibility ?? 'unknown',
        options: Object.freeze({}),
      }]
    : []
  // 只列出本来会声明、现在因计划而不声明的 Host 工具；没有许可时本就没有东西可排除。
  const exclusions: ToolExecutionPlanExclusion[] = input.searchPermitted && decision.route !== 'host'
    ? (decision.route === 'hosted' && candidate ? candidate.profile.replacesLogicalTools : ['web_search'])
        .map((toolName) => ({ toolName, reason: decision.reason }))
    : []
  return Object.freeze({
    schemaVersion: TOOL_EXECUTION_PLAN_SCHEMA_VERSION,
    identity: planIdentity(input),
    preference: input.preference,
    search: Object.freeze({
      permitted: input.searchPermitted && input.preference !== 'off',
      route: decision.route,
      reason: decision.reason,
      hostExecutable: input.hostSearchExecutable,
      ...(candidate === undefined ? {} : { hostedSupport: candidate.evidence.support }),
    }),
    hostedSelections: Object.freeze(hostedSelections),
    exclusions: Object.freeze(exclusions),
  })
}

export function isToolExcludedByExecutionPlan(plan: ToolExecutionPlan, toolName: string): boolean {
  return plan.exclusions.some((exclusion) => exclusion.toolName === toolName)
}
