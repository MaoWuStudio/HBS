// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpServerAsset } from '@shared/assets/assetContracts'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import {
  compileRuntimeToolSurface,
  type RuntimeToolSurfaceCompilerResult,
} from '@shared/tools/runtimeToolSurfaceCompiler'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'

import type { HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'

const bindingDependencies = vi.hoisted(() => ({
  binding: Object.freeze({ resolveTools: vi.fn() }),
  deferredBinding: Object.freeze({ resolveTools: vi.fn() }),
  createBinding: vi.fn(),
  createDeferredBinding: vi.fn(),
}))

vi.mock('../../harness/chat/hbs-harness-workspace-runtime-tools', async () => ({
  HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES: (await import('../../harness/chat/hbs-harness-workspace-runtime-tool-contract')).HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES,
  createHbsHarnessWorkspaceRuntimeToolBinding: bindingDependencies.createBinding,
  createDeferredHbsHarnessWorkspaceRuntimeToolBinding: bindingDependencies.createDeferredBinding,
}))

import {
  resolveChatCoreToolAuthorityFailureReasonCode,
  resolveChatCoreToolSurfaceAuthorityDecision,
} from './chat-core-tool-surface-authority'
import {
  admitChatDispatchContextOwner,
  resolveChatDispatchHarnessCoreMigrationScope,
} from './chat-dispatch-harness-core-owner'
import {
  isDeferredChatHarnessCoreToolSurfaceEligible,
  projectChatHarnessCoreWorkspaceToolSurface,
  tryCreateChatHarnessCoreWorkspaceToolBinding,
  tryCreateDeferredChatHarnessCoreWorkspaceToolBinding,
} from './chat-dispatch-harness-core-tool-binding'
import {
  ChatSessionCoreRouteUnsupportedError,
  createAdmittedChatTranscriptWriterSelection,
  selectChatDispatchTranscriptWriter,
} from './chat-dispatch-transcript-writer'
import { filterCompiledTools } from './chat-turn-capabilities'

import type { HarnessEvent } from '@hongbaoshu/harness-core'

import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import {
  ComputerUseService,
  installComputerUseService,
  resetComputerUseServiceForTesting,
} from '../../computer-use/computer-use-service'
import type { ComputerUseSidecarClient } from '../../computer-use/sidecar-client'
import { AgentHookRuntime, installAgentHookRuntime } from '../../harness/hooks/agent-hook-runtime'
import {
  createHbsHarnessCoreAssistantMetadata,
  readHbsHarnessCorePresentation,
  readHbsHarnessCoreProviderMessageMetadata,
} from '../../persistence/database/hbs-harness-core-presentation'
import { bindDiscoveryTurn } from '../../secretary/discovery-turn'
import { createChatProviderProjectionControllers } from '../providers/chat-provider-response-projection-controller'
import {
  activateAdmittedChatTurnProjection,
  appendAdmittedChatTurnText,
  appendAdmittedChatTurnThinking,
  appendAdmittedChatTurnToolCall,
  bindAdmittedChatTurnCanonicalRoute,
  claimRuntimeCapabilityDiagnosticOrderAnchor,
  createAdmittedChatTurnProjection,
  markAdmittedChatTurnStreamStarted,
  mergeAdmittedChatTurnMetadata,
  projectSamplingAttempt,
  readAdmittedChatTurnMetadata,
  resetAdmittedChatTurnSegment,
  resolveAdmittedChatTurnTimestamp,
  resolveRuntimeCapabilityDiagnosticAttachmentTarget,
  settleAdmittedChatTurnToolCall,
} from './chat-active-turn-projection'
import { createAdmittedChatHarnessCoreDurableTurn } from './chat-dispatch-harness-core-durable-turn'
import { settleChatDispatchWithStop } from './chat-dispatch-stop-settlement'
import {
  CHAT_RESPONSE_PROJECTION_FLUSH_MS,
  createChatResponseProjectionCoalescer,
  shouldFlushProjectionBeforeMetadata,
} from './chat-dispatch-support'
import type { AdmittedChatTranscriptLifecycle } from './chat-dispatch-transcript-lifecycle'
import { drainChatTerminalsBeforeProviderTeardown } from './chat-shutdown-terminal-drain'
import { createChatStreamProjection } from './chat-stream-projection'


const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

describe('chat dispatch context owner admission and transcript writer selection', () => {
  type OwnerAdmissionInput = Parameters<typeof admitChatDispatchContextOwner>[0]

  function eligibleInput(overrides: Partial<OwnerAdmissionInput> = {}): OwnerAdmissionInput {
    return {
      params: { userMessageId: 'user-message-1' },
      observedTranscriptOwner: 'unassigned_v1',
      executionRoute: {
        kind: 'direct_model',
        backendType: 'native_agent',
        providerId: 'anthropic',
        authOwner: 'host',
      },
      providerHistoryOwnership: 'host_full',
      providerName: 'anthropic-messages',
      hasRawHarnessModel: true,
      hasRawHarnessCoreToolModel: true,
      messages: [{ role: 'user', content: 'current question' }],
      providerAllowedTools: [],
      capabilityEntries: [],
      mcpServerAssets: [],
      hasPersistedContextReplacement: false,
      structuredToolsRequestIntent: { required: false },
      contextWindowCapability: { status: 'known' },
      ...overrides,
    }
  }

  it.each([
    ['claude_code', 'claude_cli'],
    ['codex', 'codex_app_server'],
    ['grok_build', 'acp'],
  ] as const)('keeps the %s external Agent route on the explicit legacy compatibility owner', (backendType, transport) => {
    expect(admitChatDispatchContextOwner(eligibleInput({
      executionRoute: { kind: 'external_agent', backendType, runtimeId: backendType, transport, authOwner: 'runtime' },
    }))).toBe('legacy')
  })

  it('admits the Host-owned OpenAI subscription route, unknown-window turns, and ignores obsolete SDK labels', () => {
    expect(admitChatDispatchContextOwner(eligibleInput({
      executionRoute: { kind: 'direct_model', backendType: 'native_agent', providerId: 'openai-codex', authOwner: 'host' },
      providerName: 'openai-codex-oauth',
    }))).toBe('harness_core')
    expect(resolveChatDispatchHarnessCoreMigrationScope(eligibleInput({ providerName: 'claude-code-sdk' }))).toBe('core_required')
    expect(admitChatDispatchContextOwner(eligibleInput({ contextWindowCapability: { status: 'unknown' } }))).toBe('harness_core')
  })

  it('admits Core from a canonical user identity and keeps unbound tool or replaced-context turns on legacy', () => {
    expect(admitChatDispatchContextOwner(eligibleInput())).toBe('harness_core')
    expect(admitChatDispatchContextOwner(eligibleInput({ providerName: 'xai-responses', hasRawHarnessCoreToolModel: false }))).toBe('harness_core')
    expect(admitChatDispatchContextOwner(eligibleInput({ params: {} }))).toBe('legacy')
    expect(admitChatDispatchContextOwner(eligibleInput({ providerAllowedTools: ['file_read'] }))).toBe('legacy')
    expect(admitChatDispatchContextOwner(eligibleInput({ hostDirectToolPromptProjection: { toolNames: ['file_read'] } }))).toBe('legacy')
    expect(admitChatDispatchContextOwner(eligibleInput({ hasPersistedContextReplacement: true }))).toBe('legacy')
  })

  it('ignores Host tool history only for an already observed Core transcript', () => {
    const messages: OwnerAdmissionInput['messages'] = [{
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'historical-call', name: 'read', arguments: { path: 'notes.txt' }, status: 'completed', result: 'historical result' }],
    }, {
      role: 'user',
      content: 'continue without tools',
    }]
    expect(admitChatDispatchContextOwner(eligibleInput({ observedTranscriptOwner: 'unassigned_v1', messages }))).toBe('legacy')
    expect(admitChatDispatchContextOwner(eligibleInput({ observedTranscriptOwner: 'legacy', messages }))).toBe('legacy')
    expect(admitChatDispatchContextOwner(eligibleInput({ observedTranscriptOwner: 'core_v1', messages }))).toBe('harness_core')
    expect(admitChatDispatchContextOwner(eligibleInput({
      observedTranscriptOwner: 'core_v1',
      messages: [...messages, { role: 'assistant', content: 'invalid current tail' }],
    }))).toBe('legacy')
  })

  it('admits an exact Main-issued raw-model tool surface without trusting prompt flags', () => {
    const bound = eligibleInput({
      providerAllowedTools: ['file_read', 'glob_files'],
      capabilityEntries: [{ name: 'file_read' }, { name: 'glob_files' }],
      structuredToolsRequestIntent: { required: true },
      hostDirectToolPromptProjection: { toolNames: ['read', 'glob'], guidance: 'Use the admitted tools.' },
      hasIssuedHarnessCoreToolBinding: true,
    })
    expect(admitChatDispatchContextOwner(bound)).toBe('harness_core')
    expect(admitChatDispatchContextOwner({ ...bound, providerName: 'xai-responses', hasRawHarnessCoreToolModel: false })).toBe('legacy')
    expect(admitChatDispatchContextOwner({ ...bound, hasRawHarnessModel: false })).toBe('legacy')
    expect(admitChatDispatchContextOwner({ ...bound, capabilityEntries: [{ name: 'file_read' }] })).toBe('legacy')
    expect(admitChatDispatchContextOwner({ ...bound, hasIssuedHarnessCoreToolBinding: false })).toBe('legacy')
  })

  it('admits supported image projections independently from token estimates and checks GPT-6 detailed images', () => {
    const messages: OwnerAdmissionInput['messages'] = [{
      role: 'user',
      content: 'Describe this map.',
      images: [{ type: 'image', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64, detail: 'auto' }],
    }]
    expect(admitChatDispatchContextOwner(eligibleInput({ messages, providerVisionCapability: 'supported', providerImageMediaTypes: ['image/png'] }))).toBe('harness_core')
    expect(admitChatDispatchContextOwner(eligibleInput({ messages, providerVisionCapability: 'supported', providerImageMediaTypes: ['image/png'], providerImageTokenUpperBound: 10_001 }))).toBe('harness_core')
    expect(admitChatDispatchContextOwner(eligibleInput({ messages, providerVisionCapability: 'unknown', providerImageMediaTypes: ['image/png'], providerImageTokenUpperBound: 10_000 }))).toBe('harness_core')
    expect(admitChatDispatchContextOwner(eligibleInput({ messages, providerVisionCapability: 'unsupported', providerImageMediaTypes: ['image/png'] }))).toBe('legacy')
    expect(admitChatDispatchContextOwner(eligibleInput({ messages, providerVisionCapability: 'unknown' }))).toBe('legacy')
    expect(admitChatDispatchContextOwner(eligibleInput({ messages, providerImageMediaTypes: ['image/png'] }))).toBe('legacy')
    expect(admitChatDispatchContextOwner(eligibleInput({ messages, providerVisionCapability: 'supported', providerImageMediaTypes: ['image/jpeg'], providerImageTokenUpperBound: 10_000 }))).toBe('legacy')
    expect(admitChatDispatchContextOwner(eligibleInput({ messages, providerName: 'xai-responses', providerVisionCapability: 'supported', providerImageMediaTypes: ['image/png'] }))).toBe('harness_core')

    const gpt6Input = eligibleInput({
      providerName: 'openai-codex-oauth',
      executionRoute: { kind: 'direct_model', backendType: 'native_agent', providerId: 'openai-codex', modelId: 'gpt-6.2-sol', authOwner: 'host' },
      messages: [{ role: 'user', content: 'image', images: [{ type: 'image', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64, detail: 'original' }] }],
      providerVisionCapability: 'supported',
      providerImageMediaTypes: ['image/png'],
    })
    expect(admitChatDispatchContextOwner(gpt6Input)).toBe('harness_core')
    expect(admitChatDispatchContextOwner({ ...gpt6Input, providerVisionCapability: 'unsupported' })).toBe('legacy')
    expect(admitChatDispatchContextOwner({ ...gpt6Input, providerImageMediaTypes: ['image/jpeg'] })).toBe('legacy')
  })

  it('selects transcript writers across legacy, unassigned, and Core sessions and guards product mutation', () => {
    expect(() => selectChatDispatchTranscriptWriter({
      observedOwner: 'legacy', eligibleForHarnessCore: true, allowUnassignedCoreClaim: true, migrationScope: 'core_required',
    })).toThrowError(ChatSessionCoreRouteUnsupportedError)
    expect(selectChatDispatchTranscriptWriter({
      observedOwner: 'legacy', eligibleForHarnessCore: true, allowUnassignedCoreClaim: true, migrationScope: 'legacy_compatibility',
    })).toBe('legacy')

    expect(selectChatDispatchTranscriptWriter({
      observedOwner: 'unassigned_v1', eligibleForHarnessCore: true, allowUnassignedCoreClaim: true, migrationScope: 'core_required',
    })).toBe('harness_core')
    expect(() => selectChatDispatchTranscriptWriter({
      observedOwner: 'unassigned_v1', eligibleForHarnessCore: true, allowUnassignedCoreClaim: false, migrationScope: 'core_required',
    })).toThrowError(ChatSessionCoreRouteUnsupportedError)
    expect(() => selectChatDispatchTranscriptWriter({
      observedOwner: 'unassigned_v1', eligibleForHarnessCore: false, allowUnassignedCoreClaim: true, migrationScope: 'core_required',
    })).toThrowError(ChatSessionCoreRouteUnsupportedError)
    expect(selectChatDispatchTranscriptWriter({
      observedOwner: 'unassigned_v1', eligibleForHarnessCore: true, allowUnassignedCoreClaim: true, migrationScope: 'legacy_compatibility',
    })).toBe('legacy')

    expect(selectChatDispatchTranscriptWriter({
      observedOwner: 'core_v1', eligibleForHarnessCore: true, allowUnassignedCoreClaim: false, migrationScope: 'core_required',
    })).toBe('harness_core')
    expect(() => selectChatDispatchTranscriptWriter({
      observedOwner: 'core_v1', eligibleForHarnessCore: false, allowUnassignedCoreClaim: false, migrationScope: 'core_required',
    })).toThrowError(ChatSessionCoreRouteUnsupportedError)

    const selectLegacyWriter = vi.fn()
    const makeSelection = (observedOwner: 'unassigned_v1' | 'core_v1', migrationScope: 'legacy_compatibility' | 'core_required') =>
      createAdmittedChatTranscriptWriterSelection({
        allowUnassignedCoreClaim: true,
        migrationScope,
        transcriptLifecycle: {
          observedOwner,
          selectedWriter: undefined,
          pendingUserTurn: undefined,
          selectLegacyWriter,
          acceptCoreTurnStarted: vi.fn(),
          acceptCoreTurnTerminal: vi.fn(),
        },
      })
    expect(makeSelection('unassigned_v1', 'legacy_compatibility').selectForProductMutation()).toBe('selected')
    expect(selectLegacyWriter).toHaveBeenCalledOnce()
    expect(makeSelection('core_v1', 'core_required').selectForProductMutation()).toBe('core_route_unsupported')
    expect(makeSelection('unassigned_v1', 'core_required').selectForProductMutation()).toBe('core_route_unsupported')
  })
})

