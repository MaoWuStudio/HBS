// SPDX-License-Identifier: MPL-2.0
import { ENVIRONMENT_CHANNEL, type PredictionEnvironment } from '@shared/agents/predictionFacts'
import type { PersonalQuery, PersonalCommandList, PersonalEdit, PersonalCommandItem } from '@shared/commands/personalCommands'
import { LAYOUT_CHANNEL, type CommandLayout } from '@shared/commands/commandLayout'
import { REGEX_RULES_CHANNELS, readRegexRulesSettings, type RegexRulesWorkbenchApi, type RegexRulesImportResult } from '@shared/regex'

import { DRAFT_PROMPT_PREVIEW_CHANNEL, type DraftPromptContextRequest, type DraftPromptContextPreview } from '@shared/runtime/runtimeContextLedgerContract'
import { MODEL_TUNING_CHANNELS, parseModelTuningSettings, parseModelTuningImportResult, type ModelTuningSettings, type ModelTuningUpdate, type ModelTuningImportResult } from '@shared/prompts/modelTuning'

import type * as Electron from 'electron'
import { IPC_CACHE_TTL_MS, type PreloadBridgeContext } from './preload-ipc-cache'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import { AGENT_MANAGEMENT_CHANGED_CHANNEL, personalChannels, type AgentManagementChanged } from '@shared/contracts/agentManagement'
import type { SubagentProfilesSnapshot, SubagentProfilesUpdate } from '@shared/agents/subagentProfiles'
import {
  ORCHESTRATOR_SETTINGS_CHANNELS,
  type OrchestratorSettings,
  type OrchestratorSettingsUpdate,
} from '@shared/agents/orchestratorSettings'
import { AGENT_CONTEXT_PREVIEW_CHANNEL, parseAgentContextPreview, parseAgentContextPreviewRequest, type AgentContextPreviewRequest, type AgentContextPreview } from '@shared/agents/agentContextPreview'
import { AGENT_USAGE_CLEAR_CHANNEL, AGENT_USAGE_READ_CHANNEL, PREDICTION_USAGE_EVENT_CHANNEL, type PredictionUsageEvent, type AgentUsageReadInput, type AgentUsageSnapshot } from '@shared/agents/agentUsage'
import { usageGovernanceChannels, type UsageGovernance, type UsageCommand } from '@shared/agents/usageGovernance'
import { AGENT_TASK_CHANNEL, AGENT_TASK_CHANGED_CHANNEL, type AgentTaskRequest, type AgentTaskResponse, type AgentTaskChanged } from '@shared/agents/agentTasks'
import { STAGE_WORKFLOW_CHANNEL, STAGE_WORKFLOW_CHANGED_CHANNEL, type StageWorkflowRequest, type StageWorkflowResponse, type StageWorkflowChanged } from '@shared/workflows/stageWorkflows'
import { USER_PROFILE_GET_CHANNEL, USER_PROFILE_UPDATE_CHANNEL, USER_PROFILE_CHANGED_CHANNEL, type UserProfile, type UserProfilePatch } from '@shared/agents/userProfile'
import { auxiliaryChannels, type AuxiliarySettings, type AuxiliarySnapshot, type AuxiliaryTarget } from '@shared/providers/auxiliaryRouting'
import { INSTRUCTION_PREDICTION_CHANNELS, type InstructionPredictionRequest, type InstructionPredictionResult, type InstructionPredictionSettingsPatch, type InstructionPredictionSignalInput, type InstructionPredictionStateSnapshot, type InstructionPredictionSummarizeRequest, type InstructionPredictionSummarizeResult } from '@shared/agents/instructionPrediction'
import { AGENT_HOOK_CHANNELS, type AgentHooksSnapshot } from '@shared/agents/agentHooks'
import type { PredictionLearningRequest, PredictionLearningReview } from '@shared/agents/predictionLearning'
import { PREDICTION_HISTORY_CHANNEL, type ChatPredictionHistoryRequest, type PredictionPage } from '@shared/agents/predictionHistory'
import { RUNTIME_CONTEXT_LEDGER_CHANNEL } from '@shared/runtime/runtimeContextLedger'
import type { PlanApplyPatchActor, PlanApplyPatchOperation } from '@shared/plans/planApplyPatch'
import type { PlanChangeExplainQuery } from '@shared/plans/planChangeExplain'
import type { PlanMountSnapshot } from '@shared/plans/planMountSnapshot'
import type { PlanApprovalResponsePayload, PlanCreateMutationResultPayload, PlanCreatePayload, PlanImportedMediaDto, PlanImportMediaPayload, PlanListPayload, PlanListRequestPayload, PlanManagePayload, PlanMutationResultPayload, PlanStepEditPayload, PlanStepMovePayload, PlanUpdateMutationResultPayload } from '@shared/chat/workbenchProtocol'

