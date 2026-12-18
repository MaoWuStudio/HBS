// SPDX-License-Identifier: MPL-2.0

import { transformPreservingCodeBlocks } from './codeBlockSegments'
import {
  BUILTIN_REGEX_RULE_PACKS,
  REGEX_SCOPE_TIERS,
  REGEX_STAGES,
  type RegexAction,
  type RegexMatchMode,
  type RegexPackOverride,
  type RegexPackOverridePatch,
  type RegexRule,
  type RegexRulePack,
  type RegexRulePackContribution,
  type RegexRulesDiagnostic,
  type RegexRulesImportResult,
  type RegexRulesSettings,
  type RegexRulesUpdate,
  type RegexScope,
  type RegexScopeTier,
  type RegexStage,
} from './regexRuleTypes'
import { RegexSessionVault } from './regexSessionVault'
import { compileSafeRegex, escapeRegexLiteral, type RegexCompileResult } from './safeRegex'

export interface RegexEvaluationContext {
  readonly sceneIds?: readonly string[] | undefined
  readonly workspacePath?: string | null | undefined
  readonly filePath?: string | null | undefined
  readonly modelId?: string | null | undefined
  readonly apiProvider?: string | null | undefined
  readonly backendType?: string | null | undefined
  readonly isRemoteProvider?: boolean | undefined
  readonly messageDepth?: number | undefined
}

export interface RegexHighlightMatch {
  readonly start: number
  readonly end: number
  readonly matchedText: string
  readonly replacementText: string
  readonly ruleId: string
  readonly ruleName: string
  readonly actionType: RegexAction['type']
}

export interface RegexPipelineEvaluationInput {
  readonly text: string
  readonly stage: RegexStage
  readonly packs: readonly RegexRulePack[]
  readonly context?: RegexEvaluationContext | undefined
  readonly vault?: RegexSessionVault | undefined
  readonly collectMatches?: boolean | undefined
}

export interface RegexPipelineEvaluationResult {
  readonly text: string
  readonly changed: boolean
  readonly blocked: boolean
  readonly blockReason?: string | undefined
  readonly additionalContext: readonly string[]
  readonly appliedRuleIds: readonly string[]
  readonly matches: readonly RegexHighlightMatch[]
  readonly vaultTokensCreated: readonly string[]
}

const VALID_STAGE_SET = new Set<string>(REGEX_STAGES)
const VALID_SCOPE_TIER_SET = new Set<string>(REGEX_SCOPE_TIERS)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
}

function normalizePathForMatch(rawPath: string): string {
  return rawPath.trim().replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
}

function matchWildcardPattern(pattern: string, candidate: string, caseInsensitive = true): boolean {
  const source = caseInsensitive ? pattern.toLowerCase() : pattern
  const value = caseInsensitive ? candidate.toLowerCase() : candidate
  if (source === '*') return true
  if (!source.includes('*') && !source.includes('?')) {
    return source === value
  }
  const escaped = source
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '__HBS_GLOB_STAR_STAR__')
    .replace(/\*/gu, '[^/]*')
    .replace(/\?/gu, '[^/]')
    .replace(/__HBS_GLOB_STAR_STAR__/gu, '.*')
  const compiled = compileSafeRegex(`^${escaped}$`, {
    defaultFlags: 'u',
    forceFlags: 'u',
    parseSlashLiteral: false,
    allowLegacyEscapeFallback: false,
  })
  return compiled.ok && compiled.regex.test(value)
}

function matchFileGlob(glob: string, filePath: string): boolean {
  const normalizedGlob = glob.trim().replace(/\\/gu, '/')
  const normalizedFile = filePath.trim().replace(/\\/gu, '/')
  if (!normalizedGlob || !normalizedFile) return false
  if (matchWildcardPattern(normalizedGlob, normalizedFile, true)) return true
  if (!normalizedGlob.includes('/')) {
    const basename = normalizedFile.slice(normalizedFile.lastIndexOf('/') + 1)
    if (matchWildcardPattern(normalizedGlob, basename, true)) return true
  }
  return false
}