describe('Core tool-surface authority policy and compiled tool filtering', () => {
  it('preserves the concrete permission authority failure for an automatic model-only turn and stays quiet when no tools are requested', () => {
    const reasonCode = resolveChatCoreToolAuthorityFailureReasonCode({
      hasRawHarnessCoreToolModel: true,
      workspaceBindingReady: true,
      permissionSelection: { status: 'ready' },
      permissionCatalogReady: true,
      sessionSecurityInstanceReady: true,
      turnPermissionResolution: { status: 'unavailable', reasonCode: 'hbs_permission_turn_environment_invalid' },
      executionContextReady: false,
    })

    const decision = resolveChatCoreToolSurfaceAuthorityDecision({
      requestedWorkspaceToolNames: ['file_read'],
      requestedAllowedToolsSource: 'profile-default',
      authorityFailureReasonCode: reasonCode,
    })

    expect(decision.status).toBe('model_only')
    if (decision.status === 'model_only') {
      expect(normalizeProviderMessageMetadata(decision.metadata)).toEqual({
        providerStats: {
          source: 'hbs_core_tool_surface',
          status: 'warning',
          runtimeStatus: 'model_only',
          toolSurfaceStatus: 'model_only',
          summary: 'HBS tools are unavailable for this turn; the model response will continue without tools.',
          reasonCode: 'hbs_permission_turn_environment_invalid',
        },
      })
    }

    expect(resolveChatCoreToolSurfaceAuthorityDecision({
      requestedWorkspaceToolNames: [],
      requestedAllowedToolsSource: 'profile-default',
      authorityFailureReasonCode: 'hbs_permission_turn_workspace_invalid',
    })).toEqual({ status: 'available' })
  })

  it.each([
    ['chat_core_tool_model_unavailable', 'chat_core_tool_model_unavailable'],
    ['hbs_permission_profile_catalog_unavailable', 'chat_core_tool_permission_profile_unavailable'],
    ['hbs_permission_turn_workspace_identity_changed', 'chat_core_tool_workspace_identity_unavailable'],
    ['hbs_permission_turn_environment_invalid', 'chat_core_tool_environment_unavailable'],
    ['chat_workspace_execution_context_unavailable', 'chat_core_tool_execution_context_unavailable'],
  ] as const)('fails closed for explicit tools: %s', (reasonCode, errorCode) => {
    expect(resolveChatCoreToolSurfaceAuthorityDecision({
      requestedWorkspaceToolNames: ['file_write'],
      requestedAllowedToolsSource: 'explicit-caller',
      authorityFailureReasonCode: reasonCode,
    })).toEqual({ status: 'rejected', reasonCode, errorCode })
  })

  it('filters each tool list independently without promoting a visible tool to executable', () => {
    const entry = createBuiltinCapability('file_read')
    const surface = {
      ...compileRuntimeToolSurface({}),
      allowedTools: ['file_read', 'web_search', 'file_write'],
      visibleToolNames: ['file_write', 'file_read', 'web_search'],
      executableToolNames: ['web_search', 'file_read'],
      capabilityEntries: [entry, createBuiltinCapability('web_search')],
    }
    const narrowed = filterCompiledTools(surface, (name) => name !== 'web_search')
    expect(narrowed.allowedTools).toEqual(['file_read', 'file_write'])
    expect(narrowed.visibleToolNames).toEqual(['file_write', 'file_read'])
    expect(narrowed.executableToolNames).toEqual(['file_read'])
    expect(narrowed.capabilityEntries).toEqual([entry])
    expect(surface.executableToolNames).toEqual(['web_search', 'file_read'])
    expect(surface.capabilityEntries).toHaveLength(2)
  })
})

