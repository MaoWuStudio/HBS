// SPDX-License-Identifier: MPL-2.0
import { HUNYUAN_DEFAULT_BASE_URL } from '../providerDefaults'
import { KIMI_FLASH_LIMITS, kimiFlashReasoning } from './moonshotai'
import { reasoning, TOGGLE_TIERS, type CompatibleModelPolicy, type CompatibleRoute, type PolicyInput } from './types'

// https://cloud.tencent.com/document/product/1823/130078
// https://www.tencentcloud.com/document/product/1300/78941
export function isOfficialHunyuanEndpoint(value?: string): boolean {
  const endpoint = value?.trim() || HUNYUAN_DEFAULT_BASE_URL
  return /^https:\/\/tokenhub(?:-intl)?\.tencentmaas\.(?:com|cn)\/v1\/*$/u.test(endpoint)
    || /^https:\/\/tokenhub(?:-intl|-us)?\.tencentcloudmaas\.(?:com|tech)\/v1\/*$/u.test(endpoint)
}

/** TokenHub lists other vendors and dedicated translation and media models too. */
export function isHunyuanChatModel(id: string): boolean {
  return /^hy\d+(?:\.\d+)*(?:-[a-z0-9]+)*$/iu.test(id)
    && !/-(?:mt|3d|tts|asr|image|audio|video)(?:-|$)/iu.test(id)
}

export function hunyuanPolicy({ provider, id, exact, baseUrl }: PolicyInput): CompatibleModelPolicy {
  if (!exact || provider !== 'tencent_hunyuan' || !isOfficialHunyuanEndpoint(baseUrl)) return {}
  // https://cloud.tencent.com/document/product/1823/132232 documents Chat, but no Flash TTL override.
  if (id === 'kimi-k3.2-flash') return { reasoning: kimiFlashReasoning(), vision: true, limits: KIMI_FLASH_LIMITS }
  if (id !== 'hy3' && id !== 'hy4' && id !== 'hy4-flash') return {}
  const contract = reasoning('hunyuan-effort', 'disabled', id === 'hy3' ? ['low', 'high'] : TOGGLE_TIERS, id === 'hy3')
  // https://cloud.tencent.com/document/product/1823/132252
  return { reasoning: contract, responsesReasoning: contract,
    limits: id === 'hy3'
      ? { context: 262_144, input: 196_608, output: 131_072 }
      : { context: 1_048_576, input: 983_040, output: 65_536 },
    ...(id !== 'hy3' && { vision: true }) }
}

/** TokenHub may send the business code in a successful HTTP stream. The
 * 401/403 prefixes include exceptions, so never infer status by truncation.
 * https://cloud.tencent.com/document/product/1823/131595 */
export function hunyuanErrorStatus(route: CompatibleRoute & { oauthCredentials?: unknown }, failure: unknown): number | undefined {
  if (route.provider !== 'tencent_hunyuan' || route.protocolAdapterId || route.oauthCredentials
    || !isOfficialHunyuanEndpoint(route.baseUrl) || !failure || typeof failure !== 'object') return undefined
  const error = 'error' in failure && failure.error && typeof failure.error === 'object' ? failure.error : failure
  if (!('code' in error) || (typeof error.code !== 'number' && typeof error.code !== 'string')) return undefined
  const code = String(error.code)
  if (code === '401007' || code === '401008' || code === '403004') return 402
  if (code === '401006') return 400
  if (/^(?:40000[1-6]|40100[1-5]|40300[12356]|42900[1-6])$/u.test(code)
    || /^(?:410|413|451|499|500|502|503|504)001$/u.test(code)) {
    return Number(code.slice(0, 3))
  }
  return undefined
}
