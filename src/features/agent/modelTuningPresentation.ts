// SPDX-License-Identifier: MPL-2.0
import type { AgentContextPreview } from '@shared/agents/agentContextPreview'
import { OFFICIAL_MODEL_PROMPTS, requiresBrowserControl, type PromptScope } from '@shared/prompts/officialModelPrompts'
import { officialPromptForModel } from '@shared/prompts/modelTuning'
import type { PrototypeText } from '@/i18n/usePrototypeText'

export const MODEL_TUNING_COLOR = 'color-mix(in srgb, #9654dc 85%, var(--text-primary))'

const familyNames: Record<string, string> = {
  deepseek: 'DeepSeek',
  claude: 'Claude',
  gpt: 'GPT',
  gemini: 'Gemini',
  grok: 'Grok',
  glm: 'GLM',
  qwen: 'Qwen',
  hunyuan: 'Hunyuan',
  muse: 'Meta Muse',
}

export function modelFamilyName(id: string): string {
  return familyNames[id.toLowerCase()] ?? OFFICIAL_MODEL_PROMPTS.find(item => item.id === id)?.name ?? id
}

export const promptScopeLabels: Record<PromptScope | 'scoped', string> = {
  main: '仅主会话', coding: '编程', frontend: '前端设计', research: '网页调研',
  'browser-frontend': '前端验证', 'code-review': '代码审查', 'frontend-reproduction': '界面还原',
  'complex-planning': '复杂规划', troubleshooting: '排障', scoped: '按场景加入',
}

export function modelTuningSummary({ model, modelTuning }: AgentContextPreview, uiText: PrototypeText): string {
  if (!model.id) return ''
  const { matchedRules, enabled, mode, content } = modelTuning
  if (mode === 'bare') return uiText('当前场景不使用')
  if (!enabled) return uiText('已停用')
  if (!content && modelTuning.unmatchedOfficialScope) {
    const reason = requiresBrowserControl(modelTuning.unmatchedOfficialScope)
      ? '需要浏览器控制工具' : promptScopeLabels[modelTuning.unmatchedOfficialScope]
    return [model.id, uiText(reason)].join(' · ')
  }
  if (!content && !matchedRules.length && mode === 'collab') {
    return officialPromptForModel(model.id) ? [model.id, uiText('官方提示词未启用')].join(' · ') : ''
  }
  const official = modelTuning.officialPromptId ? uiText('官方提示词') : ''
  const matches = matchedRules.length ? uiText('已命中 {{count}} 条规则', { count: matchedRules.length }) : ''
  const status = content ? '' : uiText('无附加提示词')
  return [model.id, official, matches, status].filter(Boolean).join(' · ')
}