export function createAgentsPreloadApi({ ipcRenderer, webUtils, cachedInvoke, clearCachedInvokes }: PreloadBridgeContext) {
  const settings = (raw: unknown) => readRegexRulesSettings(raw && typeof raw === 'object' && 'document' in raw ? raw.document ?? raw : raw)
  const importResult = (raw: unknown): RegexRulesImportResult => {
    if (raw && typeof raw === 'object' && 'ok' in raw) {
      if (raw.ok === false && 'error' in raw && typeof raw.error === 'string') return { ok: false, error: raw.error }
      if (raw.ok === true && 'settings' in raw && 'format' in raw && (raw.format === 'hbs' || raw.format === 'sillytavern')
        && 'importedPackCount' in raw && typeof raw.importedPackCount === 'number'
        && 'importedRuleCount' in raw && typeof raw.importedRuleCount === 'number') {
        return { ok: true, settings: settings(raw.settings), format: raw.format, importedPackCount: raw.importedPackCount, importedRuleCount: raw.importedRuleCount }
      }
    }
    throw new Error('invalid_regex_import_result')
  }
  const regex: RegexRulesWorkbenchApi = {
    getRegexRules: async () => settings(await ipcRenderer.invoke(REGEX_RULES_CHANNELS.get)),
    updateRegexRules: async patch => settings(await ipcRenderer.invoke(REGEX_RULES_CHANNELS.update, patch)),
    validateRegexRulesImport: async json => importResult(await ipcRenderer.invoke(REGEX_RULES_CHANNELS.validate, json)),
    importRegexRules: async json => importResult(await ipcRenderer.invoke(REGEX_RULES_CHANNELS.import, json)),
    exportRegexRules: async ids => {
      const result: unknown = await ipcRenderer.invoke(REGEX_RULES_CHANNELS.export, ids)
      if (typeof result !== 'string') throw new Error('invalid_regex_export')
      return result
    },
    onRegexRulesChanged: listener => {
      const handle = (_event: Electron.IpcRendererEvent, raw: unknown) => listener(settings(raw))
      ipcRenderer.on(REGEX_RULES_CHANNELS.changed, handle)
      return () => { ipcRenderer.removeListener(REGEX_RULES_CHANNELS.changed, handle) }
    },
  }
  return {
    ...regex,
    listPersonalCommands: (input: PersonalQuery): Promise<PersonalCommandList> => ipcRenderer.invoke(personalChannels.list, input),
    editPersonalCommand: (input: PersonalEdit): Promise<PersonalCommandItem | null> => ipcRenderer.invoke(personalChannels.edit, input),
    loadAgentProfiles: (): Promise<AgentProfile[]> =>
    cachedInvoke('config:agent-profiles:load', IPC_CACHE_TTL_MS.agentProfiles),
    onAgentConfigurationChanged: (callback: (event: AgentManagementChanged) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: AgentManagementChanged) => {
      clearCachedInvokes('config:agent-profiles:load')
      clearCachedInvokes('assets:list-manifests')
      clearCachedInvokes(RUNTIME_CONTEXT_LEDGER_CHANNEL)
      callback(value)
    }
    ipcRenderer.on(AGENT_MANAGEMENT_CHANGED_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(AGENT_MANAGEMENT_CHANGED_CHANNEL, handler) }
  },
    readAgentUsage: (input?: AgentUsageReadInput): Promise<AgentUsageSnapshot> =>
      ipcRenderer.invoke(AGENT_USAGE_READ_CHANNEL, input),
    clearAgentUsage: (): Promise<void> => ipcRenderer.invoke(AGENT_USAGE_CLEAR_CHANNEL),
    recordPredictionUsage: (requestId: string, event: PredictionUsageEvent): Promise<void> =>
      ipcRenderer.invoke(PREDICTION_USAGE_EVENT_CHANNEL, requestId, event),
    manageUsage: (input: UsageCommand): Promise<UsageGovernance> => ipcRenderer.invoke(usageGovernanceChannels.manage, input),
    onUsageNoticeOpen: (open: (id: string) => void) => {
      const handle = (_event: Electron.IpcRendererEvent, id: unknown) => { if (typeof id === 'string' && id) open(id) }
      ipcRenderer.on(usageGovernanceChannels.open, handle)
      return () => { ipcRenderer.removeListener(usageGovernanceChannels.open, handle) }
    },
    onUsageRulesChanged: (changed: () => void) => {
      const handle = () => changed()
      ipcRenderer.on(usageGovernanceChannels.changed, handle)
      return () => { ipcRenderer.removeListener(usageGovernanceChannels.changed, handle) }
    },
    agentTask: (input: AgentTaskRequest): Promise<AgentTaskResponse> => ipcRenderer.invoke(AGENT_TASK_CHANNEL, input),
    stageWorkflow: (input: StageWorkflowRequest): Promise<StageWorkflowResponse> => ipcRenderer.invoke(STAGE_WORKFLOW_CHANNEL, input),
    onStageWorkflowChanged: (callback: (event: StageWorkflowChanged) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, change: StageWorkflowChanged) => callback(change)
    ipcRenderer.on(STAGE_WORKFLOW_CHANGED_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(STAGE_WORKFLOW_CHANGED_CHANNEL, handler) }
  },
    onAgentTaskChanged: (callback: (event: AgentTaskChanged) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: AgentTaskChanged) => callback(value)
    ipcRenderer.on(AGENT_TASK_CHANGED_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(AGENT_TASK_CHANGED_CHANNEL, handler) }
  },
    previewDraftPromptContext: (input?: DraftPromptContextRequest): Promise<DraftPromptContextPreview> => ipcRenderer.invoke(DRAFT_PROMPT_PREVIEW_CHANNEL, input),
    getModelTuning: async (): Promise<ModelTuningSettings> => parseModelTuningSettings(await ipcRenderer.invoke(MODEL_TUNING_CHANNELS.get) as unknown),
    updateModelTuning: async (patch: ModelTuningUpdate): Promise<ModelTuningSettings> => parseModelTuningSettings(await ipcRenderer.invoke(MODEL_TUNING_CHANNELS.update, patch) as unknown),
    validateModelTuningImport: async (json: string): Promise<ModelTuningImportResult> => parseModelTuningImportResult(await ipcRenderer.invoke(MODEL_TUNING_CHANNELS.validate, json) as unknown),
    importModelTuning: async (json: string): Promise<ModelTuningImportResult> => parseModelTuningImportResult(await ipcRenderer.invoke(MODEL_TUNING_CHANNELS.import, json) as unknown),
    exportModelTuning: async (): Promise<string> => {
      const result: unknown = await ipcRenderer.invoke(MODEL_TUNING_CHANNELS.export)
      if (typeof result !== 'string') throw new Error('model_tuning_export_invalid')
      return result
    },
    getUserProfile: (): Promise<UserProfile> => ipcRenderer.invoke(USER_PROFILE_GET_CHANNEL),
    readAgentHooks: (): Promise<AgentHooksSnapshot> => ipcRenderer.invoke(AGENT_HOOK_CHANNELS.read),
    setAgentHookEnabled: (input: { id: string; enabled: boolean }): Promise<AgentHooksSnapshot> => ipcRenderer.invoke(AGENT_HOOK_CHANNELS.setEnabled, input),
    openAppConfiguration: (): Promise<void> => ipcRenderer.invoke(AGENT_HOOK_CHANNELS.openConfig),
    onAgentHooksChanged: (listener: (snapshot: AgentHooksSnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: AgentHooksSnapshot) => listener(snapshot)
    ipcRenderer.on(AGENT_HOOK_CHANNELS.changed, handler)
    return () => { ipcRenderer.removeListener(AGENT_HOOK_CHANNELS.changed, handler) }
  },
    updateUserProfile: (patch: UserProfilePatch): Promise<UserProfile> => ipcRenderer.invoke(USER_PROFILE_UPDATE_CHANNEL, patch),
    onUserProfileChanged: (listener: (profile: UserProfile) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, profile: UserProfile) => listener(profile)
    ipcRenderer.on(USER_PROFILE_CHANGED_CHANNEL, handler)
    return () => { ipcRenderer.removeListener(USER_PROFILE_CHANGED_CHANNEL, handler) }
  },
    getAuxiliaryRouting: (): Promise<AuxiliarySnapshot> => ipcRenderer.invoke(auxiliaryChannels.read),
    setAuxiliaryRouting: (settings: AuxiliarySettings, expected?: AuxiliarySettings): Promise<AuxiliarySnapshot> =>
      ipcRenderer.invoke(auxiliaryChannels.save, settings, ...(expected ? [expected] : [])),
    testAuxiliaryRoute: (target: AuxiliaryTarget, localOnly: boolean): Promise<{ ok: boolean; reason?: string }> =>
      ipcRenderer.invoke(auxiliaryChannels.test, target, localOnly),
    readPredictionLedger: (sessionId: string, requestId?: string): Promise<import('@shared/agents/predictionPolicy').PredictionLedgerRow[]> =>
      ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.ledger, sessionId, requestId),
    previewInstructionPrediction: (request: InstructionPredictionRequest): Promise<import('@shared/agents/predictionPolicy').PredictionPreview> =>
      ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.preview, request),
    readPredictionEnvironment: (request: InstructionPredictionRequest): Promise<PredictionEnvironment> =>
      ipcRenderer.invoke(ENVIRONMENT_CHANNEL, request),
    commandLayout:(change?:{before:CommandLayout;after:CommandLayout}):Promise<CommandLayout>=>ipcRenderer.invoke(LAYOUT_CHANNEL,change),
    getInstructionPredictionState: (): Promise<InstructionPredictionStateSnapshot> =>
    ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.getState),
    updateInstructionPredictionSettings: (patch: InstructionPredictionSettingsPatch): Promise<InstructionPredictionStateSnapshot> =>
    ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.updateSettings, patch),
    saveInstructionPredictionProfile: (content: string): Promise<InstructionPredictionStateSnapshot> =>
    ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.saveProfile, content),
    summarizeInstructionPredictionProfile: (request?: InstructionPredictionSummarizeRequest): Promise<InstructionPredictionSummarizeResult> =>
    ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.summarizeProfile, request),
    predictionHistory: (request: ChatPredictionHistoryRequest): Promise<PredictionPage> =>
      ipcRenderer.invoke(PREDICTION_HISTORY_CHANNEL, request),
    predictInstruction: (request: InstructionPredictionRequest): Promise<InstructionPredictionResult> =>
    ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.predict, request),
    cancelInstructionPrediction: (requestId: string): Promise<boolean> =>
    ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.cancel, requestId),
    recordInstructionPredictionSignal: (signal: InstructionPredictionSignalInput): Promise<InstructionPredictionStateSnapshot> =>
    ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.recordSignal, signal),
    reviewPredictionLearning: (request: PredictionLearningRequest): Promise<PredictionLearningReview> =>
      ipcRenderer.invoke(INSTRUCTION_PREDICTION_CHANNELS.review, request),
    onInstructionPredictionChanged: (listener: (snapshot: InstructionPredictionStateSnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: InstructionPredictionStateSnapshot) => listener(snapshot)
    ipcRenderer.on(INSTRUCTION_PREDICTION_CHANNELS.changed, handler)
    return () => { ipcRenderer.removeListener(INSTRUCTION_PREDICTION_CHANNELS.changed, handler) }
  },
    saveAgentProfiles: (agentProfiles: AgentProfile[]): Promise<AgentProfile[]> =>
    (ipcRenderer.invoke('config:agent-profiles:save', agentProfiles) as Promise<AgentProfile[]>).then((profiles) => {
      clearCachedInvokes('config:agent-profiles:load')
      return profiles
    }),
    getPlanProjectPath: (): Promise<string | null> =>
    ipcRenderer.invoke('config:plan-project-path:get'),
    getPlanProjectPathHistory: (): Promise<string[]> =>
    ipcRenderer.invoke('config:plan-project-path-history:get'),
    removePlanProjectPathHistoryEntry: (planProjectPath: string | null): Promise<string[]> =>
    ipcRenderer.invoke('config:plan-project-path-history:remove', planProjectPath),
    setPlanProjectPath: (planProjectPath: string | null): Promise<string | null> =>
    ipcRenderer.invoke('config:plan-project-path:set', planProjectPath),
    loadSubagentProfiles: (): Promise<SubagentProfilesSnapshot> => ipcRenderer.invoke('config:subagent-profiles:load'),
    saveSubagentProfiles: (input: SubagentProfilesUpdate): Promise<SubagentProfilesSnapshot> => ipcRenderer.invoke('config:subagent-profiles:save', input),
    getOrchestratorSettings: (): Promise<OrchestratorSettings> => ipcRenderer.invoke(ORCHESTRATOR_SETTINGS_CHANNELS.get),
    setOrchestratorSettings: (patch: OrchestratorSettingsUpdate): Promise<OrchestratorSettings> => ipcRenderer.invoke(ORCHESTRATOR_SETTINGS_CHANNELS.set, patch),
    onOrchestratorSettingsChanged: (listener: (settings: OrchestratorSettings) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, settings: OrchestratorSettings) => listener(settings)
      ipcRenderer.on(ORCHESTRATOR_SETTINGS_CHANNELS.changed, handler)
      return () => { ipcRenderer.removeListener(ORCHESTRATOR_SETTINGS_CHANNELS.changed, handler) }
    },
    getAgentContextPreview: async (input: AgentContextPreviewRequest): Promise<AgentContextPreview> =>
    parseAgentContextPreview(await ipcRenderer.invoke(AGENT_CONTEXT_PREVIEW_CHANNEL, parseAgentContextPreviewRequest(input)) as unknown),
    planList: (params?: PlanListRequestPayload): Promise<PlanListPayload> =>
    ipcRenderer.invoke('plan:list', params),
    planCreate: (payload: PlanCreatePayload): Promise<PlanCreateMutationResultPayload> =>
    ipcRenderer.invoke('plan:create', payload),
    planImportMedia: (payload: PlanImportMediaPayload): Promise<PlanImportedMediaDto> =>
    ipcRenderer.invoke('plan:import-media', payload),
    planImportSelectedMedia: async (planId: string, file: File): Promise<PlanImportedMediaDto | null> => {
    const sourcePath = webUtils.getPathForFile(file)
    return sourcePath ? await ipcRenderer.invoke('plan:import-selected-media', { planId, sourcePath, mimeType: file.type }) : null
  },
    resolvePlanMediaPreview: (payload: { planId: string; relativePath: string }): Promise<string> =>
    ipcRenderer.invoke('plan:resolve-media-preview', payload),
    planRevisions: (payload: { planId: string; limit?: number }): Promise<any> =>
    ipcRenderer.invoke('plan:revisions', payload),
    planChangeExplain: (payload: { planId: string } & PlanChangeExplainQuery): Promise<any> =>
    ipcRenderer.invoke('plan:change-explain', payload),
    planStorageDebug: (payload?: { planId?: string }): Promise<any> =>
    ipcRenderer.invoke('plan:storage-debug', payload ?? {}),
    planManage: (payload: PlanManagePayload): Promise<PlanMutationResultPayload> =>
    ipcRenderer.invoke('plan:manage', payload),
    planApplyPatch: (payload: {
    planId: string
    snapshot: PlanMountSnapshot
    operations: PlanApplyPatchOperation[]
    actor?: PlanApplyPatchActor
    authorId?: string
    authorName?: string
    authorRole?: string
  }): Promise<any> =>
    ipcRenderer.invoke('plan:apply-patch', payload),
    planStepEdit: (payload: PlanStepEditPayload): Promise<PlanUpdateMutationResultPayload> =>
    ipcRenderer.invoke('plan:step-edit', payload),
    planStepMove: (payload: PlanStepMovePayload): Promise<PlanUpdateMutationResultPayload> =>
    ipcRenderer.invoke('plan:step-move', payload),
    planApprovalResponse: (payload: PlanApprovalResponsePayload): Promise<PlanUpdateMutationResultPayload> =>
    ipcRenderer.invoke('plan:approval-response', payload),
  }
}
