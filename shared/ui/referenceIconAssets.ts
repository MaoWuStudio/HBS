// SPDX-License-Identifier: MPL-2.0
import data from './reference-icons.json'

/** Static path data from the accepted prototype; licenses ship beside the data. */
export interface ReferenceIconAsset { vb: string; fr?: string; stroke?: boolean; p: readonly { d: string; f: string; o?: number | string; r?: string }[] }
const fileAssets: Record<string, ReferenceIconAsset> = data.file
const providerAssets: Record<string, ReferenceIconAsset> = data.prov
const monoAssets: Record<string, ReferenceIconAsset> = data.mono
const extensions: Record<string, string> = data.ext
const filenames: Record<string, string> = data.name
const monoTypes: Record<string, string> = data.mono_of
const providerNames: Record<string, string> = data.prov_id

const FALLBACK_EXTENSION_ICONS: Readonly<Record<string, string>> = {
  m4a: 'audio',
  aac: 'audio',
  oga: 'audio',
  opus: 'audio',
  weba: 'audio',
  aif: 'audio',
  aiff: 'audio',
  caf: 'audio',
  wma: 'audio',
  amr: 'audio',
  ape: 'audio',
  mka: 'audio',
  ra: 'audio',
  m4v: 'video',
  avi: 'video',
  ogv: 'video',
  qt: 'video',
  mpg: 'video',
  mpeg: 'video',
  wmv: 'video',
  flv: 'video',
  '3gp': 'video',
  '3g2': 'video',
  asf: 'video',
  rm: 'video',
  rmvb: 'video',
  m2ts: 'video',
  vob: 'video',
  apng: 'image',
  jfif: 'image',
  pjpeg: 'image',
  pjp: 'image',
  cur: 'image',
  tif: 'image',
  tiff: 'image',
  heic: 'image',
  heif: 'image',
  jxl: 'image',
  ipynb: 'json',
}

export function fileReferenceIcon(path: string, mode: 'color' | 'mono'): { asset: ReferenceIconAsset; key: string; extension?: string } {
  const basename = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.toLowerCase() ?? ''
  const parts = basename.split('.')
  const lastExt = parts.length > 1 ? parts.at(-1)! : ''
  const key = filenames[basename]
    || (parts.length > 2 ? extensions[parts.slice(-2).join('.')] : '')
    || (lastExt ? extensions[lastExt] || FALLBACK_EXTENSION_ICONS[lastExt] : '')
  if (key && fileAssets[key]) return { asset: mode === 'mono' ? monoAssets[monoTypes[key] || 'file'] : fileAssets[key], key }
  const extension = (parts.length > 1 ? parts.at(-1)! : basename).slice(0, 4).toUpperCase()
  return { key: 'fallback', extension, asset: mode === 'mono' ? monoAssets.file : {
    vb: '0 0 16 16', p: [{ d: 'M3.5 1h6.2L13 4.3V14a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z', f: 'var(--text-faint)' }, { d: 'M9.7 1v3.3H13z', f: 'var(--surface-1)' }],
  } }
}

const modelPrefixes: readonly [RegExp, string][] = [[/^claude/, 'claude'], [/^(gpt|o\d|sora|whisper|tts|text-embedding|dall)/, 'openai'], [/^deepseek/, 'deepseek'], [/^(qwen|qwq)/, 'qwen'], [/^llama/, 'meta'], [/^(gemini|gemma)/, 'gemini'], [/^(mistral|mixtral|codestral)/, 'mistral'], [/^grok/, 'grok'], [/^(kimi|moonshot)/, 'kimi'], [/^glm/, 'zhipu'], [/^doubao/, 'doubao'], [/^minimax/, 'minimax'], [/^yi-/, 'yi'], [/^hunyuan/, 'hunyuan'], [/^mimo/, 'xiaomimimo'], [/^step/, 'stepfun'], [/^command/, 'cohere'], [/^baichuan/, 'baichuan']]

function resolveProviderKey(value: string): string | undefined {
  if (!value) return undefined
  if (/vertex/u.test(value)) return 'vertexai'
  if (/gcloud|google[\s_-]*cloud|谷歌云/u.test(value)) return 'google'
  if (
    value === 'google'
    || /^google(?:[\s:/]|$)/u.test(value)
    || /gemini|ai[\s_-]*studio/u.test(value)
  ) {
    return 'gemini'
  }
  const names = Object.keys(providerNames)
  const tokens = value.split(/[\s:/]+/u).filter(Boolean)
  const name = names.find((entry) => entry === value || tokens.includes(entry))
    ?? names.find((entry) => (entry.length >= 4 || /[\u4e00-\u9fff]/u.test(entry)) && value.includes(entry))
  return name ? providerNames[name] : undefined
}

export function providerReferenceIcon(provider?: string, model?: string): { asset: ReferenceIconAsset; key: string } | null {
  const value = provider?.trim().toLowerCase() ?? ''
  const modelName = model?.split('::').pop()?.split('/').pop()?.toLowerCase() ?? ''
  const key = resolveProviderKey(value) ?? modelPrefixes.find(([pattern]) => pattern.test(modelName))?.[1]
  return key && providerAssets[key] ? { key, asset: providerAssets[key] } : null
}