function matchModelMatcher(matcher: string, context: RegexEvaluationContext): boolean {
  const trimmed = matcher.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('backendType:')) {
    const expected = trimmed.slice('backendType:'.length).trim()
    return Boolean(context.backendType && matchWildcardPattern(expected, context.backendType, true))
  }
  if (trimmed.startsWith('apiProvider:')) {
    const expected = trimmed.slice('apiProvider:'.length).trim()
    return Boolean(context.apiProvider && matchWildcardPattern(expected, context.apiProvider, true))
  }
  if (trimmed.includes('::')) {
    const composite = `${context.apiProvider ?? ''}::${context.modelId ?? ''}`
    return matchWildcardPattern(trimmed, composite, true)
  }
  return Boolean(context.modelId && matchWildcardPattern(trimmed, context.modelId, true))
}

export function matchesRegexScope(scope: RegexScope, context?: RegexEvaluationContext): boolean {
  if (context?.messageDepth !== undefined) {
    if (scope.minDepth !== undefined && context.messageDepth < scope.minDepth) return false
    if (scope.maxDepth !== undefined && context.messageDepth > scope.maxDepth) return false
  }
  if (scope.modelMatchers && scope.modelMatchers.length > 0) {
    if (!context || !scope.modelMatchers.some((matcher) => matchModelMatcher(matcher, context))) {
      return false
    }
  }
  if (scope.tier === 'global') return true

  if (scope.tier === 'scene') {
    const matchers = scope.sceneMatchers ?? []
    if (matchers.length === 0) return false
    const sceneIds = context?.sceneIds ?? []
    if (sceneIds.length === 0) return false
    return matchers.some((matcher) => sceneIds.some((scene) => matchWildcardPattern(matcher, scene, true)))
  }

  if (scope.tier === 'workspace') {
    const roots = scope.workspacePaths ?? []
    if (roots.length === 0 || !context?.workspacePath) return false
    const active = normalizePathForMatch(context.workspacePath)
    if (!active) return false
    return roots.some((root) => {
      const normalizedRoot = normalizePathForMatch(root)
      if (!normalizedRoot) return false
      return active === normalizedRoot || active.startsWith(`${normalizedRoot}/`)
    })
  }

  if (scope.tier === 'files') {
    const globs = scope.fileGlobs ?? []
    if (globs.length === 0 || !context?.filePath) return false
    return globs.some((glob) => matchFileGlob(glob, context.filePath!))
  }

  return false
}

export function compileRulePattern(rule: RegexRule): RegexCompileResult {
  if (rule.matchMode === 'dictionary') {
    const terms = [...new Set((rule.dictionary ?? []).map((term) => term.trim()).filter(Boolean))]
      .sort((a, b) => b.length - a.length)
    if (terms.length === 0) {
      return {
        ok: false,
        code: 'empty_pattern',
        message: '词表规则至少需要填写一个关键词。',
        pattern: '',
        flags: rule.flags ?? 'gu',
      }
    }
    const unionPattern = `(?:${terms.map(escapeRegexLiteral).join('|')})`
    const rawFlags = rule.flags?.trim() || 'gu'
    const ensuredFlags = rawFlags.includes('g') ? rawFlags : `g${rawFlags}`
    return compileSafeRegex(unionPattern, {
      defaultFlags: ensuredFlags,
      forceFlags: ensuredFlags,
      parseSlashLiteral: false,
      allowLegacyEscapeFallback: false,
      maxLength: Math.max(4096, unionPattern.length + 64),
    })
  }

  const defaultFlags = rule.flags?.trim() || 'gu'
  const compiled = compileSafeRegex(rule.pattern, {
    defaultFlags,
    ...(rule.flags?.trim() ? { forceFlags: rule.flags.trim() } : {}),
    parseSlashLiteral: true,
    allowLegacyEscapeFallback: true,
  })
  if (!compiled.ok) return compiled
  if (!compiled.flags.includes('g')) {
    return compileSafeRegex(compiled.pattern, {
      defaultFlags: `g${compiled.flags}`,
      forceFlags: `g${compiled.flags}`,
      parseSlashLiteral: false,
      allowLegacyEscapeFallback: true,
    })
  }
  return compiled
}

function decodeReplacementEscapes(raw: string): string {
  return raw.replace(/\\(n|r|t|\\)/gu, (_match, code: string) => {
    if (code === 'n') return '\n'
    if (code === 'r') return '\r'
    if (code === 't') return '\t'
    return '\\'
  })
}

