// SPDX-License-Identifier: MPL-2.0
import type { ExplicitModelProtocol } from './openaiProtocol'
import type { OFFICIAL_API_PROVIDER_PRESETS } from './providerDefaults'

/** Keep billing identities separate even when the two products share an API host. */
interface SubscriptionPreset {
  id: string
  vendor: typeof OFFICIAL_API_PROVIDER_PRESETS[number]['id']
  name: string
  defaultEndpoint: string
  protocol: ExplicitModelProtocol
  docs: string
  models: readonly string[]
}

// Keep old selections recognizable without offering them to new offline setups.
export function isLegacyKimiCodeModel(id: string) {
  return id === 'kimi-for-coding' || id === 'kimi-for-coding-highspeed'
}

export const SUBSCRIPTION_PRESETS = [
  {
    id: 'kimi_code', vendor: 'moonshotai', name: 'Kimi Code',
    defaultEndpoint: 'https://api.kimi.com/coding/v1', protocol: 'responses',
    docs: 'https://www.kimi.com/code/docs/kimi-code/models.html',
    models: ['k3.2-flash', 'k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'k3-256k'],
  },
  {
    id: 'qwen_token_plan', vendor: 'qwen', name: '百炼 Token Plan',
    defaultEndpoint: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', protocol: 'chat_completions',
    docs: 'https://help.aliyun.com/zh/model-studio/token-plan-personal-overview',
    models: ['qwen4-max', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max', 'qwen3.7-plus'],
  },
  {
    id: 'qwen_coding_plan', vendor: 'qwen', name: '百炼 Coding Plan',
    defaultEndpoint: 'https://coding.dashscope.aliyuncs.com/v1', protocol: 'chat_completions',
    docs: 'https://help.aliyun.com/zh/model-studio/coding-plan',
    models: ['qwen3.7-plus', 'qwen3.6-plus', 'qwen3.5-plus', 'kimi-k2.5', 'glm-5', 'MiniMax-M2.5'],
  },
  {
    id: 'minimax_m_plan', vendor: 'minimax', name: 'MiniMax M Plan',
    defaultEndpoint: 'https://api.minimax.cn/anthropic', protocol: 'anthropic_messages',
    docs: 'https://platform.minimax.cn/docs/m-plan/quickstart',
    models: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3'],
  },
  {
    id: 'volcengine_coding_plan', vendor: 'volcengine', name: '方舟 Coding Plan',
    defaultEndpoint: 'https://ark.cn-beijing.volces.com/api/coding/v3', protocol: 'chat_completions',
    docs: 'https://docs.volcengine.com/docs/ark/coding-plan-personal-plan-overview?lang=zh',
    models: ['ark-code-latest', 'doubao-seed-2.2-turbo', 'doubao-seed-2.1-pro', 'doubao-seed-2.1-lite', 'kimi-k3.2-flash'],
  },
  {
    id: 'tencent_token_plan', vendor: 'tencent_hunyuan', name: '腾讯云 Token Plan',
    defaultEndpoint: 'https://tokenhub.tencentmaas.com/plan/v3', protocol: 'chat_completions',
    docs: 'https://cloud.tencent.com/document/product/1823/130060',
    models: ['hy4', 'hy4-flash', 'tc-code-latest', 'glm-5.4', 'minimax-m4', 'kimi-k3.1-pro'],
  },
  {
    id: 'xiaomi_mimo_token_plan', vendor: 'xiaomi_mimo', name: 'MiMo Token Plan',
    defaultEndpoint: 'https://token-plan-cn.xiaomimimo.com/v1', protocol: 'chat_completions',
    docs: 'https://mimo.mi.com/docs/zh-CN/tokenplan',
    models: ['mimo-v2.6-pro', 'mimo-v2.6-flash'],
  },
] as const satisfies readonly SubscriptionPreset[]

export function subscriptionPreset(provider?: string | null) {
  return SUBSCRIPTION_PRESETS.find(item => item.id === provider)
}

/** Apply hosted capabilities only on the documented subscription route. */
export function subscriptionRoute(provider: string, baseUrl?: string) {
  const preset = subscriptionPreset(provider)
  if (!preset) return
  const endpoint = baseUrl?.trim().replace(/\/+$/u, '')
  if (!endpoint || endpoint === preset.defaultEndpoint) return preset
  if (provider === 'kimi_code' && endpoint === 'https://api.kimi.ai/coding/v1') return preset
  if (provider === 'xiaomi_mimo_token_plan' && /^https:\/\/token-plan-(?:sgp|ams)\.xiaomimimo\.com\/v1$/u.test(endpoint)) return preset
}
