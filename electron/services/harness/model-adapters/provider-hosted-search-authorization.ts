// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { serializeCanonicalJson, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import type { ToolExecutionPlan } from '@shared/tools/toolExecutionPlan'
import type { ProviderHostedSearchAuthorizationMetadata } from '@shared/providers/providerHostedSearchAuthorization'
import type { SessionPermissionProfileSelectionResolution } from '../../tools/permissions/session-permission-profile-state'
import { revalidateHbsSessionSecurityInstanceSnapshot, type HbsSessionSecurityInstanceSnapshot } from '../../tools/permissions/session-security-instance'

interface HostedSearchAdmission {
  readonly sessionId: string
  readonly permissionSelection?: SessionPermissionProfileSelectionResolution
  readonly sessionSecurityInstance?: Readonly<HbsSessionSecurityInstanceSnapshot>
}

/** Remote delegation needs a valid session and permission selection, not a local executor or workspace. */
export function isProviderHostedSearchAdmissionReady(input: HostedSearchAdmission): boolean {
  return input.permissionSelection?.status === 'ready'
    && input.permissionSelection.selection.sessionId === input.sessionId
    && Boolean(input.sessionSecurityInstance
      && revalidateHbsSessionSecurityInstanceSnapshot(input.sessionSecurityInstance, input.sessionId))
}

function authorizationError(): Error {
  return Object.assign(new Error('Provider search authorization is no longer valid for this request. Search settings or session permissions changed; start a new turn with the current choice.'), { code: 'provider_hosted_search_authorization_revoked' })
}

/**
 * An in-process Host closure is the authority. The returned JSON record is only
 * an audit projection; passing it back from Renderer or Core grants nothing.
 */
export function issueProviderHostedSearchAuthorization(input: HostedSearchAdmission & Readonly<{
  turnId: string | undefined
  provider: string
  model?: string
  endpoint: string | undefined
  plan: ToolExecutionPlan
  toolSelectionSource: string
  isCurrent(): boolean
}>): Readonly<{
  metadata: ProviderHostedSearchAuthorizationMetadata
  assertRequest(request: Readonly<HarnessModelRequest>): void
}> | undefined {
  if (input.plan.hostedSelections.length === 0) return undefined
  if (!isProviderHostedSearchAdmissionReady(input)
    || !input.plan.search.permitted || input.plan.search.route !== 'hosted'
    || (input.plan.preference !== 'auto' && input.plan.preference !== 'provider')
    || !input.isCurrent()) throw authorizationError()
  const selected = input.plan.hostedSelections[0]!
  const permission = input.permissionSelection!
  if (permission.status !== 'ready' || !permission.selection.profileDigest || !permission.selection.compilerVersion || !input.turnId || !input.endpoint) throw authorizationError()
  const endpoint = new URL(input.endpoint)
  endpoint.username = ''; endpoint.password = ''; endpoint.search = ''; endpoint.hash = ''
  const metadata: ProviderHostedSearchAuthorizationMetadata = Object.freeze({
    schemaVersion: '2026-09-10.provider-hosted-search-authorization.v1',
    authorizationId: randomUUID(), sessionId: input.sessionId, turnId: input.turnId,
    provider: input.provider, ...(input.model === undefined ? {} : { model: input.model }),
    endpoint: endpoint.toString(), endpointDigest: `sha256:${createHash('sha256').update(input.endpoint).digest('hex')}`,
    capability: 'web.search', profileId: selected.profileId, compatibility: selected.compatibility, options: Object.freeze({}),
    policyVersion: `provider-query-delegation-v1/${permission.selection.compilerVersion}`,
    permissionProfileId: permission.selection.profileId,
    permissionProfileDigest: permission.selection.profileDigest,
    preference: input.plan.preference, selectionSource: 'session',
    toolSelectionSource: input.toolSelectionSource, selectionReason: input.plan.search.reason,
    queryReview: 'provider-delegated',
  })
  return Object.freeze({
    metadata,
    assertRequest(request: Readonly<HarnessModelRequest>) {
      if (request.signal.aborted || !input.isCurrent()
        || !isProviderHostedSearchAdmissionReady(input)
        || request.sessionId !== input.sessionId || request.turnId !== input.turnId
        || request.modelId !== input.model) throw authorizationError()
      const tools = request.hostedTools ?? []
      if (tools.length !== input.plan.hostedSelections.length || tools.some((tool, index) => {
        const expected = input.plan.hostedSelections[index]!
        return tool.capability !== expected.capability || tool.profileId !== expected.profileId
          || serializeCanonicalJson((tool.options ?? {}) as JsonObject) !== serializeCanonicalJson((expected.options ?? {}) as JsonObject)
      })) throw authorizationError()
    },
  })
}
