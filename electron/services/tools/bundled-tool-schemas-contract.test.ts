// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { assertObjectJsonSchema, createHarnessToolLoop, validateToolArguments, type JsonObject } from '@hongbaoshu/harness-core'
import { createEmptyAgentProfile } from '@shared/agents/agentProfiles'
import { createDefaultRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { ASYNC_TASK_V2_TOOL_SPECS } from '@shared/agents/asyncTaskToolContractsV2'
import { AGENT_TASK_TOOL_NAMES, createAgentTaskToolParameters } from '@shared/agents/agentTaskTools'
import { STAGE_WORKFLOW_TOOL_NAMES, stageWorkflowToolParameters } from '@shared/workflows/stageWorkflows'
import { createBrowserPresentationParameters, createBrowserToolParameters } from '../../../plugins/browser-control/src/tool'
import { ensureBrowserControlPlugin } from '../browser/browser-control-plugin'
import { parseBrowserActionRequest } from '../browser/browser-action-request'
import { ensureComputerUsePlugin } from '../computer-use/computer-use-plugin'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { createChatGoalReadParameters, createChatGoalCreateParameters, createChatGoalUpdateParameters } from '@shared/chat/chatGoalTools'
import { SKILL_TOOL_NAMES, skillToolParameters } from '@shared/assets/skillToolContract'
import { createHbsHarnessInteractionTools } from '../harness/tool-bindings/interaction-tools'
import { createHbsScheduleTools } from '../harness/tool-bindings/schedule-tools'
import { projectHbsHarnessOrchestratorToolDefinitions } from '../harness/tool-bindings/orchestrator-tools'
import { describeApprovalReviewerTools } from './permissions/approval-reviewer-read-only-tool-definitions'
import { createSecretaryTools } from '../secretary/secretary-tools'
import { readAgentContextPreview } from '../harness/context/agent-context-preview'
import { HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES } from '../harness/tool-bindings/workspace-runtime-tool-contract'
import { projectHbsHarnessWorkspaceToolDefinitions } from '../harness/tool-bindings/workspace-runtime-tools'
import { createHbsHarnessSettingsToolRegistrations } from '../harness/tool-bindings/settings-tools'
import { hostObjectSchemaValidation } from '../harness/tool-bindings/mcp-tools'

const fixture = vi.hoisted(() => ({ root: '', assembly: vi.fn() }))
vi.mock('../host/platform-composition', async original => ({
  ...await original<typeof import('../host/platform-composition')>(),
  desktopPlatform: { kind: 'windows', initialEnabled: true },
}))
vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
}).electronMock)
vi.mock('../config/config-store', async original => ({ ...await original<typeof import('../config/config-store')>(), loadConfig: () => ({}) }))
vi.mock('../persistence/app-storage-paths', async original => ({ ...await original<typeof import('../persistence/app-storage-paths')>(), resolveAppStorageBaseDir: () => fixture.root }))
vi.mock('../persistence/database/app-database', async original => ({ ...await original<typeof import('../persistence/database/app-database')>(), getSessionMetadata: () => null }))
vi.mock('../harness/schedules/scheduled-task-service', async original => ({ ...await original<typeof import('../harness/schedules/scheduled-task-service')>(), currentScheduledTaskService: () => ({}) }))
vi.mock('../harness/agents/agent-runtime-assembly', async original => ({ ...await original<typeof import('../harness/agents/agent-runtime-assembly')>(), resolveAgentConfigurationRuntimeAssembly: fixture.assembly }))

const parent = path.resolve('.tmp/test-artifacts')
const names = HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES
beforeAll(async () => {
  fs.mkdirSync(parent, { recursive: true })
  fixture.root = fs.mkdtempSync(path.join(parent, 'bundled-schemas-'))
  const manager = getExtensionManager()
  for (const name of ['browser-control', 'computer-use']) await manager.installDirectory(path.resolve('build/plugins', name))
  expect(await ensureBrowserControlPlugin()).toBe(true)
  expect(await ensureComputerUsePlugin()).toBe(true)
})
afterAll(() => {
  if (path.dirname(fixture.root) === parent) fs.rmSync(fixture.root, { recursive: true, force: true })
})

function validate(name: string, schema: unknown) {
  expect(() => assertObjectJsonSchema(schema), name).not.toThrow()
}