describe('chat Harness Core workspace tool binding admission', () => {
  const TOOL_NAMES = Object.freeze([
    'file_read', 'view_image', 'file_write', 'file_edit', 'glob_files', 'search_files',
    'web_search', 'web_fetch', 'run_command', 'ask_user_question', 'todo_write', 'task_output',
  ])

  const DEFAULT_PROFILE_TOOL_NAMES = Object.freeze([
    ...TOOL_NAMES,
    'list_files', 'get_resource_index', 'probe_media', 'transcribe_media', 'extract_ocr_text',
    'extract_keyframes', 'convert_document_structure', 'batch_process_resources', 'create_compatible_copy',
    'ensure_media_compatible', 'create_destructive_action_candidate', 'file_move', 'file_delete',
    'runtime.list_domains', 'runtime.get_status',
  ])

  type BindingInput = Parameters<typeof tryCreateChatHarnessCoreWorkspaceToolBinding>[0]
  type DeferredBindingInput = Parameters<typeof tryCreateDeferredChatHarnessCoreWorkspaceToolBinding>[0]

  function compiledSurface(
    names: readonly string[] = TOOL_NAMES,
    capabilityEntries: readonly RuntimeCapabilityEntry[] = names.map((name) => createBuiltinCapability(name)),
  ): RuntimeToolSurfaceCompilerResult {
    return {
      schemaVersion: 'test-runtime-tool-surface' as RuntimeToolSurfaceCompilerResult['schemaVersion'],
      source: 'chat-harness-core-tool-binding-test',
      generatedAt: '2026-08-29T00:00:00.000Z',
      toolsSourceEnabled: true,
      allowedTools: [...names],
      capabilityEntries: [...capabilityEntries],
      visibleToolNames: [...names],
      executableToolNames: [...names],
    }
  }

  function bindingInput(overrides: Partial<BindingInput> = {}): BindingInput {
    return {
      sessionId: 'session-core-workspace-binding',
      turnId: 'turn-core-workspace-binding',
      hasCanonicalUserTurnIdentity: true,
      executionRouteKind: 'direct_model',
      hasRawHarnessCoreToolModel: true,
      runtimeAuthorityGeneration: 1,
      permissionState: {} as Readonly<HbsTurnPermissionState>,
      executionContext: {} as Readonly<ToolExecutionContext>,
      workspacePath: 'C:\\workspace',
      providerAllowedTools: TOOL_NAMES,
      providerImageMediaTypes: ['image/png'],
      compiledSurface: compiledSurface(),
      requestCommandApproval: vi.fn(),
      ...overrides,
    }
  }

  function deferredBindingInput(overrides: Partial<DeferredBindingInput> = {}): DeferredBindingInput {
    return {
      sessionId: 'session-core-workspace-deferred-binding',
      turnId: 'turn-core-workspace-deferred-binding',
      hasCanonicalUserTurnIdentity: true,
      executionRouteKind: 'direct_model',
      hasRawHarnessCoreToolModel: true,
      runtimeAuthorityGeneration: 1,
      resolveAuthority: vi.fn(async () => ({
        rollback: vi.fn(),
        permissionState: {} as Readonly<HbsTurnPermissionState>,
        executionContext: {} as Readonly<ToolExecutionContext>,
      })),
      workspacePath: 'C:\\workspace',
      providerAllowedTools: TOOL_NAMES,
      providerImageMediaTypes: ['image/png'],
      compiledSurface: compiledSurface(),
      requestCommandApproval: vi.fn(),
      ...overrides,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    bindingDependencies.createBinding.mockReturnValue(bindingDependencies.binding)
    bindingDependencies.createDeferredBinding.mockReturnValue(bindingDependencies.deferredBinding)
  })

  it('admits one exact mixed read/write surface into the unified Host binding', () => {
    expect(tryCreateChatHarnessCoreWorkspaceToolBinding(bindingInput())).toBe(bindingDependencies.binding)
    expect(bindingDependencies.createBinding).toHaveBeenCalledWith(expect.objectContaining({
      executableToolNames: TOOL_NAMES,
      providerImageMediaTypes: ['image/png'],
      capabilityEntries: expect.arrayContaining([
        expect.objectContaining({ name: 'file_read' }),
        expect.objectContaining({ name: 'file_write' }),
        expect.objectContaining({ name: 'file_edit' }),
      ]),
      resolveDurableExecutionObserver: expect.any(Function),
      requestCommandApproval: expect.any(Function),
      recordRuntimeCapabilityExecution: expect.any(Function),
    }))
  })

  it('preserves the admitted turn and tool options while waiting for deferred authority and rolls back on failure', async () => {
    const permissionState = {} as HbsTurnPermissionState
    const executionContext = {} as ToolExecutionContext
    const resolveAuthority = vi.fn(async () => ({ permissionState, executionContext, rollback: vi.fn() }))
    const input = deferredBindingInput({
      resolveAuthority,
      dispatchSignal: new AbortController().signal,
      model: 'test-model',
      reasoningEffort: 'low',
      providerMultimodalFileSupport: false,
    })
    expect(tryCreateDeferredChatHarnessCoreWorkspaceToolBinding(input)).toBe(bindingDependencies.deferredBinding)
    expect(resolveAuthority).not.toHaveBeenCalled()
    expect(bindingDependencies.createBinding).not.toHaveBeenCalled()

    const context = { sessionId: input.sessionId, turnId: input.turnId }
    await bindingDependencies.createDeferredBinding.mock.calls[0]![0].resolveBinding(context)
    expect(resolveAuthority).toHaveBeenCalledWith(context)
    expect(bindingDependencies.createBinding).toHaveBeenCalledWith(expect.objectContaining({
      ...context,
      permissionState,
      executionContext,
      workspacePath: input.workspacePath,
      capabilityEntries: input.compiledSurface.capabilityEntries,
      executableToolNames: TOOL_NAMES,
      providerImageMediaTypes: ['image/png'],
      providerMultimodalFileSupport: false,
      requestCommandApproval: input.requestCommandApproval,
      dispatchSignal: input.dispatchSignal,
      model: 'test-model',
      reasoningEffort: 'low',
    }))

    const rollback = vi.fn()
    const failInput = deferredBindingInput()
    tryCreateDeferredChatHarnessCoreWorkspaceToolBinding({
      ...failInput,
      resolveAuthority: async (ctx) => ({ ...await failInput.resolveAuthority(ctx), rollback }),
    })
    bindingDependencies.createBinding.mockImplementationOnce(() => { throw new Error('binding failed') })
    await expect(bindingDependencies.createDeferredBinding.mock.calls[1]![0].resolveBinding({})).rejects.toThrow('binding failed')
    expect(rollback).toHaveBeenCalledOnce()
  })

  it('fails closed when view_image lacks a non-empty Provider media subset', () => {
    expect(tryCreateChatHarnessCoreWorkspaceToolBinding(bindingInput({ providerImageMediaTypes: undefined }))).toBeUndefined()
    expect(tryCreateDeferredChatHarnessCoreWorkspaceToolBinding(deferredBindingInput({ providerImageMediaTypes: [] }))).toBeUndefined()
    expect(bindingDependencies.createBinding).not.toHaveBeenCalled()
    expect(bindingDependencies.createDeferredBinding).not.toHaveBeenCalled()
  })

  it('projects automatic HBS tools, degrades to model-only without Host authority, and preserves inconsistencies for the exact guard', () => {
    const projected = projectChatHarnessCoreWorkspaceToolSurface({
      providerAllowedTools: ['file_read', 'file_delete', 'web_fetch'],
      compiledSurface: compiledSurface(['file_read', 'file_delete', 'web_fetch']),
      toolBindingAuthorityAvailable: true,
    })
    expect(projected.providerAllowedTools).toEqual(['file_read', 'file_delete', 'web_fetch'])
    expect(projected.compiledSurface.capabilityEntries.map((entry) => entry.name)).toEqual(['file_read', 'file_delete', 'web_fetch'])

    const modelOnly = projectChatHarnessCoreWorkspaceToolSurface({
      providerAllowedTools: TOOL_NAMES,
      compiledSurface: compiledSurface(),
      toolBindingAuthorityAvailable: false,
    })
    expect(modelOnly.providerAllowedTools).toEqual([])
    expect(modelOnly.compiledSurface.executableToolNames).toEqual([])
    expect(modelOnly.compiledSurface.capabilityEntries).toEqual([])

    const mismatched = projectChatHarnessCoreWorkspaceToolSurface({
      providerAllowedTools: ['file_read'],
      compiledSurface: compiledSurface(['search_files']),
      toolBindingAuthorityAvailable: true,
    })
    expect(tryCreateChatHarnessCoreWorkspaceToolBinding(bindingInput({
      providerAllowedTools: mismatched.providerAllowedTools,
      compiledSurface: mismatched.compiledSurface,
    }))).toBeUndefined()
    expect(bindingDependencies.createBinding).not.toHaveBeenCalled()
  })

  it('retains exact built-in command tools, excludes dynamic surfaces, and projects the default built-in profile before deferred binding', () => {
    expect(isDeferredChatHarnessCoreToolSurfaceEligible({ providerAllowedTools: TOOL_NAMES, compiledSurface: compiledSurface() })).toBe(true)
    expect(isDeferredChatHarnessCoreToolSurfaceEligible({
      providerAllowedTools: ['file_read', 'environment.dynamic_tool'],
      compiledSurface: compiledSurface(['file_read', 'environment.dynamic_tool']),
    })).toBe(false)
    expect(isDeferredChatHarnessCoreToolSurfaceEligible({
      providerAllowedTools: TOOL_NAMES,
      compiledSurface: compiledSurface(),
      mcpServerAssets: [{} as McpServerAsset],
    })).toBe(false)

    const surface = compiledSurface(DEFAULT_PROFILE_TOOL_NAMES)
    expect(isDeferredChatHarnessCoreToolSurfaceEligible({ providerAllowedTools: DEFAULT_PROFILE_TOOL_NAMES, compiledSurface: surface })).toBe(true)
    expect(tryCreateDeferredChatHarnessCoreWorkspaceToolBinding(deferredBindingInput({
      providerAllowedTools: DEFAULT_PROFILE_TOOL_NAMES,
      compiledSurface: surface,
    }))).toBeUndefined()

    const projected = projectChatHarnessCoreWorkspaceToolSurface({
      providerAllowedTools: DEFAULT_PROFILE_TOOL_NAMES,
      compiledSurface: surface,
      toolBindingAuthorityAvailable: true,
    })
    const expected = [...TOOL_NAMES, 'transcribe_media', 'extract_keyframes', 'file_move', 'file_delete']
    expect(projected.providerAllowedTools).toEqual(expected)
    expect(projected.compiledSurface.executableToolNames).toEqual(expected)
    expect(tryCreateDeferredChatHarnessCoreWorkspaceToolBinding(deferredBindingInput({
      providerAllowedTools: projected.providerAllowedTools,
      compiledSurface: projected.compiledSurface,
    }))).toBe(bindingDependencies.deferredBinding)
    expect(bindingDependencies.createDeferredBinding).toHaveBeenCalledTimes(1)
  })

  it('rejects tool-preset capabilities, MCP capabilities, and forged canonical built-in identities', () => {
    const forgedFileRead: RuntimeCapabilityEntry = {
      ...createBuiltinCapability('file_read'),
      id: 'tool-preset:local:forged-profile:file_read',
      kind: 'tool-preset.tool',
      sourceRef: { kind: 'tool-preset', id: 'forged-profile', name: 'Forged Profile', source: 'local' },
      trust: 'local',
      provenance: { source: 'tool-preset', signatureState: 'self-reported', trustLevel: 'local', sourceId: 'forged-profile' },
    }
    const forgedSurface = compiledSurface(['file_read'], [forgedFileRead])
    expect(tryCreateChatHarnessCoreWorkspaceToolBinding(bindingInput({ providerAllowedTools: ['file_read'], compiledSurface: forgedSurface }))).toBeUndefined()
    expect(tryCreateDeferredChatHarnessCoreWorkspaceToolBinding(deferredBindingInput({ providerAllowedTools: ['file_read'], compiledSurface: forgedSurface }))).toBeUndefined()

    const dynamicCapability = {
      ...createBuiltinCapability('environment.dynamic_tool'),
      kind: 'mcp.tool',
      sourceRef: { kind: 'mcp-server', id: 'environment-dynamic-server', name: 'Environment dynamic server', source: 'local' },
      trust: 'local',
    } as RuntimeCapabilityEntry
    expect(isDeferredChatHarnessCoreToolSurfaceEligible({
      providerAllowedTools: ['file_read', dynamicCapability.name],
      compiledSurface: compiledSurface(['file_read', dynamicCapability.name], [createBuiltinCapability('file_read'), dynamicCapability]),
    })).toBe(false)

    const forgedCanonical = {
      ...createBuiltinCapability('view_image'),
      id: 'builtin:forged-profile:view_image',
      sourceRef: { kind: 'builtin', id: 'forged-profile', name: 'Forged Profile', source: 'builtin' },
    } as RuntimeCapabilityEntry
    expect(isDeferredChatHarnessCoreToolSurfaceEligible({
      providerAllowedTools: ['file_read', forgedCanonical.name],
      compiledSurface: compiledSurface(['file_read', forgedCanonical.name], [createBuiltinCapability('file_read'), forgedCanonical]),
    })).toBe(false)
  })

  it.each([
    { label: 'Provider tool set mismatch', overrides: { providerAllowedTools: TOOL_NAMES.slice(0, -1) } },
    { label: 'duplicate Provider tool', overrides: { providerAllowedTools: [...TOOL_NAMES, 'file_read'] } },
    { label: 'unsupported capability', overrides: { compiledSurface: compiledSurface(['file_read', 'list_files']) } },
    { label: 'MCP asset', overrides: { mcpServerAssets: [{} as McpServerAsset] } },
    { label: 'external agent', overrides: { executionRouteKind: 'external_agent' as const } },
    { label: 'raw HarnessModel without explicit tool-call capability', overrides: { hasRawHarnessCoreToolModel: false } },
  ])('rejects a $label before binding issuance', ({ overrides }) => {
    expect(tryCreateChatHarnessCoreWorkspaceToolBinding(bindingInput(overrides))).toBeUndefined()
    const deferred = deferredBindingInput(overrides)
    expect(tryCreateDeferredChatHarnessCoreWorkspaceToolBinding(deferred)).toBeUndefined()
    expect(deferred.resolveAuthority).not.toHaveBeenCalled()
    expect(bindingDependencies.createDeferredBinding).not.toHaveBeenCalled()
    expect(bindingDependencies.createBinding).not.toHaveBeenCalled()
  })
})


