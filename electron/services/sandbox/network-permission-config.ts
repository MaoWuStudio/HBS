// SPDX-License-Identifier: MPL-2.0
import { isIP } from 'node:net'

export type HbsConfiguredNetworkPermission = 'allow' | 'deny'
export type HbsConfiguredJsonValue =
  | null
  | boolean
  | number
  | string
  | HbsConfiguredJsonArray
  | HbsConfiguredJsonObject
export interface HbsConfiguredJsonArray extends ReadonlyArray<HbsConfiguredJsonValue> {}
export interface HbsConfiguredJsonObject {
  readonly [key: string]: HbsConfiguredJsonValue
}

export interface HbsConfiguredNetworkMitmInjectedHeader {
  readonly name: string
  readonly secret_env_var?: string
  readonly secret_file?: string
  readonly prefix?: string
}

export interface HbsConfiguredNetworkMitmAction {
  readonly strip_request_headers: readonly string[]
  readonly inject_request_headers: readonly Readonly<HbsConfiguredNetworkMitmInjectedHeader>[]
}

export interface HbsConfiguredNetworkMitmHook {
  readonly host: string
  readonly methods: readonly string[]
  readonly path_prefixes: readonly string[]
  readonly query: Readonly<Record<string, readonly string[]>>
  readonly headers: Readonly<Record<string, readonly string[]>>
  readonly body?: HbsConfiguredJsonValue
  readonly action: readonly string[]
}

export interface HbsConfiguredNetworkMitmPermissions {
  readonly hooks?: Readonly<Record<string, Readonly<HbsConfiguredNetworkMitmHook>>>
  readonly actions?: Readonly<Record<string, Readonly<HbsConfiguredNetworkMitmAction>>>
}

/** JSON counterpart of current Codex `NetworkToml`; this does not start a proxy. */
export interface HbsConfiguredNetworkPermissions {
  readonly enabled?: boolean
  readonly proxy_url?: string
  readonly enable_socks5?: boolean
  readonly socks_url?: string
  readonly enable_socks5_udp?: boolean
  readonly allow_upstream_proxy?: boolean
  readonly dangerously_allow_non_loopback_proxy?: boolean
  readonly dangerously_allow_all_unix_sockets?: boolean
  readonly mode?: 'limited' | 'full'
  readonly domains?: Readonly<Record<string, HbsConfiguredNetworkPermission>>
  readonly unix_sockets?: Readonly<Record<string, HbsConfiguredNetworkPermission>>
  readonly allow_local_binding?: boolean
  readonly mitm?: Readonly<HbsConfiguredNetworkMitmPermissions>
}

const NETWORK_KEYS = new Set([
  'enabled',
  'proxy_url',
  'enable_socks5',
  'socks_url',
  'enable_socks5_udp',
  'allow_upstream_proxy',
  'dangerously_allow_non_loopback_proxy',
  'dangerously_allow_all_unix_sockets',
  'mode',
  'domains',
  'unix_sockets',
  'allow_local_binding',
  'mitm',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key))
}

function canonicalString(value: unknown): string | null {
  return typeof value === 'string' && !value.includes('\0') ? value : null
}

function canonicalStringArray(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null
  const result: string[] = []
  for (const candidate of value) {
    const item = canonicalString(candidate)
    if (item === null) return null
    result.push(item)
  }
  return Object.freeze(result)
}

function canonicalStringArrayMap(value: unknown): Readonly<Record<string, readonly string[]>> | null {
  if (!isRecord(value)) return null
  const entries: [string, readonly string[]][] = []
  for (const key of Object.keys(value).sort()) {
    if (key.includes('\0')) return null
    const items = canonicalStringArray(value[key])
    if (!items) return null
    entries.push([key, items])
  }
  return Object.freeze(Object.fromEntries(entries))
}

function canonicalJsonValue(value: unknown): HbsConfiguredJsonValue | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const result: HbsConfiguredJsonValue[] = []
    for (const item of value) {
      const canonical = canonicalJsonValue(item)
      if (canonical === undefined) return undefined
      result.push(canonical)
    }
    return Object.freeze(result)
  }
  if (!isRecord(value)) return undefined
  const entries: [string, HbsConfiguredJsonValue][] = []
  for (const key of Object.keys(value).sort()) {
    const canonical = canonicalJsonValue(value[key])
    if (canonical === undefined) return undefined
    entries.push([key, canonical])
  }
  return Object.freeze(Object.fromEntries(entries))
}