function applyVaultReplacement(
  prose: string,
  regex: RegExp,
  category: string,
  vault: RegexSessionVault,
  createdTokens: Set<string>,
): string {
  regex.lastIndex = 0
  const spans: Array<{ start: number; end: number; value: string }> = []
  while (regex.lastIndex <= prose.length) {
    const match = regex.exec(prose)
    if (!match) break
    const matched = match[0]
    if (!matched) {
      if (!regex.global) break
      regex.lastIndex = match.index + 1
      continue
    }
    spans.push({ start: match.index, end: match.index + matched.length, value: matched })
    if (!regex.global) break
  }
  if (spans.length === 0) return prose

  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  let output = ''
  let cursor = 0
  for (const span of spans) {
    if (span.start < cursor) continue
    const token = vault.maskValue(span.value, category)
    createdTokens.add(token)
    output += prose.slice(cursor, span.start) + token
    cursor = span.end
  }
  return output + prose.slice(cursor)
}

function collectRuleHighlightsOnSource(
  sourceText: string,
  rule: RegexRule,
  regex: RegExp,
  action: RegexAction,
  vaultPreview: RegexSessionVault,
  occupied: Array<{ start: number; end: number }>,
  matchesOut: RegexHighlightMatch[],
): void {
  regex.lastIndex = 0
  let guardSteps = 0
  while (regex.lastIndex <= sourceText.length && guardSteps < 500) {
    guardSteps += 1
    const match = regex.exec(sourceText)
    if (!match) break
    const matchedText = match[0]
    if (!matchedText) {
      regex.lastIndex = match.index + 1
      continue
    }
    const start = match.index
    const end = start + matchedText.length
    if (occupied.some((span) => start < span.end && end > span.start)) continue
    occupied.push({ start, end })
    let replacementText = matchedText
    if (action.type === 'replace') {
      const singleRegex = compileSafeRegex(regex.source, {
        defaultFlags: regex.flags.replace(/g/gu, ''),
        forceFlags: regex.flags.replace(/g/gu, ''),
        parseSlashLiteral: false,
        allowLegacyEscapeFallback: true,
      })
      const decoded = decodeReplacementEscapes(action.replacement)
      replacementText = singleRegex.ok ? matchedText.replace(singleRegex.regex, decoded) : decoded
    } else if (action.type === 'vault') {
      replacementText = vaultPreview.maskValue(matchedText, action.category)
    } else if (action.type === 'hook') {
      replacementText = action.effect === 'block'
        ? `[阻断] ${action.reason ?? rule.name}`
        : `[注入上下文] ${rule.name}`
    }
    matchesOut.push({
      start,
      end,
      matchedText,
      replacementText,
      ruleId: rule.id,
      ruleName: rule.name,
      actionType: action.type,
    })
  }
}

export function evaluateRegexPipeline(input: RegexPipelineEvaluationInput): RegexPipelineEvaluationResult {
  const { stage, packs, context } = input
  if (!input.text || packs.length === 0) {
    return {
      text: input.text,
      changed: false,
      blocked: false,
      additionalContext: [],
      appliedRuleIds: [],
      matches: [],
      vaultTokensCreated: [],
    }
  }

  let currentText = input.text
  let blocked = false
  let blockReason: string | undefined
  const additionalContext: string[] = []
  const appliedRuleIds: string[] = []
  const matches: RegexHighlightMatch[] = []
  const occupiedHighlightSpans: Array<{ start: number; end: number }> = []
  const createdTokens = new Set<string>()
  const vault = input.vault ?? new RegexSessionVault()
  const previewVault = input.collectMatches ? new RegexSessionVault() : undefined

  for (const pack of packs) {
    if (!pack.enabled) continue
    for (const rule of pack.rules) {
      if (!rule.enabled) continue
      if (!rule.stages.includes(stage)) continue
      const effectiveScope = rule.scope ?? pack.scope
      if (!matchesRegexScope(effectiveScope, context)) continue

      if (rule.action.type === 'vault' && rule.action.remoteOnly !== false && context?.isRemoteProvider === false) {
        continue
      }

      const compiled = compileRulePattern(rule)
      if (!compiled.ok) continue

      if (input.collectMatches && previewVault) {
        collectRuleHighlightsOnSource(
          input.text,
          rule,
          new RegExp(compiled.regex.source, compiled.regex.flags),
          rule.action,
          previewVault,
          occupiedHighlightSpans,
          matches,
        )
      }

      const runOnSegment = (segmentText: string): { text: string; hit: boolean } => {
        const matcher = new RegExp(compiled.regex.source, compiled.regex.flags)
        if (rule.action.type === 'replace') {
          const decoded = decodeReplacementEscapes(rule.action.replacement)
          const replaced = segmentText.replace(matcher, decoded)
          return { text: replaced, hit: replaced !== segmentText }
        }
        if (rule.action.type === 'vault') {
          const masked = applyVaultReplacement(segmentText, matcher, rule.action.category, vault, createdTokens)
          return { text: masked, hit: masked !== segmentText }
        }
        // Hook action inspects text without mutating it.
        const matched = matcher.test(segmentText)
        return { text: segmentText, hit: matched }
      }

      let ruleHit = false
      if (rule.skipCodeBlocks) {
        currentText = transformPreservingCodeBlocks(currentText, (prose) => {
          const result = runOnSegment(prose)
          if (result.hit) ruleHit = true
          return result.text
        })
      } else {
        const result = runOnSegment(currentText)
        currentText = result.text
        ruleHit = result.hit
      }

      if (ruleHit) {
        appliedRuleIds.push(rule.id)
        if (rule.action.type === 'hook') {
          if (rule.action.effect === 'block') {
            blocked = true
            if (!blockReason) {
              blockReason = rule.action.reason?.trim() || `命中正则安全规则「${rule.name}」，已阻断操作。`
            }
          } else if (rule.action.effect === 'inject_context' && rule.action.additionalContext?.trim()) {
            additionalContext.push(rule.action.additionalContext.trim())
          }
        }
      }
    }
  }

  matches.sort((a, b) => a.start - b.start)
  return {
    text: currentText,
    changed: currentText !== input.text,
    blocked,
    ...(blockReason !== undefined ? { blockReason } : {}),
    additionalContext,
    appliedRuleIds,
    matches,
    vaultTokensCreated: [...createdTokens],
  }
}

