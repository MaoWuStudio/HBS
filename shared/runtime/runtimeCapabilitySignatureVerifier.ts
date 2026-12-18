// SPDX-License-Identifier: MPL-2.0
import type { AssetEnvelope } from '../assets/assetContracts'
import type { RuntimeCapabilityProvenanceSignatureState, RuntimeCapabilityProvenanceSource, RuntimeCapabilityTrustLevel } from './runtimeCapability'
import { encodeUtf8 } from './utf8'

export const RUNTIME_CAPABILITY_SIGNATURE_VERIFIER_VERSION = '2026-06-02.runtime-capability-crypto-verifier.v0' as const
export const RUNTIME_CAPABILITY_MANIFEST_SIGNING_PAYLOAD_VERSION = '2026-06-02.runtime-capability-manifest-signing-payload.v0' as const

export type RuntimeCapabilityManifestDefaultSignatureState =
  | 'hash-only'
  | 'self-reported'
  | 'unsigned'

export type RuntimeCapabilitySignatureAlgorithm = 'rsa-sha256-pkcs1-v1_5'

export interface RuntimeCapabilityTrustedSignatureRoot {
  keyRef: string
  issuerRefs?: string[]
  trustLevel?: RuntimeCapabilityTrustLevel
  algorithm: RuntimeCapabilitySignatureAlgorithm
  modulusHex: string
  exponentHex: string
}

export interface RuntimeCapabilityManifestSignatureVerification {
  schemaVersion: typeof RUNTIME_CAPABILITY_SIGNATURE_VERIFIER_VERSION
  authority: 'main-verifier'
  signatureState: RuntimeCapabilityProvenanceSignatureState
  trustLevel: RuntimeCapabilityTrustLevel
  manifestRef: string
  manifestHashRef: string
  signatureRef?: string
  keyRef?: string
  issuerRef?: string
  verifiedAt?: string
  verifierRef: string
  reason: string
}

const DEFAULT_SIGNATURE_ALGORITHM: RuntimeCapabilitySignatureAlgorithm = 'rsa-sha256-pkcs1-v1_5'

const TRUSTED_SIGNATURE_ROOTS: RuntimeCapabilityTrustedSignatureRoot[] = [
  {
    keyRef: 'key:hbs-runtime-root',
    issuerRefs: ['issuer:hongbaoshu-runtime', 'issuer:hbs-runtime'],
    trustLevel: 'official',
    algorithm: DEFAULT_SIGNATURE_ALGORITHM,
    modulusHex: 'af57b644b57bb229d882fae6c11ed6b34e6b48f948774b74e356bd9a31330b576a61cad695d8717f56955ddc064d1c816f5c9262448637636b9293e837807c42069829821b8d81d83feb9c17b28c5dce7cadef1c26ff9eba9153a715de770c9ba3d375e9da7e90d84ef3b49609789537ea6948e354cd731b730bee721f8b3fbe9767dc75fcc976e106264fc39a28dfe95a39428294bae719d019dcb45540b93a11ec4df8506f6df1feb7d9b4eef73a1329dc76a87923e551309e42208bb0fa3c84568f979768e2a3943b1d8682f633c9032d65bf7eccab1d732de6092c2fc0c171807a579a986cd720a65b64799a2afcb06c9db2abd0a9d3172bff579591ded9',
    exponentHex: '010001',
  },
  {
    keyRef: 'key:hongbaoshu-runtime-root',
    issuerRefs: ['issuer:hongbaoshu-runtime', 'issuer:hbs-runtime'],
    trustLevel: 'official',
    algorithm: DEFAULT_SIGNATURE_ALGORITHM,
    modulusHex: 'af57b644b57bb229d882fae6c11ed6b34e6b48f948774b74e356bd9a31330b576a61cad695d8717f56955ddc064d1c816f5c9262448637636b9293e837807c42069829821b8d81d83feb9c17b28c5dce7cadef1c26ff9eba9153a715de770c9ba3d375e9da7e90d84ef3b49609789537ea6948e354cd731b730bee721f8b3fbe9767dc75fcc976e106264fc39a28dfe95a39428294bae719d019dcb45540b93a11ec4df8506f6df1feb7d9b4eef73a1329dc76a87923e551309e42208bb0fa3c84568f979768e2a3943b1d8682f633c9032d65bf7eccab1d732de6092c2fc0c171807a579a986cd720a65b64799a2afcb06c9db2abd0a9d3172bff579591ded9',
    exponentHex: '010001',
  },
]

