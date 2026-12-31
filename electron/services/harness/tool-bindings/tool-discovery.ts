// SPDX-License-Identifier: MPL-2.0
import type { HarnessExternalContext } from '@hongbaoshu/harness-core'
import type { PluginMarketplaceCatalogEntry } from '@shared/extensions/pluginMarketplaceCatalog'
import type { PluginDiscoveryPreferences } from '@shared/extensions/pluginDiscovery'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { createLocalSearch, normalizeDiscoveryText } from '@shared/tools/localDiscovery'
import { toolCatalogSearchText } from '@shared/tools/toolUserPresentation'
import { toolDiscoveryTerms } from '@shared/tools/toolDiscoveryTerms'

interface PublicHint {
  id: string
  title: string
  aliases?: readonly string[]
  status: 'available' | 'needs_config' | 'needs_auth'
}
interface Candidate {
  id: string
  aliases: readonly string[]
  name?: string
  status: PublicHint['status'] | 'marketplace' | 'installed' | 'deferred' | 'direct'
}
export interface TurnDiscovery {
  readonly context: readonly HarnessExternalContext[]
  readonly promotedTool?: string
}

const none: TurnDiscovery = { context: [] }
const rank = createLocalSearch<Candidate>(candidate => candidate)
const marketplaceHints = new WeakMap<PluginMarketplaceCatalogEntry, Candidate>()
function marketplaceHint(entry: PluginMarketplaceCatalogEntry): Candidate {
  let candidate = marketplaceHints.get(entry)
  if (!candidate) {
    candidate = { id: entry.id, name: entry.name, status: 'marketplace',
      aliases: [...entry.aliases ?? [], ...entry.contracts?.flatMap(item => [item.id, ...item.aliases ?? []]) ?? []] }
    marketplaceHints.set(entry, candidate)
  }
  return candidate
}