function parseScope(
  raw: unknown,
  path: string,
  diagnostics: RegexRulesDiagnostic[],
): RegexScope {
  if (!isRecord(raw)) {
    return { tier: 'global' }
  }
  const tierRaw = typeof raw.tier === 'string' && VALID_SCOPE_TIER_SET.has(raw.tier)
    ? (raw.tier as RegexScopeTier)
    : 'global'
  if (raw.tier !== undefined && (typeof raw.tier !== 'string' || !VALID_SCOPE_TIER_SET.has(raw.tier))) {
    diagnostics.push({ path: `${path}.tier`, message: '无法识别的作用域类型，已回退为全局。' })
  }
  const sceneMatchers = readStringArray(raw.sceneMatchers)
  const workspacePaths = readStringArray(raw.workspacePaths)
  const fileGlobs = readStringArray(raw.fileGlobs)
  const modelMatchers = readStringArray(raw.modelMatchers)
  const minDepth = typeof raw.minDepth === 'number' && Number.isInteger(raw.minDepth) && raw.minDepth >= 0
    ? raw.minDepth
    : undefined
  const maxDepth = typeof raw.maxDepth === 'number' && Number.isInteger(raw.maxDepth) && raw.maxDepth >= 0
    ? raw.maxDepth
    : undefined
  return {
    tier: tierRaw,
    ...(sceneMatchers.length ? { sceneMatchers } : {}),
    ...(workspacePaths.length ? { workspacePaths } : {}),
    ...(fileGlobs.length ? { fileGlobs } : {}),
    ...(modelMatchers.length ? { modelMatchers } : {}),
    ...(minDepth !== undefined ? { minDepth } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
  }
}

function parseAction(
  raw: unknown,
  path: string,
  diagnostics: RegexRulesDiagnostic[],
): RegexAction | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    diagnostics.push({ path, message: '规则缺少有效的 action 动作配置。' })
    return null
  }
  if (raw.type === 'replace') {
    return { type: 'replace', replacement: typeof raw.replacement === 'string' ? raw.replacement : '' }
  }
  if (raw.type === 'vault') {
    const category = typeof raw.category === 'string' && raw.category.trim() ? raw.category.trim() : '实体'
    const remoteOnly = typeof raw.remoteOnly === 'boolean' ? raw.remoteOnly : true
    return { type: 'vault', category, remoteOnly }
  }
  if (raw.type === 'hook') {
    const effect = raw.effect === 'block' || raw.effect === 'inject_context' ? raw.effect : null
    if (!effect) {
      diagnostics.push({ path: `${path}.effect`, message: '钩子动作类型必须为 block 或 inject_context。' })
      return null
    }
    const reason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : undefined
    const additionalContext = typeof raw.additionalContext === 'string' && raw.additionalContext.trim()
      ? raw.additionalContext.trim()
      : undefined
    return {
      type: 'hook',
      effect,
      ...(reason !== undefined ? { reason } : {}),
      ...(additionalContext !== undefined ? { additionalContext } : {}),
    }
  }
  diagnostics.push({ path: `${path}.type`, message: `不支持的动作类型：${raw.type}` })
  return null
}