describe('admitted Harness Core durable turn', () => {
  const createTranscriptLifecycle = (): AdmittedChatTranscriptLifecycle => ({
    observedOwner: 'core_v1',
    selectedWriter: undefined,
    pendingUserTurn: undefined,
    selectLegacyWriter() {},
    acceptCoreTurnStarted() {},
    acceptCoreTurnTerminal() {},
  })

  it('only publishes a new foreground Chat turn after the durable commit and under its original grant', async () => {
    const events: string[] = []
    const admit = (scheduledDelivery?: true, rendererUserTurnClaim: 'new' | 'existing' = 'new') =>
      createAdmittedChatHarnessCoreDurableTurn({
        contextOwner: 'harness_core',
        params: { content: 'private', userMessageId: 'user', scheduledDelivery, rendererUserTurnClaim },
        assistantMessageId: 'assistant',
        turnId: 'turn',
        runtimeAuthorityGeneration: 1,
        hasIssuedToolBinding: false,
        toolBinding: undefined,
        canonicalRoute: { backendType: 'native_agent', modelId: 'test', modelLabel: 'test', providerLabel: 'test' },
        transcriptLifecycle: { ...createTranscriptLifecycle(), acceptCoreTurnTerminal: () => { events.push('commit') } },
      })!.lifecycle!
    const done = { type: 'turn_completed', sessionId: 'session', turnId: 'turn' } as Extract<HarnessEvent, { type: 'turn_completed' }>
    const before = admit()
    bindDiscoveryTurn((...args) => events.push(args.join('/')))
    try {
      await before.onTurnCompleted!(done)
      await admit(true).onTurnCompleted!(done)
      await admit(undefined, 'existing').onTurnCompleted!(done)
      await admit().onTurnCancelled!({ ...done, type: 'turn_cancelled' } as Extract<HarnessEvent, { type: 'turn_cancelled' }>)
      await admit().onTurnCompleted!(done)
      const revoked = admit()
      bindDiscoveryTurn(() => events.push('new grant'))
      await revoked.onTurnCompleted!(done)
      expect(events).toEqual(['commit', 'commit', 'commit', 'commit', 'commit', 'session/turn', 'commit'])
    } finally {
      bindDiscoveryTurn()
    }
  })

  it('settles the durable terminal callback while a post-turn hook is running and retains cancellation', async () => {
    const controller = new AbortController()
    const completed = vi.fn()
    const execute = vi.fn<NonNullable<ConstructorParameters<typeof AgentHookRuntime>[0]['execute']>>((input) =>
      new Promise((resolve) => input.signal!.addEventListener('abort', () => resolve({
        exitCode: null, stdout: '', stderr: '', error: 'aborted',
      }), { once: true })),
    )
    const uninstall = installAgentHookRuntime(new AgentHookRuntime({
      read: () => [{ id: 'post', name: 'Post turn', event: 'TurnEnd', command: 'wait', enabled: true }],
      execute,
      completed,
    }))
    const acceptCoreTurnTerminal = vi.fn()
    try {
      const durable = createAdmittedChatHarnessCoreDurableTurn({
        contextOwner: 'harness_core',
        params: { content: 'Run', userMessageId: 'user', cwd: 'F:/fixture' },
        assistantMessageId: 'assistant',
        turnId: 'turn',
        signal: controller.signal,
        runtimeAuthorityGeneration: 1,
        hasIssuedToolBinding: false,
        toolBinding: undefined,
        canonicalRoute: { backendType: 'native_agent', modelId: 'test', modelLabel: 'test', providerLabel: 'test' },
        transcriptLifecycle: { ...createTranscriptLifecycle(), acceptCoreTurnTerminal },
      })!
      const terminal = { type: 'turn_completed', sessionId: 'session', turnId: 'turn' } as Extract<HarnessEvent, { type: 'turn_completed' }>
      await durable.lifecycle!.onTurnCompleted!(terminal)
      expect(acceptCoreTurnTerminal).toHaveBeenCalledExactlyOnceWith(terminal)
      expect(execute).toHaveBeenCalledOnce()
      expect(completed).not.toHaveBeenCalled()
      controller.abort()
      await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' })))
    } finally {
      uninstall()
    }
  })

  it('still dispatches Interrupt before TurnEnd after the turn signal has already been cancelled', async () => {
    const execute = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }))
    const uninstall = installAgentHookRuntime(new AgentHookRuntime({
      read: () => [
        { id: 'interrupt', name: 'Interrupt', event: 'Interrupt', command: 'interrupt', enabled: true },
        { id: 'end', name: 'End', event: 'TurnEnd', command: 'end', enabled: true },
      ],
      execute,
      completed: vi.fn(),
    }))
    try {
      const durable = createAdmittedChatHarnessCoreDurableTurn({
        contextOwner: 'harness_core',
        params: { content: 'Run', userMessageId: 'user', cwd: 'F:/fixture' },
        assistantMessageId: 'assistant',
        turnId: 'turn',
        signal: AbortSignal.abort(),
        runtimeAuthorityGeneration: 1,
        hasIssuedToolBinding: false,
        toolBinding: undefined,
        canonicalRoute: { backendType: 'native_agent', modelId: 'test', modelLabel: 'test', providerLabel: 'test' },
        transcriptLifecycle: createTranscriptLifecycle(),
      })!
      await durable.lifecycle!.onTurnCancelled!({ type: 'turn_cancelled', sessionId: 'session', turnId: 'turn' } as Extract<HarnessEvent, { type: 'turn_cancelled' }>)
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))
      expect(execute).toHaveBeenNthCalledWith(1, expect.objectContaining({ command: 'interrupt' }))
      expect(execute).toHaveBeenNthCalledWith(2, expect.objectContaining({ command: 'end', stdin: expect.stringContaining('"status":"cancelled"') }))
    } finally {
      uninstall()
    }
  })

  it('keeps large canonical search observations out of the Host terminal overlay without mutating them', () => {
    const sources = Array.from({ length: 80 }, (_, index) => ({ url: `https://example.com/${index}`, title: `Source ${index}`, snippet: 'Read source text. '.repeat(30) }))
    const metadata = {
      providerActivities: Array.from({ length: 6 }, (_, index) => ({ id: `search-${index}`, tool: 'web_search', provider: 'test', protocol: 'native', declared: true, status: 'completed', sources })),
      providerVisitedSources: sources,
      providerHostedActivityCounts: { observed: 6, completed: 6, failed: 0, unfinished: 0 },
      providerReportedUsage: { scope: 'request', snapshot: 'final', toolUnits: { web_search_requests: 6 } },
      providerStats: { source: 'main', runtimeStatus: 'ready' },
    }
    const before = JSON.stringify(metadata)
    expect(JSON.stringify(createHbsHarnessCoreAssistantMetadata({ providerMessageMetadata: metadata })).length).toBeGreaterThan(65_536)
    const durable = createAdmittedChatHarnessCoreDurableTurn({
      contextOwner: 'harness_core',
      orchestratorPhase: 'executing',
      params: { content: 'Search', userMessageId: 'large-user' },
      assistantMessageId: 'large-assistant',
      turnId: 'large-turn',
      runtimeAuthorityGeneration: 1,
      hasIssuedToolBinding: false,
      toolBinding: undefined,
      canonicalRoute: { backendType: 'native_agent', modelId: 'test', modelLabel: 'test', providerLabel: 'test' },
      initialAssistantMessageMetadata: metadata,
      readAssistantMessageMetadata: () => metadata,
      transcriptLifecycle: createTranscriptLifecycle(),
    })!
    for (const saved of [durable.assistantMetadata, durable.resolveTerminalAssistantMetadata!()]) {
      expect(saved?.orchestratorPhase).toBe('executing')
      expect(readHbsHarnessCoreProviderMessageMetadata(saved)).toEqual({ providerStats: metadata.providerStats })
    }
    expect(JSON.stringify(metadata)).toBe(before)
  })

  it('uses only the canonical Main route for assistant presentation and resolves accepted Provider metadata at terminal commit', () => {
    const projection = createAdmittedChatTurnProjection('assistant-1')
    Object.assign(projection, {
      backendType: 'renderer-controlled-backend',
      modelId: 'renderer-controlled-model-id',
      modelLabel: 'Renderer Controlled Model',
      providerLabel: 'Renderer Controlled Provider',
    })
    const canonicalRoute = bindAdmittedChatTurnCanonicalRoute(projection, {
      kind: 'direct_model',
      backendType: 'native_agent',
      providerId: 'openai-codex',
      modelId: 'renderer-requested-model',
      authOwner: 'host',
    }, 'main-resolved-model', 'Main Resolved Provider')
    projection.metadata = {
      providerStats: {
        source: 'hbs_core_tool_surface',
        status: 'warning',
        runtimeStatus: 'model_only',
        toolSurfaceStatus: 'model_only',
        reasonCode: 'hbs_permission_turn_environment_invalid',
        ignored: 'not-admitted',
      },
      arbitraryHostMetadata: { secret: 'must-not-cross' },
    }

    const durableTurn = createAdmittedChatHarnessCoreDurableTurn({
      contextOwner: 'harness_core',
      params: { content: 'canonical route', rawUserContent: 'canonical route', rendererUserTurnClaim: 'existing', requestId: 'request-1', userMessageId: 'user-1' },
      assistantMessageId: 'assistant-1',
      turnId: 'turn-1',
      runtimeAuthorityGeneration: 1,
      hasIssuedToolBinding: false,
      toolBinding: undefined,
      canonicalRoute,
      initialAssistantMessageMetadata: readAdmittedChatTurnMetadata(projection),
      readAssistantMessageMetadata: () => readAdmittedChatTurnMetadata(projection),
      transcriptLifecycle: createTranscriptLifecycle(),
    })!

    expect(durableTurn.reuseInputMessage).toBe(true)
    expect(readHbsHarnessCorePresentation(durableTurn.assistantMetadata)).toEqual({
      schemaVersion: 1,
      role: 'assistant',
      requestId: 'request-1',
      userMessageId: 'user-1',
      backendType: 'native_agent',
      modelId: 'main-resolved-model',
      modelLabel: 'main-resolved-model',
      providerLabel: 'Main Resolved Provider',
    })
    expect(readHbsHarnessCoreProviderMessageMetadata(durableTurn.assistantMetadata)).toEqual({
      providerStats: {
        source: 'hbs_core_tool_surface',
        status: 'warning',
        runtimeStatus: 'model_only',
        toolSurfaceStatus: 'model_only',
        reasonCode: 'hbs_permission_turn_environment_invalid',
      },
    })
    expect(JSON.stringify(durableTurn.assistantMetadata)).not.toContain('must-not-cross')

    mergeAdmittedChatTurnMetadata(projection, {
      providerUsage: {
        source: 'openai-test',
        scope: 'request',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'input_plus_output',
        inputTokens: 321,
        outputTokens: 17,
        liveContextTokens: 321,
        liveContextSemantics: 'current_request_input',
      },
      contextAccounting: { source: 'chat_handler', stage: 'usage', provider: 'openai-codex', model: 'model-1', anchorTokens: 321 },
    })
    expect(readHbsHarnessCoreProviderMessageMetadata(durableTurn.resolveTerminalAssistantMetadata?.())).toMatchObject({
      providerUsage: { inputTokens: 321, outputTokens: 17 },
      contextAccounting: { source: 'chat_handler', stage: 'usage', anchorTokens: 321 },
    })
  })

  it('releases active desktop ComputerUseService lease when a durable Core turn terminates', async () => {
    const notifyTurnEnded = vi.fn(async () => {})
    const fakeSidecar = {
      callTool: vi.fn(async () => ({ isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ status: 'ok', windows: [] }) }] })),
      configureOverlay: vi.fn(async () => {}),
      notifyTurnEnded,
      shutdown: vi.fn(async () => {}),
    } as unknown as ComputerUseSidecarClient

    const cuService = installComputerUseService(new ComputerUseService({ sidecarClient: fakeSidecar }))
    try {
      await cuService.executeTool({
        toolName: 'window_manage',
        args: { op: 'list' },
        identity: { sessionId: 'cu-session', rootSessionId: 'cu-session', turnId: 'cu-turn', callId: 'call-1', actor: 'main-agent', label: 'CU Session' },
      })
      expect(cuService.getState().status).toBe('running')

      const durableTurn = createAdmittedChatHarnessCoreDurableTurn({
        contextOwner: 'harness_core',
        params: { content: 'Inspect windows', userMessageId: 'user-cu' },
        assistantMessageId: 'assistant-cu',
        turnId: 'cu-turn',
        runtimeAuthorityGeneration: 1,
        hasIssuedToolBinding: false,
        toolBinding: undefined,
        canonicalRoute: { backendType: 'native_agent', modelId: 'grok-4.7', modelLabel: 'grok-4.7', providerLabel: 'xAI' },
        transcriptLifecycle: createTranscriptLifecycle(),
      })!
      await durableTurn.lifecycle!.onTurnCompleted!({ type: 'turn_completed', sessionId: 'cu-session', turnId: 'cu-turn' } as Extract<HarnessEvent, { type: 'turn_completed' }>)
      await vi.waitFor(() => expect(cuService.getState().status).toBe('idle'))
      expect(notifyTurnEnded).toHaveBeenCalledWith('turn_ended', false)
    } finally {
      await resetComputerUseServiceForTesting()
    }
  })
})

