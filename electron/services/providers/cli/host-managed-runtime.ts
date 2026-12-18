// SPDX-License-Identifier: MPL-2.0
import type { ChatParams } from '../../ai/types'
import { revalidateExternalAgentMainWorkspaceBinding } from '../../ai/external-agent-workspace-binding'
export const CLI_HOST_MANAGED_NONE = '__hongbaoshu_host_managed_none__'

export function isCliHostManagedRuntimeEnabled() {
  return true
}

export function shouldHostManageCliRuntime() {
  return isCliHostManagedRuntimeEnabled()
}

/** External runtimes may only inherit the canonical workspace selected by Main. */
export function resolveHostBoundCliWorkingDirectory(params: ChatParams): string {
  const binding = params.hostWorkspaceBinding
  if (
    !revalidateExternalAgentMainWorkspaceBinding(binding)
    || !params.sessionId
    || binding.sessionId !== params.sessionId
    || params.hostWorkspacePath !== binding.canonicalPath
  ) {
    throw new Error('External agent runtime requires a current exact Main-bound workspace binding.')
  }
  return binding.canonicalPath
}

export function formatCliAllowedToolsEnv(toolNames: string[]) {
  return toolNames.length > 0 ? toolNames.join(',') : CLI_HOST_MANAGED_NONE
}

export function normalizeHostManagedCliParams(params: ChatParams): ChatParams {
  if (!shouldHostManageCliRuntime()) {
    return params
  }

  return {
    ...params,
    // HBS MCP assets are not mounted implicitly. Removing the strict empty
    // config clamp lets Claude retain its own configured MCP surface.
    mcpServerAssets: undefined,
  }
}

/**
 * Codex is a native Agent Runtime, not a model-only CLI transport. Keep the
 * HBS capability snapshot available for future explicit supplements while
 * letting Codex own its built-in tools, approval policy, and sandbox.
 */
export function normalizeCodexNativeRuntimeParams(params: ChatParams): ChatParams {
  if (!shouldHostManageCliRuntime()) {
    return params
  }

  return {
    ...params,
    // HBS MCP assets are not mounted implicitly. HBS-exclusive capabilities
    // may be added through an explicit dynamic-tool bridge later.
    mcpServerAssets: undefined,
  }
}

export function buildHostManagedCliSystemPrompt(options: {
  nativeToolsDisabled?: boolean
} = {}) {
  if (!shouldHostManageCliRuntime()) {
    return ''
  }

  if (options.nativeToolsDisabled) {
    return [
      '[HongBaoShu host-managed CLI runtime]',
      'This is a Host-enforced text-only turn. All Claude-native tools are disabled for this turn.',
      'Answer only from the supplied prompt. Do not claim that you read, changed, or executed anything through a tool.',
    ].join('\n')
  }

  return [
    '[HongBaoShu host-managed CLI runtime]',
    'This Claude Code backend is a native Agent Runtime. Its official tools are governed by the Claude runtime itself.',
    'Use Claude-native tools when they are visible and appropriate. Do not claim execution from prose alone.',
    'Claude-native execution events are provider_observed facts: they describe what Claude Code reported, not execution by the HongBaoShu Host Command Runner or its Command fact spine.',
    'HongBaoShu-exclusive dynamic tools, when explicitly supplied, are supplemental capabilities and do not replace Claude-native tools.',
  ].join('\n')
}

export function mergeHostManagedCliSystemPrompt(
  systemPrompt?: string,
  options: { nativeToolsDisabled?: boolean } = {},
) {
  const guard = buildHostManagedCliSystemPrompt(options)
  if (!guard) {
    return systemPrompt
  }
  return systemPrompt?.trim()
    ? `${systemPrompt.trim()}\n\n${guard}`
    : guard
}

export function buildCodexNativeRuntimeSystemPrompt() {
  if (!shouldHostManageCliRuntime()) {
    return ''
  }

  return [
    '[HongBaoShu host-managed CLI runtime]',
    'This Codex backend is a native Agent Runtime. Its built-in tools run inside the approval policy and workspace sandbox supplied to Codex app-server.',
    'Use Codex-native tools when they are visible and appropriate. Do not claim execution from prose alone.',
    'Codex-native execution events are provider_observed facts: they describe what the Codex Runtime reported, not execution by the HongBaoShu Host Command Runner or its Command fact spine.',
    'HongBaoShu-exclusive dynamic tools, when explicitly supplied, are supplemental capabilities and do not replace Codex-native tools.',
  ].join('\n')
}

export function mergeCodexNativeRuntimeSystemPrompt(systemPrompt?: string) {
  const guard = buildCodexNativeRuntimeSystemPrompt()
  if (!guard) {
    return systemPrompt
  }
  return systemPrompt?.trim()
    ? `${systemPrompt.trim()}\n\n${guard}`
    : guard
}