function parseRule(
  raw: unknown,
  path: string,
  diagnostics: RegexRulesDiagnostic[],
): RegexRule | null {
  if (!isRecord(raw)) {
    diagnostics.push({ path, message: '规则项必须为对象。' })
    return null
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ''
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : ''
  if (!id || !name) {
    diagnostics.push({ path, message: '规则缺少非空的 id 或 name。' })
    return null
  }
  const matchMode: RegexMatchMode = raw.matchMode === 'dictionary' ? 'dictionary' : 'regex'
  const pattern = typeof raw.pattern === 'string' ? raw.pattern : ''
  const flags = typeof raw.flags === 'string' && raw.flags.trim() ? raw.flags.trim() : undefined
  const dictionary = readStringArray(raw.dictionary)
  const rawStages = Array.isArray(raw.stages) ? raw.stages : []
  const stages = rawStages.filter(
    (item): item is RegexStage => typeof item === 'string' && VALID_STAGE_SET.has(item),
  )
  if (stages.length === 0) {
    diagnostics.push({ path: `${path}.stages`, message: `规则「${name}」未选择任何有效的生效阶段。` })
    return null
  }
  const action = parseAction(raw.action, `${path}.action`, diagnostics)
  if (!action) return null

  const rule: RegexRule = {
    id,
    name,
    ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim() } : {}),
    enabled: raw.enabled !== false,
    matchMode,
    pattern,
    ...(flags !== undefined ? { flags } : {}),
    ...(dictionary.length ? { dictionary } : {}),
    stages,
    action,
    skipCodeBlocks: raw.skipCodeBlocks !== false,
    ...(raw.scope !== undefined ? { scope: parseScope(raw.scope, `${path}.scope`, diagnostics) } : {}),
  }

  const compiled = compileRulePattern(rule)
  if (!compiled.ok) {
    diagnostics.push({ path: `${path}.pattern`, message: `规则「${name}」校验未通过：${compiled.message}` })
    return null
  }
  return rule
}

function parseRulePack(
  raw: unknown,
  path: string,
  diagnostics: RegexRulesDiagnostic[],
  sourceOverride?: RegexRulePack['source'],
): RegexRulePack | null {
  if (!isRecord(raw)) {
    diagnostics.push({ path, message: '规则组必须为对象。' })
    return null
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ''
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : ''
  if (!id || !name) {
    diagnostics.push({ path, message: '规则组缺少非空的 id 或 name。' })
    return null
  }
  const rawRules = Array.isArray(raw.rules) ? raw.rules : []
  const rules: RegexRule[] = []
  const seenRuleIds = new Set<string>()
  rawRules.forEach((candidate, index) => {
    const parsed = parseRule(candidate, `${path}.rules[${index}]`, diagnostics)
    if (!parsed) return
    if (seenRuleIds.has(parsed.id)) {
      diagnostics.push({ path: `${path}.rules[${index}].id`, message: `重复的规则 ID：${parsed.id}` })
      return
    }
    seenRuleIds.add(parsed.id)
    rules.push(parsed)
  })
  const source: RegexRulePack['source'] = sourceOverride
    ?? (raw.source === 'builtin' || raw.source === 'plugin' || raw.source === 'user' ? raw.source : 'user')

  return {
    id,
    name,
    ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim() } : {}),
    enabled: raw.enabled !== false,
    source,
    ...(typeof raw.pluginId === 'string' && raw.pluginId.trim() ? { pluginId: raw.pluginId.trim() } : {}),
    ...(typeof raw.pluginName === 'string' && raw.pluginName.trim() ? { pluginName: raw.pluginName.trim() } : {}),
    scope: parseScope(raw.scope, `${path}.scope`, diagnostics),
    rules,
  }
}

