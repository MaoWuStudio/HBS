// SPDX-License-Identifier: MPL-2.0
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { randomUUID } from 'node:crypto'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { storedAuxiliarySettings } from '../../config/stored-capability-routes'
import { getDb, getSessionById, getSessionSecurityInstanceId } from '../../persistence/database/app-database'
import { modelAccessPlan, type ModelPurpose } from '../../providers/catalog/agent-model-access'
import { readModelDirectory } from '../../providers/catalog/model-directory'
import { currentHumanToolApprovalHost } from '../permissions/human-tool-approval-host'
import { isHbsFullAccessTurn, revalidateHbsTurnPermissionStateFilesystem, type HbsTurnPermissionState } from '../permissions/turn-permission-state'
import { fingerprint, imageJournal } from './image-journal'

type TransferSource = { name: string; digest: string }
type TransferTarget = { channelId: string; model: string; credentialId?: string | undefined; endpoint?: string | undefined; purpose: ModelPurpose; operation?: string | undefined }
type Options = {
  permissionState: HbsTurnPermissionState
  signal?: AbortSignal | undefined
  waitForUser?: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined
  current: () => boolean
}

const remembered = new WeakMap<HbsTurnPermissionState, Set<string>>()
function routeStamp(config: AppConfig, metadata: Record<string, unknown>, channelId: string) {
  // Do not store credentials or request URLs. Detect account, endpoint and policy changes during approval.
  return fingerprint(JSON.stringify([config.providers[channelId], config.auxiliaryRouting, config.agentProfiles,
    config.imageGenerationSettings, config.videoGenerationSettings, config.model3dGenerationSettings,
    metadata.agentProfileId, metadata.workspaceSlot, metadata.extensionInstallationId, metadata.extensionAgentScope,
    metadata.secretaryRoleId, metadata.model, metadata.apiProvider, metadata.generationDefaults,
    metadata.imageGenerationExecution, metadata.videoGenerationExecution, metadata.model3dGenerationExecution]))
}

export function createImageTransfer(config: AppConfig, metadata: Record<string, unknown>, options: Options) {
  const { permissionState, signal } = options
  const { sessionId, turnId, sessionSecurityInstanceDigest } = permissionState
  const instance = getSessionSecurityInstanceId(sessionId)
  if (!instance) throw new Error('image_transfer_session_unavailable')
  const journal = imageJournal(getDb(), sessionId, instance)
  const initial = new Map(Object.keys(config.providers).map(id => [id, routeStamp(config, metadata, id)]))
  const routes = storedAuxiliarySettings(config.auxiliaryRouting)
  function bind(target: TransferTarget) {
    const { channelId, purpose, model } = target
    const stamp = initial.get(channelId) ?? routeStamp(config, metadata, channelId)
    const check = () => {
      signal?.throwIfAborted()
      const active = getSessionById(sessionId)
      if (!active || !options.current() || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
        || getSessionSecurityInstanceId(sessionId) !== instance
        || routeStamp(loadConfig(), active.metadata ?? {}, channelId) !== stamp)
        throw new Error('image_transfer_context_changed')
    }
    check()
    const plan = modelAccessPlan(routes, metadata, purpose)
    const local = !!config.providers[channelId]?.localRuntime && readModelDirectory(config, channelId).some(row =>
      row.model === model && row.available && row.source === 'local')
    if (plan.reason === 'disabled' || plan.localOnly && !local) throw new Error('image_transfer_local_only_or_disabled')
    const address = target.endpoint ?? resolveProviderRouteBaseUrl(channelId, config.providers[channelId]?.baseUrl)
    const endpoint = fingerprint(JSON.stringify([channelId, address ?? 'default']))
    return { check, endpoint, local, localOnly: plan.localOnly, address }
  }
  async function authorize(target: TransferTarget, files: TransferSource[], reread: () => Promise<TransferSource[]>) {
    const { channelId, model, purpose, operation } = target
    const { check, endpoint, local, localOnly, address } = bind(target)
    if (!files.length) return { check, endpoint, localOnly }
    const origins = files.map(file => journal.origin(file.digest))
    if (!local && origins.some(origin => origin?.localOnly)) throw new Error('image_transfer_local_only')
    // Full access skips the decision. Source, destination and local-only checks still apply.
    const confirm = !local && !isHbsFullAccessTurn(permissionState)
      && origins.some(origin => origin?.channel !== channelId || origin?.endpoint !== endpoint)
    const key = fingerprint(JSON.stringify([instance, sessionSecurityInstanceDigest, permissionState.profileDigest,
      permissionState.workspaceId, target.credentialId, files, origins, endpoint, channelId, model, purpose, operation, initial.get(channelId)]))
    let task = false, persistent = false
    let grantId = confirm ? journal.grant(key)?.id : undefined
    const revalidate = () => {
      check()
      if (grantId && journal.grant(key)?.id !== grantId) throw new Error('image_transfer_revoked')
    }
    const source = files.map((file, i) => [origins[i]?.channel ?? '本地', file.name, file.digest.slice(0, 12)].join(' · ')).join('\n')
    let destination = ''
    if (confirm && !remembered.get(permissionState)?.has(key) && !grantId) {
      const host = currentHumanToolApprovalHost()
      if (!host) throw new Error('image_transfer_confirmation_required')
      let hostName = ''
      if (address) { try { hostName = new URL(address).origin } catch { throw new Error('image_transfer_endpoint_invalid') } }
      destination = [channelId, hostName, model].filter(Boolean).join(' · ')
      const answer = await host.request({
        permissionState, requireDecision: true, ...(signal && { signal }), ...(options.waitForUser && { waitForUser: options.waitForUser }),
        onSessionRemember: () => { task = true }, onPersistentRemember: () => { persistent = true },
        event: { requestId: randomUUID(), schemaVersion: 2, sessionId, turnId, principalKind: 'root-agent', principalId: 'root-agent:main',
          requestKind: 'image_transfer', toolName: 'transfer_image',
          source, destination, purpose: operation ?? purpose, expiresAt: 'turn_end' },
      })
      if (!answer.approved) throw new Error('image_transfer_denied')
    }
    check()
    try {
      if (JSON.stringify(await reread()) !== JSON.stringify(files)) throw new Error('image_transfer_source_changed')
    } catch {
      throw new Error('image_transfer_source_changed')
    }
    check()
    if (task) {
      const grants = remembered.get(permissionState) ?? new Set<string>()
      grants.add(key)
      remembered.set(permissionState, grants)
    }
    if (persistent) {
      grantId = randomUUID()
      journal.remember(key, { id: grantId, source, destination, purpose: operation ?? purpose, created: Date.now() })
    }
    revalidate()
    return { check: revalidate, endpoint, localOnly }
  }
  return { journal, authorize }
}

export type ImageTransfer = ReturnType<typeof createImageTransfer>
