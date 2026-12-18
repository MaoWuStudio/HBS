// SPDX-License-Identifier: MPL-2.0
interface RuntimeUrlValue {
  protocol: string
  host: string
  hostname: string
  port: string
  pathname: string
  search: string
  username: string
  password: string
  hash: string
  toString(): string
}

interface RuntimeUrlConstructor {
  new(value: string): RuntimeUrlValue
}

/** Parse a URL without binding shared code to browser or Node ambient types. */
export function parseRuntimeUrl(value: string): RuntimeUrlValue | null {
  const Url = (globalThis as typeof globalThis & {
    URL?: RuntimeUrlConstructor
  }).URL
  if (!Url) return null
  try {
    return new Url(value)
  } catch {
    return null
  }
}
