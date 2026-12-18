// SPDX-License-Identifier: MPL-2.0
import { supportsByModelProtocolSelection } from '../openaiProtocol'

const MAINTAINED_PROVIDER_ID_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  xiaomi_mimo: Object.freeze(['xiaomi_mimo', 'xiaomi']),
  qwen: Object.freeze(['qwen', 'alibaba-cn', 'alibaba']),
  moonshotai: Object.freeze(['moonshotai', 'moonshotai-cn']),
  minimax: Object.freeze(['minimax', 'minimax-cn']),
  zhipuai: Object.freeze(['zhipuai', 'zai']),
  volcengine: Object.freeze(['volcengine', 'byteplus']),
})

export function catalogProviderIds(provider: string): readonly string[] {
  return Object.hasOwn(MAINTAINED_PROVIDER_ID_ALIASES, provider) ? MAINTAINED_PROVIDER_ID_ALIASES[provider]! : [provider]
}

const THIRD_PARTY_VENDOR_FALLBACK_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  deepseek: 'deepseek',
  qwen: 'qwen',
  alibaba: 'qwen',
  xai: 'xai',
  'x-ai': 'xai',
  moonshotai: 'moonshotai',
  minimax: 'minimax',
  zhipuai: 'zhipuai',
  zai: 'zhipuai',
  'z-ai': 'zhipuai',
  volcengine: 'volcengine',
  bytedance: 'volcengine',
  'byte-dance': 'volcengine',
})

export function vendorReference(model: string) {
  const pair = /^([a-z0-9-]+)\/([^/:@]+)$/u.exec(model)
  if (!pair || !Object.hasOwn(THIRD_PARTY_VENDOR_FALLBACK_ALIASES, pair[1]!)) return undefined
  return { providerId: THIRD_PARTY_VENDOR_FALLBACK_ALIASES[pair[1]!]!, modelId: pair[2]! }
}

/** An explicit vendor namespace is a catalog hint, never an instruction to
 * change the wire ID, authenticate to a new host or grant hosted tools. */
export function gatewayCatalogHint(provider: string, model: string) {
  return supportsByModelProtocolSelection(provider) ? vendorReference(model) : undefined
}
