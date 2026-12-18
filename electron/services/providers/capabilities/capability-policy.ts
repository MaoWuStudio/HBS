// SPDX-License-Identifier: MPL-2.0
import {
  CLAUDE_HOST_MANAGED_BUILTIN_TOOL_NAMES,
  HONGBAOSHU_BUILTIN_TOOL_NAMES,
  getCliPlanMutationToolNames,
  type HongBaoShuBuiltinToolName,
} from '@shared/tools/canonicalToolRegistry'

export const CLAUDE_HOST_MANAGED_MCP_TOOLS = CLAUDE_HOST_MANAGED_BUILTIN_TOOL_NAMES

export const HONGBAOSHU_MCP_TOOLS = HONGBAOSHU_BUILTIN_TOOL_NAMES

export type HongBaoShuMcpToolName = HongBaoShuBuiltinToolName

export const CLI_PLAN_MUTATION_TOOLS: readonly HongBaoShuMcpToolName[] = getCliPlanMutationToolNames()

function isCliPlanWriteEnabled() {
  return process.env.HBS_ENABLE_CLI_PLAN_WRITE === '1'
}

function shouldExposeCliPlanWriteTools() {
  return isCliPlanWriteEnabled()
}

function filterCliVisibleTools<T extends HongBaoShuMcpToolName>(tools: readonly T[]) {
  if (shouldExposeCliPlanWriteTools()) {
    return [...tools]
  }
  return tools.filter((toolName) => !CLI_PLAN_MUTATION_TOOLS.includes(toolName))
}

export function isImplementedCapabilityTool(toolName: string): toolName is HongBaoShuMcpToolName {
  return (HONGBAOSHU_MCP_TOOLS as readonly string[]).includes(toolName)
}

export function filterImplementedCapabilityTools(toolNames?: string[]) {
  if (!Array.isArray(toolNames)) {
    return []
  }

  return toolNames
    .filter((toolName): toolName is HongBaoShuMcpToolName => isImplementedCapabilityTool(toolName))
    .filter((toolName) => shouldExposeCliPlanWriteTools() || !CLI_PLAN_MUTATION_TOOLS.includes(toolName))
}

export function resolveInitialActiveTools(input: {
  allowedTools?: string[]
}) {
  if (Array.isArray(input.allowedTools)) {
    return filterCliVisibleTools(filterImplementedCapabilityTools(input.allowedTools))
  }

  return filterCliVisibleTools(HONGBAOSHU_MCP_TOOLS)
}

export function getAvailableCapabilityTools() {
  return filterCliVisibleTools(HONGBAOSHU_MCP_TOOLS)
}
