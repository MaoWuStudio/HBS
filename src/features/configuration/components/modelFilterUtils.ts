// SPDX-License-Identifier: MPL-2.0
export type ModelAllowlistTab = 'all' | 'allowlist'

export interface SettingsModelView {
  id: string
  label: string
  description: string
  vendor: string
}

const vendorRules: Array<{ vendor: string; patterns: RegExp[] }> = [
  { vendor: 'OpenAI', patterns: [/\bopenai\b/i, /\bgpt[-_]/i, /\bo[134]\b/i] },
  { vendor: 'Anthropic', patterns: [/\banthropic\b/i, /\bclaude\b/i] },
  { vendor: 'Google', patterns: [/\bgoogle\b/i, /\bgemini\b/i] },
  { vendor: 'DeepSeek', patterns: [/\bdeepseek\b/i] },
  { vendor: 'xAI', patterns: [/\bx-ai\b/i, /\bxai\b/i, /\bgrok\b/i] },
  { vendor: 'Z.AI', patterns: [/\bz-ai\b/i, /\bglm\b/i] },
  { vendor: 'Qwen', patterns: [/\bqwen\b/i, /\balibaba\b/i] },
  { vendor: 'Meta', patterns: [/\bmeta\b/i, /\bllama\b/i] },
  { vendor: 'Mistral', patterns: [/\bmistral\b/i, /\bmixtral\b/i] },
  { vendor: 'Moonshot', patterns: [/\bmoonshot\b/i, /\bkimi\b/i] },
  { vendor: 'MiniMax', patterns: [/\bminimax\b/i] },
  { vendor: 'Perplexity', patterns: [/\bperplexity\b/i, /\bsonar\b/i] },
  { vendor: 'Cohere', patterns: [/\bcohere\b/i, /\bcommand[-_]/i] },
  { vendor: '01.AI', patterns: [/\b01-ai\b/i, /\byi[-_]/i] },
  { vendor: 'Baichuan', patterns: [/\bbaichuan\b/i] },
  { vendor: 'StepFun', patterns: [/\bstepfun\b/i, /\bstep[-_]/i] },
  { vendor: 'Tencent', patterns: [/\btencent\b/i, /\bhunyuan\b/i] },
  { vendor: 'Baidu', patterns: [/\bbaidu\b/i, /\bernie\b/i] },
]

export function inferModelVendor(id: string, label?: string): string {
  const haystack = `${label ?? ''} ${id}`.toLowerCase()
  for (const rule of vendorRules) {
    if (rule.patterns.some((pattern) => pattern.test(haystack))) {
      return rule.vendor
    }
  }

  const prefix = id.split('/')[0]?.trim()
  if (prefix && prefix !== id) {
    return formatVendorPrefix(prefix)
  }
  return 'Other'
}

export function filterSettingsModels<T extends SettingsModelView>(models: T[], query: string): T[] {
  const normalizedQuery = normalizeSearchText(query)
  if (!normalizedQuery) return models

  return models.filter((model) => {
    const haystack = normalizeSearchText(`${model.label} ${model.id} ${model.description} ${model.vendor}`)
    return haystack.includes(normalizedQuery)
  })
}

export function resolveAllowlistedModelViews(
  allowlist: string[],
  modelViews: SettingsModelView[],
): SettingsModelView[] {
  if (allowlist.length === 0) return []

  const byId = new Map(modelViews.map((model) => [model.id, model]))
  return allowlist.map((modelId) => byId.get(modelId) ?? {
    id: modelId,
    label: modelId,
    description: modelId,
    vendor: inferModelVendor(modelId),
  })
}

function normalizeSearchText(value: string): string {
  return value.trim().toLowerCase()
}

function formatVendorPrefix(prefix: string): string {
  return prefix
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
}
