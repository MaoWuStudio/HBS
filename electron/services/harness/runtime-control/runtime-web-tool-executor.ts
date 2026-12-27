// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'

import type { RuntimeCapabilityExecutionRequest, RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { loadRuntimeWebSearchProviderSettingsFromConfig, lookupRuntimeWebSearchSecretFromConfig } from '../../config/config-store'
import { listRuntimeWebSearchProviderSettingsForScope } from '../../tools/web-search/runtime-web-search-provider-settings'
import { isCurrentMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { consumeHbsBaselineToolExecutionGrant } from '../../tools/permissions/baseline-tool-execution-grant'
import { revalidateHbsTurnPermissionStateFilesystem } from '../../tools/permissions/turn-permission-state'
import { approveBuiltinToolIfRequired } from '../../tools/permissions/builtin-tool-approval'
import { resolveRuntimeFavicon } from '../../tools/favicon/runtime-favicon-resolver'
import { runInternalRuntimeWebSearch } from '../../tools/web-search/runtime-web-search-executor'
import { runWebFetchObservation } from '../../tools/web-fetch/runtime-web-fetch-runner'
import { resolveGitHubCliAuthorization } from '../../tools/web-fetch/runtime-web-fetch-github-auth'
import type { RuntimeCapabilityExecutionOptions } from './runtime-capability-executor'

/** Host web tools are admitted separately from command-process network access. */
export async function executeHostWebTool(
  request: RuntimeCapabilityExecutionRequest,
  options: RuntimeCapabilityExecutionOptions,
): Promise<RuntimeCapabilityExecutionResult> {
  const startedAt = new Date().toISOString()
  const settle = (
    status: RuntimeCapabilityExecutionResult['status'],
    data: unknown,
    reasonCode?: string,
  ): RuntimeCapabilityExecutionResult => {
    const completedAt = new Date().toISOString()
    const ok = status === 'completed'
    return {
      ok, status, capabilityId: request.capability.id, capabilityName: request.capability.name,
      startedAt, completedAt, durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
      output: { ok, toolName: request.capability.name, data },
      ...(ok || reasonCode === undefined ? {} : { error: reasonCode }),
      dispatch: { target: 'runtime-host', handler: 'host-web-tool', command: request.capability.name },
      auditEvents: [{
        id: `web-tool-${randomUUID()}`, capabilityId: request.capability.id, capabilityName: request.capability.name,
        phase: ok ? 'tool.completed' : status === 'blocked' ? 'gate.blocked' : 'tool.failed',
        timestamp: completedAt, severity: ok ? 'info' : 'warn',
        ...(reasonCode === undefined ? {} : { reason: reasonCode }),
      }],
    }
  }
  const reject = (reasonCode: string) => settle('blocked', { status: 'blocked', reasonCode }, reasonCode)
  const name = request.capability.name
  if (name !== 'web_search' && name !== 'web_fetch') return reject('host_web_tool_not_registered')
  const canonical = createBuiltinCapability(name)
  const permissionState = options.permissionState
  const executionContext = options.executionContext
  if (!permissionState || !executionContext || !options.baselineGrant || !options.providerToolCallIdentity
      || request.capability.id !== canonical.id || request.capability.kind !== 'builtin.tool'
      || request.capability.enabled !== true || request.capability.mounted !== true
      || request.capability.audit.executable !== true
      || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
      || !isCurrentMainWorkspaceToolExecutionContext(executionContext)
      || executionContext.sessionId !== request.sessionId || permissionState.sessionId !== request.sessionId
      || executionContext.workspaceId !== permissionState.workspaceId
      || !consumeHbsBaselineToolExecutionGrant({
        grant: options.baselineGrant, permissionState, providerToolCallIdentity: options.providerToolCallIdentity,
        capabilityId: request.capability.id, args: request.args,
      })) return reject('host_web_tool_authority_unavailable')
  if (options.signal?.aborted) return reject('host_web_tool_cancelled')
  try {
    await approveBuiltinToolIfRequired(request, {
      permissionState,
      providerToolCallIdentity: options.providerToolCallIdentity,
      signal: options.signal,
      waitForUser: options.waitForUser,
    })
  } catch (error) {
    return reject(error instanceof Error ? error.message : 'builtin_tool_approval_unavailable')
  }
  if (!revalidateHbsTurnPermissionStateFilesystem(permissionState)) return reject('host_web_tool_authority_unavailable')
  const args = request.args ?? {}
  const faviconResolver: typeof resolveRuntimeFavicon = request => resolveRuntimeFavicon({ ...request, background: true })
  try {
    const result = name === 'web_search'
      ? await runInternalRuntimeWebSearch({
        query: args.query, type: args.type, image: args.image, maxResults: args.maxResults, allowedDomains: args.allowedDomains,
        blockedDomains: args.blockedDomains, recency: args.recency, page: args.page, timeoutMs: args.timeoutMs,
        providerSettings: listRuntimeWebSearchProviderSettingsForScope({
          sessionId: request.sessionId,
          workspacePath: executionContext.workspaceRoot,
        }).at(0) ?? loadRuntimeWebSearchProviderSettingsFromConfig(),
        secretResolver: lookupRuntimeWebSearchSecretFromConfig,
        faviconResolver,
        signal: options.signal,
      })
      : await runWebFetchObservation({ sessionId: request.sessionId, url: args.url, cursor: args.cursor, purpose: args.purpose, maxChars: args.maxChars, timeoutMs: args.timeoutMs, faviconResolver, signal: options.signal,
        githubAuthorizationResolver: resolveGitHubCliAuthorization })
    if (options.signal?.aborted) return reject('host_web_tool_cancelled')
    const status = result.status === 'completed' ? 'completed'
      : result.status === 'blocked' || result.status === 'disabled' ? 'blocked' : 'failed'
    return settle(status, result, result.reasonCode)
  } catch {
    const reasonCode = options.signal?.aborted ? 'host_web_tool_cancelled' : 'host_web_tool_failed'
    return settle('failed', { status: 'failed', reasonCode }, reasonCode)
  }
}