const SIGNATURE_METADATA_KEYS = new Set([
  'runtimeSignature',
  'runtimeAuthenticity',
  'authenticity',
  'signature',
  'signatureAlgorithm',
  'algorithm',
  'signatureState',
  'state',
  'trustLevel',
  'signatureRef',
  'keyRef',
  'keyId',
  'issuerRef',
  'issuer',
  'verifiedAt',
  'manifestRef',
  'manifestHashRef',
  'signedManifestHashRef',
])

const SHA256_DER_PREFIX = '3031300d060960864801650304020105000420'
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
  0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
  0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

export function verifyRuntimeCapabilityManifestSignature(input: {
  asset: Pick<AssetEnvelope, 'id' | 'kind' | 'schemaVersion' | 'version' | 'name' | 'source' | 'scope' | 'enabled' | 'metadata' | 'updatedAt' | 'createdAt'>
  manifestPath?: string | null
  provenanceSource: RuntimeCapabilityProvenanceSource
  defaultSignatureState: RuntimeCapabilityManifestDefaultSignatureState
  observedAt?: string | null
  trustedRoots?: RuntimeCapabilityTrustedSignatureRoot[]
}): RuntimeCapabilityManifestSignatureVerification {
  const manifestHashRef = createRuntimeCapabilityManifestHashRef({
    asset: input.asset,
    manifestPath: input.manifestPath,
  })
  const claim = readSignatureClaim(input.asset.metadata)
  const claimedState = normalizeRuntimeCapabilityProvenanceSignatureState(claim.signatureState)
  const signatureAlgorithm = normalizeSignatureAlgorithm(claim.signatureAlgorithm ?? claim.algorithm)
  const rawSignature = normalizeRawSignature(claim.rawSignature)
  const signatureRef = normalizeRef(claim.signatureRef, 'signature')
    ?? (rawSignature ? hashRef('signature', rawSignature) : undefined)
  const keyRef = normalizeRef(claim.keyRef ?? claim.keyId, 'key')
    ?? (typeof claim.keyId === 'string' && claim.keyId.trim() ? hashRef('key', claim.keyId) : undefined)
  const issuerRef = normalizeRef(claim.issuerRef ?? claim.issuer, 'issuer')
    ?? (typeof claim.issuer === 'string' && claim.issuer.trim() ? hashRef('issuer', claim.issuer) : undefined)
  const signedManifestHashRef = normalizeManifestRef(claim.signedManifestHashRef ?? claim.manifestHashRef ?? claim.manifestRef)
  const verifiedAt = normalizeIsoString(claim.verifiedAt)
  const trustLevel = resolveTrustLevel({
    source: input.asset.source,
    claimedTrustLevel: claim.trustLevel,
    signatureState: claimedState,
  })
  const signatureState = resolveVerifierSignatureState({
    claimedState,
    defaultSignatureState: input.defaultSignatureState,
    signatureAlgorithm,
    rawSignature,
    signatureRef,
    keyRef,
    issuerRef,
    trustLevel,
    manifestHashRef,
    signedManifestHashRef,
    trustedRoots: input.trustedRoots ?? TRUSTED_SIGNATURE_ROOTS,
  })

  return withoutUndefined({
    schemaVersion: RUNTIME_CAPABILITY_SIGNATURE_VERIFIER_VERSION,
    authority: 'main-verifier' as const,
    signatureState,
    trustLevel: signatureState === 'invalid-signature' || signatureState === 'mismatch'
      ? 'untrusted'
      : trustLevel,
    manifestRef: manifestHashRef,
    manifestHashRef,
    signatureRef,
    keyRef,
    issuerRef,
    verifiedAt: signatureState === 'verified' || signatureState === 'valid-signature'
      ? verifiedAt ?? normalizeIsoString(input.observedAt) ?? normalizeIsoString(input.asset.updatedAt) ?? normalizeIsoString(input.asset.createdAt)
      : undefined,
    verifierRef: `verifier:${stableHash64([
      RUNTIME_CAPABILITY_SIGNATURE_VERIFIER_VERSION,
      input.provenanceSource,
      input.asset.kind,
      input.asset.id,
      manifestHashRef,
      signatureState,
      signatureRef ?? '',
      keyRef ?? '',
      issuerRef ?? '',
    ].join(':'))}`,
    reason: verifierReason(signatureState),
  })
}