function parseOverrideMap(
  raw: unknown,
  basePath: string,
  diagnostics: RegexRulesDiagnostic[],
): Record<string, RegexPackOverride> {
  if (!isRecord(raw)) return {}
  const result: Record<string, RegexPackOverride> = {}
  for (const [packId, entry] of Object.entries(raw)) {
    if (!packId.trim() || !isRecord(entry)) continue
    const disabledRuleIds = readStringArray(entry.disabledRuleIds)
    const enabledRuleIds = readStringArray(entry.enabledRuleIds)
    const scope = entry.scope !== undefined && entry.scope !== null
      ? parseScope(entry.scope, `${basePath}.${packId}.scope`, diagnostics)
      : undefined
    result[packId] = {
      ...(typeof entry.enabled === 'boolean' ? { enabled: entry.enabled } : {}),
      ...(disabledRuleIds.length ? { disabledRuleIds } : {}),
      ...(enabledRuleIds.length ? { enabledRuleIds } : {}),
      ...(scope !== undefined ? { scope } : {}),
    }
  }
  return result
}

export function readRegexRulesSettings(raw: unknown): RegexRulesSettings {
  const diagnostics: RegexRulesDiagnostic[] = []
  if (raw !== undefined && raw !== null && !isRecord(raw)) {
    diagnostics.push({ path: 'regexRules', message: '正则规则配置需要为 JSON 对象。' })
  }
  const document: Record<string, unknown> = isRecord(raw) ? { ...raw } : { schemaVersion: 1, packs: [] }
  const rawPacks = Array.isArray(document.packs) ? document.packs : []
  if (document.packs !== undefined && !Array.isArray(document.packs)) {
    diagnostics.push({ path: 'packs', message: 'packs 字段需要为规则组数组。' })
  }

  const packs: RegexRulePack[] = []
  const seenPackIds = new Set<string>()
  rawPacks.forEach((candidate, index) => {
    const parsed = parseRulePack(candidate, `packs[${index}]`, diagnostics, 'user')
    if (!parsed) return
    if (seenPackIds.has(parsed.id)) {
      diagnostics.push({ path: `packs[${index}].id`, message: `重复的规则组 ID：${parsed.id}` })
      return
    }
    seenPackIds.add(parsed.id)
    packs.push(parsed)
  })

  return {
    schemaVersion: 1,
    document,
    packs,
    builtinOverrides: parseOverrideMap(document.builtinOverrides, 'builtinOverrides', diagnostics),
    pluginOverrides: parseOverrideMap(document.pluginOverrides, 'pluginOverrides', diagnostics),
    diagnostics,
  }
}

function mergeOverridePatch(
  existing: Readonly<Record<string, RegexPackOverride>>,
  patch: Readonly<Record<string, RegexPackOverridePatch | null>> | undefined,
): Record<string, RegexPackOverride> {
  const next: Record<string, RegexPackOverride> = { ...existing }
  if (!patch) return next
  for (const [id, entry] of Object.entries(patch)) {
    if (!id.trim()) continue
    if (entry === null) {
      delete next[id]
      continue
    }
    const prev = next[id] ?? {}
    const { scope: prevScope, ...prevWithoutScope } = prev
    const nextScope = entry.scope === null
      ? undefined
      : entry.scope !== undefined
        ? parseScope(entry.scope, 'override.scope', [])
        : prevScope
    next[id] = {
      ...prevWithoutScope,
      ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
      ...(entry.disabledRuleIds !== undefined ? { disabledRuleIds: [...entry.disabledRuleIds] } : {}),
      ...(entry.enabledRuleIds !== undefined ? { enabledRuleIds: [...entry.enabledRuleIds] } : {}),
      ...(nextScope !== undefined ? { scope: nextScope } : {}),
    }
  }
  return next
}