function canonicalInjectedHeader(
  value: unknown,
): Readonly<HbsConfiguredNetworkMitmInjectedHeader> | null {
  const keys = new Set(['name', 'secret_env_var', 'secret_file', 'prefix'])
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) return null
  const name = value.name === undefined ? '' : canonicalString(value.name)
  if (name === null) return null
  for (const key of ['secret_env_var', 'secret_file', 'prefix'] as const) {
    if (value[key] !== undefined && canonicalString(value[key]) === null) return null
  }
  return Object.freeze({
    name,
    ...(value.secret_env_var === undefined ? {} : { secret_env_var: value.secret_env_var as string }),
    ...(value.secret_file === undefined ? {} : { secret_file: value.secret_file as string }),
    ...(value.prefix === undefined ? {} : { prefix: value.prefix as string }),
  })
}

function canonicalMitmAction(value: unknown): Readonly<HbsConfiguredNetworkMitmAction> | null {
  const keys = new Set(['strip_request_headers', 'inject_request_headers'])
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) return null
  const stripRequestHeaders = canonicalStringArray(value.strip_request_headers ?? [])
  if (!stripRequestHeaders || !Array.isArray(value.inject_request_headers ?? [])) return null
  const injectRequestHeaders: Readonly<HbsConfiguredNetworkMitmInjectedHeader>[] = []
  for (const candidate of (value.inject_request_headers ?? []) as unknown[]) {
    const header = canonicalInjectedHeader(candidate)
    if (!header) return null
    injectRequestHeaders.push(header)
  }
  if (stripRequestHeaders.length === 0 && injectRequestHeaders.length === 0) return null
  return Object.freeze({
    strip_request_headers: stripRequestHeaders,
    inject_request_headers: Object.freeze(injectRequestHeaders),
  })
}

function canonicalMitmHook(value: unknown): Readonly<HbsConfiguredNetworkMitmHook> | null {
  const keys = new Set(['host', 'methods', 'path_prefixes', 'query', 'headers', 'body', 'action'])
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) return null
  const host = canonicalString(value.host)
  const methods = canonicalStringArray(value.methods)
  const pathPrefixes = canonicalStringArray(value.path_prefixes)
  const query = canonicalStringArrayMap(value.query ?? {})
  const headers = canonicalStringArrayMap(value.headers ?? {})
  const action = canonicalStringArray(value.action)
  if (host === null || !methods || !pathPrefixes || !query || !headers || !action || action.length === 0) {
    return null
  }
  const body = value.body === undefined ? undefined : canonicalJsonValue(value.body)
  if (value.body !== undefined && body === undefined) return null
  return Object.freeze({
    host,
    methods,
    path_prefixes: pathPrefixes,
    query,
    headers,
    ...(body === undefined ? {} : { body }),
    action,
  })
}

function canonicalMitm(value: unknown): Readonly<HbsConfiguredNetworkMitmPermissions> | null {
  const keys = new Set(['hooks', 'actions'])
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) return null
  let hooks: Readonly<Record<string, Readonly<HbsConfiguredNetworkMitmHook>>> | undefined
  if (value.hooks !== undefined) {
    if (!isRecord(value.hooks)) return null
    const entries: [string, Readonly<HbsConfiguredNetworkMitmHook>][] = []
    // Codex intentionally uses IndexMap here: hook declaration order is runtime order.
    for (const hookName of Object.keys(value.hooks)) {
      if (hookName.includes('\0')) return null
      const hook = canonicalMitmHook(value.hooks[hookName])
      if (!hook) return null
      entries.push([hookName, hook])
    }
    hooks = Object.freeze(Object.fromEntries(entries))
  }
  let actions: Readonly<Record<string, Readonly<HbsConfiguredNetworkMitmAction>>> | undefined
  if (value.actions !== undefined) {
    if (!isRecord(value.actions)) return null
    const entries: [string, Readonly<HbsConfiguredNetworkMitmAction>][] = []
    for (const actionName of Object.keys(value.actions)) {
      if (actionName.includes('\0')) return null
      const action = canonicalMitmAction(value.actions[actionName])
      if (!action) return null
      entries.push([actionName, action])
    }
    actions = Object.freeze(Object.fromEntries(entries))
  }
  return Object.freeze({
    ...(hooks === undefined ? {} : { hooks }),
    ...(actions === undefined ? {} : { actions }),
  })
}

function normalizeNetworkHost(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith('[')) {
    const bracketEnd = trimmed.indexOf(']')
    if (bracketEnd >= 0) return normalizeDnsHostOrIpLiteral(trimmed.slice(1, bracketEnd))
  }
  if ([...trimmed].filter((character) => character === ':').length === 1) {
    return normalizeDnsHostOrIpLiteral(trimmed.split(':', 1)[0] ?? '')
  }
  return normalizeDnsHostOrIpLiteral(trimmed)
}