describe('Main admitted assistant turn projection, stream projection, and coalescer', () => {
  afterEach(() => vi.useRealTimers())

  it('restores only the uncommitted second attempt, excludes queue time, and activates terminal persistence', () => {
    const projection = createAdmittedChatTurnProjection('a')
    appendAdmittedChatTurnToolCall(projection, { id: 'settled', name: 'read', arguments: {}, status: 'completed' })
    appendAdmittedChatTurnText(projection, 'one', 'one')
    appendAdmittedChatTurnThinking(projection, 'thought')
    projectSamplingAttempt(projection, { type: 'attempt_started', modelTurn: 2, attempt: 1 })
    appendAdmittedChatTurnText(projection, 'onetwo', 'two')
    appendAdmittedChatTurnThinking(projection, 'discard')
    appendAdmittedChatTurnToolCall(projection, { id: 'draft', name: 'write', arguments: {}, status: 'running' })
    projectSamplingAttempt(projection, { type: 'attempt_reset', modelTurn: 2, attempt: 1, reason: 'transient_retry' })
    expect(projection).toMatchObject({
      responseText: 'one',
      thinkingText: 'thought',
      toolCalls: [{ id: 'settled' }],
      segments: [{ type: 'tool', toolCallId: 'settled' }, { type: 'text', content: 'one' }],
    })

    vi.useFakeTimers()
    vi.setSystemTime(100)
    const timed = createAdmittedChatTurnProjection('assistant-1')
    expect(timed.terminalPersistenceEligible).toBe(false)
    vi.setSystemTime(200)
    activateAdmittedChatTurnProjection(timed)
    expect(timed.terminalPersistenceEligible).toBe(true)
    expect(timed.backendType).toBeUndefined()
    expect(resolveAdmittedChatTurnTimestamp(timed)).toBe(200)
    vi.setSystemTime(300)
    markAdmittedChatTurnStreamStarted(timed)
    vi.setSystemTime(400)
    markAdmittedChatTurnStreamStarted(timed)
    expect(resolveAdmittedChatTurnTimestamp(timed)).toBe(300)
  })

  it('attaches continuation diagnostics, claims stable anchors, settles reused tool refs, and merges usage across steering', () => {
    expect(resolveRuntimeCapabilityDiagnosticAttachmentTarget(createAdmittedChatTurnProjection('assistant-new'), 'assistant-continuation')).toBe('assistant-new')
    expect(resolveRuntimeCapabilityDiagnosticAttachmentTarget(createAdmittedChatTurnProjection(), 'assistant-continuation')).toBe('assistant-continuation')
    expect(resolveRuntimeCapabilityDiagnosticAttachmentTarget(undefined, '  ')).toBeUndefined()

    const projection = createAdmittedChatTurnProjection('assistant-1')
    appendAdmittedChatTurnText(projection, 'before', 'before')
    expect(claimRuntimeCapabilityDiagnosticOrderAnchor(projection)).toEqual({ segmentIndex: 0, textOffset: 6, ordinal: 0 })
    expect(claimRuntimeCapabilityDiagnosticOrderAnchor(projection)).toEqual({ segmentIndex: 0, textOffset: 6, ordinal: 1 })

    const firstReference = createProviderToolCallReference({ protocol: 'anthropic-messages', transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 1, toolCallId: 'reused' })
    const secondReference = createProviderToolCallReference({ protocol: 'anthropic-messages', transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 2, toolCallId: 'reused' })
    for (const providerToolCallRef of [firstReference, secondReference]) {
      appendAdmittedChatTurnToolCall(projection, { id: 'reused', name: 'read', arguments: {}, providerToolCallRef, status: 'running' })
    }
    settleAdmittedChatTurnToolCall(projection, 'reused', secondReference, { status: 'completed', result: 'second result' })
    expect(projection.toolCalls[0]?.status).toBe('running')
    expect(projection.toolCalls[1]).toMatchObject({ status: 'completed', result: 'second result' })

    mergeAdmittedChatTurnMetadata(projection, {
      providerStats: { source: 'old-segment', runtimeStatus: 'ready' },
      hbsApprovalReviews: [{ requestId: 'previous-segment-review' }],
      providerUsage: {
        source: 'openai_compatible',
        scope: 'request',
        provider: 'openai',
        model: 'gpt-5.6',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'input_plus_output',
        liveContextSemantics: 'current_request_input',
        usageEventSemantics: 'delta',
        providerRequestId: 'request-1',
        inputTokens: 10,
      },
    })
    resetAdmittedChatTurnSegment(projection)
    expect(readAdmittedChatTurnMetadata(projection)).not.toHaveProperty('providerStats')
    expect(readAdmittedChatTurnMetadata(projection)).not.toHaveProperty('hbsApprovalReviews')
    mergeAdmittedChatTurnMetadata(projection, {
      providerUsage: {
        source: 'openai_compatible',
        scope: 'request',
        provider: 'openai',
        model: 'gpt-5.6',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'input_plus_output',
        liveContextSemantics: 'current_request_input',
        usageEventSemantics: 'delta',
        providerRequestId: 'request-1',
        outputTokens: 3,
      },
    })
    expect(readAdmittedChatTurnMetadata(projection)?.providerUsage).toMatchObject({ scope: 'turn', inputTokens: 10, outputTokens: 3 })
  })

  it('projects headless stream attempts and partial tool calls accurately', () => {
    const createProjection = () => {
      const response = { text: '', toolCallObserved: false }
      const turn = createAdmittedChatTurnProjection('assistant')
      const evidence = vi.fn()
      const project = createChatStreamProjection({
        win: null,
        params: { sessionId: 'session', requestId: 'request', emitResponses: false },
        responseRoutingMeta: {},
        controllers: createChatProviderProjectionControllers({ win: null, sessionId: 'session', responseRoutingMeta: {}, emitResponses: false }),
        admittedTurnProjection: turn,
        capabilityEntries: [],
        promptSnapshot: undefined,
        extensionAgent: false,
        response,
        appendEvidence: evidence,
      })
      return { response, turn, project, evidence }
    }

    const attempts = createProjection()
    attempts.project({ type: 'text', content: 'before ' })
    const identity = { modelTurn: 2, attempt: 1, content: '' } as const
    attempts.project({ type: 'attempt_started', ...identity })
    attempts.project({ type: 'thinking', content: 'discarded' })
    attempts.project({ type: 'text', content: 'draft' })
    attempts.project({ type: 'attempt_reset', ...identity, attempt: 2, reason: 'transient_retry' })
    expect(attempts.response.text).toBe('before draft')
    attempts.project({ type: 'attempt_reset', ...identity, reason: 'transient_retry' })
    attempts.project({ type: 'text', content: 'final' })
    expect(attempts.turn.responseText).toBe('before final')
    expect(attempts.turn.thinkingText).toBe('')
    expect(attempts.evidence.mock.calls.map((args) => args[0])).toEqual(['before ', 'draft', 'final'])

    const tools = createProjection()
    const callIdentity = { callId: 'read', content: '' } as const
    tools.project({ type: 'tool_call_delta', ...callIdentity, argumentsDelta: '{' })
    expect(tools.turn.toolCalls).toEqual([])
    tools.project({ type: 'tool_call', ...callIdentity, toolName: 'file_read', arguments: { path: 'a' }, parentCallId: 'root' })
    expect(tools.turn.toolCalls).toMatchObject([{ name: 'file_read', status: 'running', parentCallId: 'root' }])
    tools.project({ type: 'tool_result', ...callIdentity, success: false, error: 'failed', resultJson: '{"code":"missing"}' })
    expect(tools.turn.toolCalls).toMatchObject([{ id: 'read', status: 'failed', result: '{"code":"missing"}' }])
    expect(tools.response.toolCallObserved).toBe(true)
  })

  it('coalesces consecutive tool argument fragments, uses a 16ms micro-batch with first-chunk passthrough, and gates metadata flushes', () => {
    const argEmit = vi.fn<(part: string) => void>()
    const argCoalescer = createChatResponseProjectionCoalescer({ emit: argEmit })
    argCoalescer.enqueueToolArguments('provider-1', '', argEmit)
    argCoalescer.enqueueToolArguments('provider-1', '{"a":', argEmit)
    argCoalescer.enqueueToolArguments('provider-1', '1}', argEmit)
    argCoalescer.enqueueToolArguments('provider-2', 'first', argEmit)
    argCoalescer.enqueueToolArguments('provider-2', 'last', argEmit)
    argCoalescer.dispose(true)
    expect(argEmit.mock.calls.map(([part]) => part)).toEqual(['', '{"a":1}', 'first', 'last'])

    expect(CHAT_RESPONSE_PROJECTION_FLUSH_MS).toBe(16)
    const emitted: Array<{ kind: 'text' | 'thinking'; content: string }> = []
    const timers: Array<() => void> = []
    let clearedCount = 0
    const coalescer = createChatResponseProjectionCoalescer({
      emit: (kind, content) => emitted.push({ kind, content }),
      setTimer: (callback) => { timers.push(callback); return timers.length as unknown as ReturnType<typeof setTimeout> },
      clearTimer: () => { clearedCount += 1; timers.length = 0 },
    })

    coalescer.enqueue('thinking', '先思考第一步')
    coalescer.enqueue('thinking', '，再思考第二步')
    coalescer.enqueue('text', '首字直通')
    expect(emitted).toEqual([
      { kind: 'thinking', content: '先思考第一步' },
      { kind: 'thinking', content: '，再思考第二步' },
      { kind: 'text', content: '首字直通' },
    ])
    expect(clearedCount).toBeGreaterThanOrEqual(1)
    coalescer.enqueue('text', '后续分片A')
    coalescer.enqueue('text', '后续分片B')
    timers.shift()?.()
    expect(emitted[3]).toEqual({ kind: 'text', content: '后续分片A后续分片B' })
    coalescer.enqueue('text', '工具前尾段')
    coalescer.resetHop()
    coalescer.enqueue('thinking', '第二跳首段思考')
    coalescer.enqueue('text', '第二跳首字正文')
    expect(emitted.slice(4)).toEqual([
      { kind: 'text', content: '工具前尾段' },
      { kind: 'thinking', content: '第二跳首段思考' },
      { kind: 'text', content: '第二跳首字正文' },
    ])

    expect(shouldFlushProjectionBeforeMetadata({})).toBe(false)
    expect(shouldFlushProjectionBeforeMetadata({
      providerUsage: { source: 'google_generate_content', scope: 'request', rawInputTokenSemantics: 'provider_defined', rawOutputTokenSemantics: 'provider_defined', totalTokenSemantics: 'provider_reported', inputTokens: 100 },
      providerStats: { source: 'hbs-stream-timing', phase: 'streaming' },
      contextAccounting: { stage: 'usage', observedAt: 1, anchorTokens: 100, tokenCountSource: 'provider_usage' } as never,
    })).toBe(false)
    expect(shouldFlushProjectionBeforeMetadata({
      providerWebCitations: { schemaVersion: 1, contentLength: 10, contentFingerprint: 'sha256:test', citations: [] },
    })).toBe(true)
    expect(shouldFlushProjectionBeforeMetadata({ providerRecovery: { kind: 'truncated_tool_call' } as never })).toBe(true)
  })
})