it('validates every admitted workspace tool and the chat preview with both bundled controls enabled', async () => {
  const leaves = projectHbsHarnessWorkspaceToolDefinitions(names)
  expect(leaves).toHaveLength(names.length)
  for (const leaf of leaves) validate(leaf.name, leaf.inputSchema)
  const profile = { ...createEmptyAgentProfile(1), id: 'schema-contract', backendType: 'native_agent' }
  fixture.assembly.mockResolvedValue({ profile, workspacePath: null, inventoryErrors: [], inventory: { assets: [], errors: [], roots: { profileRoot: fixture.root, workspaceRoot: null } },
    assembly: { agentID: profile.id, permittedTools: [...names], capabilityEntries: names.map(createBuiltinCapability),
      runtimeContextPolicy: createDefaultRuntimeContextPolicy(), mcpServerAssets: [], systemPromptAppend: '',
      promptParts: { persona: '', browserStatus: '', skills: { content: '', skillCount: 0 } } } })
  const preview = await readAgentContextPreview({ profileId: profile.id })
  expect(preview.tools.map(tool => tool.name)).toContain('access_tool_catalog')
  for (const tool of preview.tools) {
    const { inputSchema } = JSON.parse(tool.content)
    if (tool.name === 'access_tool_catalog') {
      const catalog = hostObjectSchemaValidation(inputSchema)
      expect((await catalog.validate({ name: 'example', arguments: { nested: { value: true } } })).valid).toBe(true)
      expect((await catalog.validate({ name: 'example', arguments: [] })).valid).toBe(false)
    } else {
      validate(tool.name, inputSchema)
    }
  }
})

it('validates optional settings, async task, workflow and secretary tools', async () => {
  const tools = createSecretaryTools('schema-contract', null, 0)
  expect(tools.map(tool => tool.name)).toContain('secretary_profile')
  for (const tool of tools) validate(tool.name, tool.inputSchema)
  for (const name of AGENT_TASK_TOOL_NAMES) validate(name, createAgentTaskToolParameters(name))
  for (const name of STAGE_WORKFLOW_TOOL_NAMES) validate(name, stageWorkflowToolParameters(name))
  for (const [name, spec] of Object.entries(ASYNC_TASK_V2_TOOL_SPECS)) validate(name, spec.createInputSchema())
  const registrations = createHbsHarnessSettingsToolRegistrations({
    agentManagementEnabled: true, providerManagementEnabled: true, modelLibraryEnabled: true,
    localModelsEnabled: true, settingsEnabled: true, servicesEnabled: true, skillManagementEnabled: true, pluginManagementEnabled: true,
  })
  const hostTools = registrations.filter(tool => tool.schemaValidation === 'host')
  expect(hostTools.map(tool => tool.definition.name).sort()).toEqual(['manage_model_library', 'manage_plugins'])
  for (const registration of registrations) {
    const { name, inputSchema } = registration.definition
    if (registration.schemaValidation !== 'host') {
      validate(name, inputSchema)
      continue
    }
    const args = (data: JsonObject | boolean[]): JsonObject => name === 'manage_plugins'
      ? { action: 'capability', request: { action: 'call', id: 'example', data } }
      : { action: 'trial', engine: data }
    expect((await registration.validate!(args({ enabled: true }))).valid, name).toBe(true)
    expect((await registration.validate!(args([]))).valid, name).toBe(false)
  }
})

it('validates goals, skills, scheduling, orchestrator phases and read-only approval tools', () => {
  validate('get_goal', createChatGoalReadParameters())
  validate('create_goal', createChatGoalCreateParameters())
  validate('update_goal', createChatGoalUpdateParameters())
  for (const name of SKILL_TOOL_NAMES) validate(name, skillToolParameters(name))
  const scheduled = createHbsScheduleTools()
  expect(scheduled.map(tool => tool.name)).toContain('schedule')
  for (const tool of [...scheduled, ...createHbsHarnessInteractionTools(), ...describeApprovalReviewerTools()]) validate(tool.name, tool.inputSchema)
  for (const phase of ['planning', 'executing', 'review'] as const) {
    for (const tool of projectHbsHarnessOrchestratorToolDefinitions(phase)) validate(tool.name, tool.inputSchema)
  }
})

