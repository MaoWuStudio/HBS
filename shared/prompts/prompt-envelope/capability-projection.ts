// SPDX-License-Identifier: MPL-2.0
import { hashText, stableJson } from './hash'
import type {
  CapabilityContractDelta,
  CapabilityContractSegment,
  CapabilityDigest,
  CapabilityDigestDomain,
  CapabilityDigestProjectionInput,
  CapabilityDomainId,
} from './types'

export function projectCapabilityDigest(input: CapabilityDigestProjectionInput): CapabilityDigest {
  const domains = normalizeCapabilityDomains(input.domains)
  const protocols = normalizeCapabilityProtocols(input.protocols)
  const digestBody = {
    domains,
    protocols,
  }
  const digestHash = hashText(stableJson(digestBody))

  return {
    fingerprint: {
      activeDomainCount: domains.length,
      digestHash,
    },
    domains,
    protocols,
  }
}

export function projectCapabilityContractSegment(
  input: CapabilityDigestProjectionInput,
  previousDigest?: CapabilityDigest | null,
): CapabilityContractSegment | null {
  const digest = projectCapabilityDigest(input)
  if (!previousDigest) {
    return {
      mode: 'full',
      full: digest,
    }
  }

  if (previousDigest.fingerprint.digestHash === digest.fingerprint.digestHash) {
    return null
  }

  return {
    mode: 'delta',
    fromDigestHash: previousDigest.fingerprint.digestHash,
    digestHash: digest.fingerprint.digestHash,
    delta: diffCapabilityDigests(previousDigest, digest),
  }
}

export function formatCapabilityContractSegment(segment: CapabilityContractSegment | null): string | undefined {
  if (!segment) {
    return undefined
  }
  if (segment.mode === 'delta') {
    return formatCapabilityDelta(segment)
  }
  const digest = segment.full
  return [
    `[Capability Contract v1 | digest=${digest.fingerprint.digestHash}]`,
    `Domains=${digest.fingerprint.activeDomainCount}`,
    '',
    ...digest.domains.map(formatCapabilityDomain),
    '',
    `Schemas via ${digest.protocols.schemaSource}.`,
    '[/Capability Contract]',
  ].join('\n')
}

function formatCapabilityDelta(segment: Extract<CapabilityContractSegment, { mode: 'delta' }>): string {
  const lines = [
    `[Capability Contract v1 | delta ${segment.fromDigestHash}->${segment.digestHash}]`,
  ]
  const delta = segment.delta
  if (delta.addedDomains?.length) {
    lines.push(`Added: ${delta.addedDomains.map((domain) => domain.id).join(', ')}`)
  }
  if (delta.changedDomains?.length) {
    lines.push(`Changed: ${delta.changedDomains.map((domain) => domain.id).join(', ')}`)
  }
  if (delta.removedDomainIds?.length) {
    lines.push(`Removed: ${delta.removedDomainIds.join(', ')}`)
  }
  if (delta.protocolsChanged) {
    lines.push(`Schemas via ${delta.protocolsChanged.schemaSource}.`)
  }
  lines.push('[/Capability Contract]')
  return lines.join('\n')
}

function formatCapabilityDomain(domain: CapabilityDigestDomain): string {
  const guard = domain.guardrails?.length ? ` guard: ${domain.guardrails.join('; ')}` : ''
  return `${domain.id.padEnd(8)} ${domain.riskClass.padEnd(7)} tools=${domain.activeToolCount}${guard}`
}

function diffCapabilityDigests(previous: CapabilityDigest, next: CapabilityDigest): CapabilityContractDelta {
  const previousDomains = new Map(previous.domains.map((domain) => [domain.id, domain]))
  const nextDomains = new Map(next.domains.map((domain) => [domain.id, domain]))
  const addedDomains: CapabilityDigestDomain[] = []
  const removedDomainIds: CapabilityDomainId[] = []
  const changedDomains: CapabilityDigestDomain[] = []

  for (const domain of next.domains) {
    const previousDomain = previousDomains.get(domain.id)
    if (!previousDomain) {
      addedDomains.push(domain)
      continue
    }
    if (stableJson(previousDomain) !== stableJson(domain)) {
      changedDomains.push(domain)
    }
  }

  for (const domain of previous.domains) {
    if (!nextDomains.has(domain.id)) {
      removedDomainIds.push(domain.id)
    }
  }

  return {
    ...(addedDomains.length ? { addedDomains } : {}),
    ...(removedDomainIds.length ? { removedDomainIds } : {}),
    ...(changedDomains.length ? { changedDomains } : {}),
    ...(stableJson(previous.protocols) !== stableJson(next.protocols)
      ? { protocolsChanged: next.protocols }
      : {}),
  }
}

function normalizeCapabilityDomains(domains: CapabilityDigestDomain[]): CapabilityDigestDomain[] {
  const seen = new Set<string>()
  return domains
    .map((domain) => ({
      ...domain,
      summary: domain.summary.trim(),
      activeToolCount: Math.max(0, Math.trunc(domain.activeToolCount)),
      ...normalizeGuardrails(domain.guardrails),
    }))
    .map((domain) => {
      if (seen.has(domain.id)) {
        throw new Error(`Duplicate CapabilityDigest domain id: ${domain.id}`)
      }
      seen.add(domain.id)
      return domain
    })
    .sort((left, right) => left.id.localeCompare(right.id))
}

function normalizeCapabilityProtocols(protocols: CapabilityDigest['protocols']): CapabilityDigest['protocols'] {
  return {
    schemaSource: protocols.schemaSource,
    ...(protocols.contractDocRef?.trim() ? { contractDocRef: protocols.contractDocRef.trim() } : {}),
  }
}

function normalizeGuardrails(guardrails: string[] | undefined): Pick<CapabilityDigestDomain, 'guardrails'> {
  const normalized = [...new Set((guardrails ?? []).map((guardrail) => guardrail.trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right))
  return normalized.length ? { guardrails: normalized } : {}
}
