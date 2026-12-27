// SPDX-License-Identifier: MPL-2.0
import { MANAGE_PLUGINS_TOOL_NAME, MANAGE_PLUGINS_DESCRIPTION, pluginManagementToolParameters } from '@shared/contracts/pluginManagement'
import { CONFIGURE_PROVIDER_TOOL_NAME, CONFIGURE_PROVIDER_DESCRIPTION, providerManagementToolParameters } from '@shared/contracts/providerManagement'
import { MODEL_LIBRARY_TOOL, MODEL_LIBRARY_DESCRIPTION, modelLibraryToolParameters } from '@shared/contracts/modelLibraryManagement'
import { hostObjectSchemaValidation } from './mcp-tools'
import { EngineReview } from '../../extensions/inference-engine-review'
import { manageModelLibrary } from '../../providers/local/library-management'
import { MANAGE_LOCAL_MODELS_TOOL_NAME, MANAGE_LOCAL_MODELS_DESCRIPTION, localModelManagementToolParameters } from '@shared/contracts/localModelManagement'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { currentProviderManagementService } from '../../config/provider-management'
import { currentAgentManagementService } from '../../config/agent-management'
import { CONFIGURE_AGENT_TOOL_NAME, CONFIGURE_AGENT_DESCRIPTION, agentManagementToolParameters } from '@shared/contracts/agentManagement'
import { ollamaManagement } from '../../providers/local/ollama-management'
import { currentPluginManagementService } from '../../extensions/plugin-management'
import { createSettingsToolParameters, settingsToolDescription } from '@shared/settings/settingsToolDefinition'
import { CONFIGURE_SERVICE_TOOL_NAME, CONFIGURE_SERVICE_DESCRIPTION, serviceConfigurationToolParameters } from '@shared/contracts/serviceConnections'
import { currentServiceConfigurationService } from '../../config/service-configuration'
import type { McpConnectionObservationContext } from '../../config/mcp-connection-status'
import { MANAGE_SKILLS_TOOL_NAME, MANAGE_SKILLS_DESCRIPTION, skillManagementToolParameters } from '@shared/contracts/skillManagement'
import { currentSkillManagementService } from '../../assets/skill-management'
import { evaluateHbsTurnFilesystemPathAccess } from '../../tools/permissions/turn-filesystem-access'
import { grantPluginAuthoringDirectoryLease } from '../../tools/permissions/plugin-authoring-lease'
import type { HarnessToolResolver, JsonValue } from '@hongbaoshu/harness-core'
import { UPDATE_SETTINGS_TOOL_NAME, type SettingChange } from '@shared/settings/settingsOperations'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { currentAppSettingsService } from '../../config/app-settings-service'
import { currentSettingsApprovalHost, type SettingsApprovalInput, type SettingsApprovalResult } from '../../config/settings-approval-host'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { revalidateHbsTurnPermissionStateAuthority, revalidateHbsTurnPermissionStateFilesystem, type HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { HBS_LOCAL_ENVIRONMENT_ID } from '../../tools/permissions/environment-permission-snapshot'
import { createHbsHarnessToolResolver, type HbsHarnessToolHostOutcome, type HbsHarnessToolRegistration } from './tool-resolver'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { readCredentialSource } from '../../config/credential-source-reader'
import { BrowserCredentialSource, type BrowserCredentialContext } from '../../browser/browser-credential-source'
import { browserControlOwnsMcp } from '../../browser/browser-control-plugin'

export interface HbsHarnessSettingsToolOptions extends McpConnectionObservationContext {
  readonly sessionId: string
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly permissionState: () => Readonly<HbsTurnPermissionState> | undefined
  readonly requestApproval?: (input: SettingsApprovalInput) => Promise<SettingsApprovalResult>
  readonly assertToolGranted?: (logicalName: string) => void
  readonly signal?: AbortSignal
  readonly model?: string
  readonly settingsEnabled?: boolean
  readonly servicesEnabled?: boolean
  readonly skillManagementEnabled?: boolean
  readonly pluginManagementEnabled?: boolean
  readonly providerManagementEnabled?: boolean
  readonly agentManagementEnabled?: boolean
  readonly modelLibraryEnabled?: boolean
  readonly localModelsEnabled?: boolean
  readonly workspacePath?: string | null
  readonly getExecutionContext?: () => Readonly<ToolExecutionContext> | undefined
  /** Final admitted embedded-browser capability for this turn. */
  readonly browserEnabled?: boolean
}

// Declaration order is visible in the prompt and must match the bound tool names.
const managementTools = [
  [CONFIGURE_AGENT_TOOL_NAME, 'agentManagementEnabled', currentAgentManagementService, () => CONFIGURE_AGENT_DESCRIPTION, agentManagementToolParameters],
  [CONFIGURE_PROVIDER_TOOL_NAME, 'providerManagementEnabled', currentProviderManagementService, () => CONFIGURE_PROVIDER_DESCRIPTION, providerManagementToolParameters],
  [MODEL_LIBRARY_TOOL, 'modelLibraryEnabled', currentProviderManagementService, () => MODEL_LIBRARY_DESCRIPTION, modelLibraryToolParameters],
  [MANAGE_LOCAL_MODELS_TOOL_NAME, 'localModelsEnabled', currentProviderManagementService, () => MANAGE_LOCAL_MODELS_DESCRIPTION, localModelManagementToolParameters],
  [UPDATE_SETTINGS_TOOL_NAME, 'settingsEnabled', currentAppSettingsService, settingsToolDescription, createSettingsToolParameters],
  [CONFIGURE_SERVICE_TOOL_NAME, 'servicesEnabled', currentServiceConfigurationService, () => CONFIGURE_SERVICE_DESCRIPTION, serviceConfigurationToolParameters],
  [MANAGE_SKILLS_TOOL_NAME, 'skillManagementEnabled', currentSkillManagementService, () => MANAGE_SKILLS_DESCRIPTION, skillManagementToolParameters],
  [MANAGE_PLUGINS_TOOL_NAME, 'pluginManagementEnabled', currentPluginManagementService, () => MANAGE_PLUGINS_DESCRIPTION, pluginManagementToolParameters],
] as const

type ManagementFlag = typeof managementTools[number][1]

// update_settings also participates in the existing workspace admission check.
export function isSessionOnlyManagementTool(name: string): boolean {
  return name !== UPDATE_SETTINGS_TOOL_NAME && managementTools.some(([tool]) => tool === name)
}

export function resolveManagementTools(enabled: boolean, selected: (name: string) => boolean) {
  const names: string[] = []
  const flags: Partial<Record<ManagementFlag, boolean>> = { settingsEnabled: false }
  if (enabled) {
    for (const [name, flag, service] of managementTools) {
      if (service() === undefined || !selected(name)) continue
      flags[flag] = true
      names.push(name)
    }
  }
  return { names, flags } as const
}

/** Shared declaration owner for admission and the initial model surface. */
export function createHbsHarnessSettingsToolRegistrations(input: Pick<HbsHarnessSettingsToolOptions, ManagementFlag>): readonly HbsHarnessToolRegistration[] {
  const registrations: HbsHarnessToolRegistration[] = []
  for (const [name, flag, , description, parameters] of managementTools) {
    if (flag === 'settingsEnabled' ? input[flag] === false : !input[flag]) continue
    const entry = getCanonicalToolRegistryEntry(name)!
    const inputSchema = parameters()
    registrations.push({
      capabilityId: entry.capabilityId,
      definition: { name: entry.wireName, description: description(), inputSchema },
      ...((name === MODEL_LIBRARY_TOOL || name === MANAGE_PLUGINS_TOOL_NAME) && hostObjectSchemaValidation(inputSchema)),
      concurrency: 'serial',
      ...(name === MANAGE_LOCAL_MODELS_TOOL_NAME ? { executionKind: 'orchestration' as const } : {}),
    })
  }
  return registrations
}

export function createHbsHarnessSettingsToolResolver(input: HbsHarnessSettingsToolOptions): HarnessToolResolver {
  const engineReview = input.modelLibraryEnabled ? new EngineReview() : undefined
  return createHbsHarnessToolResolver({
    sessionId: input.sessionId, turnId: input.turnId,
    registrations: createHbsHarnessSettingsToolRegistrations(input),
    executionPort: { execute: async (request): Promise<HbsHarnessToolHostOutcome> => {
      const toolName = resolveBuiltinToolLogicalName(request.toolName)
      const signal = input.signal ? AbortSignal.any([input.signal, request.signal]) : request.signal
      let approvedState: Readonly<HbsTurnPermissionState> | undefined
      let stateDigestVerifiedBeforeEffect = false
      const assertCurrent = () => {
        if (signal.aborted || getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.runtimeAuthorityGeneration) throw new Error('settings_turn_retired')
        input.assertToolGranted?.(toolName)
        if (approvedState) {
          if (!revalidateHbsTurnPermissionStateAuthority(approvedState)) throw new Error('settings_approval_state_changed')
          if (!stateDigestVerifiedBeforeEffect) {
            if (input.permissionState()?.stateDigest !== approvedState.stateDigest) throw new Error('settings_approval_state_changed')
            stateDigestVerifiedBeforeEffect = true
          }
        }
      }
      try {
        assertCurrent()
        const approve = async (changes: readonly SettingChange[], forceUser: boolean): Promise<SettingsApprovalResult> => {
          assertCurrent()
          const state = input.permissionState()
          if (!state || state.sessionId !== input.sessionId || !revalidateHbsTurnPermissionStateAuthority(state)) return { approved: false, status: 'unavailable', message: 'settings_permission_state_unavailable' }
          const intent: SettingsApprovalInput = { permissionState: state, providerToolCallIdentity: request.invocationId, changes, forceUser, signal,
            ...(toolName === MODEL_LIBRARY_TOOL && (request.arguments.action === 'install' || request.arguments.action === 'adapt' || request.arguments.action === 'trial') && forceUser && { requireDecision: true }),
            ...(request.waitForUser ? { waitForUser: request.waitForUser } : {}), ...(input.model ? { model: input.model } : {}) }
          const result: SettingsApprovalResult = input.requestApproval ? await input.requestApproval(intent) : currentSettingsApprovalHost()
            ? await currentSettingsApprovalHost()!.request(intent) : { approved: false, status: 'unavailable', message: 'settings_approval_owner_unavailable' }
          if (result.approved) {
            input.assertToolGranted?.(toolName)
            approvedState = state
            stateDigestVerifiedBeforeEffect = false
          }
          return result
        }
        const assertApprovedOrAllowedLocalRead = (canonicalPath: string) => {
          assertCurrent()
          const decision = evaluateHbsTurnFilesystemPathAccess({ permissionState: input.permissionState(), operation: 'read', canonicalPath })
          if (decision.decision === 'allow') return
          if (decision.reasonCode === 'hbs_permission_profile_no_matching_path_rule' && approvedState !== undefined) return
          throw new Error(decision.reasonCode)
        }
        const context = { engineReview, sessionId: input.sessionId, invocationId: request.invocationId, signal, assertCurrent, approve, workspacePath: input.workspacePath,
          assertWorkspaceStdioInspection: () => {
            assertCurrent()
            const state = input.permissionState()
            if (!state || state.sessionId !== input.sessionId || !revalidateHbsTurnPermissionStateFilesystem(state)) throw new Error('settings_permission_state_unavailable')
            if (state.sandboxMode !== 'danger-full-access' || state.environmentId !== HBS_LOCAL_ENVIRONMENT_ID) throw new Error('mcp_workspace_process_sandbox_unavailable')
          },
          selectedMcpServerIds: input.selectedMcpServerIds, admittedMcpTools: input.admittedMcpTools }
        const jsonOutcome = (value: unknown) => {
          const text = JSON.stringify(value)
          return { content: [{ type: 'text' as const, text }], programData: JSON.parse(text) as JsonValue }
        }
        if (toolName === MODEL_LIBRARY_TOOL) {
          const owner = currentProviderManagementService()
          if (!owner) throw new Error('provider_management_owner_unavailable')
          const plugins = input.pluginManagementEnabled && currentPluginManagementService()
          const outcome = await manageModelLibrary(request.arguments, { ...context, changed: () => owner.notifyLibraryChange(),
            ...(plugins && { plugin: async operation => {
              const check = () => {
                assertCurrent()
                input.assertToolGranted?.(MANAGE_PLUGINS_TOOL_NAME)
                if (currentPluginManagementService() !== plugins) throw new Error('plugin_management_required')
              }
              check()
              const result = await plugins.execute(operation, {
                ...context, assertCurrent: check, assertLocalRead: assertApprovedOrAllowedLocalRead,
                grantAuthoringLease: canonicalDirectory => {
                  check()
                  grantPluginAuthoringDirectoryLease({ sessionId: input.sessionId,
                    runtimeAuthorityGeneration: input.runtimeAuthorityGeneration, canonicalDirectory })
                },
              })
              check()
              return result
            } }),
          })
          const { content, programData } = jsonOutcome(outcome)
          if (outcome.status === 'completion_unknown') return { status: 'post_execution_unknown', content, programData, reasonCode: 'provider_operation_unknown' }
          if (outcome.status === 'failed' || outcome.status === 'blocked') return { status: 'failed', content, programData,
            retryable: false, reasonCode: outcome.status === 'blocked' ? 'model_library_operation_blocked' : 'model_library_operation_failed' }
          if (outcome.status === 'cancelled') return { status: 'cancelled', content, programData }
          return { status: 'completed', content, programData }
        }
        if (toolName === CONFIGURE_AGENT_TOOL_NAME) {
          const owner = currentAgentManagementService()
          if (!owner) throw new Error('agent_management_owner_unavailable')
          const outcome = await owner.execute(request.arguments, { ...context, executionContext: input.getExecutionContext?.(), assertLocalRead: assertApprovedOrAllowedLocalRead })
          const { content, programData } = jsonOutcome(outcome)
          return outcome.status === 'completion_unknown' ? { status: 'post_execution_unknown', content, programData, reasonCode: 'agent_management_completion_unknown' }
            : outcome.status === 'failed' ? { status: 'failed', content, programData, retryable: false, reasonCode: 'agent_management_failed' }
              : outcome.status === 'cancelled' ? { status: 'cancelled', content, programData } : { status: 'completed', content, programData }
        }
        if (toolName === CONFIGURE_PROVIDER_TOOL_NAME || toolName === MANAGE_LOCAL_MODELS_TOOL_NAME) {
          const owner = currentProviderManagementService()
          if (!owner) throw new Error('provider_management_owner_unavailable')
          const sourceContext = { ...context, executionContext: input.getExecutionContext?.(),
            browserAllowed: (target?: Parameters<BrowserCredentialContext['browserAllowed']>[0]) => target?.engine === 'headless'
              ? input.admittedMcpTools?.some(tool => browserControlOwnsMcp(tool.serverId)) === true
              : input.browserEnabled === true,
            assertLocalRead: assertApprovedOrAllowedLocalRead,
          }
          const execute = () => toolName === CONFIGURE_PROVIDER_TOOL_NAME ? owner.execute(request.arguments, { ...context,
            readCredentialSource: source => readCredentialSource(source, sourceContext),
            inspectCredentialFields: (target, selector) => new BrowserCredentialSource().fields(target, selector, sourceContext),
          })
            : ollamaManagement.execute(request.arguments, { ...context, invokeTool: request.invokeTool, availableToolNames: request.availableToolNames })
          const outcome = request.arguments.action === 'credential' && request.arguments.environmentVariable === undefined && request.arguments.source === undefined && request.waitForUser
            ? await request.waitForUser(execute) : await execute()
          const { content, programData } = jsonOutcome(outcome)
          return outcome.status === 'completion_unknown' ? { status: 'post_execution_unknown', content, programData, reasonCode: 'provider_operation_unknown' }
            : outcome.status === 'failed' ? { status: 'failed', content, programData, retryable: false, reasonCode: 'provider_operation_failed' }
              : outcome.status === 'cancelled' ? { status: 'cancelled', content, programData } : { status: 'completed', content, programData }
        }
        if (toolName === MANAGE_SKILLS_TOOL_NAME || toolName === MANAGE_PLUGINS_TOOL_NAME) {
          const owner = toolName === MANAGE_PLUGINS_TOOL_NAME ? currentPluginManagementService() : currentSkillManagementService()
          if (!owner) throw new Error('package_management_owner_unavailable')
          const outcome = await owner.execute(request.arguments, { ...context,
            grantAuthoringLease: canonicalDirectory => {
              assertCurrent()
              grantPluginAuthoringDirectoryLease({
                sessionId: input.sessionId,
                runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
                canonicalDirectory,
              })
            },
            assertLocalRead: assertApprovedOrAllowedLocalRead })
          const { content, programData } = jsonOutcome(outcome)
          return outcome.status === 'completion_unknown' ? { status: 'post_execution_unknown', content, programData, reasonCode: 'package_management_completion_unknown' }
            : outcome.status === 'failed' ? { status: 'failed', content, programData, retryable: false, reasonCode: 'package_management_failed' }
              : outcome.status === 'blocked' ? { status: 'failed', content, programData, retryable: false, reasonCode: 'package_management_blocked' }
              : outcome.status === 'cancelled' ? { status: 'cancelled', content, programData, reasonCode: 'package_management_cancelled' } : { status: 'completed', content, programData }
        }
        if (toolName === CONFIGURE_SERVICE_TOOL_NAME) {
          const owner = currentServiceConfigurationService()
          if (!owner) throw new Error('service_configuration_owner_unavailable')
          const execute = () => owner.execute(request.arguments, context)
          const outcome = request.arguments.action === 'credential' && request.arguments.environmentVariable === undefined && request.waitForUser
            ? await request.waitForUser(execute) : await execute()
          const { content, programData } = jsonOutcome(outcome)
          return outcome.status === 'completion_unknown' ? { status: 'post_execution_unknown', content, programData, reasonCode: 'service_configuration_completion_unknown' }
            : outcome.status === 'failed' ? { status: 'failed', retryable: false, content, programData, reasonCode: 'service_configuration_failed' }
            : outcome.status === 'cancelled' ? { status: 'cancelled', content, programData, reasonCode: 'service_configuration_cancelled' }
              : { status: 'completed', content, programData }
        }
        const service = currentAppSettingsService()
        if (!service) throw new Error('settings_owner_unavailable')
        const outcome = await service.execute(request.arguments, context)
        const { content, programData } = jsonOutcome(outcome)
        if (outcome.units.some((unit) => unit.persistence === 'unknown')) return { status: 'post_execution_unknown', content, programData, reasonCode: 'settings_commit_unknown' }
        if (outcome.status === 'cancelled') return { status: 'cancelled', content, programData, reasonCode: 'settings_cancelled' }
        if (outcome.status === 'failed') return { status: 'failed', retryable: false, content, programData, reasonCode: 'settings_operation_failed' }
        return { status: 'completed', content, programData }
      } catch (error) {
        return { status: signal.aborted ? 'cancelled' : 'failed', retryable: false, reasonCode: 'settings_operation_unavailable', content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
      }
    } },
  })
}
