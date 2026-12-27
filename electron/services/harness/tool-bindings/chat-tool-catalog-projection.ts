// SPDX-License-Identifier: MPL-2.0
import { createHbsHarnessInteractionTools } from './interaction-tools'
import { CONFIGURE_PROVIDER_TOOL_NAME } from '@shared/contracts/providerManagement'
import { CONFIGURE_AGENT_TOOL_NAME } from '@shared/contracts/agentManagement'
import { MODEL_LIBRARY_TOOL } from '@shared/contracts/modelLibraryManagement'
import { MANAGE_LOCAL_MODELS_TOOL_NAME } from '@shared/contracts/localModelManagement'
import { MANAGE_PLUGINS_TOOL_NAME } from '@shared/contracts/pluginManagement'
import type { RuntimeToolCatalogProjection } from '@shared/runtime/runtimeToolCatalog'
import { AGENT_TASK_TOOL_NAMES } from '@shared/agents/agentTaskTools'
import { STAGE_WORKFLOW_TOOL_NAMES } from '@shared/workflows/stageWorkflows'
import { UPDATE_SETTINGS_TOOL_NAME } from '@shared/settings/settingsOperations'
import { CONFIGURE_SERVICE_TOOL_NAME } from '@shared/contracts/serviceConnections'
import { MANAGE_SKILLS_TOOL_NAME } from '@shared/contracts/skillManagement'
import { SKILL_TOOL_NAMES } from '@shared/assets/skillToolContract'
import { PUBLISH_UI_TOOL_NAME } from '@shared/chat/chatUiArtifactDelivery'
import { CANONICAL_TOOL_REGISTRY } from '@shared/tools/canonicalToolRegistry'
import { PROGRAMMATIC_TOOL_NAMES } from '@shared/tools/programmaticToolModelDefinitions'
import { ADDITIONAL_SESSION_TOOL_NAMES } from '@shared/tools/toolConfiguration'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { browserControlPluginStatus, browserControlUnavailableReason, isBrowserControlPluginReady } from '../../browser/browser-control-plugin'
import { computerUsePluginStatus, computerUseUnavailableReason, isComputerUsePluginReady } from '../../computer-use/computer-use-plugin'

import { HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES } from './workspace-runtime-tool-contract'

const SESSION_TOOL_NAMES = new Set<string>(['get_goal', 'create_goal', 'update_goal', ...AGENT_TASK_TOOL_NAMES, ...STAGE_WORKFLOW_TOOL_NAMES, UPDATE_SETTINGS_TOOL_NAME, CONFIGURE_SERVICE_TOOL_NAME, MANAGE_SKILLS_TOOL_NAME, MANAGE_PLUGINS_TOOL_NAME, CONFIGURE_PROVIDER_TOOL_NAME, CONFIGURE_AGENT_TOOL_NAME, MODEL_LIBRARY_TOOL, MANAGE_LOCAL_MODELS_TOOL_NAME, PUBLISH_UI_TOOL_NAME, 'inspect_runtime', 'control_runtime', ...SKILL_TOOL_NAMES])
const HBS_CORE_CHAT_ADAPTED_TOOL_NAMES = new Set<string>([
  ...HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES, ...SESSION_TOOL_NAMES,
])

export function projectHbsCoreChatRuntimeToolCatalog(): RuntimeToolCatalogProjection {
  return Object.freeze({
    schemaVersion: 1 as const,
    entries: Object.freeze([...CANONICAL_TOOL_REGISTRY
      .filter((entry) => entry.exposure === 'model-visible' && (entry.nativeDispatchable || SESSION_TOOL_NAMES.has(entry.logicalName)))
      .map((entry) => {
        const browserTool = entry.logicalName === 'browser' || entry.logicalName === 'present_browser'
        const computerUseTool = isComputerUseToolName(entry.logicalName)
        const browserUnavailable = browserTool && !isBrowserControlPluginReady(entry.logicalName)
        const computerUseUnavailable = computerUseTool && !isComputerUsePluginReady(entry.logicalName)
        const pluginUnavailable = browserUnavailable || computerUseUnavailable
        const coreChatAvailable = HBS_CORE_CHAT_ADAPTED_TOOL_NAMES.has(entry.logicalName)
        const cuStatus = computerUseTool ? computerUsePluginStatus() : null
        return Object.freeze({
          logicalName: entry.logicalName,
          runtime: Object.freeze({
            installed: browserTool ? browserControlPluginStatus().installed : cuStatus ? cuStatus.installed : true,
            enabled: browserTool ? browserControlPluginStatus().enabled : cuStatus ? cuStatus.enabled && cuStatus.supported : true,
            defaultMounted: entry.defaultMounted || SESSION_TOOL_NAMES.has(entry.logicalName),
          }),
          hbsCoreChat: Object.freeze({
            available: coreChatAvailable && !pluginUnavailable,
            reasonCode: browserUnavailable
              ? 'browser_control_plugin_unavailable' as const
              : computerUseUnavailable
                ? 'computer_use_plugin_unavailable' as const
                : coreChatAvailable
                  ? null
                  : 'hbs_core_chat_host_adapter_not_implemented' as const,
            reason: browserUnavailable
              ? browserControlUnavailableReason(entry.logicalName)
              : computerUseUnavailable
                ? computerUseUnavailableReason(entry.logicalName)
                : coreChatAvailable
                  ? null
                  : '当前 HBS Core Chat 尚未实现此工具的 Host adapter。',
          }),
        })
      }),
      // The final Core binding adds these above the admitted leaf tools. They
      // share the user tool directory; run_code has a per-persona preference.
      ...[...new Set([...PROGRAMMATIC_TOOL_NAMES, ...ADDITIONAL_SESSION_TOOL_NAMES, ...createHbsHarnessInteractionTools().map(tool => resolveBuiltinToolLogicalName(tool.name))])].map((logicalName) => Object.freeze({
        logicalName,
        runtime: Object.freeze({ installed: true, enabled: true, defaultMounted: true }),
        hbsCoreChat: Object.freeze({ available: true, reasonCode: null, reason: null }),
      })),
    ]),
  })
}
