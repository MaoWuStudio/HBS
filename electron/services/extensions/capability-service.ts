// SPDX-License-Identifier: MPL-2.0
import type { CapabilityOption } from '@shared/extensions/businessCapabilities'
import { isMcpToolModelVisible } from '@shared/extensions/mcpApps'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import {
  createHostMcpAssetProvenance,
  resolveHostMcpServerToolBinding,
  mcpDeclarationSource,
  revalidateHostMcpServerToolBinding,
} from '../harness/mcp/mcp-host-asset-registry'
import { inspectMcpServer } from '../tools/mcp/mcp-server-inspector'
import { callManagedMcpTool } from '../tools/mcp/mcp-server-lifecycle'
import { beginModalityUsage, beginUsageOperation, type UsageContext } from '../persistence/agent-usage-observer'
import { pluginMcpId } from './extension-mcp'
import { ensure, validateShape, transform } from './capability-contract'
import { capabilityStore } from './capability-store'
import { digest } from './background-store'

export function publicData(value: unknown) {
  if (Array.isArray(value)) {
    for (const v of value) publicData(v)
    return
  }
  if (typeof value === 'string')
    ensure(!/^(?:file:|hbs[-:\w]*:|[a-z]:[\\/]|[\\/]{2}|\/(?:[^/\s]+\/|[^/\s]+$))/iu.test(value), 'private_reference')
  if (!isJsonObject(value)) return
  for (const [k, v] of Object.entries(value)) {
    ensure(
      ![
        '__proto__',
        'constructor',
        'prototype',
        '_meta',
        '_hbsEvents',
        'hbsFileLeases',
        'hbsWorkspaceSlots',
        'leaseId',
        'mediaId',
        'fileId',
        'documentUrl',
        'installationId',
        'credentialRef',
      ].includes(k),
      'private_reference',
    )
    publicData(v)
  }
}

/** Only additions to optional input properties can keep the existing authority.
 * Store hashes of descriptors, never a copy of server text or customer examples. */
export function serviceShape(schema: unknown, semantics: unknown) {
  if (!isJsonObject(schema) || !isJsonObject(schema.properties)) return
  const { properties, ...rest } = schema
  return { core: digest([rest, semantics]), fields: Object.entries(properties).map((entry) => digest(entry)) }
}

export function compatibleAddition(a: ReturnType<typeof serviceShape>, b: ReturnType<typeof serviceShape>) {
  return (
    !!a && !!b && a.core === b.core && a.fields.length < b.fields.length && a.fields.every((key) => b.fields.includes(key))
  )
}

export function resolveService(option: CapabilityOption) {
  const { target } = option.provider
  ensure('server' in target && option.targetId, 'missing_target')
  const sessionId = 'capability:' + option.targetId
  const profile = option.targetId === '@profile' && target.packageId === '@profile'
  const serverId = profile ? target.server : pluginMcpId(option.targetId, target.server)
  const binding = resolveHostMcpServerToolBinding({ serverId, sessionId })
  const asset = binding.asset
  ensure(
    asset.enabled &&
      (profile
        ? binding.scope === 'profile' && !asset.metadata?.extensionId && !serverId.startsWith('plugin:')
        : asset.metadata?.extensionId === option.targetId && asset.metadata.extensionServerId === target.server),
    'target_changed',
  )
  ensure(
    !Array.isArray(asset.metadata?.backgroundOperations) || !asset.metadata?.backgroundOperations.includes(target.tool),
    'private_operation',
  )
  ensure(asset.transport === 'stdio' || option.provider.effects.includes('network'), 'undeclared_network')
  // Installation generation remains on the live binding, while equivalent code can reuse evidence.
  const source = mcpDeclarationSource(binding)
  const identity = profile ? source.configurationDigest : source.implementationDigest
  return { sessionId, binding, identity }
}