export function mergeRegexRulesUpdate(currentRaw: unknown, patchRaw: unknown): Record<string, unknown> {
  const current = readRegexRulesSettings(currentRaw)
  const patch = (isRecord(patchRaw) ? patchRaw : {}) as RegexRulesUpdate
  let nextPacks: RegexRulePack[] = [...current.packs]

  if (Array.isArray(patch.packs)) {
    const diagnostics: RegexRulesDiagnostic[] = []
    nextPacks = patch.packs
      .map((item, idx) => parseRulePack(item, `packs[${idx}]`, diagnostics, 'user'))
      .filter((item): item is RegexRulePack => item !== null)
  }

  if (Array.isArray(patch.upsertPacks) && patch.upsertPacks.length > 0) {
    const diagnostics: RegexRulesDiagnostic[] = []
    for (const [idx, candidate] of patch.upsertPacks.entries()) {
      const parsed = parseRulePack(candidate, `upsertPacks[${idx}]`, diagnostics, 'user')
      if (!parsed) continue
      const existingIndex = nextPacks.findIndex((item) => item.id === parsed.id)
      if (existingIndex >= 0) nextPacks[existingIndex] = parsed
      else nextPacks.push(parsed)
    }
  }

  if (Array.isArray(patch.removePackIds) && patch.removePackIds.length > 0) {
    const removeSet = new Set(patch.removePackIds)
    nextPacks = nextPacks.filter((pack) => !removeSet.has(pack.id))
  }

  const builtinOverrides = mergeOverridePatch(current.builtinOverrides, patch.builtinOverrides)
  const pluginOverrides = mergeOverridePatch(current.pluginOverrides, patch.pluginOverrides)

  return {
    ...current.document,
    schemaVersion: 1,
    packs: nextPacks,
    builtinOverrides,
    pluginOverrides,
  }
}

interface SillyTavernRegexScript {
  readonly id?: string
  readonly scriptName: string
  readonly findRegex: string
  readonly replaceString?: string
  readonly placement?: readonly number[]
  readonly disabled?: boolean
  readonly markdownOnly?: boolean
  readonly promptOnly?: boolean
  readonly minDepth?: number | null
  readonly maxDepth?: number | null
}

function isSillyTavernRegexScript(value: unknown): value is SillyTavernRegexScript {
  return isRecord(value) && typeof value.scriptName === 'string' && typeof value.findRegex === 'string'
}

function convertSillyTavernScriptToRule(script: SillyTavernRegexScript, index: number): RegexRule {
  const stages = new Set<RegexStage>()
  const placement = Array.isArray(script.placement) ? script.placement : []
  if (script.markdownOnly) {
    stages.add('display')
  }
  if (script.promptOnly) {
    stages.add('prompt_projection')
  }
  if (!script.markdownOnly && !script.promptOnly) {
    if (placement.includes(1)) stages.add('user_input')
    if (placement.includes(2)) stages.add('output_persist')
    if (placement.includes(3) || placement.includes(5) || placement.includes(6)) stages.add('prompt_projection')
  }
  if (stages.size === 0) {
    stages.add('display')
  }

  const minDepth = typeof script.minDepth === 'number' && Number.isInteger(script.minDepth) && script.minDepth >= 0
    ? script.minDepth
    : undefined
  const maxDepth = typeof script.maxDepth === 'number' && Number.isInteger(script.maxDepth) && script.maxDepth >= 0
    ? script.maxDepth
    : undefined

  const baseId = typeof script.id === 'string' && script.id.trim()
    ? script.id.trim()
    : `st-rule-${index + 1}`

  return {
    id: baseId,
    name: script.scriptName.trim() || `导入规则 ${index + 1}`,
    enabled: script.disabled !== true,
    matchMode: 'regex',
    pattern: script.findRegex,
    stages: [...stages],
    action: {
      type: 'replace',
      replacement: typeof script.replaceString === 'string' ? script.replaceString : '',
    },
    skipCodeBlocks: true,
    ...(minDepth !== undefined || maxDepth !== undefined
      ? {
          scope: {
            tier: 'global',
            ...(minDepth !== undefined ? { minDepth } : {}),
            ...(maxDepth !== undefined ? { maxDepth } : {}),
          },
        }
      : {}),
  }
}

