// SPDX-License-Identifier: MPL-2.0
export const NATIVE_RUNTIME_TOOL_NAME_MAX_LENGTH = 64
export const NATIVE_BUILTIN_RUNTIME_TOOL_NAME_MAX_LENGTH = 32
export const NATIVE_MCP_RUNTIME_TOOL_NAME_PREFIX = 'mcp__'

const PROVIDER_SAFE_NATIVE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]+$/

export interface NativeRuntimeToolNameInput {
  toolName: string
  capabilityId: string
}

export interface NativeMcpRuntimeToolNameInput extends NativeRuntimeToolNameInput {
  serverId: string
}

export interface NativeMcpRuntimeToolNameProjection {
  input: NativeMcpRuntimeToolNameInput
  name: string
}

export function sanitizeNativeRuntimeToolNameSegment(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
}

export function createNativeRuntimeToolName(
  input: NativeRuntimeToolNameInput,
  seen?: Set<string>,
): string {
  const base = sanitizeNativeRuntimeToolNameSegment(input.toolName) || 'capability'
  return createUniqueNativeRuntimeToolName(
    base,
    input.capabilityId,
    NATIVE_BUILTIN_RUNTIME_TOOL_NAME_MAX_LENGTH,
    seen,
  )
}

export function createNativeMcpRuntimeToolName(
  input: NativeMcpRuntimeToolNameInput,
  seen?: Set<string>,
): string {
  return createNativeMcpRuntimeToolNames([input], seen)[0]!.name
}

type NativeMcpRuntimeToolNameCandidate = {
  input: NativeMcpRuntimeToolNameInput
  rawNamespaceIdentity: string
  rawToolIdentity: string
  callableNamespace: string
  callableName: string
}

const NATIVE_MCP_RUNTIME_TOOL_NAME_DELIMITER = '__'
const NATIVE_MCP_RUNTIME_TOOL_NAME_HASH_LENGTH = 12

/**
 * Mirrors Codex MCP model-name normalization while retaining each raw input for
 * Host routing. Exact duplicate raw server/tool identities are skipped, just as
 * the fixed MCP catalog skips duplicate protocol tools.
 */
export function createNativeMcpRuntimeToolNames(
  inputs: readonly NativeMcpRuntimeToolNameInput[],
  seen?: Set<string>,
): NativeMcpRuntimeToolNameProjection[] {
  const seenRawNames = new Set<string>()
  const candidates: NativeMcpRuntimeToolNameCandidate[] = []
  for (const input of inputs) {
    const rawNamespaceIdentity = `${input.serverId}\0${input.serverId}\0`
    const rawToolIdentity = `${rawNamespaceIdentity}\0${input.toolName}\0${input.toolName}`
    if (seenRawNames.has(rawToolIdentity)) continue
    seenRawNames.add(rawToolIdentity)
    candidates.push({
      input,
      rawNamespaceIdentity,
      rawToolIdentity,
      callableNamespace: `${NATIVE_MCP_RUNTIME_TOOL_NAME_PREFIX}${sanitizeMcpToolName(input.serverId)}`,
      callableName: sanitizeMcpToolName(input.toolName),
    })
  }

  const namespaceIdentities = new Map<string, Set<string>>()
  for (const candidate of candidates) {
    const identities = namespaceIdentities.get(candidate.callableNamespace) ?? new Set<string>()
    identities.add(candidate.rawNamespaceIdentity)
    namespaceIdentities.set(candidate.callableNamespace, identities)
  }
  for (const candidate of candidates) {
    if ((namespaceIdentities.get(candidate.callableNamespace)?.size ?? 0) > 1) {
      candidate.callableNamespace = appendMcpNamespaceHashSuffix(
        candidate.callableNamespace,
        candidate.rawNamespaceIdentity,
      )
    }
  }

  const toolIdentities = new Map<string, Map<string, Set<string>>>()
  for (const candidate of candidates) {
    const tools = toolIdentities.get(candidate.callableNamespace) ?? new Map<string, Set<string>>()
    const identities = tools.get(candidate.callableName) ?? new Set<string>()
    identities.add(candidate.rawToolIdentity)
    tools.set(candidate.callableName, identities)
    toolIdentities.set(candidate.callableNamespace, tools)
  }
  for (const candidate of candidates) {
    if (
      (toolIdentities
        .get(candidate.callableNamespace)
        ?.get(candidate.callableName)
        ?.size ?? 0) > 1
    ) {
      candidate.callableName = appendMcpHashSuffix(
        candidate.callableName,
        candidate.rawToolIdentity,
      )
    }
  }

  candidates.sort((left, right) => compareUtf8(left.rawToolIdentity, right.rawToolIdentity))
  const usedPartNames = new Set<string>()
  const usedProviderNames = seen ?? new Set<string>()
  return candidates.map((candidate) => {
    const [callableNamespace, callableName] = uniqueMcpCallableParts(
      candidate.callableNamespace,
      candidate.callableName,
      candidate.rawToolIdentity,
      usedPartNames,
      usedProviderNames,
    )
    const name = `${callableNamespace}${NATIVE_MCP_RUNTIME_TOOL_NAME_DELIMITER}${callableName}`
    usedProviderNames.add(name)
    return { input: candidate.input, name }
  })
}