it('checks recording bounds and rejects microphone or system audio at both browser boundaries', () => {
  const schema = projectHbsHarnessWorkspaceToolDefinitions(['browser'])[0]!.inputSchema
  assertObjectJsonSchema(schema)
  const start = { action: 'record_start', tabId: 'tab', locator: { selector: 'video' } }
  const clip = { action: 'record_clip', target: { engine: 'embedded', tabId: 'tab' } }
  for (const args of [start, clip, { ...clip, durationMs: 60000, audio: 'none', muteOutput: false },
    { ...start, maxDurationMs: 120000, quality: 'high', audio: 'tab' },
    { action: 'record_checkpoint', tabId: 'tab' }, { action: 'record_checkpoint', tabId: 'tab', maxDurationMs: 45000 },
    { action: 'record_stop', tabId: 'tab' }]) {
    expect(validateToolArguments(schema, args).valid).toBe(true)
    expect(() => parseBrowserActionRequest({ ...args, target: undefined })).not.toThrow()
  }
  for (const args of [{ ...start, audio: 'mic' }, { ...start, audio: 'system' }, { ...start, muteOutput: 1 },
    { ...start, maxDurationMs: 999 }, { ...start, maxDurationMs: 120001 }, { ...start, quality: 'ultra' },
    { action: 'record_checkpoint', tabId: 'tab', maxDurationMs: 999 },
    { ...clip, durationMs: 999 }, { ...clip, durationMs: 60001 }]) {
    expect(validateToolArguments(schema, args).valid).toBe(false)
    expect(() => parseBrowserActionRequest({ ...args, target: undefined })).toThrow('browser_recording_options_invalid')
  }
  expect(() => parseBrowserActionRequest({ action: 'record_checkpoint', tabId: 'tab', locator: { selector: 'video' } })).toThrow('browser_recording_options_invalid')
})

it('matches the browser parser for optional postSnapshot locators in the installed tool', () => {
  const schema = projectHbsHarnessWorkspaceToolDefinitions(['browser'])[0]!.inputSchema
  assertObjectJsonSchema(schema)
  const wait = { action: 'wait', tabId: 'test', waitMs: 5000 }
  for (const args of [
    wait, { ...wait, postSnapshot: { role: 'heading', name: 'Ready' } },
    { ...wait, postSnapshot: { label: 'Total' } }, { ...wait, postSnapshot: { text: 'Ready', exact: false } },
    { ...wait, postSnapshot: { selector: '#summary', frames: ['iframe'] } },
  ]) {
    expect(validateToolArguments(schema, args).valid).toBe(true)
    expect(() => parseBrowserActionRequest(args)).not.toThrow()
  }
  for (const postSnapshot of [
    {}, { name: 'Ready' }, { frames: ['iframe'] }, { exact: true }, { role: 'heading', selector: 'h1' },
    { role: '' }, { label: '' }, { text: '' }, { selector: '' }, { text: 'Ready', frames: [''] },
  ]) {
    const args = { ...wait, postSnapshot }
    expect(validateToolArguments(schema, args).valid, JSON.stringify(postSnapshot)).toBe(false)
    expect(() => parseBrowserActionRequest(args)).toThrow()
  }
})

it('rejects an empty postSnapshot before execution and names the available fields in the tool result', async () => {
  const definition = projectHbsHarnessWorkspaceToolDefinitions(['browser'])[0]!
  const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
  const loop = createHarnessToolLoop({ sessionId: 'test', turnId: 'turn', tools: [{ ...definition, execute }] })
  const args = { action: 'wait', target: { engine: 'embedded', tabId: 'test' }, waitMs: 5000, timeoutMs: 15000, postSnapshot: {} }
  const outcome = await loop.acceptToolCalls(loop.beginModelTurn(), [
    { id: 'wait', name: 'browser', arguments: args, argumentsJson: JSON.stringify(args) },
  ])
  expect(execute).not.toHaveBeenCalled()
  expect(outcome.settlements[0]?.result).toMatchObject({
    metadata: { code: 'invalid_tool_arguments' },
    content: [{ type: 'text', text: expect.stringMatching(/\/postSnapshot.*exactly one.*role.*label.*text.*selector/u) }],
  })
})

it('validates browser schema factories and each manifest-declared browser, desktop and Office tool', () => {
  validate('browser', createBrowserToolParameters())
  validate('present_browser', createBrowserPresentationParameters())
  for (const plugin of ['browser-control', 'computer-use', 'office']) {
    const directory = path.resolve('build/plugins', plugin)
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'plugin.json'), 'utf8'))
    const tools = manifest.extensions['com.hongbaoshu'].contributes.tools ?? []
    for (const { definition } of tools) {
      const tool = JSON.parse(fs.readFileSync(path.join(directory, definition), 'utf8'))
      validate(tool.name, tool.parameters)
    }
  }
})
