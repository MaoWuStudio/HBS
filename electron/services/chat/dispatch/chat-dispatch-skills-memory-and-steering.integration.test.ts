// SPDX-License-Identifier: MPL-2.0
import {
  admittedUserTurn,
  createCoreProfileSession,
  durableCoreWorkspaceToolMetadata,
  harness,
  installChatDispatchHarnessLifecycle,
  registerCoreToolWorkspace,
  selectWorkspacePermissionProfile,
} from './test-support/chat-dispatch-harness'
import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import Database from 'better-sqlite3'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessModelRequest, JsonObject } from '@hongbaoshu/harness-core'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import { hashText } from '@shared/prompts/prompt-envelope'
import { CHAT_STEERING_ACCEPTED_CHANNEL, CHAT_TURN_CONTROL_CHANGED_CHANNEL, type ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { captureHbsApprovalReviewEvidence } from '../../tools/permissions/approval-review-turn-binding'
import { invalidateAllSessionRuntimeAssetInventories } from '../../harness/agents/agent-runtime-assembly'
import { compactHbsHarnessCoreSession } from '../../harness/compaction/manual-compaction-runtime'
import { readAgentContextPreview } from '../../harness/context/agent-context-preview'
import { resolveRuntimeContextLedger } from '../../harness/context/runtime-context-ledger'
import { readObservedProjectMemory } from '../../harness/memory/project-memory-context'
import { currentChatTurnControlService } from '../../harness/sessions/chat-turn-control-service'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'
import { installWorkspaceSidecarAuthorityHost } from '../../workspace/sidecars/workspace-sidecar-authority-port'
import { createMainOwnedWorkspaceSidecarAuthorityHost } from '../../workspace/files/workspace-filesystem-authority-composition'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'
import { createSession, updateSessionMeta, getDb, getMessages, getSessionHistoryRevision } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { readHbsHarnessCoreSessionHistory, readHbsHarnessCoreSessionHistoryInDatabase } from '../../persistence/database/hbs-harness-core-session-history-read'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { readHbsHarnessCoreProviderMessageMetadata } from '../../persistence/database/hbs-harness-core-presentation'
import { beginSessionHistoryRewind } from '../../persistence/database/session-history-rewind'
import { readAgentUsageInDatabase } from '../../persistence/agent-usage-read-model'
import { executeManualCompaction } from '../context/manual-compaction'
import { beginChatDispatchToSession, dispatchChatToSession, handleChatContinue, initializeChatRuntime } from './chat-runtime'

describe('chat dispatch skills, project memory, steering, and queues', () => {
  installChatDispatchHarnessLifecycle('chat-dispatch-skills-steering-')

  it('retries a failed sampling with its exact project-memory snapshot after edits and disabling', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'project-memory-manual-retry'
    createCoreProfileSession(sessionId, 'Memory sampling retry')
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'memory-retry')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, preferredUseWorktree: false, preferredExecEnvironment: 'local' } })
    selectWorkspacePermissionProfile(sessionId)
    const release = installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost({ loadWorkspaces: () => harness.workspaces }))
    const memoryPath = path.join(workspaceRoot, PROJECT_MEMORY_RELATIVE_PATH)
    fs.mkdirSync(path.dirname(memoryPath), { recursive: true }); fs.writeFileSync(memoryPath, 'PINNED_MEMORY_VERSION')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: requests.length === 1 ? 'Partial response' : 'Recovered' }
      if (requests.length === 1) yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'interrupted', retryable: true } }
      else yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Use this project.' })
      expect(await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], emitResponses: false,
      })).toMatchObject({ ok: false, completed: true })
      const history = readHbsHarnessCoreSessionHistory({ sessionId })
      fs.writeFileSync(memoryPath, 'NEW_DISK_VERSION')
      harness.projectMemoryPreferences[normalizeFilesystemPathForComparison(workspaceRoot)] = { enabled: false }
      expect(await handleChatContinue({ sessionId, continuationMessageId: history.turnSettlement!.assistantMessageId! })).toMatchObject({ ok: true })
      expect(requests).toHaveLength(2)
      expect(requests[1].context).toEqual(requests[0].context)
      expect(requests[1].systemPrompt).toContain('Project memory is available only when')
      const stored = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
      const states = stored.messages.filter(message => message.role === 'assistant').map(message => readHbsHarnessCoreProviderMessageMetadata(message.metadata)?.projectMemory).filter(Boolean)
      expect(states.at(-1)).toMatchObject({ enabled: true, status: 'ready', sourceVersion: states[0]!.sourceVersion })
      expect(fs.readFileSync(memoryPath, 'utf8')).toBe('NEW_DISK_VERSION')
    } finally { release() }
  })

  it.each(['user', 'reviewer'] as const)('loads only the bound project memory per user turn and removes it after disabling through real admission (%s)', async approvalReviewer => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = `project-memory-dispatch-${approvalReviewer}`
    createCoreProfileSession(sessionId, 'Project memory dispatch')
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'project-memory')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, preferredUseWorktree: false, preferredExecEnvironment: 'local' } })
    selectWorkspacePermissionProfile(sessionId, approvalReviewer)
    const release = installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost({ loadWorkspaces: () => harness.workspaces }))
    const memoryPath = path.join(workspaceRoot, PROJECT_MEMORY_RELATIVE_PATH)
    fs.mkdirSync(path.dirname(memoryPath), { recursive: true }); fs.writeFileSync(memoryPath, 'PROJECT_A_FIRST😀\r\n')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request); yield { type: 'text_delta', delta: 'Acknowledged' }; yield { type: 'done', finishReason: 'stop' }
    } }
    const send = async (target: string, suffix: string) => {
      const admission = admittedUserTurn({ messageId: `${target}-${suffix}`, displayContent: suffix })
      return dispatchChatToSession({ sessionId: target, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', requestId: `${target}-${suffix}-request`, emitResponses: false,
      })
    }
    try {
      expect(await send(sessionId, 'first')).toMatchObject({ ok: true, completed: true })
      expect(JSON.stringify(requests[0].context)).toContain('PROJECT_A_FIRST')
      expect(requests[0].systemPrompt).toContain('Project memory is available only when')
      expect(requests[0].systemPrompt).not.toContain('PROJECT_A_FIRST')
      fs.writeFileSync(memoryPath, 'PROJECT_A_SECOND')
      const agentsPath = path.join(workspaceRoot, 'AGENTS.md')
      fs.writeFileSync(agentsPath, 'LATE_WORKSPACE_GUIDE')
      expect(await send(sessionId, 'second')).toMatchObject({ ok: true, completed: true })
      expect(requests[1].context).toEqual(requests[0].context)
      const latestUser = () => JSON.stringify(requests.at(-1)!.messages.at(-1)?.content)
      expect(latestUser()).toContain('PROJECT_A_SECOND')
      expect(latestUser()).toContain('LATE_WORKSPACE_GUIDE')
      expect(getMessages(sessionId).find(row => row.id === `${sessionId}-second`)?.content).toBe('second')
      expect(readObservedProjectMemory(sessionId)?.content).toBe('PROJECT_A_SECOND')
      expect(await send(sessionId, 'unchanged')).toMatchObject({ ok: true, completed: true })
      expect(requests.at(-1)!.context).toEqual(requests[0].context)
      expect(latestUser()).not.toContain('PROJECT_A_SECOND')
      expect(latestUser()).not.toContain('LATE_WORKSPACE_GUIDE')
      expect(readObservedProjectMemory(sessionId)?.content).toBe('PROJECT_A_SECOND')
      fs.unlinkSync(agentsPath)
      fs.writeFileSync(memoryPath, 'PROJECT_A_FIRST😀\r\n')
      const restored = await send(sessionId, 'restored')
      expect(restored, JSON.stringify(restored)).toMatchObject({ ok: true, completed: true })
      expect(requests.at(-1)!.context).toEqual(requests[0].context)
      expect(latestUser()).toContain('PROJECT_A_FIRST')
      expect(latestUser()).toContain('workspace instructions are no longer available')
      fs.writeFileSync(agentsPath, 'POST_CHECKPOINT_GUIDE')
      fs.writeFileSync(memoryPath, 'PROJECT_A_SECOND')
      getCapabilityBroker().clearHarnessCoreRequestPrefix(sessionId)
      const result = await executeManualCompaction(() => null, { compactContext: compactHbsHarnessCoreSession }, { sessionId, mode: 'commit' })
      expect(result, result.reason).toMatchObject({ status: 'compacted' })
      expect(requests.at(-1)!.context).toEqual(requests[0].context)
      expect(await send(sessionId, 'next-segment')).toMatchObject({ ok: true, completed: true })
      expect(JSON.stringify(requests.at(-1)!.context)).toContain('POST_CHECKPOINT_GUIDE')
      expect(JSON.stringify(requests.at(-1)!.context)).toContain('PROJECT_A_SECOND')
      expect(latestUser()).not.toContain('Host workspace reference update')
      harness.projectMemoryPreferences[normalizeFilesystemPathForComparison(workspaceRoot)] = { enabled: false }
      expect(await send(sessionId, 'disabled')).toMatchObject({ ok: true, completed: true })
      expect(requests.at(-1)!.context.some(context => context.id === 'project-memory')).toBe(false)
      expect(requests.at(-1)!.systemPrompt).not.toContain('Project memory is available only when')
      const stored = (await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))!
      const metadata = readHbsHarnessCoreProviderMessageMetadata(stored.messages.filter(message => message.role === 'assistant').at(-1)!.metadata)
      expect(metadata?.projectMemory).toMatchObject({ status: 'disabled', enabled: false, workspacePath: workspaceRoot })
      expect(JSON.stringify(metadata?.projectMemory)).not.toContain('PROJECT_A_SECOND')
      fs.writeFileSync(memoryPath, 'REENABLED_MEMORY')
      harness.projectMemoryPreferences[normalizeFilesystemPathForComparison(workspaceRoot)] = { enabled: true }
      expect(await send(sessionId, 'reenabled')).toMatchObject({ ok: true, completed: true })
      expect(JSON.stringify(requests.at(-1)!.context)).toContain('REENABLED_MEMORY')
      expect(JSON.stringify(requests.at(-1)!.context)).not.toContain('PROJECT_A_SECOND')
      expect(latestUser()).not.toContain('Host workspace reference update')
      const unbound = `${sessionId}-unbound`
      createCoreProfileSession(unbound, 'Unbound memory')
      expect(await send(unbound, 'no-project')).toMatchObject({ ok: true, completed: true })
      expect(requests.at(-1)!.context.some(context => context.id === 'project-memory')).toBe(false)
      expect(fs.readFileSync(memoryPath, 'utf8')).toBe('REENABLED_MEMORY')
    } finally { release() }
  })

  it('supplies memory guidance before deferred reviewer admission and refreshes a new file on the next user turn', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'project-memory-reviewer-create'
    createCoreProfileSession(sessionId, 'Remember a project preference')
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'memory-reviewer-create')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, preferredUseWorktree: false, preferredExecEnvironment: 'local' } })
    selectWorkspacePermissionProfile(sessionId, 'reviewer')
    const release = installWorkspaceSidecarAuthorityHost(createMainOwnedWorkspaceSidecarAuthorityHost({ loadWorkspaces: () => harness.workspaces }))
    const memoryPath = path.join(workspaceRoot, PROJECT_MEMORY_RELATIVE_PATH)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      expect(request.systemPrompt).toContain('Project memory is available only when')
      if (requests.length === 1) expect(fs.existsSync(memoryPath)).toBe(false)
      const call: { name: string; arguments: JsonObject } | undefined = requests.length === 1 ? { name: 'read', arguments: { path: memoryPath } }
        : requests.length === 2 ? { name: 'write', arguments: { path: memoryPath, content: 'Prefer concise project notes.' } } : undefined
      if (call) {
        yield { type: 'tool_call', call: { ...call, id: `memory-create-${requests.length}`, argumentsJson: JSON.stringify(call.arguments) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else { yield { type: 'text_delta', delta: 'Remembered.' }; yield { type: 'done', finishReason: 'stop' } }
    } }
    const send = (suffix: string) => {
      const admission = admittedUserTurn({ messageId: `${sessionId}-${suffix}`, displayContent: suffix })
      return dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', emitResponses: false,
      })
    }
    try {
      expect(fs.existsSync(memoryPath)).toBe(false)
      expect(await send('Remember the preference.')).toMatchObject({ ok: true, completed: true })
      expect(requests).toHaveLength(3)
      for (const request of requests) {
        expect(request.context.find(entry => entry.id === 'project-memory')?.metadata?.projectMemory).toMatchObject({ status: 'missing', enabled: true })
      }
      const toolResults = requests[2].messages.filter(message => message.toolResult)
      // A missing read is returned to the model; it can then create the file.
      expect(toolResults.map(message => message.toolResult?.status), JSON.stringify(toolResults)).toEqual(['failed', 'completed'])
      expect(JSON.stringify(toolResults[0].content)).toContain('ENOENT')
      expect(fs.readFileSync(memoryPath, 'utf8')).toBe('Prefer concise project notes.')
      expect(await send('Use the preference.')).toMatchObject({ ok: true, completed: true })
      expect(requests).toHaveLength(4)
      expect(JSON.stringify(requests[3].messages.at(-1)?.content)).toContain('Prefer concise project notes.')
      expect(requests[3].context.find(entry => entry.id === 'project-memory')?.metadata?.projectMemory).toMatchObject({ status: 'missing', enabled: true })
    } finally { release() }
  })

  it.each([
    { explicitTools: false, skills: true }, { explicitTools: true, skills: true },
    { explicitTools: false, skills: false }, { explicitTools: true, skills: false },
  ])('discovers and reads a skill, then continues after a missing result (explicit tools: $explicitTools, catalog: $skills)', async ({ explicitTools, skills }) => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', skillRefs: explicitTools ? [] : [{ kind: 'skill', id: 'repo-onboarding' }],
      runtimeContextPolicy: { sources: [{ id: 'skills', enabled: skills }] } }]
    const sessionId = `session-core-discovered-office-skill-${explicitTools}-${skills}`
    // Keep coverage of catalog-mediated lookup when every searchable skill is inlined.
    const inlineAuthors = !explicitTools && skills
    if (inlineAuthors) harness.capabilityRules = ['hbs-plugin-author', 'hbs-local-model-author'].map(id =>
      ({ surface: 'chat', kind: 'skill', id, timing: 'start' }))
    createCoreProfileSession(sessionId, 'Office skill discovery')
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'office-discovery')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, preferredUseWorktree: false, preferredExecEnvironment: 'local' } })
    selectWorkspacePermissionProfile(sessionId)
    const skillRoot = path.join(workspaceRoot, '.hongbaoshu', 'skills', 'office-sample')
    fs.mkdirSync(skillRoot, { recursive: true })
    fs.writeFileSync(path.join(skillRoot, 'skill.json'), JSON.stringify({ id: 'office-sample', kind: 'skill', schemaVersion: 1, version: '1', name: 'office-sample', description: 'Excel workbook creation and formulas', source: 'local', scope: 'workspace', enabled: true, entry: 'SKILL.md' }))
    fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), '---\nid: office-sample\nname: office-sample\nenabled: true\ndescription: Excel workbook creation and formulas\n---\nOFFICE_SKILL_LOADED_ON_DEMAND')
    const requests: HarnessModelRequest[] = []
    let selectedSkill: JsonObject | undefined
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      const number = requests.length
      expect(request.systemPrompt?.match(/"name":"office-sample"/gu) ?? []).toHaveLength(skills ? 1 : 0)
      expect(request.systemPrompt).not.toContain('OFFICE_SKILL_LOADED_ON_DEMAND')
      if (number <= 3) expect(JSON.stringify(request.messages)).not.toContain('OFFICE_SKILL_LOADED_ON_DEMAND')
      const directSkillsList = !inlineAuthors
      if (number === 1) {
        expect(request.systemPrompt?.includes('"id":"hbs-plugin-author"')).toBe(inlineAuthors)
        if (directSkillsList) {
          expect(request.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['skills_list', 'skills_read']))
        } else {
          expect(request.tools.map(tool => tool.name)).toContain('skills_read')
          expect(request.tools.map(tool => tool.name)).not.toContain('skills_list')
          expect(request.tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain('skills_list')
        }
        if (skills) {
          expect(request.systemPrompt).toContain('Excel workbook creation and formulas')
          expect(request.systemPrompt).toContain('"id":"office-sample","scope":"workspace"')
          expect(request.systemPrompt).not.toContain('"read":{"id":"office-sample"')
        }
        expect(JSON.stringify(request)).not.toContain('OFFICE_SKILL_LOADED_ON_DEMAND')
      }
      if (number <= 3) {
        if (number === 2) {
          const listText = request.messages.find(message => message.role === 'tool')?.content.find(part => part.type === 'text')
          if (!listText || listText.type !== 'text') throw new Error('Missing skill discovery result')
          const parsed = JSON.parse(listText.text)
          selectedSkill = parsed.skills.find((skill: { name: string }) => skill.name === 'office-sample')?.read
          expect(selectedSkill).toBeDefined()
        }
        const args: JsonObject = number === 1
          ? (directSkillsList ? { query: 'Excel' } : { name: 'skills_list', arguments_json: JSON.stringify({ query: 'Excel' }) })
          : number === 2 ? { id: 'missing-office-skill', scope: 'workspace' } : selectedSkill!
        const toolName = number === 1 ? (directSkillsList ? 'skills_list' : 'access_tool_catalog') : 'skills_read'
        yield { type: 'tool_call', call: { id: `skill-${number}`, name: toolName, arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(JSON.stringify(request.messages)).toContain('OFFICE_SKILL_LOADED_ON_DEMAND')
        expect(JSON.stringify(request.messages)).toContain('missing, disabled or unavailable')
        yield { type: 'text_delta', delta: 'The workbook skill is available and has been read.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: '帮我做一个 Excel 工作簿' })
    const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent, userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new', userTurnAdmission: admission, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', emitResponses: false,
      ...(explicitTools ? { allowedTools: ['skills_list', 'skills_read'] } : {}),
    })
    expect(result, JSON.stringify({ result, toolResults: requests.at(-1)?.messages.filter(message => message.role === 'tool') })).toMatchObject({ ok: true, completed: true })
    expect(requests).toHaveLength(4)
    expect(getMessages(sessionId).find(message => message.id === admission.messageId)?.content).toBe(admission.displayContent)
  })

  it.each([
    { preset: true, skills: true },
    { preset: true, skills: false },
    { preset: false, skills: true },
    { preset: false, skills: false },
  ])('uses independent skill sources in the actual request, preview and ledger (preset: $preset, skills: $skills)', async ({ preset, skills }) => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', skillRefs: [], runtimeContextPolicy: {
      version: 1, sources: [{ id: 'agent-preset', enabled: preset }, { id: 'skills', enabled: skills }],
    } }]
    const sessionId = `session-core-skill-catalog-source-${preset}-${skills}`
    createCoreProfileSession(sessionId, 'Skill catalog source')
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'skill-catalog-source')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, preferredUseWorktree: false, preferredExecEnvironment: 'local' } })
    selectWorkspacePermissionProfile(sessionId)
    const skillRoot = path.join(harness.storageRoot, '.hongbaoshu', 'profiles', 'default', 'skills', 'catalog-source')
    fs.mkdirSync(skillRoot, { recursive: true })
    fs.writeFileSync(path.join(skillRoot, 'skill.json'), JSON.stringify({ id: 'catalog-source', kind: 'skill', schemaVersion: 1, version: '1', name: 'catalog-source', description: 'SOURCE_GATE_SKILL_DESCRIPTION', source: 'local', scope: 'global', enabled: true, entry: 'SKILL.md' }))
    fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), '---\nid: catalog-source\nname: catalog-source\nenabled: true\ndescription: SOURCE_GATE_SKILL_DESCRIPTION\n---\nSOURCE_GATE_SKILL_BODY')
    invalidateAllSessionRuntimeAssetInventories()
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: '你好' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: '你好' })
    await expect(dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent, userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new', userTurnAdmission: admission, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })
    expect(requests).toHaveLength(1)
    if (skills) expect(requests[0]!.systemPrompt?.match(/"name":"catalog-source"/gu) ?? []).toHaveLength(1)
    else expect(requests[0]!.systemPrompt).not.toContain('SOURCE_GATE_SKILL_DESCRIPTION')
    expect(JSON.stringify(requests[0])).not.toContain('SOURCE_GATE_SKILL_BODY')
    expect(requests[0]!.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['skills_list', 'skills_read']))
    expect(requests[0]!.systemPrompt).not.toMatch(/"id":"(?:hbs-plugin-author|hbs-local-model-author|improve-writing|proofread|format|explain)"/u)
    expect(requests[0]!.systemPrompt?.includes('### 基础协作身份')).toBe(preset)
    expect(requests[0]!.systemPrompt).not.toContain('不要逐字倾倒')
    const preview = await readAgentContextPreview({ profileId: 'master' })
    expect(preview.skills.content.includes('SOURCE_GATE_SKILL_DESCRIPTION')).toBe(skills)
    expect(preview.skills.content).not.toContain('hbs-plugin-author')
    if (skills) {
      expect(preview.skills).toMatchObject({ mode: 'catalog', lookupCount: 2, manualCount: 3 })
      expect(preview.skills.entries).toHaveLength(preview.skills.skillCount)
      for (const row of preview.skills.entries!) {
        expect(requests[0]!.systemPrompt).toContain(row.content)
        expect(row.content).not.toContain('"read":')
        expect(row.estimatedTokens).toBe(Math.ceil(Buffer.byteLength(row.content, 'utf8') / 4))
      }
    }
    expect(preview.skills.skillCount > 0).toBe(skills)
    expect(preview.persona.content.includes('### 基础协作身份')).toBe(preset)
    if (skills) expect(requests[0]!.systemPrompt).toContain(preview.skills.content)
    const ledger = resolveRuntimeContextLedger({ sessionId, workspacePath: workspaceRoot, detailLevel: 'full' })
    expect(ledger.contextPolicy.sources.find(source => source.id === 'skills')?.enabled).toBe(skills)
    const mirror = getCapabilityBroker().getChatDispatchSystemPromptMirror(sessionId)
    expect(mirror?.compiledSystemPromptHash).toBe(hashText(requests[0]!.systemPrompt ?? ''))
    expect(mirror?.compiledSystemPromptLength).toBe(requests[0]!.systemPrompt?.length)
    expect(mirror?.blocks.find(block => block.id === 'skills-catalog')).toMatchObject({ present: skills })
    expect(ledger.prompt.chatDispatchSystemPromptMirror?.blocks.find(block => block.id === 'skills-catalog')).toMatchObject({ present: skills })
    const retainedMessages = getMessages(sessionId)
    const profile = harness.agentProfiles[0] as { runtimeContextPolicy: { sources: Array<{ id: string; enabled: boolean }> } }
    profile.runtimeContextPolicy.sources.find(source => source.id === 'skills')!.enabled = !skills
    const changedPreview = await readAgentContextPreview({ profileId: 'master' })
    const changedLedger = resolveRuntimeContextLedger({ sessionId, workspacePath: workspaceRoot, detailLevel: 'full' })
    expect(changedPreview.skills.skillCount > 0).toBe(!skills)
    expect(changedLedger.contextPolicy.sources.find(source => source.id === 'skills')?.enabled).toBe(!skills)
    expect(changedLedger.prompt.chatDispatchSystemPromptMirror).toEqual(ledger.prompt.chatDispatchSystemPromptMirror)
    expect(getMessages(sessionId)).toEqual(retainedMessages)
    expect(getCapabilityBroker().getChatDispatchSystemPromptMirror(sessionId)).toEqual(mirror)
    if (!preset && skills) {
      for (const [index, enabled] of [false, true].entries()) {
        profile.runtimeContextPolicy.sources.find(source => source.id === 'skills')!.enabled = enabled
        const next = admittedUserTurn({ messageId: `${sessionId}-user-${index}`, displayContent: '继续' })
        await expect(dispatchChatToSession({ sessionId, content: next.displayContent, rawUserContent: next.displayContent, userMessageId: next.messageId,
          rendererUserTurnClaim: 'new', userTurnAdmission: next, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', emitResponses: false,
        })).resolves.toMatchObject({ ok: true, completed: true })
        expect(requests[index + 1]!.systemPrompt?.includes('SOURCE_GATE_SKILL_DESCRIPTION')).toBe(enabled)
        const currentMirror = getCapabilityBroker().getChatDispatchSystemPromptMirror(sessionId)
        expect(currentMirror?.compiledSystemPromptHash).toBe(hashText(requests[index + 1]!.systemPrompt ?? ''))
        expect(currentMirror?.blocks.find(block => block.id === 'skills-catalog')).toMatchObject({ present: enabled })
      }
      expect(getMessages(sessionId).filter(message => message.role === 'user').map(message => message.id))
        .toEqual([admission.messageId, `${sessionId}-user-0`, `${sessionId}-user-1`])
      expect(JSON.stringify(requests)).not.toContain('SOURCE_GATE_SKILL_BODY')
    }
  })

  it('appends an explicit /skill only to the invoking user message, preserving the prefix across manual compaction and the next turn', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', runtimeContextPolicy: {
      sources: [{ id: 'agent-preset', enabled: false }, { id: 'skills', enabled: false }, { id: 'tools', enabled: false }],
    } }]
    const sessionId = 'session-core-explicit-skill'
    createCoreProfileSession(sessionId, 'Explicit skill')
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'explicit-skill')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, preferredUseWorktree: false, preferredExecEnvironment: 'local' } })
    selectWorkspacePermissionProfile(sessionId)
    const skillRoot = path.join(workspaceRoot, '.hongbaoshu', 'skills', 'review')
    fs.mkdirSync(skillRoot, { recursive: true })
    fs.writeFileSync(path.join(skillRoot, 'skill.json'), JSON.stringify({ id: 'review', kind: 'skill', schemaVersion: 1, version: '1', name: 'Review source', source: 'local', scope: 'workspace', enabled: true, entry: 'SKILL.md' }))
    const skillBody = '# Review\r\nHOST_SKILL_BODY_MARKER\r\n  Preserve this indentation.'
    fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), skillBody)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: request.turnId.startsWith('compaction:') ? 'Review complete.' : 'Reviewed.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const send = async (messageId: string, displayContent: string) => {
      const userTurnAdmission = admittedUserTurn({ messageId, displayContent })
      await expect(dispatchChatToSession({
        sessionId, content: displayContent, rawUserContent: displayContent, userMessageId: messageId,
        rendererUserTurnClaim: 'new', userTurnAdmission, backendType: 'native_agent', apiProvider: 'deepseek',
        model: 'deepseek-v4-flash', allowedTools: [], requestId: `${messageId}-request`, emitResponses: false,
      })).resolves.toMatchObject({ ok: true, completed: true })
    }
    await send('before-skill', '准备检查')
    const displayContent = '/skill review 请检查代码'
    await send('explicit-skill-user', displayContent)
    const [before, invoked] = requests
    expect(before!.systemPromptCachePrefixLength).toBeGreaterThan(0)
    const stablePrompt = { systemPrompt: before!.systemPrompt, systemPromptCachePrefixLength: before!.systemPromptCachePrefixLength }
    expect(invoked).toMatchObject(stablePrompt)
    const skillMessage = invoked!.messages.at(-1)!
    expect(skillMessage.role).toBe('user')
    const modelText = skillMessage.content.filter(part => part.type === 'text').map(part => part.text).join('')
    expect(modelText).toContain(`${displayContent}\n\n## User-requested skill for this turn`)
    expect(modelText).toContain('HOST_SKILL_BODY_MARKER')
    expect(modelText.endsWith('</user_requested_skill>')).toBe(true)
    expect(JSON.stringify({ ...invoked, messages: invoked!.messages.slice(0, -1) })).not.toContain('HOST_SKILL_BODY_MARKER')
    expect(getMessages(sessionId).find(message => message.id === 'explicit-skill-user')?.content).toBe(displayContent)
    expect(fs.readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8')).toBe(skillBody)

    const compacted = await executeManualCompaction(() => null, { compactContext: compactHbsHarnessCoreSession }, { sessionId, mode: 'commit' })
    expect(compacted, compacted.reason).toMatchObject({ status: 'compacted' })
    const summary = requests.at(-1)!
    expect(summary.turnId).toMatch(/^compaction:/)
    expect(summary).toMatchObject(stablePrompt)
    const summaryUsage = readAgentUsageInDatabase(getDb(), { kind: 'summary', operation: 'manual_compaction' })
    expect(summaryUsage.measuredRequests + summaryUsage.unmeasuredRequests).toBe(1)
    const snapshot = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    expect(snapshot).toMatchObject(stablePrompt)
    expect(snapshot!.contextCheckpoints).toHaveLength(1)

    await send('explicit-skill-followup', '下一步')
    const next = requests.at(-1)!
    expect(next).toMatchObject(stablePrompt)
    expect(JSON.stringify(next)).not.toContain('HOST_SKILL_BODY_MARKER')
  })

  it('executes a selected profile skill when its unrelated workspace asset lease is unavailable', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'session-core-profile-skill-no-workspace-read'
    createCoreProfileSession(sessionId, 'Global skill')
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'profile-skill')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, preferredUseWorktree: false, preferredExecEnvironment: 'local' } })
    selectWorkspacePermissionProfile(sessionId)
    const skillRoot = path.join(harness.storageRoot, '.hongbaoshu', 'profiles', 'default', 'skills', 'global-review')
    fs.mkdirSync(skillRoot, { recursive: true })
    fs.writeFileSync(path.join(skillRoot, 'skill.json'), JSON.stringify({ id: 'global-review', kind: 'skill', schemaVersion: 1, version: '1', name: 'Global review', source: 'local', scope: 'global', enabled: true, entry: 'SKILL.md' }))
    fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), '# Global review\nPROFILE_SKILL_WITHOUT_WORKSPACE_READ')
    harness.workspaceAssetReadFailure = true
    const admission = admittedUserTurn({ messageId: 'global-skill-user', displayContent: '/skill @profile/global-review' })
    await expect(dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent, userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], requestId: 'global-skill-request', emitResponses: false })).resolves.toMatchObject({ ok: true, completed: true })
    expect(JSON.stringify(harness.providerSendHarnessCoreModelMessage.mock.calls[0]![0])).toContain('PROFILE_SKILL_WITHOUT_WORKSPACE_READ')
    expect(harness.workspaceAuthorityWriteCount).toBe(0)
  })

  it.each([
    { label: 'future-version', raw: '{\r\n  "schemaVersion": 99, "futureSettings": { "retained": true }\r\n}\r\n' },
    { label: 'malformed', raw: '{"schemaVersion":1,"tags":[' },
  ])('keeps ordinary Chat and explicit profile skills working with $label skill presentation data, preserving the original file', async ({ label, raw }) => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = `session-core-skill-presentation-${label}`
    const skillId = `presentation-review-${label}`
    createCoreProfileSession(sessionId, 'Skill presentation compatibility')
    const skillRoot = path.join(harness.storageRoot, '.hongbaoshu', 'profiles', 'default', 'skills', skillId)
    fs.mkdirSync(skillRoot, { recursive: true })
    fs.writeFileSync(path.join(skillRoot, 'skill.json'), JSON.stringify({ id: skillId, kind: 'skill', schemaVersion: 1, version: '1', name: `Review ${label}`, source: 'local', scope: 'global', enabled: true, entry: 'SKILL.md' }))
    const body = `# Real profile skill\nPROFILE_SKILL_WITH_${label}_PRESENTATION`
    fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), body)
    const presentationPath = path.join(harness.storageRoot, 'skill-presentation.json')
    const original = fs.existsSync(presentationPath) ? fs.readFileSync(presentationPath) : null
    try {
      fs.writeFileSync(presentationPath, raw)
      invalidateAllSessionRuntimeAssetInventories()
      const ordinary = admittedUserTurn({ messageId: `ordinary-${label}`, displayContent: '你好' })
      await expect(dispatchChatToSession({ sessionId, content: ordinary.displayContent, rawUserContent: ordinary.displayContent, userMessageId: ordinary.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: ordinary, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], requestId: `ordinary-${label}-request`, emitResponses: false })).resolves.toMatchObject({ ok: true, completed: true })
      expect(fs.readFileSync(presentationPath, 'utf8')).toBe(raw)
      const explicit = admittedUserTurn({ messageId: `explicit-${label}`, displayContent: `/skill ${skillId} 请审阅` })
      await expect(dispatchChatToSession({ sessionId, content: explicit.displayContent, rawUserContent: explicit.displayContent, userMessageId: explicit.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: explicit, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], requestId: `explicit-${label}-request`, emitResponses: false })).resolves.toMatchObject({ ok: true, completed: true })
      expect(harness.providerSendHarnessCoreModelMessage).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(harness.providerSendHarnessCoreModelMessage.mock.calls[0]![0])).not.toContain(`PROFILE_SKILL_WITH_${label}_PRESENTATION`)
      expect(JSON.stringify(harness.providerSendHarnessCoreModelMessage.mock.calls[1]![0])).toContain(`PROFILE_SKILL_WITH_${label}_PRESENTATION`)
      expect(getMessages(sessionId).filter((message) => message.role === 'user').map((message) => message.content)).toEqual([ordinary.displayContent, explicit.displayContent])
      expect(fs.readFileSync(presentationPath, 'utf8')).toBe(raw)
      expect(fs.readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8')).toBe(body)
    } finally {
      if (original) fs.writeFileSync(presentationPath, original)
      else fs.rmSync(presentationPath, { force: true })
      invalidateAllSessionRuntimeAssetInventories()
    }
  })

  it('rejects an unavailable explicit skill before a Provider call or durable user-turn admission', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'session-core-missing-skill'
    createCoreProfileSession(sessionId, 'Missing skill')
    const admission = admittedUserTurn({ messageId: 'missing-skill-user', displayContent: '/skill definitely-not-installed' })
    const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent, userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], requestId: 'missing-skill-request', emitResponses: false })
    expect(result).toMatchObject({ ok: false })
    expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
    expect(getMessages(sessionId)).toEqual([])
  })

  it('refreshes the reviewer source after steering before executing another workspace tool', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'steering-reviewer-source'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'steering-reviewer')
    createSession({ id: sessionId, title: 'Steered tool authority', createdAt: 1, updatedAt: 1,
      metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    selectWorkspacePermissionProfile(sessionId, 'reviewer')
    let count = 0
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    let latestSource: string | undefined
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      count += 1
      if (count === 1) { yield { type: 'text_delta', delta: 'Waiting for direction.' }; await hold }
      if (count === 2) {
        const binding = harness.reviewerBindings.at(-1)?.binding
        latestSource = binding ? captureHbsApprovalReviewEvidence(binding)?.authorizationAnchor.userMessageId : undefined
        yield { type: 'tool_call', call: { id: 'write-after-steer', name: 'write', arguments: { path: 'after-steer.txt', content: 'fresh user direction' }, argumentsJson: JSON.stringify({ path: 'after-steer.txt', content: 'fresh user direction' }) } }
      } else if (count > 1) yield { type: 'text_delta', delta: 'Written after steering.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const first = admittedUserTurn({ messageId: 'permission-initial-user', displayContent: 'Inspect this workspace.' })
    const active = beginChatDispatchToSession({ sessionId, content: first.displayContent, rawUserContent: first.displayContent,
      userMessageId: first.messageId, userTurnAdmission: first, rendererUserTurnClaim: 'new',
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', emitResponses: false })
    try {
      await active.admission
      await vi.waitFor(() => expect(count).toBe(1))
      currentChatTurnControlService()!.enqueue({ type: 'enqueue', sessionId, mode: 'steer', send: {
        sessionId, requestId: 'permission-guide-request', content: 'Write after-steer.txt.', backendType: 'native_agent',
        apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
        userTurn: { version: 1, messageId: 'permission-guide-user', displayContent: 'Write after-steer.txt.' },
      } })
      release()
      expect(await active.completion).toMatchObject({ ok: true, completed: true })
      expect(latestSource, JSON.stringify(harness.reviewerBindings.map(value => value.messageId))).toBe('permission-guide-user')
      expect(fs.readFileSync(path.join(workspaceRoot, 'after-steer.txt'), 'utf8')).toBe('fresh user direction')
    } finally { release(); await active.completion }
  })

  it('retains every request usage across two steering inputs and a reopened history read', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'steering-request-usage'
    createCoreProfileSession(sessionId, 'Steering preserves request usage')
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'steering-usage')
    updateSessionMeta(sessionId, { metadata: durableCoreWorkspaceToolMetadata(workspaceRoot, ['read_file'], 'steering-usage') })
    selectWorkspacePermissionProfile(sessionId)
    fs.writeFileSync(path.join(workspaceRoot, 'notes.txt'), 'Read after each supplemental instruction.')
    const requests: HarnessModelRequest[] = []
    const releases: Array<() => void> = []
    const holds = [0, 1].map(() => new Promise<void>(resolve => { releases.push(resolve) }))
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      const step = requests.length
      const usage = { inputTokens: step * 100, cachedInputTokens: step * 40, outputTokens: step * 10, totalTokens: step * 110 }
      // Streaming snapshots for a request replace one another; steering must not
      // discard earlier requests or cause these repeated snapshots to double count.
      yield { type: 'usage', usage }
      yield { type: 'usage', usage }
      yield { type: 'metadata', metadata: { providerReportedUsage: { scope: 'request', snapshot: 'final',
        cost: { field: 'cost_in_usd_ticks', value: step * 100, unit: 'usd_ticks', usdPerUnit: 1e-10, includes: ['tokens'] } } } }
      yield { type: 'text_delta', delta: `Sampling ${step}.` }
      if (step <= 2) {
        await holds[step - 1]
        yield { type: 'tool_call', call: { id: `read-${step}`, name: 'read',
          arguments: { path: 'notes.txt' }, argumentsJson: JSON.stringify({ path: 'notes.txt' }) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else yield { type: 'done', finishReason: 'stop' }
    } }
    const first = admittedUserTurn({ messageId: 'usage-initial-user', displayContent: 'Read the notes.' })
    const active = beginChatDispatchToSession({ sessionId, content: first.displayContent, rawUserContent: first.displayContent,
      userMessageId: first.messageId, userTurnAdmission: first, rendererUserTurnClaim: 'new',
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', emitResponses: false })
    try {
      await active.admission
      for (let step = 1; step <= 2; step += 1) {
        await vi.waitFor(() => expect(requests).toHaveLength(step))
        currentChatTurnControlService()!.enqueue({ type: 'enqueue', sessionId, mode: 'steer', send: {
          sessionId, requestId: `usage-guide-request-${step}`, content: `Also consider guidance ${step}.`, backendType: 'native_agent',
          apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
          userTurn: { version: 1, messageId: `usage-guide-user-${step}`, displayContent: `Also consider guidance ${step}.` },
        } })
        releases[step - 1]()
      }
      expect(await active.completion).toMatchObject({ ok: true, completed: true })
      expect(requests).toHaveLength(3)
      expect(new Set(requests.map(request => request.turnId)).size).toBe(1)
      const reopened = new Database(getDb().name, { readonly: true })
      try {
        const history = reopened.transaction(() => readHbsHarnessCoreSessionHistoryInDatabase(reopened, { sessionId }))()
        expect(history.turnSettlement?.steeringMessageIds).toEqual(['usage-guide-user-1', 'usage-guide-user-2'])
        const assistants = history.messages.filter(message => message.role === 'assistant')
        const metadata = assistants.map(message => JSON.parse(message.metadata ?? '{}'))
        expect(metadata.map(value => value.providerReportedUsage?.cost?.value)).toEqual([100, 200, 300])
        const usage = metadata.at(-1)?.providerUsage
        expect(usage).toMatchObject({ scope: 'turn', requestSequence: 3, inputTokens: 600, cacheReadInputTokens: 240,
          outputTokens: 60, totalTokens: 660, cumulative: { inputTokens: 600, cacheReadInputTokens: 240, outputTokens: 60 },
          last: { inputTokens: 300, cacheReadInputTokens: 120, outputTokens: 30 } })
        expect(usage.requests.map((request: { requestSequence: number }) => request.requestSequence)).toEqual([1, 2, 3])
        expect(new Set(usage.requests.map((request: { providerRequestId: string }) => request.providerRequestId)).size).toBe(3)
        expect(readAgentUsageInDatabase(reopened, { workspacePath: workspaceRoot })).toMatchObject({
          measuredRequests: 3, unmeasuredRequests: 0, cacheMeasuredInputTokens: 600, cachedInputTokens: 240, totalTokens: 420,
        })
      } finally { reopened.close() }
    } finally { releases.forEach(release => release()); await active.completion }
  })

  it('waits for manual compaction to release its actual session lease before delivering a queued message', async () => {
    const sessionId = 'queue-after-manual-compaction'
    createCoreProfileSession(sessionId, 'Queued during compaction')
    const admission = tryAcquireMainSessionOperation({ sessionId, owner: 'manual_context_compaction' })
    if (!admission.ok) throw new Error('Expected compaction lease')
    const control = currentChatTurnControlService()!
    try {
      control.enqueue({ type: 'enqueue', sessionId, mode: 'steer', send: {
        sessionId, requestId: 'after-compaction-request', content: 'Continue after compaction.', backendType: 'native_agent',
        apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off',
        userTurn: { version: 1, messageId: 'after-compaction-user', displayContent: 'Continue after compaction.' },
      } })
      await Promise.resolve()
      expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
      expect(control.read(sessionId).queue).toHaveLength(1)
    } finally { admission.lease.release() }
    await vi.waitFor(() => expect(control.read(sessionId).queue).toHaveLength(0))
    await vi.waitFor(async () => expect((await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId))?.turns[0]?.status).toBe('completed'))
    expect(harness.providerSendHarnessCoreModelMessage).toHaveBeenCalledOnce()
  })

  it('starts an idle submitted message once without a queued-row or steering receipt', async () => {
    const sessionId = 'idle-queue-startup'
    createCoreProfileSession(sessionId, 'Idle queue startup')
    const sent = vi.fn()
    const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: sent } } as unknown as BrowserWindow
    initializeChatRuntime(() => win)
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      yield { type: 'text_delta', delta: 'Started immediately.' }; yield { type: 'done' }
    } }
    try {
      const send = { sessionId, requestId: 'idle-submit', content: 'Start.', backendType: 'native_agent' as const,
        apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off' as const,
        userTurn: { version: 1 as const, messageId: 'idle-user', displayContent: 'Start.' } }
      const control = currentChatTurnControlService()!
      expect(control.enqueue({ type: 'enqueue', sessionId, mode: 'steer', send }).queue[0]).toMatchObject({ delivery: 'immediate', mode: 'queue' })
      const storage = createHbsHarnessStorage({ resolveDatabase: getDb })
      await vi.waitFor(async () => expect((await storage.load(sessionId))?.turns[0]?.status).toBe('completed'))
      control.enqueue({ type: 'enqueue', sessionId, mode: 'steer', send })
      expect(getMessages(sessionId).filter(message => message.role === 'user').map(message => message.id)).toEqual(['idle-user'])
      expect(sent.mock.calls.some(([channel]) => channel === CHAT_STEERING_ACCEPTED_CHANNEL)).toBe(false)
      const snapshots = sent.mock.calls.filter(([channel]) => channel === CHAT_TURN_CONTROL_CHANGED_CHANNEL).map(([, value]) => value as ChatTurnControlSnapshot)
      expect(snapshots.length).toBeGreaterThan(0)
      expect(snapshots.flatMap(snapshot => snapshot.queue.filter(item => item.delivery !== 'immediate'))).toEqual([])
    } finally { initializeChatRuntime(() => null) }
  })

  it('accepts a quoted attachment in the active Core turn, then dispatches the next queued turn exactly once', async () => {
    const sessionId = 'queued-and-steered-core-history'
    createCoreProfileSession(sessionId, 'Queued and steered history')
    const sent = vi.fn()
    const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: sent } } as unknown as BrowserWindow
    initializeChatRuntime(() => win)
    const requests: HarnessModelRequest[] = []
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1) { yield { type: 'text_delta', delta: 'Before guidance.' }; await hold }
      else yield { type: 'text_delta', delta: requests.length === 2 ? 'Guidance considered.' : 'Next task completed.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const first = admittedUserTurn({ messageId: 'queue-first-user', displayContent: 'Start work.' })
    const active = beginChatDispatchToSession({ sessionId, content: first.displayContent, rawUserContent: first.displayContent,
      userMessageId: first.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: first,
      requestId: 'queue-first-request', backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash' })
    try {
      await active.admission
      await vi.waitFor(() => expect(requests).toHaveLength(1))
      const control = currentChatTurnControlService()!
      const base = { sessionId, backendType: 'native_agent' as const, apiProvider: 'deepseek', model: 'deepseek-v4-flash', thinkingTier: 'off' as const }
      control.enqueue({ type: 'enqueue', sessionId, mode: 'steer', send: {
        ...base, requestId: 'guide-request', content: 'Also check the attachment.',
        userTurn: { version: 1, messageId: 'guide-user', displayContent: 'Also check the attachment.',
          quotes: [{ sourceRole: 'assistant', scope: 'selection', text: 'Original text', annotation: { id: 'note', note: 'Verify this.' } }],
          attachments: [{ type: 'file', name: 'notes.txt', mimeType: 'text/plain', content: 'YWJj', annotationIds: ['note'] }] },
      } })
      const later = { ...base, requestId: 'later-request', content: 'Next task.',
        userTurn: { version: 1 as const, messageId: 'later-user', displayContent: 'Next task.' } }
      control.enqueue({ type: 'enqueue', sessionId, mode: 'queue', send: later })
      control.enqueue({ type: 'enqueue', sessionId, mode: 'queue', send: later })
      expect(getMessages(sessionId).some(message => message.id === 'guide-user')).toBe(false)
      expect(sent.mock.calls.some(([channel]) => channel === CHAT_STEERING_ACCEPTED_CHANNEL)).toBe(false)
      release()
      expect(await active.completion).toMatchObject({ ok: true, assistantResponseText: 'Guidance considered.' })
      const storage = createHbsHarnessStorage({ resolveDatabase: getDb })
      await vi.waitFor(async () => expect((await storage.load(sessionId))?.turns.filter(turn => turn.status === 'completed')).toHaveLength(2))
      const snapshot = (await storage.load(sessionId))!
      expect(requests).toHaveLength(3)
      expect(requests[0]?.turnId).toBe(requests[1]?.turnId)
      expect(requests[2]?.turnId).not.toBe(requests[1]?.turnId)
      expect(snapshot.turns[0]?.steeringMessageIds).toEqual(['guide-user'])
      expect(snapshot.messages.filter(message => message.role === 'user').map(message => message.id)).toEqual(['queue-first-user', 'guide-user', 'later-user'])
      expect(JSON.stringify(requests[1]?.messages)).toContain('Original text')
      expect(JSON.stringify(requests[1]?.messages)).toContain('notes.txt')
      const receipt = sent.mock.calls.find(([channel]) => channel === CHAT_STEERING_ACCEPTED_CHANNEL)?.[1]
      expect(receipt?.inputMessageId).toBe('guide-user')
      expect(receipt?.history.messagePage.messages.some((message: { id: string }) => message.id === 'guide-user')).toBe(true)
      const rewound = beginSessionHistoryRewind({ sessionId, userMessageId: 'guide-user', requestId: 'rewind-guide', expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
      expect(rewound.rewindStatus.pending?.draft.content).toBe('Also check the attachment.')
      expect((await storage.load(sessionId))?.messages.map(message => message.role)).toEqual(['user', 'assistant'])
    } finally { release(); await active.completion; initializeChatRuntime(() => null) }
  })

  it('projects the actual admitted permissions to each Core request after a profile change', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'permission-prompt-current-turn'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'permission-prompt')
    createSession({ id: sessionId, title: 'Current permission prompt', createdAt: 1, updatedAt: 1,
      metadata: { preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    selectWorkspacePermissionProfile(sessionId, 'user', ':danger-full-access')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request); yield { type: 'text_delta', delta: 'Permissions read.' }; yield { type: 'done' }
    } }
    const send = (id: string) => {
      const user = admittedUserTurn({ messageId: id, displayContent: 'Check current permissions.' })
      return beginChatDispatchToSession({ sessionId, content: user.displayContent, rawUserContent: user.displayContent,
        userMessageId: id, userTurnAdmission: user, rendererUserTurnClaim: 'new', requestId: id,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', emitResponses: false }).completion
    }
    expect(await send('full-access-user')).toMatchObject({ ok: true })
    expect(requests[0]?.systemPrompt).toContain('Full Access is already enabled')
    expect(requests[0]?.systemPrompt).toContain('Approval policy: never')
    selectWorkspacePermissionProfile(sessionId, 'user', ':workspace', 1)
    expect(await send('workspace-user')).toMatchObject({ ok: true })
    expect(requests[1]?.systemPrompt).toContain('Sandbox mode: workspace-write')
    expect(requests[1]?.systemPrompt).toContain('Approval policy: on-request')
    expect(requests[1]?.systemPrompt).not.toContain('Full Access is already enabled')
  })
})