export function createRuntimeCapabilityManifestHashRef(input: {
  asset: Pick<AssetEnvelope, 'id' | 'kind' | 'schemaVersion' | 'version' | 'name' | 'source' | 'scope' | 'enabled' | 'metadata' | 'updatedAt' | 'createdAt'>
  manifestPath?: string | null
}): string {
  return hashRef('manifest', stableJson({
    asset: sanitizeAssetForManifestHash(input.asset),
    manifestLocatorRef: input.manifestPath ? hashRef('manifest-locator', input.manifestPath) : null,
  }))
}

export function createRuntimeCapabilityManifestSigningPayload(input: {
  manifestHashRef: string
  keyRef: string
  issuerRef?: string
  algorithm?: RuntimeCapabilitySignatureAlgorithm
}): string {
  return stableJson({
    schemaVersion: RUNTIME_CAPABILITY_MANIFEST_SIGNING_PAYLOAD_VERSION,
    algorithm: input.algorithm ?? DEFAULT_SIGNATURE_ALGORITHM,
    manifestHashRef: input.manifestHashRef,
    keyRef: input.keyRef,
    issuerRef: input.issuerRef ?? null,
  })
}

function resolveVerifierSignatureState(input: {
  claimedState?: RuntimeCapabilityProvenanceSignatureState
  defaultSignatureState: RuntimeCapabilityManifestDefaultSignatureState
  signatureAlgorithm?: RuntimeCapabilitySignatureAlgorithm
  rawSignature?: string
  signatureRef?: string
  keyRef?: string
  issuerRef?: string
  trustLevel: RuntimeCapabilityTrustLevel
  manifestHashRef: string
  signedManifestHashRef?: string
  trustedRoots: RuntimeCapabilityTrustedSignatureRoot[]
}): RuntimeCapabilityProvenanceSignatureState {
  if (input.claimedState === 'invalid-signature') {
    return 'invalid-signature'
  }
  if (input.claimedState === 'mismatch') {
    return 'mismatch'
  }
  if (input.claimedState === 'unknown-key') {
    return 'unknown-key'
  }
  if (input.claimedState === 'unsigned') {
    return 'unsigned'
  }
  if (input.claimedState === 'valid-signature') {
    if (input.signedManifestHashRef && input.signedManifestHashRef !== input.manifestHashRef) {
      return 'mismatch'
    }
    const trustedRoot = findTrustedSignatureRoot({
      keyRef: input.keyRef,
      issuerRef: input.issuerRef,
      trustLevel: input.trustLevel,
      trustedRoots: input.trustedRoots,
    })
    if ((input.keyRef || input.issuerRef) && !trustedRoot) {
      return 'unknown-key'
    }
    if (!trustedRoot || !input.rawSignature || !input.signatureRef) {
      return 'valid-signature'
    }
    if (!input.signatureAlgorithm || input.signatureAlgorithm !== trustedRoot.algorithm) {
      return 'invalid-signature'
    }
    const signatureBytes = decodeSignatureBytes(input.rawSignature)
    if (!signatureBytes) {
      return 'invalid-signature'
    }
    const payload = createRuntimeCapabilityManifestSigningPayload({
      manifestHashRef: input.manifestHashRef,
      keyRef: trustedRoot.keyRef,
      issuerRef: input.issuerRef,
      algorithm: trustedRoot.algorithm,
    })
    return verifyRsaSha256Pkcs1v15(payload, signatureBytes, trustedRoot)
      ? 'verified'
      : 'invalid-signature'
  }
  if (input.claimedState === 'verified') {
    return 'self-reported'
  }
  if (input.claimedState === 'hash-only' || input.claimedState === 'self-reported' || input.claimedState === 'unknown') {
    return input.claimedState
  }
  return input.defaultSignatureState
}