function sanitizeMcpToolName(value: string): string {
  let sanitized = ''
  for (const character of value) {
    sanitized += /^[a-zA-Z0-9_]$/u.test(character) ? character : '_'
  }
  return sanitized || '_'
}

function appendMcpHashSuffix(value: string, rawIdentity: string) {
  return `${value}_${sha1Hex(rawIdentity).slice(0, NATIVE_MCP_RUNTIME_TOOL_NAME_HASH_LENGTH)}`
}

function appendMcpNamespaceHashSuffix(namespace: string, rawIdentity: string) {
  if (namespace.endsWith(NATIVE_MCP_RUNTIME_TOOL_NAME_DELIMITER)) {
    return `${namespace.slice(0, -NATIVE_MCP_RUNTIME_TOOL_NAME_DELIMITER.length)}`
      + `${appendMcpHashSuffix('', rawIdentity)}${NATIVE_MCP_RUNTIME_TOOL_NAME_DELIMITER}`
  }
  return appendMcpHashSuffix(namespace, rawIdentity)
}

function fitMcpCallablePartsWithHash(
  namespace: string,
  toolName: string,
  rawIdentity: string,
): [string, string] {
  const suffix = `_${sha1Hex(rawIdentity).slice(0, NATIVE_MCP_RUNTIME_TOOL_NAME_HASH_LENGTH)}`
  const reservedLength = NATIVE_MCP_RUNTIME_TOOL_NAME_DELIMITER.length
  const maxToolLength = Math.max(
    0,
    NATIVE_RUNTIME_TOOL_NAME_MAX_LENGTH - namespace.length - reservedLength,
  )
  if (maxToolLength >= suffix.length) {
    return [
      namespace,
      `${toolName.slice(0, maxToolLength - suffix.length)}${suffix}`,
    ]
  }

  const maxNamespaceLength = Math.max(
    0,
    NATIVE_RUNTIME_TOOL_NAME_MAX_LENGTH - suffix.length - reservedLength,
  )
  return [namespace.slice(0, maxNamespaceLength), suffix]
}

function uniqueMcpCallableParts(
  namespace: string,
  toolName: string,
  rawIdentity: string,
  usedPartNames: Set<string>,
  usedProviderNames: Set<string>,
): [string, string] {
  const providerName = `${namespace}${NATIVE_MCP_RUNTIME_TOOL_NAME_DELIMITER}${toolName}`
  const partName = `${namespace}${toolName}`
  if (
    providerName.length <= NATIVE_RUNTIME_TOOL_NAME_MAX_LENGTH
    && !usedPartNames.has(partName)
    && !usedProviderNames.has(providerName)
  ) {
    usedPartNames.add(partName)
    return [namespace, toolName]
  }

  let attempt = 0
  while (true) {
    const hashInput = attempt === 0 ? rawIdentity : `${rawIdentity}\0${attempt}`
    const fitted = fitMcpCallablePartsWithHash(namespace, toolName, hashInput)
    const fittedPartName = `${fitted[0]}${fitted[1]}`
    const fittedProviderName = `${fitted[0]}${NATIVE_MCP_RUNTIME_TOOL_NAME_DELIMITER}${fitted[1]}`
    if (!usedPartNames.has(fittedPartName) && !usedProviderNames.has(fittedProviderName)) {
      usedPartNames.add(fittedPartName)
      return fitted
    }
    attempt += 1
  }
}

function compareUtf8(left: string, right: string) {
  const leftBytes = utf8Bytes(left)
  const rightBytes = utf8Bytes(right)
  const length = Math.min(leftBytes.length, rightBytes.length)
  for (let index = 0; index < length; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!
    if (difference !== 0) return difference
  }
  return leftBytes.length - rightBytes.length
}