describe('chat dispatch stop settlement and shutdown terminal drain', () => {
  afterEach(() => vi.useRealTimers())

  it('terminalizes cancellation on abort rejection, does not swallow unowned errors, and propagates terminalization failure', async () => {
    const commitStoppedTurn = vi.fn()
    const terminalResults = new WeakSet<object>()
    const stopped = await settleChatDispatchWithStop({
      run: async () => { throw new Error('provider iterator rejected during abort') },
      stopRequested: () => true,
      dispatchAborted: () => true,
      commitStoppedTurn,
      createCancelledResult: () => ({ ok: false, errorCode: 'chat_session_dispatch_cancelled', assistantResponseText: 'partial answer' }),
      markTerminalProjection: (value) => { terminalResults.add(value); return value },
    })
    expect(stopped).toMatchObject({ kind: 'explicit_stop', result: { ok: false, errorCode: 'chat_session_dispatch_cancelled', assistantResponseText: 'partial answer' } })
    expect(commitStoppedTurn).toHaveBeenCalledOnce()
    expect(terminalResults.has(stopped.result)).toBe(true)

    const unownedCommit = vi.fn()
    await expect(settleChatDispatchWithStop({
      run: async () => { throw new Error('provider failed normally') },
      stopRequested: () => false,
      dispatchAborted: () => false,
      commitStoppedTurn: unownedCommit,
      createCancelledResult: () => ({ ok: false, errorCode: 'chat_session_dispatch_cancelled', assistantResponseText: '' }),
      markTerminalProjection: (value) => value,
    })).rejects.toThrow('provider failed normally')
    expect(unownedCommit).not.toHaveBeenCalled()

    await expect(settleChatDispatchWithStop({
      run: async () => ({ ok: false as const, errorCode: 'chat_session_dispatch_cancelled', assistantResponseText: 'partial' }),
      stopRequested: () => true,
      dispatchAborted: () => true,
      commitStoppedTurn: () => { throw new Error('durable terminalization failed') },
      createCancelledResult: () => ({ ok: false, errorCode: 'chat_session_dispatch_cancelled', assistantResponseText: 'partial' }),
      markTerminalProjection: (value) => value,
    })).rejects.toThrow('durable terminalization failed')
  })

  it.each([
    ['success', { ok: true as const, assistantResponseText: 'provider raced to completion' }],
    ['cancellation', { ok: false as const, errorCode: 'chat_session_dispatch_cancelled', assistantResponseText: 'provider cancellation projection' }],
    ['other failure', { ok: false as const, errorCode: 'provider_failed', assistantResponseText: 'provider failure projection' }],
  ])('lets explicit stop win over a returned Provider %s and keeps ordinary outcomes untouched', async (_label, dispatchResult) => {
    const commitStoppedTurn = vi.fn()
    const markTerminalProjection = vi.fn()
    const explicit = await settleChatDispatchWithStop({
      run: async () => dispatchResult,
      stopRequested: () => true,
      dispatchAborted: () => true,
      commitStoppedTurn,
      createCancelledResult: () => ({ ok: false as const, errorCode: 'chat_session_dispatch_cancelled', assistantResponseText: 'canonical partial' }),
      markTerminalProjection: (value) => { markTerminalProjection(value); return value },
    })
    expect(explicit).toEqual({
      kind: 'explicit_stop',
      result: { ok: false, errorCode: 'chat_session_dispatch_cancelled', assistantResponseText: 'canonical partial' },
    })
    expect(commitStoppedTurn).toHaveBeenCalledOnce()
    expect(markTerminalProjection).toHaveBeenCalledOnce()

    const ordinaryCommit = vi.fn()
    const ordinary = await settleChatDispatchWithStop({
      run: async () => dispatchResult,
      stopRequested: () => false,
      dispatchAborted: () => false,
      commitStoppedTurn: ordinaryCommit,
      createCancelledResult: () => ({ ok: false as const, errorCode: 'chat_session_dispatch_cancelled', assistantResponseText: '' }),
      markTerminalProjection: (value) => value,
    })
    expect(ordinary).toEqual({ kind: 'ordinary', result: dispatchResult })
    expect(ordinaryCommit).not.toHaveBeenCalled()
  })

  it('cancels synchronously, drains active terminals, enforces timeout bounds, and propagates cancel/teardown failures', async () => {
    let settleTerminal!: () => void
    const terminal = new Promise<void>((resolve) => { settleTerminal = resolve })
    const order: string[] = []
    const drain = drainChatTerminalsBeforeProviderTeardown({
      completions: [terminal],
      cancel: () => { order.push('cancel') },
      teardown: () => { order.push('teardown') },
      timeoutMs: 1_000,
    })
    expect(order).toEqual(['cancel'])
    settleTerminal()
    expect(await drain).toEqual({ status: 'drained', pendingCount: 0 })
    expect(order).toEqual(['cancel', 'teardown'])

    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const timedTeardown = vi.fn()
    const timed = drainChatTerminalsBeforeProviderTeardown({
      completions: [Promise.resolve(), new Promise<void>(() => undefined)],
      cancel: vi.fn(),
      teardown: timedTeardown,
      onTimeout,
      timeoutMs: 25,
    })
    await vi.advanceTimersByTimeAsync(25)
    expect(await timed).toEqual({ status: 'timed_out', pendingCount: 1 })
    expect(onTimeout).toHaveBeenCalledWith(1)
    expect(timedTeardown).toHaveBeenCalledOnce()

    const emptyOrder: string[] = []
    const emptyDrain = drainChatTerminalsBeforeProviderTeardown({
      completions: [],
      cancel: () => { emptyOrder.push('cancel') },
      teardown: () => { emptyOrder.push('teardown') },
    })
    expect(emptyOrder).toEqual(['cancel', 'teardown'])
    expect(await emptyDrain).toEqual({ status: 'drained', pendingCount: 0 })
    await expect(drainChatTerminalsBeforeProviderTeardown({
      completions: [Promise.reject(new Error('dispatch failed'))],
      cancel: vi.fn(),
      teardown: vi.fn(),
    })).resolves.toEqual({ status: 'drained', pendingCount: 0 })

    const cancelError = new Error('cancel failed')
    const teardownOnCancelErr = vi.fn()
    const failedCancel = drainChatTerminalsBeforeProviderTeardown({
      completions: [],
      cancel: () => { throw cancelError },
      teardown: teardownOnCancelErr,
    })
    expect(teardownOnCancelErr).toHaveBeenCalledOnce()
    await expect(failedCancel).rejects.toBe(cancelError)

    const teardownError = new Error('teardown failed')
    const failedTeardown = drainChatTerminalsBeforeProviderTeardown({
      completions: [],
      cancel: vi.fn(),
      teardown: () => { throw teardownError },
    })
    await expect(failedTeardown).rejects.toBe(teardownError)
  })
})