function resolveTrustLevel(input: {
  source: AssetEnvelope['source']
  claimedTrustLevel?: unknown
  signatureState?: RuntimeCapabilityProvenanceSignatureState
}): RuntimeCapabilityTrustLevel {
  if (input.signatureState === 'invalid-signature' || input.signatureState === 'mismatch') {
    return 'untrusted'
  }
  const claimed = normalizeRuntimeCapabilityTrustLevel(input.claimedTrustLevel)
  if (claimed) return claimed
  if (input.source === 'official' || input.source === 'local' || input.source === 'community' || input.source === 'imported') {
    return input.source
  }
  return 'unknown'
}

function findTrustedSignatureRoot(input: {
  keyRef?: string
  issuerRef?: string
  trustLevel: RuntimeCapabilityTrustLevel
  trustedRoots: RuntimeCapabilityTrustedSignatureRoot[]
}): RuntimeCapabilityTrustedSignatureRoot | undefined {
  if (input.trustLevel === 'untrusted' || input.trustLevel === 'unknown' || input.trustLevel === 'external') {
    return undefined
  }
  return input.trustedRoots.find((root) => {
    const keyMatches = input.keyRef ? root.keyRef === input.keyRef : false
    const issuerMatches = input.issuerRef ? (root.issuerRefs ?? []).includes(input.issuerRef) : false
    if (input.keyRef && input.issuerRef) return keyMatches && issuerMatches
    return keyMatches || issuerMatches
  })
}

function verifierReason(state: RuntimeCapabilityProvenanceSignatureState): string {
  switch (state) {
    case 'verified':
      return 'Manifest signature was cryptographically verified by the main-side verifier and trusted root.'
    case 'valid-signature':
      return 'Manifest signature metadata is present but is not verified authority.'
    case 'invalid-signature':
      return 'Manifest signature failed verifier validation.'
    case 'unknown-key':
      return 'Manifest signature uses an unknown key.'
    case 'unsigned':
      return 'Manifest is unsigned and requires a main-authored user decision.'
    case 'hash-only':
      return 'Manifest is represented by a safe hash reference only.'
    case 'self-reported':
      return 'Manifest signature state is self-reported and cannot author authority.'
    case 'mismatch':
      return 'Manifest signature metadata does not match the registry snapshot.'
    case 'unknown':
      return 'Manifest signature state is unknown.'
  }
}

function readSignatureClaim(metadata: unknown): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {}
  const record = metadata as Record<string, unknown>
  const candidates = [
    record.runtimeSignature,
    record.runtimeAuthenticity,
    record.authenticity,
    record.signature,
  ]
  const nested = candidates.find((candidate) => candidate && typeof candidate === 'object' && !Array.isArray(candidate)) as Record<string, unknown> | undefined
  return {
    ...(nested ?? {}),
    signatureState: nested?.signatureState ?? nested?.state ?? record.signatureState,
    trustLevel: nested?.trustLevel ?? record.trustLevel,
    signatureAlgorithm: nested?.signatureAlgorithm ?? nested?.algorithm ?? record.signatureAlgorithm ?? record.algorithm,
    signatureRef: nested?.signatureRef ?? record.signatureRef,
    rawSignature: nested?.signature ?? record.signature,
    keyRef: nested?.keyRef ?? record.keyRef,
    keyId: nested?.keyId ?? record.keyId,
    issuerRef: nested?.issuerRef ?? record.issuerRef,
    issuer: nested?.issuer ?? record.issuer,
    verifiedAt: nested?.verifiedAt ?? record.verifiedAt,
    manifestRef: nested?.manifestRef ?? record.manifestRef,
    manifestHashRef: nested?.manifestHashRef ?? record.manifestHashRef,
    signedManifestHashRef: nested?.signedManifestHashRef ?? record.signedManifestHashRef,
  }
}