function normalizeDnsHostOrIpLiteral(value: string): string {
  const lower = value.toLowerCase().replace(/\.+$/, '')
  if (isIP(lower) !== 0) return lower
  for (const delimiter of ['%25', '%']) {
    const index = lower.indexOf(delimiter)
    if (index > 0 && isIP(lower.slice(0, index)) !== 0) {
      return `${lower.slice(0, index)}%${lower.slice(index + delimiter.length)}`
    }
  }
  return lower
}

function canonicalPermissionMap(
  value: unknown,
  normalizeKey: (value: string) => string,
): Readonly<Record<string, HbsConfiguredNetworkPermission>> | null {
  if (!isRecord(value)) return null
  const entries = new Map<string, HbsConfiguredNetworkPermission>()
  for (const rawKey of Object.keys(value).sort()) {
    const permission = value[rawKey]
    if (rawKey.includes('\0') || (permission !== 'allow' && permission !== 'deny')) return null
    entries.set(normalizeKey(rawKey), permission)
  }
  return Object.freeze(Object.fromEntries(entries))
}

export function normalizeHbsConfiguredNetworkPermissions(
  value: unknown,
): Readonly<HbsConfiguredNetworkPermissions> | null {
  if (!isRecord(value) || !hasOnlyKeys(value, NETWORK_KEYS)) return null
  const booleans = [
    'enabled',
    'enable_socks5',
    'enable_socks5_udp',
    'allow_upstream_proxy',
    'dangerously_allow_non_loopback_proxy',
    'dangerously_allow_all_unix_sockets',
    'allow_local_binding',
  ] as const
  if (booleans.some((key) => value[key] !== undefined && typeof value[key] !== 'boolean')) return null
  if (value.proxy_url !== undefined && canonicalString(value.proxy_url) === null) return null
  if (value.socks_url !== undefined && canonicalString(value.socks_url) === null) return null
  if (value.mode !== undefined && value.mode !== 'limited' && value.mode !== 'full') return null
  const domains = value.domains === undefined
    ? undefined
    : canonicalPermissionMap(value.domains, normalizeNetworkHost)
  const unixSockets = value.unix_sockets === undefined
    ? undefined
    : canonicalPermissionMap(value.unix_sockets, (socketPath) => socketPath)
  const mitm = value.mitm === undefined ? undefined : canonicalMitm(value.mitm)
  if (domains === null || unixSockets === null || mitm === null) return null
  return Object.freeze({
    ...(value.enabled === undefined ? {} : { enabled: value.enabled as boolean }),
    ...(value.proxy_url === undefined ? {} : { proxy_url: value.proxy_url as string }),
    ...(value.enable_socks5 === undefined ? {} : { enable_socks5: value.enable_socks5 as boolean }),
    ...(value.socks_url === undefined ? {} : { socks_url: value.socks_url as string }),
    ...(value.enable_socks5_udp === undefined ? {} : { enable_socks5_udp: value.enable_socks5_udp as boolean }),
    ...(value.allow_upstream_proxy === undefined ? {} : { allow_upstream_proxy: value.allow_upstream_proxy as boolean }),
    ...(value.dangerously_allow_non_loopback_proxy === undefined
      ? {}
      : { dangerously_allow_non_loopback_proxy: value.dangerously_allow_non_loopback_proxy as boolean }),
    ...(value.dangerously_allow_all_unix_sockets === undefined
      ? {}
      : { dangerously_allow_all_unix_sockets: value.dangerously_allow_all_unix_sockets as boolean }),
    ...(value.mode === undefined ? {} : { mode: value.mode as 'limited' | 'full' }),
    ...(domains === undefined ? {} : { domains }),
    ...(unixSockets === undefined ? {} : { unix_sockets: unixSockets }),
    ...(value.allow_local_binding === undefined ? {} : { allow_local_binding: value.allow_local_binding as boolean }),
    ...(mitm === undefined ? {} : { mitm }),
  })
}

function mergeConfigValues(parent: unknown, child: unknown): unknown {
  if (!isRecord(parent) || !isRecord(child)) return child
  const entries = new Map<string, unknown>(Object.entries(parent))
  for (const [key, value] of Object.entries(child)) {
    entries.set(key, entries.has(key) ? mergeConfigValues(entries.get(key), value) : value)
  }
  return Object.fromEntries(entries)
}

export function mergeHbsConfiguredNetworkPermissions(
  parent: Readonly<HbsConfiguredNetworkPermissions> | undefined,
  child: Readonly<HbsConfiguredNetworkPermissions> | undefined,
): Readonly<HbsConfiguredNetworkPermissions> | undefined {
  if (!parent && !child) return undefined
  const merged = normalizeHbsConfiguredNetworkPermissions(
    mergeConfigValues(parent ?? {}, child ?? {}),
  )
  if (!merged) throw new Error('network_merge_invalid')
  return merged
}
