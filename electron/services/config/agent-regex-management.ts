// SPDX-License-Identifier: MPL-2.0
import { readSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import type { AgentManagementRequest } from '@shared/contracts/agentManagement'
import {
  compileRulePattern, evaluateRegexPipeline, extractPrivacySafeSkeleton, readRegexRulesSettings,
  matchesRegexScope, splitMarkdownCodeSegments, type RegexRulePack, type RegexRule, type RegexScope,
} from '@shared/regex'
import { withCheckedHostReadableFile } from '../sandbox/filesystem/host-authorized-file-read'
import { issueMainToolReadExecutionContext, resolvePathWithinToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import type { AgentManagementContext } from './agent-management'

function readPage(filename: string, offset: number, length: number | undefined, context: AgentManagementContext) {
  const source = context.executionContext
  if (!source || source.sessionId !== context.sessionId || !context.assertLocalRead) throw new Error('regex_file_read_authority_unavailable')
  const readContext = issueMainToolReadExecutionContext(source, canonical => {
    context.assertCurrent()
    context.assertLocalRead!(canonical)
  })
  const target = resolvePathWithinToolExecutionContext(readContext, filename, 'read')
  return withCheckedHostReadableFile({ context: readContext, target, read: ({ descriptor }) => {
    const decoder = new StringDecoder('utf8')
    const buffer = Buffer.allocUnsafe(16384)
    const chunks: string[] = []
    const end = length === undefined ? Infinity : offset + length
    let position = 0
    for (;;) {
      context.signal?.throwIfAborted()
      const bytes = readSync(descriptor, buffer, 0, buffer.length, null)
      const part = bytes ? decoder.write(buffer.subarray(0, bytes)) : decoder.end()
      if (position + part.length > offset) chunks.push(part.slice(Math.max(0, offset - position), Math.max(0, end - position)))
      position += part.length
      if (position > end || !bytes) break
    }
    return { text: chunks.join(''), ...(position > end && { nextOffset: end }) }
  } })
}

function safeSkeleton(text: string): string {
  // The shared presentation helper preserves short labels and non-CJK alphabets.
  // At the model boundary retain only structural tokens, whitespace and separators.
  return extractPrivacySafeSkeleton(text).replace(/(<(?:汉字|数字|字母)×\d+>|^(?:姓名|身份证号|手机号|电话|邮箱|地址|发文字号)(?=[:：]))|[^\s:：,，.。()（）[\]{}\/-]/gmu,
    (_token, marker: string | undefined) => marker ?? '□')
}

export function inspectAgentRegex(input: AgentManagementRequest, context: AgentManagementContext) {
  const offset = input.offset ?? 0
  if (input.sampleFilePath !== undefined) {
    const page = readPage(input.sampleFilePath, offset, input.length ?? 16384, context)
    return { skeleton: safeSkeleton(page.text), offset, ...(page.nextOffset !== undefined && { nextOffset: page.nextOffset }) }
  }
  const candidate = input.candidateRule
  if (!candidate) throw new Error('agent_regex_candidate_required')
  const stage = input.stage ?? 'prompt_projection'
  const template: RegexRule = { id: 'candidate', name: '候选规则', enabled: true, pattern: '', matchMode: 'regex',
    stages: [stage], skipCodeBlocks: true, action: { type: 'replace', replacement: '' } }
  const raw = { ...template, ...candidate }
  const stats = { matchCount: 0, minMatchLength: 0, maxMatchLength: 0, blocked: false, appliedRuleIds: [] as readonly string[] }
  const compiled = compileRulePattern({ ...template, pattern: typeof raw.pattern === 'string' ? raw.pattern : '',
    matchMode: raw.matchMode === 'dictionary' ? 'dictionary' : 'regex',
    flags: typeof candidate.flags === 'string' ? candidate.flags : undefined,
    dictionary: Array.isArray(candidate.dictionary) ? candidate.dictionary.filter((item): item is string => typeof item === 'string') : [] })
  if (!compiled.ok) return { valid: false, safetyCode: compiled.code, safetyMessage: '候选规则未通过正则安全或语法校验。', ...stats }
  const parsed = readRegexRulesSettings({ packs: [{ id: 'inspect', name: '试跑', rules: [raw] }] })
  const rule = parsed.packs[0]?.rules[0]
  if (!rule || parsed.diagnostics.length) return { valid: false, safetyCode: 'invalid_rule', safetyMessage: '候选规则字段无效。', ...stats }
  const sample = input.dryRunFilePath !== undefined ? readPage(input.dryRunFilePath, offset, input.length, context).text
    : (input.dryRunText ?? '').slice(offset, input.length === undefined ? undefined : offset + input.length)
  const evaluationContext = { workspacePath: context.workspacePath, filePath: input.dryRunFilePath, sceneIds: ['chat'], messageDepth: 0, isRemoteProvider: true }
  const result = evaluateRegexPipeline({ text: sample, stage, packs: parsed.packs, context: evaluationContext })
  if (rule.enabled && rule.stages.includes(stage) && matchesRegexScope(rule.scope ?? parsed.packs[0]!.scope, evaluationContext)) {
    const segments = rule.skipCodeBlocks ? splitMarkdownCodeSegments(sample) : [{ text: sample, isCode: false }]
    for (const segment of segments) {
      if (segment.isCode) continue
      for (const match of segment.text.matchAll(compiled.regex)) {
        const size = match[0].length
        stats.minMatchLength = stats.matchCount ? Math.min(stats.minMatchLength, size) : size
        stats.maxMatchLength = Math.max(stats.maxMatchLength, size)
        stats.matchCount++
      }
    }
  }
  return { valid: true, ...stats, blocked: result.blocked, appliedRuleIds: result.appliedRuleIds }
}

const protects = (rule: RegexRule) => rule.action.type === 'vault' || rule.action.type === 'hook' && rule.action.effect === 'block'

function narrowedScope(before: RegexScope, after: RegexScope): boolean {
  if ((after.minDepth ?? 0) > (before.minDepth ?? 0) || (after.maxDepth ?? Infinity) < (before.maxDepth ?? Infinity)) return true
  const models = after.modelMatchers
  if (models?.length && !models.includes('*') && (!before.modelMatchers?.length || before.modelMatchers.some(model => !models.includes(model)))) return true
  if (after.tier === 'global') return false
  if (before.tier !== after.tier) return true
  if (after.tier === 'workspace') {
    const normalize = (path: string) => path.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
    return (before.workspacePaths ?? []).some(path => !(after.workspacePaths ?? []).some(root =>
      normalize(path) === normalize(root) || normalize(path).startsWith(normalize(root) + '/')))
  }
  const key = after.tier === 'scene' ? 'sceneMatchers' : 'fileGlobs'
  const next = after[key] ?? []
  if (next.includes(after.tier === 'scene' ? '*' : '**')) return false
  return (before[key] ?? []).some(value => !next.includes(value) && (
    /[*?]/u.test(value) || !matchesRegexScope({ tier: after.tier, [key]: next }, after.tier === 'scene' ? { sceneIds: [value] } : { filePath: value })
  ))
}

export function weakensRegexProtection(before: readonly RegexRulePack[], after: readonly RegexRulePack[]): boolean {
  for (const pack of before) {
    const next = after.find(item => item.source === pack.source && item.id === pack.id)
    for (const rule of pack.rules.filter(protects)) {
      const updated = next?.rules.find(item => item.id === rule.id)
      if (!next || !updated) return true
      if (!pack.enabled || !rule.enabled) continue
      if (!next.enabled || !updated.enabled || updated.action.type !== rule.action.type || !protects(updated)
        || (rule.action.type === 'vault' && rule.action.remoteOnly === false && updated.action.type === 'vault' && updated.action.remoteOnly !== false)
        || rule.stages.some(stage => !updated.stages.includes(stage)) || narrowedScope(rule.scope ?? pack.scope, updated.scope ?? next.scope)) return true
    }
  }
  return false
}