function sanitizeAssetForManifestHash(
  asset: Pick<AssetEnvelope, 'id' | 'kind' | 'schemaVersion' | 'version' | 'name' | 'source' | 'scope' | 'enabled' | 'metadata' | 'updatedAt' | 'createdAt'>,
): Record<string, unknown> {
  const sanitized = {
    ...(asset as Record<string, unknown>),
    metadata: sanitizeManifestMetadataForHash(asset.metadata),
  }
  return withoutUndefined(sanitized)
}

function sanitizeManifestMetadataForHash(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeManifestMetadataForHash)
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  const record = value as Record<string, unknown>
  const sanitized: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    if (SIGNATURE_METADATA_KEYS.has(key)) continue
    sanitized[key] = sanitizeManifestMetadataForHash(record[key])
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined
}

function normalizeRuntimeCapabilityProvenanceSignatureState(value: unknown): RuntimeCapabilityProvenanceSignatureState | undefined {
  return value === 'verified'
    || value === 'valid-signature'
    || value === 'invalid-signature'
    || value === 'unknown-key'
    || value === 'hash-only'
    || value === 'self-reported'
    || value === 'unsigned'
    || value === 'mismatch'
    || value === 'unknown'
    ? value
    : undefined
}

function normalizeRuntimeCapabilityTrustLevel(value: unknown): RuntimeCapabilityTrustLevel | undefined {
  return value === 'builtin'
    || value === 'official'
    || value === 'local'
    || value === 'workspace'
    || value === 'community'
    || value === 'imported'
    || value === 'external'
    || value === 'untrusted'
    || value === 'unknown'
    ? value
    : undefined
}

function normalizeSignatureAlgorithm(value: unknown): RuntimeCapabilitySignatureAlgorithm | undefined {
  return value === 'rsa-sha256-pkcs1-v1_5' || value === 'RS256'
    ? 'rsa-sha256-pkcs1-v1_5'
    : undefined
}

function normalizeRef(value: unknown, prefix: 'signature' | 'key' | 'issuer'): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (new RegExp(`^${prefix}:[a-zA-Z0-9_.:-]{1,120}$`).test(trimmed)) {
    return trimmed
  }
  if (new RegExp(`^${prefix}-[a-zA-Z0-9_-]+:[0-9a-f]{8,64}$`).test(trimmed)) {
    return trimmed
  }
  return undefined
}

function normalizeManifestRef(value: unknown): string | undefined {
  return typeof value === 'string' && /^manifest-fnv1a64:[0-9a-f]{16}$/.test(value.trim())
    ? value.trim()
    : undefined
}

function normalizeRawSignature(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value.trim()
    : undefined
}

function normalizeIsoString(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

function verifyRsaSha256Pkcs1v15(
  payload: string,
  signature: Uint8Array,
  root: RuntimeCapabilityTrustedSignatureRoot,
): boolean {
  const modulus = hexToBigInt(root.modulusHex)
  const exponent = hexToBigInt(root.exponentHex)
  if (modulus <= 0n || exponent <= 0n) return false
  const signatureValue = bytesToBigInt(signature)
  if (signatureValue <= 0n || signatureValue >= modulus) return false
  const modulusLength = Math.ceil(root.modulusHex.length / 2)
  const decoded = bigIntToBytes(modPow(signatureValue, exponent, modulus), modulusLength)
  const digestInfo = concatBytes(hexToBytes(SHA256_DER_PREFIX), sha256Bytes(payload))
  if (decoded.length !== modulusLength || decoded[0] !== 0x00 || decoded[1] !== 0x01) return false
  const separator = decoded.indexOf(0x00, 2)
  if (separator < 10) return false
  for (let index = 2; index < separator; index += 1) {
    if (decoded[index] !== 0xff) return false
  }
  const actualDigestInfo = decoded.slice(separator + 1)
  return bytesEqual(actualDigestInfo, digestInfo)
}

function decodeSignatureBytes(value: string): Uint8Array | undefined {
  const signature = value.trim().replace(/^rsa-sha256-pkcs1-v1_5:/i, '')
  if (/^[0-9a-f]+$/i.test(signature) && signature.length % 2 === 0) {
    return hexToBytes(signature)
  }
  return base64ToBytes(signature)
}

function base64ToBytes(value: string): Uint8Array | undefined {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) return undefined
  const unpadded = normalized.replace(/=+$/, '')
  if (unpadded.length % 4 === 1) return undefined
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const output = new Uint8Array(Math.floor((unpadded.length * 6) / 8))
  let accumulator = 0
  let bits = 0
  let offset = 0
  for (const character of unpadded) {
    const digit = alphabet.indexOf(character)
    if (digit < 0) return undefined
    accumulator = (accumulator << 6) | digit
    bits += 6
    if (bits >= 8) {
      bits -= 8
      output[offset++] = (accumulator >> bits) & 0xff
      accumulator &= bits === 0 ? 0 : (1 << bits) - 1
    }
  }
  return output
}

