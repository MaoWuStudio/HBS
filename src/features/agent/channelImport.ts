// SPDX-License-Identifier: MPL-2.0
import { parse as parseToml } from 'smol-toml'
import type { ExplicitModelProtocol } from '@shared/providers/openaiProtocol'

export interface ChannelImport {
  name: string
  baseUrl: string
  apiKey?: string
  model?: string
  protocol: ExplicitModelProtocol | 'auto'
}

type Fields = Partial<ChannelImport>
type ImportError = 'invalid' | 'address' | 'multiple' | 'protocol'
type ImportResult = { value: ChannelImport } | { error: ImportError }

class InvalidImport extends Error {
  constructor(readonly reason: ImportError) { super(reason) }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function literal(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const clean = value.trim()
  if (!clean || /^(?:\$|%[^%]+%$|\{\{|<)/u.test(clean)) return
  if (/[\r\n\0\u202a-\u202e\u2066-\u2069]/u.test(clean)) throw new InvalidImport('invalid')
  return clean
}

function unique<T extends string>(values: (T | undefined)[]): T | undefined {
  const found = new Set(values.filter((item): item is T => Boolean(item)))
  if (found.size > 1) throw new InvalidImport('multiple')
  return found.values().next().value
}

function protocol(value: unknown): Fields['protocol'] {
  switch (literal(value)?.toLowerCase()) {
    case undefined: return
    case 'auto': return 'auto'
    case 'anthropic': case 'anthropic_messages': case 'messages': return 'anthropic_messages'
    case 'gemini_native': case 'google_generate_content': case 'gemini': return 'google_generate_content'
    case 'openai_responses': case 'responses': return 'responses'
    case 'openai_chat': case 'chat_completions': case 'chat': return 'chat_completions'
    default: throw new InvalidImport('protocol')
  }
}

function configFields(input: unknown): Fields {
  const root = record(input)
  const providers = record(root.model_providers)
  const ids = Object.keys(providers)
  if (ids.length) {
    const id = literal(root.model_provider) ?? literal(unique(ids))
    if (!id || !Object.hasOwn(providers, id)) throw new InvalidImport('invalid')
    const provider = record(providers[id])
    // env_key names a variable. Never look it up in the user's environment.
    return {
      name: literal(provider.name) ?? id, baseUrl: literal(provider.base_url), model: literal(root.model),
      apiKey: unique([literal(provider.experimental_bearer_token), literal(provider.api_key)]),
      protocol: protocol(provider.wire_api) ?? 'responses',
    }
  }
  // Keep both sources visible when checking for conflicts, even for identical field names.
  const env = record(root.env)
  const field = (...names: string[]) => unique(names.flatMap(name => [literal(root[name]), literal(env[name])]))
  const anthropic = field('ANTHROPIC_BASE_URL')
  const gemini = field('GOOGLE_GEMINI_BASE_URL', 'GEMINI_BASE_URL')
  const openai = field('OPENAI_BASE_URL', 'OPENAI_API_BASE')
  const claudeKey = field('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN')
  const geminiKey = field('GEMINI_API_KEY', 'GOOGLE_API_KEY')
  const openaiKey = field('OPENAI_API_KEY')
  // A pasted .env may contain independent providers. Do not pair one vendor's key with another's endpoint.
  if ([anthropic || claudeKey, gemini || geminiKey, openai || openaiKey].filter(Boolean).length > 1) {
    throw new InvalidImport('multiple')
  }
  const baseUrl = unique([anthropic, gemini, openai, field('base_url', 'baseUrl', 'BASE_URL', 'API_URL', 'endpoint')])
  const apiKey = unique([claudeKey, geminiKey, openaiKey, field('apiKey', 'api_key', 'API_KEY')])
  const model = field('ANTHROPIC_MODEL', 'OPENAI_MODEL', 'GEMINI_MODEL', 'model')
  return {
    baseUrl, apiKey, name: literal(root.name), model,
    protocol: unique(['wire_api', 'apiFormat', 'protocol'].map(key => protocol(field(key))))
      ?? (anthropic || claudeKey ? 'anthropic_messages' : gemini || geminiKey ? 'google_generate_content' : undefined),
  }
}

function switchFields(source: string): Fields {
  const url = new URL(source)
  const params = url.searchParams
  const field = (name: string) => unique(params.getAll(name).map(literal))
  if (url.host !== 'v1' || url.pathname !== '/import' || field('resource') !== 'provider'
    || url.username || url.password || params.has('configUrl') || url.hash) throw new InvalidImport('invalid')
  let embedded: Fields = {}
  const encoded = field('config')
  if (encoded) {
    const bytes = Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0))
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    embedded = configFields(field('configFormat') === 'toml' ? parseToml(raw) : JSON.parse(raw))
  }
  const app = field('app')
  const endpoint = field('endpoint')
  if (endpoint?.includes(',')) throw new InvalidImport('multiple')
  // A key from an embedded configuration must not follow an unrelated URL override.
  return {
    name: field('name') ?? embedded.name, model: field('model') ?? embedded.model,
    baseUrl: unique([endpoint, embedded.baseUrl]), apiKey: unique([field('apiKey'), embedded.apiKey]),
    protocol: protocol(field('apiFormat')) ?? embedded.protocol
      ?? (app === 'claude' || app === 'claude-desktop' ? 'anthropic_messages'
        : app === 'codex' || app === 'grokbuild' ? 'responses'
          : app === 'gemini' || app === 'agy' ? 'google_generate_content' : 'chat_completions'),
  }
}

function textFields(source: string): Fields {
  const fields: Record<string, string> = {}
  const put = (name: string, raw: string) => {
    const value = literal(raw.replace(/^(['"])(.*)\1$/u, '$2'))
    if (value) fields[name] = unique([fields[name], value]) ?? value
  }
  const lines = source.replace(/(https?:\/\/[^\s,，]+)[,，\t ]+(?=(?:api[ _-]?key|api ?密钥|密钥|令牌|key)\s*[:：=])/giu, '$1\n')
  for (const raw of lines.split(/\r?\n/u)) {
    const line = raw.trim()
    const pair = /^(?:export\s+|set\s+|\$env:)?(api[ _-]?key|api 密钥|API密钥|密钥|令牌|key|base[ _-]?url|api[ _-]?url|api 地址|API地址|接口地址|服务地址|渠道名称|name|model|模型|protocol|wire_api|(?:ANTHROPIC|GOOGLE|OPENAI|GEMINI)_[a-z_]+)\s*(?:[=:：]\s*|\s+)(.+)$/iu.exec(line)
    if (pair) {
      const key = pair[1].toUpperCase().replace(/[ -]/gu, '_')
      const name = /^(?:API_?KEY|API_?密钥|密钥|令牌|KEY)$/u.test(key) ? 'API_KEY'
        : /^(?:BASE_?URL|API_?URL|API_?地址|接口地址|服务地址)$/u.test(key) ? 'BASE_URL'
          : /^(?:渠道名称|NAME)$/u.test(key) ? 'name' : /^(?:模型|MODEL)$/u.test(key) ? 'model'
            : key === 'PROTOCOL' || key === 'WIRE_API' ? key.toLowerCase() : key
      put(name, pair[2].replace(/\s+#.*$/u, '').trim())
    } else if (/^https?:\/\//iu.test(line)) {
      const [address, key, ...rest] = line.split(/\s+/u)
      if (rest.length || /^https?:\/\//iu.test(key)) throw new InvalidImport('multiple')
      put('BASE_URL', address)
      if (key) put('API_KEY', key)
    } else if (/^sk-\S+$/u.test(line)) put('API_KEY', line)
  }
  return configFields(fields)
}

// Read only literal request arguments. No shell, substitutions, @files or command execution.
function curlFields(source: string): Fields {
  const command = source.replace(/\\\r?\n/gu, ' ')
  const args = [...command.matchAll(/(?:[^\s'"]+|'[^']*'|"(?:\\.|[^"\\])*")+/gu)]
    .flatMap(([arg]) => {
      const attached = /^(--(?:url|header|data|data-raw|data-binary|json))=(.*)$/su.exec(arg) ?? /^(-[Hd])(.+)$/su.exec(arg)
      return attached ? [attached[1], attached[2]] : [arg]
    })
    .map(arg => arg.replace(/^'(.*)'$/su, '$1').replace(/^"(.*)"$/su, '$1').replace(/\\"/gu, '"'))
  const urls: string[] = [], keys: string[] = []
  let model: string | undefined
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-H' || arg === '--header') {
      const header = /^(?:authorization:\s*bearer\s+|x-api-key:\s*|x-goog-api-key:\s*)(\S+)$/iu.exec(args[++i]?.trim() ?? '')
      if (header) keys.push(header[1])
    } else if (['-d', '--data', '--data-raw', '--data-binary', '--json'].includes(arg)) {
      const body = args[++i]
      if (body?.trim().startsWith('{')) model = unique([model, literal(record(JSON.parse(body)).model)])
    } else if (/^https?:\/\//iu.test(arg)) urls.push(arg)
  }
  return { baseUrl: unique(urls), apiKey: unique(keys.map(literal)), model }
}

function normalize(fields: Fields, curl: boolean): ChannelImport {
  const raw = fields.baseUrl
  if (!raw) throw new InvalidImport('address')
  if (!/^https?:\/\/[^\s\\]+$/iu.test(raw)) throw new InvalidImport('address')
  const url = new URL(raw)
  if (url.username || url.password || url.hash || [...url.searchParams].some(([key, value]) =>
    key !== 'key' && !(key === 'alt' && value === 'sse' && url.pathname.endsWith(':streamGenerateContent')))) {
    throw new InvalidImport('address')
  }
  const apiKey = unique([fields.apiKey, ...url.searchParams.getAll('key').map(literal)])
  if (apiKey && /\s/u.test(apiKey)) throw new InvalidImport('invalid')
  const path = url.pathname.replace(/\/+$/u, '')
  const gemini = /\/models\/([^/]+):(?:streamGenerateContent|generateContent)$/u.exec(path)
  const route = /\/(?:chat\/completions|responses|messages)$/u.exec(path)
  const inferred = gemini ? 'google_generate_content' : route?.[0] === '/messages' ? 'anthropic_messages'
    : route?.[0] === '/responses' ? 'responses' : route ? 'chat_completions' : undefined
  if (inferred && fields.protocol && fields.protocol !== 'auto' && fields.protocol !== inferred) throw new InvalidImport('protocol')
  // A curl example can target the catalog itself. An explicitly configured base may end in /models.
  const catalog = curl ? /\/models$/u.exec(path) : null
  const baseUrl = url.origin + path.slice(0, gemini?.index ?? route?.index ?? catalog?.index ?? path.length)
  const name = fields.name ?? url.host
  const model = fields.model ?? gemini?.[1]
  const visible = [baseUrl, model, name].join('\n')
  if ((apiKey && visible.includes(apiKey)) || /\bsk-[a-z0-9_-]{8,}/iu.test(visible)) throw new InvalidImport('invalid')
  return { name, baseUrl, apiKey, model, protocol: inferred ?? fields.protocol ?? 'auto' }
}

/** Parsing errors from JSON, TOML and URL may contain secrets. Only return fixed error codes. */
export function parseChannelImport(value: unknown): ImportResult {
  try {
    const source = typeof value === 'string' ? value.trim().replace(/^\x60{3}\w*\s*\n([\s\S]*?)\n\x60{3}$/u, '$1').trim() : ''
    if (!source) return { error: 'invalid' }
    const curl = /^curl(?:\.exe)?\s/iu.test(source)
    const fields = curl ? curlFields(source)
      : /^ccswitch:\/\//iu.test(source) ? switchFields(source)
        : source.startsWith('{') ? configFields(JSON.parse(source))
          : /^\s*\[model_providers[.\]]/mu.test(source) ? configFields(parseToml(source)) : textFields(source)
    return { value: normalize(fields, curl) }
  } catch (error) {
    return { error: error instanceof InvalidImport ? error.reason : 'invalid' }
  }
}
