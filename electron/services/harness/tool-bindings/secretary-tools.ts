// SPDX-License-Identifier: MPL-2.0
import { liveCallTools } from './live-call-tool'
import { secretaryDeferredTools, type HbsToolDisclosureOptions } from './programmatic-catalog'
import type { HarnessTool } from '@hongbaoshu/harness-core'
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { restrictMediaReader } from '../../workspace/media/media-review'
import type { MediaReader } from '@shared/tools/mediaRead'
import { resolveBuiltinToolLogicalName, resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { loadConfig } from '../../config/config-store'
import { getSessionMetadata } from '../../persistence/database/app-database'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { secretaryAssembly } from '../../secretary/secretary-runtime'
import { secretaryToolGrant } from '../../secretary/secretary-tool-disclosure'
import { createSecretaryTools } from '../../secretary/secretary-tools'
import type { HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { resolveSessionRuntimeContextPolicy, resolveSessionToolSurfacePolicy } from '../agents/agent-runtime-context-policy'
import { createHbsHarnessProgrammaticTools } from './programmatic-tools'
import { resolveManagementTools } from './settings-tools'

function currentRole(sessionId: string, observation?: 'inspect_runtime' | 'media_read', route?: MediaReader) {
  const metadata = getSessionMetadata(sessionId)
  const config = loadConfig()
  if (!metadata || !isRuntimeContextSourceActive(resolveSessionRuntimeContextPolicy(config, metadata), 'tools')) {
    throw new Error('该角色的工具授权已关闭。')
  }
  if (observation) {
    const policy = resolveSessionToolSurfacePolicy(config, metadata)
    if (observation === 'inspect_runtime' && policy.generativeUiPolicy === 'off') throw new Error('交互视图已关闭。')
    if (observation === 'media_read' && (!route || restrictMediaReader(route, policy.disabledMediaRoutes ?? []) !== route)) throw new Error('当前渠道不支持或已停用音视频读取。')
  }
  return secretaryAssembly(sessionId, metadata)
}

/** Also called by settings owners after a wait for approval and before applying a change. */
export function assertSecretaryToolGranted(sessionId: string, name: string, route?: MediaReader) {
  const allowed = currentRole(sessionId, name === 'inspect_runtime' || name === 'media_read' ? name : undefined, route).tools
  const logical = name === 'write_stdin' ? 'task_output' : secretaryToolGrant(resolveBuiltinToolLogicalName(name))
  if (!allowed.includes(logical) && !allowed.includes(name)) {
    throw new Error(['exec_command', 'write_stdin', 'control_command'].includes(name) ? '本机命令诊断已关闭。' : '该角色的工具授权已关闭。')
  }
}

export interface SecretaryToolBindingOptions extends HbsToolDisclosureOptions {
  readonly secretaryMediaReadRoute?: MediaReader
  readonly secretaryTools?: readonly string[]
  readonly getHostTurnPermissionState?: () => Readonly<HbsTurnPermissionState> | undefined
  readonly secretaryMcpTools?: ReadonlyMap<string, string>
  readonly secretaryMcpCatalog?: boolean
  readonly secretarySettingsCatalog?: boolean
  readonly catalogEnabled?: boolean
  readonly runtimeAuthorityGeneration?: number
}

export function bindSecretaryTools(sessionId: string, workspace: readonly HarnessTool[],
  options: SecretaryToolBindingOptions): readonly HarnessTool[] {
  const generation = options.runtimeAuthorityGeneration ?? getMainSessionRuntimeAuthorityGeneration(sessionId)
  const names = new Set(options.secretaryTools)
  const admitted = workspace.filter(tool => {
    if (tool.name === 'access_mcp_service') return options.secretaryMcpCatalog
    if (tool.name.startsWith('mcp_')) return options.secretaryMcpTools?.has(tool.name)
    return names.has(resolveBuiltinToolLogicalName(tool.name)) || names.has(tool.name)
  })
  const callTools = liveCallTools(sessionId, options.liveCallId)
  admitted.push(...callTools)
  const deferred = new Set(secretaryDeferredTools(admitted.map(tool => tool.name),
    options.secretarySettingsCatalog === true && options.catalogEnabled !== false, options))
  function assertCurrent(request: Parameters<HarnessTool['execute']>[0]) {
    request.signal.throwIfAborted()
    if (request.sessionId !== sessionId || getMainSessionRuntimeAuthorityGeneration(sessionId) !== generation) throw new Error('秘书工具授权已变更。')
  }
  const leaves = [...admitted, ...createSecretaryTools(sessionId, [...names], generation, options.getHostTurnPermissionState)]
    .map((tool): HarnessTool => ({
      ...tool, modelVisibility: deferred.has(tool.name) ? 'programmatic' : 'direct',
      async execute(request) {
        assertCurrent(request)
        if (tool.name.startsWith('mcp_') || tool.name === 'access_mcp_service') {
          const server = tool.name === 'access_mcp_service' ? request.arguments.server_id : options.secretaryMcpTools?.get(tool.name)
          if (typeof server !== 'string' || !currentRole(sessionId).mcp.includes(server)) throw new Error('该角色的 MCP 授权已关闭。')
        } else if (!callTools.includes(tool)) assertSecretaryToolGranted(sessionId, tool.name, options.secretaryMediaReadRoute)
        const result = await tool.execute(request)
        // The role, route preference or mounted view may have changed while the
        // reader was awaiting an attachment, an approval or the renderer.
        if (tool.name === 'inspect_runtime' || tool.name === 'media_read') {
          assertCurrent(request)
          assertSecretaryToolGranted(sessionId, tool.name, options.secretaryMediaReadRoute)
        } else if (tool.name === 'read' && result.content.some(part => part.type === 'file' && /^(audio|video)\//u.test(part.source.mediaType ?? ''))) {
          assertCurrent(request)
          assertSecretaryToolGranted(sessionId, 'media_read', options.secretaryMediaReadRoute)
        }
        return result
      },
    }))
  if (!deferred.size) return leaves
  // Intersect the immutable turn grant with the live role on each discovery and call.
  // Direct actions and MCP keep their own paths. No code execution entry point here.
  const [catalog] = createHbsHarnessProgrammaticTools(leaves.filter(tool => deferred.has(tool.name)), false, false, undefined,
    options.activeModel, false, options.getHostTurnPermissionState)
  const liveNames = () => {
    const role = currentRole(sessionId)
    const allowed = new Set(resolveManagementTools(true, name => role.tools.includes(name)).names.map(resolveBuiltinToolWireAlias))
    return [...deferred].filter(name => allowed.has(name) || role.tools.includes(resolveBuiltinToolLogicalName(name))
      || callTools.some(tool => tool.name === name))
  }
  return [...leaves, {
    ...catalog!,
    isAvailable() {
      try { return getMainSessionRuntimeAuthorityGeneration(sessionId) === generation && liveNames().length > 0 }
      catch { return false }
    },
    execute(request) {
      assertCurrent(request)
      const availableToolNames = liveNames().filter(name => !request.availableToolNames || request.availableToolNames.includes(name))
      return catalog!.execute({ ...request, availableToolNames })
    },
  }]
}