function sha256Bytes(input: string): Uint8Array {
  const bytes = encodeUtf8(input)
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64
  const data = new Uint8Array(paddedLength)
  data.set(bytes)
  data[bytes.length] = 0x80
  const bitLength = bytes.length * 8
  const view = new DataView(data.buffer)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false)
  view.setUint32(paddedLength - 4, bitLength >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const words = new Uint32Array(64)

  for (let offset = 0; offset < data.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = view.getUint32(offset + index * 4, false)
    }
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotateRight(words[index - 15], 7) ^ rotateRight(words[index - 15], 18) ^ (words[index - 15] >>> 3)
      const s1 = rotateRight(words[index - 2], 17) ^ rotateRight(words[index - 2], 19) ^ (words[index - 2] >>> 10)
      words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7

    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + SHA256_K[index] + words[index]) >>> 0
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return concatBytes(
    uint32ToBytes(h0),
    uint32ToBytes(h1),
    uint32ToBytes(h2),
    uint32ToBytes(h3),
    uint32ToBytes(h4),
    uint32ToBytes(h5),
    uint32ToBytes(h6),
    uint32ToBytes(h7),
  )
}

function rotateRight(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift))
}

function uint32ToBytes(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ])
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n
  let currentBase = base % modulus
  let currentExponent = exponent
  while (currentExponent > 0n) {
    if (currentExponent & 1n) {
      result = (result * currentBase) % modulus
    }
    currentExponent >>= 1n
    currentBase = (currentBase * currentBase) % modulus
  }
  return result
}

function hexToBytes(value: string): Uint8Array {
  const normalized = value.trim().replace(/^0x/i, '')
  const bytes = new Uint8Array(Math.ceil(normalized.length / 2))
  for (let index = 0; index < bytes.length; index += 1) {
    const start = normalized.length % 2 === 1 && index === 0 ? 0 : index * 2 - (normalized.length % 2 === 1 ? 1 : 0)
    const end = start + (normalized.length % 2 === 1 && index === 0 ? 1 : 2)
    bytes[index] = Number.parseInt(normalized.slice(start, end), 16)
  }
  return bytes
}

function hexToBigInt(value: string): bigint {
  const normalized = value.trim().replace(/^0x/i, '')
  return normalized ? BigInt(`0x${normalized}`) : 0n
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n
  for (const byte of bytes) {
    value = (value << 8n) + BigInt(byte)
  }
  return value
}

function bigIntToBytes(value: bigint, length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  let current = value
  for (let index = length - 1; index >= 0; index -= 1) {
    bytes[index] = Number(current & 0xffn)
    current >>= 8n
  }
  return bytes
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const totalLength = parts.reduce((sum, part) => sum + part.length, 0)
  const result = new Uint8Array(totalLength)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index += 1) {
    diff |= left[index] ^ right[index]
  }
  return diff === 0
}

function hashRef(prefix: string, value: string): string {
  return `${prefix}-fnv1a64:${stableHash64(value)}`
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function stableHash64(value: string): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  for (let i = 0; i < value.length; i += 1) {
    hash ^= BigInt(value.charCodeAt(i))
    hash = (hash * prime) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, '0')
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) {
      delete value[key]
    }
  }
  return value
}