// Automatic suggestions need explicit evidence. Broad descriptions, parameter text and usage
// examples remain searchable on demand but can never trigger a hint or change a declaration.
function includesPhrase(text: string, raw: string): boolean {
  const phrase = normalizeDiscoveryText(raw)
  if (!phrase || !text.includes(phrase)) return false
  if (/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/u.test(phrase)) return true
  // A domain alias refers to the URL host, never a query string, userinfo or lookalike suffix.
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(phrase)) {
    return [...text.matchAll(/https?:\/\/[^\s<>"']+/gu)].some(([url]) => {
      try { return new URL(url).hostname === phrase } catch { return false }
    }) || text.split(/\s+/u).includes(phrase)
  }
  const word = /[a-z0-9_]/u
  for (let i = text.indexOf(phrase); i >= 0; i = text.indexOf(phrase, i + phrase.length)) {
    if (!word.test(text[i - 1] ?? '') && !word.test(text[i + phrase.length] ?? '')) return true
  }
  return false
}
const negativeIntent = /不要|不用|无需|禁止|不需要|取消|别(?:再|去|给|帮|用|读|装|转|做|生成)|不想|不允许|不准|\b(?:no|not|never|avoid|without|don['’]t|do not)\b/u
const infoIntent = /如何|怎么|介绍|是什么|能否|是否|能不能|问问|设置|配置|参数|权限|收费|价格|为什么|什么意思|喜欢|聊聊|\b(?:what|why|how|configure|settings|parameters|explain|cost|permission|about)\b/u
const alternativeIntent = /替代|换一个|其他插件|另一个插件|插件推荐|推荐插件|插件市场|\b(?:alternatives?|marketplace|other plugins?)\b/u
const operation = /请|帮|把|给我|整理|转写|转录|转成|做成|生成|提取|转换|搜索|查找|调用|绘制|画一|导出|还原|识别|听写|分析|读取|实现|使用|安装|调用方|调用链|\b(?:use|please|create|generate|convert|extract|transcribe|make|search|find|implement|render|install|identify|build)\b/u

function bestMatch(candidates: readonly Candidate[], text: string, preferences: PluginDiscoveryPreferences): Candidate | undefined {
  const matches: Candidate[] = []
  for (const candidate of candidates) {
    if (!/^[\w.-]+(:[\w.-]+)?$/u.test(candidate.id)) continue
    const rule = preferences.rules.find(item => item.id === candidate.id || item.id === resolveBuiltinToolLogicalName(candidate.id))
    if (rule?.ignore || rule?.exclude.some(term => includesPhrase(text, term))) continue
    const aliases = rule?.aliases.length ? [...rule.aliases, ...candidate.aliases] : candidate.aliases
    if (![candidate.id, candidate.name ?? '', ...aliases].some(term => includesPhrase(text, term))) continue
    matches.push(rule?.aliases.length ? { ...candidate, aliases } : candidate)
  }
  if (matches.length <= 1) return matches[0]
  const named = matches.filter(candidate => includesPhrase(text, candidate.id))
  if (named.length === 1) return named[0]
  if (matches.some(item => item.status === 'deferred')) return undefined
  const ranked = rank(matches, [text])
  const first = ranked[0]
  if (!first) return undefined
  const evidence = (item: Candidate) => new Set(item.aliases.filter(alias => includesPhrase(text, alias))).size
  return ranked.slice(1).every(item => evidence(item) < evidence(first)) ? first : undefined
}

export function discoverTurnTools(input: {
  text: string
  surface: string
  preferences: PluginDiscoveryPreferences
  deferred: readonly string[]
  direct: readonly string[]
  attachmentTypes?: readonly string[]
  previous?: string
  inventory?: Readonly<Record<string, 'mounted' | 'installed' | 'hidden'>>
  publicHints: () => readonly PublicHint[]
  market: () => readonly PluginMarketplaceCatalogEntry[]
  platform: string
  isolated?: boolean
  allowDynamicPromotion?: boolean
  modelPreference?: (id: string) => { text: string; revision: string } | undefined
}): TurnDiscovery {
  const { preferences } = input
  const mode = preferences.surfaces[input.surface] ?? preferences.mode
  const text = normalizeDiscoveryText(input.text)
  if (mode === 'query' || !text || negativeIntent.test(text)) return none
  const alternatives = alternativeIntent.test(text)
  const namedTool = [...input.direct, ...input.deferred].some(name => text === name)
  if (!alternatives && (infoIntent.test(text) || !(namedTool || operation.test(text)))) return none
  const audio = input.attachmentTypes?.some(type => /^(?:audio|video)\//u.test(type))
  const query = audio && /(?:逐字|整理|文字稿|听|transcript|to text)/u.test(text) ? text + ' 录音' : text
  const tools = (names: readonly string[], status: Candidate['status']) => names.map(id => {
    const logical = resolveBuiltinToolLogicalName(id)
    return { id, status, aliases: Object.hasOwn(toolDiscoveryTerms, logical) ? toolDiscoveryTerms[logical] : [] }
  })
  let candidate: Candidate | undefined
  if (!alternatives) {
    const supplied = bestMatch(tools(input.direct, 'direct'), query, preferences)
    candidate = supplied ?? bestMatch(tools(input.deferred, 'deferred'), query, preferences)
  }
  if (!candidate && (input.deferred.includes('manage_plugins') || input.direct.includes('manage_plugins'))) {
    const hints = input.publicHints().map(item => ({ id: item.id, name: item.title, aliases: item.aliases ?? [], status: item.status }))
    if (!alternatives) candidate = bestMatch(hints.filter(item => item.status === 'available'), query, preferences)
    candidate ??= bestMatch(hints.filter(item => item.status !== 'available'), query, preferences)
    if (!candidate && preferences.marketplace) {
      const entries = input.market().filter(entry => !entry.contracts?.length || entry.contracts.some(contract =>
        !contract.platforms?.length || contract.platforms.includes(input.platform)))
      const status = (id: string) => input.inventory && Object.hasOwn(input.inventory, id) ? input.inventory[id] : undefined
      const installed = entries.filter(entry => status(entry.id) === 'installed')
      const visible = entries.filter(entry => !status(entry.id))
      if (!alternatives && bestMatch(entries.filter(entry => status(entry.id) === 'mounted').map(marketplaceHint), query, preferences)) return none
      candidate = bestMatch(installed.map(entry => ({ ...marketplaceHint(entry), status: 'installed' })), query, preferences)
        ?? bestMatch(visible.map(marketplaceHint), query, preferences)
    }
  }
  if (!candidate) return none
  const { id, status } = candidate
  // Only pre-admitted Host operations with an explicit task intent may change visibility.
  // Third-party schemas and settings mutations always stay behind their existing gates.
  const preference = (status === 'direct' || status === 'deferred')
    && ['transcribe_media', 'generate_image', 'generate_video', 'generate_audio', 'generate_3d'].includes(id) ? input.modelPreference?.(id) : undefined
  const promote = input.allowDynamicPromotion !== false && mode === 'dynamic' && !input.isolated && status === 'deferred'
    && ['transcribe_media', 'view_image', 'generate_image', 'generate_video', 'generate_audio', 'generate_3d'].includes(id)
  const base: TurnDiscovery = promote ? { context: [], promotedTool: id } : none
  if ((promote || status === 'direct') && !preference) return base
  const reason = query !== text && id === 'transcribe_media' ? 'attachment'
    : includesPhrase(text, id) || !!candidate.name && includesPhrase(text, candidate.name) ? 'name' : 'alias'
  const key = JSON.stringify([input.surface, id, status, ...preference ? [preference.revision] : []])
  if (preferences.reduceRepeats && key === input.previous && !alternatives) return base
  const hint = promote || status === 'direct' ? id : status === 'deferred' ? '按需工具 ' + id + ' ' + toolCatalogSearchText(id)
    + ' 用 access_tool_catalog 传 ' + JSON.stringify({ name: id }) + ' 查参数，执行时保留 name 并加 arguments 对象。'
    : status === 'marketplace' ? '本地市场候选 ' + id + '，可用 manage_plugins 搜索核对。尚未验证，不代表已安装或获准。'
      : status === 'installed' ? '本地市场条目 ' + id + ' 已安装，尚未挂载。可用 manage_plugins 核对配置和授权。'
        : '公开能力 ' + id + '（' + ({ available: '可查询', needs_auth: '待授权', needs_config: '待配置' } as const)[status as PublicHint['status']] + '），可用 manage_plugins 查询。'
  return { ...base, context: [{ id: 'local-discovery', label: '本轮能力匹配', metadata: { placement: 'user-turn-tail', discoveryKey: key, discoveryReason: reason },
    content: [{ type: 'text', text: '【宿主本地匹配，仅供参考】' + hint + (preference ? '\n' + preference.text : '') }] }] }
}
