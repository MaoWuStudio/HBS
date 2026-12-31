// SPDX-License-Identifier: MPL-2.0
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import type { HarnessExternalContext, HarnessToolDefinition } from '@hongbaoshu/harness-core'
import { resolveTextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import { estimateProviderToolDefinitionTokens } from '../../providers/protocol/provider-wire-json'
import type { ContextCompactionTelemetryMetadata } from '@shared/providers/messageMetadata'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { RuntimePromptMessage } from '@shared/runtime/context/runtimePromptTokenEstimate'
import type { RuntimeToolSurfaceCompilerResult } from '@shared/tools/runtimeToolSurfaceCompiler'
import type { ChatMessage as AccountingChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ProviderConfig } from '../../ai/types'
import { resolveProviderMaxOutputTokensForDispatch } from '../../providers/protocol/provider-tool-result-budget'
import { resolveChatDispatchContextBudget } from './chat-dispatch-context-budget'
import { createChatContextCompactionTelemetryPublisher } from '../context/chat-context-compaction-telemetry'
import * as chatDispatchSupport from './chat-dispatch-support'
import type { DispatchChatParams } from './chat-dispatch-support'
import { resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { projectToolAccessDefinitions } from '../../harness/tool-bindings/programmatic-catalog'
import { projectMcpServiceCatalog, type MountedMcpServiceSummary } from '../../harness/tool-bindings/mcp-tools'

/**
 * Prepares only Host-owned limits and observability for a Core-owned turn.
 * This path cannot generate, bind, or persist a Host context replacement.
 */
export function prepareHarnessCoreChatDispatchContext(input: Readonly<{
  params: DispatchChatParams
  messages: readonly RuntimePromptMessage[]
  accountingMessages?: readonly AccountingChatMessage[]
  systemPrompt: string
  providerAllowedTools: readonly string[]
  capabilityEntries: readonly RuntimeCapabilityEntry[]
  compiledRuntimeToolSurface: RuntimeToolSurfaceCompilerResult
  mainContextWindowCapability: Readonly<ContextWindowCapability>
  configuredMaxOutputTokens?: unknown
  apiProviderConfig?: ProviderConfig | null
  discoveryContext?: readonly HarnessExternalContext[]
  programmaticToolsAvailable?: boolean
  toolDefinitions?: readonly HarnessToolDefinition[]
  programmaticToolNames?: readonly string[]
  mcpServices?: readonly MountedMcpServiceSummary[]
  catalogEnabled?: boolean
  emitTelemetry: (telemetry: ContextCompactionTelemetryMetadata) => void
}>) {
  const model = input.params.model ?? input.apiProviderConfig?.model
  const family = resolveTextTokenFamily(model)
  const systemPromptTokenEstimate = chatDispatchSupport.estimateRuntimePromptTokensWithVcr(
    input.systemPrompt,
    'chat_system_prompt',
    model,
  )
  const discoveryText = input.discoveryContext?.flatMap(item => item.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n')
  const discoveryTokens = discoveryText ? chatDispatchSupport.estimateRuntimePromptTokensWithVcr(discoveryText, 'chat_system_prompt', model) : 0
  function estimateToolDefinitions() {
    if (input.toolDefinitions) return estimateProviderToolDefinitionTokens(input.toolDefinitions, family)
    const programmaticNames = new Set(input.programmaticToolNames ?? [])
    const isDirect = (name: string) => !programmaticNames.has(resolveBuiltinToolWireAlias(name))
    const directNames = (names: readonly string[]) => names.filter(isDirect)
    const directCapabilities = input.capabilityEntries.filter(entry => isDirect(entry.name))
    const direct = chatDispatchSupport.estimateLiveToolSchemaTokens({
      model, allowedTools: directNames(input.providerAllowedTools), capabilityEntries: directCapabilities,
      compiledSurface: { ...input.compiledRuntimeToolSurface,
        allowedTools: directNames(input.compiledRuntimeToolSurface.allowedTools),
        visibleToolNames: directNames(input.compiledRuntimeToolSurface.visibleToolNames),
        executableToolNames: directNames(input.compiledRuntimeToolSurface.executableToolNames), capabilityEntries: directCapabilities },
    })
    const mcpCatalog = projectMcpServiceCatalog(input.mcpServices)
    const catalogEnabled = input.catalogEnabled ?? input.compiledRuntimeToolSurface.toolsSourceEnabled
    const orchestration = catalogEnabled ? projectToolAccessDefinitions([...programmaticNames].map(name => ({ name })), input.programmaticToolsAvailable === true,
      { mcpServiceAvailable: Boolean(mcpCatalog) }) : []
    if (mcpCatalog) orchestration.push(mcpCatalog)
    return direct + estimateProviderToolDefinitionTokens(orchestration, family)
  }
  const liveToolsSchemaTokenEstimate = estimateToolDefinitions()
  const providerMaxOutputTokens = resolveProviderMaxOutputTokensForDispatch({
    configuredMaxTokens: typeof input.configuredMaxOutputTokens === 'number'
      ? input.configuredMaxOutputTokens
      : undefined,
  })
  let lastProjectedSystemPrompt = input.systemPrompt
  let lastProjectedSystemPromptTokenEstimate = systemPromptTokenEstimate
  const resolveDispatchContextBudget = (
    historyMessages: readonly RuntimePromptMessage[],
    contextAccountingMessages?: readonly AccountingChatMessage[],
    projectedSystemPrompt = input.systemPrompt,
  ) => {
    let projectedSystemPromptTokenEstimate: number
    if (projectedSystemPrompt === input.systemPrompt) {
      projectedSystemPromptTokenEstimate = systemPromptTokenEstimate
    } else if (projectedSystemPrompt === lastProjectedSystemPrompt) {
      projectedSystemPromptTokenEstimate = lastProjectedSystemPromptTokenEstimate
    } else {
      projectedSystemPromptTokenEstimate = chatDispatchSupport.estimateRuntimePromptTokensWithVcr(
        projectedSystemPrompt,
        'chat_system_prompt',
        model,
      )
      lastProjectedSystemPrompt = projectedSystemPrompt
      lastProjectedSystemPromptTokenEstimate = projectedSystemPromptTokenEstimate
    }
    return {
      ...resolveChatDispatchContextBudget({
        historyMessages,
        accountingMessages: contextAccountingMessages,
        systemPrompt: projectedSystemPrompt,
        systemPromptTokenEstimate: projectedSystemPromptTokenEstimate + discoveryTokens,
        liveToolsSchemaTokenEstimate,
        contextWindowCapability: input.mainContextWindowCapability,
        params: input.params,
        configuredMaxOutputTokens: providerMaxOutputTokens,
      }),
      maxOutputTokens: providerMaxOutputTokens,
    }
  }
  const dispatchContextBudget = resolveDispatchContextBudget(
    input.messages,
    input.accountingMessages,
  )
  return {
    systemPromptTokenEstimate,
    liveToolsSchemaTokenEstimate,
    resolveDispatchContextBudget,
    dispatchContextBudget,
    runtimeContextBudget: dispatchContextBudget.budget,
    contextCompactionTelemetry: createChatContextCompactionTelemetryPublisher(
      input.emitTelemetry,
    ),
  }
}