export async function inspectService(option: CapabilityOption, signal: AbortSignal, assertCurrent: () => void) {
  const { target } = option.provider
  ensure('server' in target)
  const { sessionId, binding, identity } = resolveService(option)
  const current = () => {
    signal.throwIfAborted()
    assertCurrent()
    ensure(revalidateHostMcpServerToolBinding(binding), 'target_changed')
  }
  current()
  const options = {
    signal,
    hostAssetProvenance: createHostMcpAssetProvenance(binding),
    session: {
      sessionId,
      identity: sessionId,
      isCurrent: () => {
        try {
          current()
          return true
        } catch {
          return false
        }
      },
    },
  }
  const info = await inspectMcpServer(binding.asset, {
    ...options,
    assertCurrent: current,
    discoverPrompts: false,
    discoverResources: false,
  })
  current()
  ensure(info.ok, info.status === 'not_configured' ? 'needs_auth' : 'inspection_failed')
  const tool = info.tools.find((t) => t.name === target.tool)
  ensure(tool, 'missing_tool')
  ensure(isMcpToolModelVisible(tool._meta), 'private_operation')
  ensure(
    option.provider.effects.includes('write') ||
      !(tool.annotations?.destructiveHint || tool.annotations?.readOnlyHint === false),
    'effect_changed',
  )
  const schema = { inputSchema: tool.inputSchema, outputSchema: tool.outputSchema }
  validateShape(schema.inputSchema)
  const fingerprint = digest([info.protocolVersion, info.serverInfo, tool.name, tool.description, schema, tool.annotations])
  const shape = serviceShape(schema.inputSchema, [
    info.protocolVersion,
    info.serverInfo,
    tool.name,
    tool.description,
    schema.outputSchema,
    tool.annotations,
  ])
  return { identity, fingerprint, options, current, binding, schema, shape }
}

export async function callService(
  option: CapabilityOption,
  data: unknown,
  usage: UsageContext,
  signal: AbortSignal,
  assertCurrent: () => void,
  checkFiles?: () => Promise<void>,
  beforeSubmit?: () => void,
  automatic = false,
) {
  const p = option.provider
  ensure('server' in p.target)
  const db = capabilityStore()
  const evidence = db.get('evidence', option.key)
  ensure(evidence && evidence.revision === option.revision, 'needs_check')
  const { identity, fingerprint, options, current, binding, schema, shape } = await inspectService(
    option,
    signal,
    assertCurrent,
  )
  if (identity !== evidence.target || fingerprint !== evidence.tool) {
    if (identity !== evidence.target || !compatibleAddition(evidence.shape, shape)) {
      db.put('evidence', option.key, { ...evidence, reason: 'service_changed' })
      throw new Error('service_changed')
    }
    if (!automatic) throw new Error('review_optional_fields')
    // The current projection cannot submit a new field without a separate review.
    const projected = transform(p.input, data)
    ensure(
      isJsonObject(projected) && isJsonObject(schema.inputSchema) && isJsonObject(schema.inputSchema.properties),
      'invalid_arguments',
    )
    for (const name of Object.keys(projected))
      ensure(evidence.shape?.fields.includes(digest([name, schema.inputSchema.properties[name]])), 'review_optional_fields')
    db.db.transaction(() => {
      for (const [id, grant] of db.all('grant'))
        if (grant.option === option.key && !grant.automatic && !grant.suspended)
          db.put('grant', id, { ...grant, suspended: true })
      db.put('evidence', option.key, {
        ...evidence,
        checked: Date.now(),
        previousTool: evidence.tool,
        tool: fingerprint,
        shape,
      })
    })()
  }
  const args = transform(p.input, data)
  ensure(isJsonObject(args), 'invalid_arguments')
  publicData(args)
  validateShape(schema.inputSchema, args)
  if (checkFiles) await checkFiles()
  current()
  // A local calculation is an operation. Only specialized model endpoints represent a model request.
  const end = p.capability.includes(':')
    ? usage.operation === 'adapter_test'
      ? beginUsageOperation(usage)
      : undefined
    : beginModalityUsage(usage, { capability: p.capability, provider: option.targetName, model: p.target.tool })
  try {
    beforeSubmit?.()
    const response = await callManagedMcpTool(binding.asset, p.target.tool, args, options)
    current()
    ensure(response.ok, 'completion_unknown')
    ensure(!response.isError && isJsonObject(response.result), 'service_error')
    const payload = response.result.structuredContent
    if (schema.outputSchema) validateShape(schema.outputSchema, payload)
    const out = transform(p.output, payload)
    validateShape(p.outputSchema, out)
    publicData(out)
    end?.('completed')
    return out
  } catch (error) {
    end?.(signal.aborted ? 'cancelled' : 'failed')
    throw error
  }
}