export function validateRegexRulesImport(jsonInput: unknown): RegexRulesImportResult {
  if (typeof jsonInput !== 'string' || !jsonInput.trim()) {
    return { ok: false, error: '导入内容不能为空，请提供有效的 JSON 文件。' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonInput.replace(/^\uFEFF/u, '')) as unknown
  } catch (error) {
    return {
      ok: false,
      error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }

  // Case 1: SillyTavern single script or array of scripts.
  if (isSillyTavernRegexScript(parsed) || (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isSillyTavernRegexScript))) {
    const scripts = Array.isArray(parsed) ? parsed : [parsed]
    const rawPack = {
      id: `imported.st.${Date.now().toString(36)}`,
      name: scripts.length === 1 ? scripts[0]!.scriptName.trim() || 'SillyTavern 导入规则' : `SillyTavern 导入规则组（${scripts.length} 条）`,
      description: '由 SillyTavern 正则脚本 JSON 自动转换导入。',
      enabled: true,
      source: 'user' as const,
      scope: { tier: 'global' as const },
      rules: scripts.map(convertSillyTavernScriptToRule),
    }
    const settings = readRegexRulesSettings({ schemaVersion: 1, packs: [rawPack] })
    const importedRuleCount = settings.packs.reduce((sum, pack) => sum + pack.rules.length, 0)
    if (importedRuleCount === 0) {
      return {
        ok: false,
        error: settings.diagnostics[0]?.message ?? 'SillyTavern 脚本中没有可用的安全正则规则。',
      }
    }
    return {
      ok: true,
      settings,
      importedPackCount: settings.packs.length,
      importedRuleCount,
      format: 'sillytavern',
    }
  }

  // Case 2: HBS single pack object `{ id, name, rules: [...] }`.
  if (isRecord(parsed) && Array.isArray(parsed.rules) && !Array.isArray(parsed.packs)) {
    const settings = readRegexRulesSettings({ schemaVersion: 1, packs: [parsed] })
    if (settings.packs.length === 0) {
      return { ok: false, error: settings.diagnostics[0]?.message ?? '规则组格式无效。' }
    }
    const importedRuleCount = settings.packs.reduce((sum, pack) => sum + pack.rules.length, 0)
    return {
      ok: true,
      settings,
      importedPackCount: settings.packs.length,
      importedRuleCount,
      format: 'hbs',
    }
  }

  // Case 3: HBS full rules document `{ schemaVersion: 1, packs: [...] }`.
  if (isRecord(parsed) && Array.isArray(parsed.packs)) {
    const settings = readRegexRulesSettings(parsed)
    if (settings.packs.length === 0) {
      return { ok: false, error: settings.diagnostics[0]?.message ?? '导入文件中没有合法的规则组。' }
    }
    const importedRuleCount = settings.packs.reduce((sum, pack) => sum + pack.rules.length, 0)
    return {
      ok: true,
      settings,
      importedPackCount: settings.packs.length,
      importedRuleCount,
      format: 'hbs',
    }
  }

  return {
    ok: false,
    error: '未识别的 JSON 格式。支持 HBS 正则规则包（packs / rules）或 SillyTavern 正则脚本 JSON。',
  }
}

export function exportRegexRulesJson(
  settings: RegexRulesSettings,
  packIds?: readonly string[],
): string {
  const selected = packIds && packIds.length > 0
    ? settings.packs.filter((pack) => packIds.includes(pack.id))
    : settings.packs
  return `${JSON.stringify({ schemaVersion: 1, packs: selected }, null, 2)}\n`
}

function applyPackOverride(pack: RegexRulePack, override: RegexPackOverride | undefined): RegexRulePack {
  if (!override) return pack
  const disabledSet = new Set(override.disabledRuleIds ?? [])
  const enabledSet = new Set(override.enabledRuleIds ?? [])
  return {
    ...pack,
    enabled: override.enabled ?? pack.enabled,
    scope: override.scope ?? pack.scope,
    rules: pack.rules.map((rule) => {
      if (disabledSet.has(rule.id)) return { ...rule, enabled: false }
      if (enabledSet.has(rule.id)) return { ...rule, enabled: true }
      return rule
    }),
  }
}

export interface PluginContributedRegexPackInput {
  readonly pluginId: string
  readonly pluginName: string
  readonly pack: RegexRulePackContribution
}

export function resolveEffectiveRegexPacks(
  settings: RegexRulesSettings,
  pluginPacks: readonly PluginContributedRegexPackInput[] = [],
): readonly RegexRulePack[] {
  const builtins = BUILTIN_REGEX_RULE_PACKS.map((pack) => applyPackOverride(pack, settings.builtinOverrides[pack.id]))

  const plugins: RegexRulePack[] = pluginPacks.map(({ pluginId, pluginName, pack }) => {
    const qualifiedId = `plugin:${pluginId}:${pack.id}`
    const basePack: RegexRulePack = {
      id: qualifiedId,
      name: pack.name,
      ...(pack.description !== undefined ? { description: pack.description } : {}),
      enabled: pack.defaultEnabled !== false,
      source: 'plugin',
      pluginId,
      pluginName,
      scope: pack.scope,
      rules: pack.rules,
    }
    return applyPackOverride(basePack, settings.pluginOverrides[qualifiedId])
  })

  return [...builtins, ...plugins, ...settings.packs]
}