function utf8Bytes(value: string): number[] {
  const bytes: number[] = []
  for (let index = 0; index < value.length; index += 1) {
    let codePoint = value.charCodeAt(index)
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const low = value.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + low - 0xdc00
        index += 1
      } else {
        codePoint = 0xfffd
      }
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      codePoint = 0xfffd
    }

    if (codePoint <= 0x7f) {
      bytes.push(codePoint)
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >>> 6), 0x80 | (codePoint & 0x3f))
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >>> 12),
        0x80 | ((codePoint >>> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      )
    } else {
      bytes.push(
        0xf0 | (codePoint >>> 18),
        0x80 | ((codePoint >>> 12) & 0x3f),
        0x80 | ((codePoint >>> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      )
    }
  }
  return bytes
}

function rotateLeft(value: number, bits: number) {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0
}

function sha1Hex(value: string) {
  const bytes = utf8Bytes(value)
  const bitLength = bytes.length * 8
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  const highBitLength = Math.floor(bitLength / 0x1_0000_0000)
  const lowBitLength = bitLength >>> 0
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((highBitLength >>> shift) & 0xff)
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((lowBitLength >>> shift) & 0xff)

  let h0 = 0x67452301
  let h1 = 0xefcdab89
  let h2 = 0x98badcfe
  let h3 = 0x10325476
  let h4 = 0xc3d2e1f0
  const words = new Uint32Array(80)
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      const wordOffset = offset + index * 4
      words[index] = (
        (bytes[wordOffset]! << 24)
        | (bytes[wordOffset + 1]! << 16)
        | (bytes[wordOffset + 2]! << 8)
        | bytes[wordOffset + 3]!
      ) >>> 0
    }
    for (let index = 16; index < 80; index += 1) {
      words[index] = rotateLeft(
        words[index - 3]! ^ words[index - 8]! ^ words[index - 14]! ^ words[index - 16]!,
        1,
      )
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    for (let index = 0; index < 80; index += 1) {
      let f: number
      let k: number
      if (index < 20) {
        f = (b & c) | (~b & d)
        k = 0x5a827999
      } else if (index < 40) {
        f = b ^ c ^ d
        k = 0x6ed9eba1
      } else if (index < 60) {
        f = (b & c) | (b & d) | (c & d)
        k = 0x8f1bbcdc
      } else {
        f = b ^ c ^ d
        k = 0xca62c1d6
      }
      const temporary = (rotateLeft(a, 5) + f + e + k + words[index]!) >>> 0
      e = d
      d = c
      c = rotateLeft(b, 30)
      b = a
      a = temporary
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
  }
  return [h0, h1, h2, h3, h4]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('')
}

function createUniqueNativeRuntimeToolName(
  base: string,
  capabilityId: string,
  maxLength: number,
  seen?: Set<string>,
): string {
  let candidate = base.slice(0, maxLength)
  if (!seen) {
    return candidate
  }
  if (!seen.has(candidate)) {
    seen.add(candidate)
    return candidate
  }

  let collisionIndex = 0
  do {
    const hashInput = collisionIndex === 0 ? capabilityId : `${capabilityId}:${collisionIndex}`
    const suffix = `_${shortToolNameHash(hashInput)}`
    candidate = `${base.slice(0, Math.max(1, maxLength - suffix.length))}${suffix}`
    collisionIndex += 1
  } while (seen.has(candidate))
  seen.add(candidate)
  return candidate
}

export function createNativeBuiltinRuntimeToolName(toolName: string, seen?: Set<string>): string {
  return createNativeRuntimeToolName({
    toolName,
    capabilityId: `builtin:${toolName}`,
  }, seen)
}

export function isNativeRuntimeToolName(value: string): boolean {
  const normalized = value.trim()
  if (
    !normalized
    || normalized.length > NATIVE_RUNTIME_TOOL_NAME_MAX_LENGTH
    || normalized.startsWith('hbs_')
    || !PROVIDER_SAFE_NATIVE_TOOL_NAME_RE.test(normalized)
  ) {
    return false
  }
  if (normalized.startsWith(NATIVE_MCP_RUNTIME_TOOL_NAME_PREFIX)) {
    const [server, tool] = normalized.slice(NATIVE_MCP_RUNTIME_TOOL_NAME_PREFIX.length).split('__')
    return Boolean(server && tool)
  }
  return normalized.length <= NATIVE_BUILTIN_RUNTIME_TOOL_NAME_MAX_LENGTH
}

function shortToolNameHash(value: string) {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0
  }
  return Math.abs(hash).toString(36).slice(0, 6)
}
