// SPDX-License-Identifier: MPL-2.0
/**
 * Codex-compatible Firewall inputs for the dedicated offline Windows identity.
 *
 * These values are derived from the already-materialized child environment.
 * They are setup inputs only: they do not grant network authority and they do
 * not replace the separately authenticated managed NetworkProxy route.
 */
export interface HbsWindowsOfflineProxySettings {
  readonly proxyPorts: readonly number[]
  readonly allowLocalBinding: boolean
}

const PROXY_ENVIRONMENT_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'WS_PROXY',
  'WSS_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'ws_proxy',
  'wss_proxy',
] as const

const ALLOW_LOCAL_BINDING_ENVIRONMENT_KEY = 'CODEX_NETWORK_ALLOW_LOCAL_BINDING'
const WINDOWS_SANDBOX_PROXY_PORTS_ENVIRONMENT_KEY = 'CODEX_WINDOWS_SANDBOX_PROXY_PORTS'

export function resolveHbsWindowsOfflineProxySettings(input: Readonly<{
  environment: Readonly<Record<string, string>>
  usesOfflineIdentity: boolean
}>): Readonly<HbsWindowsOfflineProxySettings> {
  if (!input.usesOfflineIdentity) return emptySettings()

  const ports = new Set<number>()
  for (const key of PROXY_ENVIRONMENT_KEYS) {
    const value = input.environment[key]
    if (value === undefined) continue
    const port = loopbackProxyPortFromUrl(value)
    if (port !== undefined) ports.add(port)
  }
  const internalPorts = input.environment[WINDOWS_SANDBOX_PROXY_PORTS_ENVIRONMENT_KEY]
  if (internalPorts !== undefined) {
    for (const value of internalPorts.split(',')) {
      const port = parseNonZeroU16(value.trim())
      if (port !== undefined) ports.add(port)
    }
  }

  return Object.freeze({
    proxyPorts: Object.freeze([...ports].sort((left, right) => left - right)),
    allowLocalBinding:
      input.environment[ALLOW_LOCAL_BINDING_ENVIRONMENT_KEY] === '1',
  })
}

function loopbackProxyPortFromUrl(value: string): number | undefined {
  const trimmed = value.trim()
  const schemeSeparator = trimmed.indexOf('://')
  if (schemeSeparator < 0) return undefined
  const remainder = trimmed.slice(schemeSeparator + 3)
  const authority = remainder.split('/', 1)[0]
  if (!authority) return undefined
  const credentialsSeparator = authority.lastIndexOf('@')
  const hostPort = credentialsSeparator < 0
    ? authority
    : authority.slice(credentialsSeparator + 1)

  if (hostPort.startsWith('[')) {
    const closeBracket = hostPort.indexOf(']')
    if (closeBracket < 0 || hostPort.slice(1, closeBracket) !== '::1') return undefined
    const rest = hostPort.slice(closeBracket + 1)
    if (!rest.startsWith(':')) return undefined
    return parseNonZeroU16(rest.slice(1))
  }

  const portSeparator = hostPort.lastIndexOf(':')
  if (portSeparator < 0) return undefined
  const host = hostPort.slice(0, portSeparator)
  if (host !== '127.0.0.1' && host.toLowerCase() !== 'localhost') return undefined
  return parseNonZeroU16(hostPort.slice(portSeparator + 1))
}

function parseNonZeroU16(value: string): number | undefined {
  if (!/^\+?\d+$/u.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 65_535
    ? parsed
    : undefined
}

function emptySettings(): Readonly<HbsWindowsOfflineProxySettings> {
  return Object.freeze({
    proxyPorts: Object.freeze([]),
    allowLocalBinding: false,
  })
}
