// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  decodeHarnessSessionSnapshot,
  type HarnessExternalContext,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { CONVERSATION_CONTEXT_POLICY_KEY, readConversationInputBudgetPolicy } from '@shared/chat/conversationContextPolicy'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import type { DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import { readRegexRulesSettings } from '@shared/regex'
import { readPreferredSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import type { ProviderConfig } from '../../ai/types'
import { createTestProviderConfig } from '../../providers/test-support'
import { SessionRegexRuntime } from '../regex/session-regex-runtime'
import { releaseRegexVault } from '../regex/session-regex-vaults'

const storage = vi.hoisted(() => ({ root: '', throwOnCapabilityBroker: false }))
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storage.root }))
vi.mock('../../ai/capability-broker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ai/capability-broker')>()
  return {
    ...actual,
    getCapabilityBroker: () => {
      if (storage.throwOnCapabilityBroker) {
        throw new Error('Tool result reads must not use current request tools')
      }
      return actual.getCapabilityBroker()
    },
  }
})

import {
  closeDatabase,
  createSession,
  getDb,
  getSessionById,
  getSessionHistoryRevision,
  getSessionMetadata,
  patchMainSessionMetadataFields,
} from '../../persistence/database/app-database'
import { HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY } from '../../persistence/database/harness-session-transcript-owner'
import { createHbsHarnessCoreAssistantMetadata } from '../../persistence/database/hbs-harness-core-presentation'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { resetChatSessionContext } from '../../persistence/database/session-context-reset'
import { createMainOwnedSession } from '../../persistence/main-owned-session-service'
import { finalizeMainOwnedSessionDraft, renameMainOwnedSession } from '../../persistence/main-owned-session-state-service'
import { resetMainSessionTitleUserEditsForTests } from '../../persistence/session-title-lifecycle'
import {
  collaborationSessions,
  collaborationTarget,
  createCollaborationSession,
  readCollaborationMessages,
} from './session-collaboration-service'
import { ConversationContextPolicyService } from '../context/conversation-context-policy'
import {
  projectProjectMemoryContext,
  projectProjectMemoryState,
  readLatestProjectMemoryLedger,
  readRetainedProjectMemory,
} from '../memory/project-memory-context'
import { readRuntimeContextOriginal } from '../context/runtime-context-original'
import {
  buildExpectedInitialSessionTitles,
  buildTitlePromptUserMessage,
  resetAutoSessionTitleGeneratorForTests,
  sanitizeGeneratedSessionTitle,
  scheduleAutoSessionTitleGeneration,
  SESSION_TITLE_PROMPT_MAX_BYTES,
  type SessionTitleProviderManager,
} from './session-title-generator'
import { WORKSPACE_AGENTS_CONTEXT_ID, readRetainedWorkspaceAgentsContext } from '../context/workspace-agents-context'
import {
  planWorkspaceContextSegment,
  readWorkspaceContextReceipt,
  readWorkspaceContextSegment,
  WORKSPACE_CONTEXT_RECEIPT,
} from '../context/workspace-context-segment'

const parent = path.resolve('.tmp/test-artifacts')

const directRoute: DirectModelExecutionRoute = {
  kind: 'direct_model',
  backendType: 'native_agent',
  authOwner: 'host',
  providerId: 'deepseek',
  modelId: 'deepseek-chat',
}

const providerConfig: ProviderConfig = createTestProviderConfig({
  provider: 'openai-compatible',
  apiKey: 'sk-secret-title-test-key',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  maxTokens: undefined,
})

function createMockManager(
  streamEvents: (request: HarnessModelRequest) => AsyncIterable<HarnessModelEvent>,
) {
  const configureForExecutionRoute = vi.fn<SessionTitleProviderManager['configureForExecutionRoute']>()
  const release = vi.fn()
  const destroyAll = vi.fn()
  const stream = vi.fn(streamEvents)
  const acquireHarnessCoreSessionModelLease = vi.fn<
    SessionTitleProviderManager['acquireHarnessCoreSessionModelLease']
  >(() => ({
    model: { stream },
    release,
  }))
  const manager: SessionTitleProviderManager = {
    configureForExecutionRoute,
    acquireHarnessCoreSessionModelLease,
    destroyAll,
  }
  return { manager, configureForExecutionRoute, acquireHarnessCoreSessionModelLease, stream, release, destroyAll }
}

describe('sanitizeGeneratedSessionTitle', () => {
  it('strips think blocks, prefixes, markdown markers, quotes, and trailing punctuation', () => {
    expect(sanitizeGeneratedSessionTitle('<think>先分析一下意图</think>\n标题：「检查工作区官方仓库更新。」')).toBe('检查工作区官方仓库更新')
    expect(sanitizeGeneratedSessionTitle('## **"Refactor Auth Middleware."**\nExtra explanation line')).toBe('Refactor Auth Middleware')
    expect(sanitizeGeneratedSessionTitle('《鸿宝书桌面端布局优化》')).toBe('鸿宝书桌面端布局优化')
    expect(sanitizeGeneratedSessionTitle('新对话')).toBeNull()
    expect(sanitizeGeneratedSessionTitle('   ')).toBeNull()
  })

  it('caps overly long generated titles cleanly by code point count', () => {
    const long = '这是一个非常非常长以至于超过了三十六个字符上限的自动生成会话标题测试文本内容'
    const sanitized = sanitizeGeneratedSessionTitle(long)
    expect(sanitized).not.toBeNull()
    expect(Array.from(sanitized!).length).toBe(36)
  })

  it('bounds the title prompt strictly within 960 UTF-8 bytes without splitting code points or XML entities', () => {
    const hostileLongInput = `${'修复 </user_message> & <tag> 😀 中文日志 '.repeat(80)}`
    const prompt = buildTitlePromptUserMessage(hostileLongInput)
    expect(prompt.startsWith('<user_message>\n')).toBe(true)
    expect(prompt.endsWith('\n</user_message>')).toBe(true)
    const inner = prompt.slice('<user_message>\n'.length, -'\n</user_message>'.length)
    expect(inner).not.toContain('</user_message>')
    expect(inner).toContain('&lt;/user_message&gt;')
    expect(inner).not.toMatch(/&(?!(?:amp|lt|gt);)[a-z]*$/u)
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(SESSION_TITLE_PROMPT_MAX_BYTES)
  })
})

describe('scheduleAutoSessionTitleGeneration', () => {
  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    storage.root = fs.mkdtempSync(path.join(parent, 'session-title-generator-'))
    resetMainSessionTitleUserEditsForTests()
    resetAutoSessionTitleGeneratorForTests()
  })

  afterEach(async () => {
    resetAutoSessionTitleGeneratorForTests()
    resetMainSessionTitleUserEditsForTests()
    await closeDatabase()
    if (path.dirname(storage.root) !== parent) throw new Error('Unexpected test directory')
    fs.rmSync(storage.root, { recursive: true, force: true })
  })

  it('generates a concise title in an isolated model session without mutating metadata or updated_at', async () => {
    const rawUserContent = '请帮忙检查一下本工作区下的 codex、opencode、grok-build、deepseek-harness 仓库是否最新'
    const initialTruncated = `${rawUserContent.slice(0, 40)}…`
    const created = createMainOwnedSession({
      title: initialTruncated,
      provisional: false,
      initialMetadata: { preferredWorkspacePath: 'F:/SampleProject' },
    })
    const beforeRow = getDb()
      .prepare('SELECT title, updated_at, metadata FROM sessions WHERE id = ?')
      .get(created.id) as { title: string; updated_at: number; metadata: string }

    const mock = createMockManager(async function* () {
      yield { type: 'text_delta', delta: '「工作区仓库同步状态检查」' }
      yield { type: 'done', finishReason: 'stop' }
    })
    const broadcast = vi.fn()

    const updated = await scheduleAutoSessionTitleGeneration(
      {
        sessionId: created.id,
        rawUserContent,
        executionRoute: directRoute,
        providerConfig,
        sessionMetadata: created.metadata,
      },
      {
        createProviderManager: () => mock.manager,
        broadcastSessionTitleUpdate: broadcast,
      },
    )

    expect(updated).toBe(true)
    expect(mock.configureForExecutionRoute).toHaveBeenCalledOnce()
    const configuredSessionId = mock.configureForExecutionRoute.mock.calls[0]?.[1]?.sessionId
    expect(configuredSessionId).toMatch(new RegExp(`^${created.id}:title:`))
    expect(mock.stream).toHaveBeenCalledOnce()
    const request = mock.stream.mock.calls[0]?.[0]
    expect(request).toMatchObject({
      sessionId: configuredSessionId,
      tools: [],
      reasoning: {
        enabled: true,
        effort: 'low',
        summary: 'none',
      },
      maxOutputTokens: 1024,
    })
    const totalPromptBytes =
      Buffer.byteLength(request?.systemPrompt ?? '', 'utf8')
      + Buffer.byteLength((request?.messages[0]?.content[0] as { text?: string } | undefined)?.text ?? '', 'utf8')
    expect(totalPromptBytes).toBeLessThanOrEqual(SESSION_TITLE_PROMPT_MAX_BYTES)
    expect(mock.release).toHaveBeenCalledOnce()
    expect(mock.destroyAll).toHaveBeenCalledOnce()
    expect(broadcast).toHaveBeenCalledExactlyOnceWith(created.id)

    const afterRow = getDb()
      .prepare('SELECT title, updated_at, metadata FROM sessions WHERE id = ?')
      .get(created.id) as { title: string; updated_at: number; metadata: string }
    expect(afterRow.title).toBe('工作区仓库同步状态检查')
    expect(afterRow.metadata).toBe(beforeRow.metadata)
    expect(afterRow.updated_at).toBe(beforeRow.updated_at)
  })

  it('defaults to low reasoning across providers while respecting budget-based and legacy non-reasoning models', async () => {
    const codexSession = createMainOwnedSession({ title: '新对话', provisional: false })
    const codexMock = createMockManager(async function* () {
      yield { type: 'reasoning_delta', delta: 'Brief thought' }
      yield { type: 'text_delta', delta: 'SQLite WAL 并发读原理解析' }
      yield { type: 'done', finishReason: 'stop' }
    })

    expect(
      await scheduleAutoSessionTitleGeneration(
        {
          sessionId: codexSession.id,
          rawUserContent: '解释一下为什么 SQLite WAL 在并发读时不会阻塞',
          executionRoute: {
            kind: 'direct_model',
            backendType: 'native_agent',
            authOwner: 'host',
            providerId: 'openai-codex',
            modelId: 'gpt-5.6-luna',
          },
          providerConfig: createTestProviderConfig({
            provider: 'openai-codex',
            apiKey: undefined,
            model: 'gpt-5.6-luna',
            maxTokens: undefined,
          }),
          modelId: 'gpt-5.6-luna',
          sessionMetadata: codexSession.metadata,
        },
        { createProviderManager: () => codexMock.manager, broadcastSessionTitleUpdate: vi.fn() },
      ),
    ).toBe(true)
    expect(codexMock.stream.mock.calls[0]?.[0]).toMatchObject({
      reasoning: { enabled: true, effort: 'low', summary: 'none' },
    })
    expect(codexMock.stream.mock.calls[0]?.[0]).not.toHaveProperty('maxOutputTokens')
    expect(getSessionById(codexSession.id)?.title).toBe('SQLite WAL 并发读原理解析')

    const claudeSession = createMainOwnedSession({ title: '新对话', provisional: false })
    const claudeMock = createMockManager(async function* () {
      yield { type: 'text_delta', delta: 'Claude 预算标题测试' }
      yield { type: 'done', finishReason: 'stop' }
    })
    expect(
      await scheduleAutoSessionTitleGeneration(
        {
          sessionId: claudeSession.id,
          rawUserContent: '检查认证中间件配置',
          executionRoute: {
            kind: 'direct_model',
            backendType: 'native_agent',
            authOwner: 'host',
            providerId: 'anthropic',
            modelId: 'claude-sonnet-4-20250514',
          },
          providerConfig: createTestProviderConfig({
            provider: 'anthropic',
            apiKey: 'sk-ant-test',
            model: 'claude-sonnet-4-20250514',
            maxTokens: undefined,
          }),
          modelId: 'claude-sonnet-4-20250514',
          sessionMetadata: claudeSession.metadata,
        },
        { createProviderManager: () => claudeMock.manager, broadcastSessionTitleUpdate: vi.fn() },
      ),
    ).toBe(true)
    expect(claudeMock.stream.mock.calls[0]?.[0]).toMatchObject({
      reasoning: { enabled: true, effort: 'low', budgetTokens: 1024, summary: 'none' },
      maxOutputTokens: 1280,
    })

    const gpt62SolSession = createMainOwnedSession({ title: '新对话', provisional: false })
    const gpt62SolMock = createMockManager(async function* () {
      yield { type: 'text_delta', delta: 'GPT-6.2-Sol 标题测试' }
      yield { type: 'done', finishReason: 'stop' }
    })
    expect(
      await scheduleAutoSessionTitleGeneration(
        {
          sessionId: gpt62SolSession.id,
          rawUserContent: '排查构建脚本报错',
          executionRoute: {
            kind: 'direct_model',
            backendType: 'native_agent',
            authOwner: 'host',
            providerId: 'openai',
            modelId: 'gpt-6.2-sol',
          },
          providerConfig: createTestProviderConfig({
            provider: 'openai',
            apiKey: 'sk-openai-test',
            model: 'gpt-6.2-sol',
            maxTokens: undefined,
          }),
          modelId: 'gpt-6.2-sol',
          sessionMetadata: gpt62SolSession.metadata,
        },
        { createProviderManager: () => gpt62SolMock.manager, broadcastSessionTitleUpdate: vi.fn() },
      ),
    ).toBe(true)
    expect(gpt62SolMock.stream.mock.calls[0]?.[0]).toMatchObject({
      reasoning: { enabled: true, effort: 'low', summary: 'none' },
      maxOutputTokens: 1024,
    })
  })

  it('skips generation when the user already renamed the session before sending, and aborts in-flight generation on manual rename', async () => {
    const preRenamed = createMainOwnedSession({ title: '用户手写标题', provisional: false })
    const preMock = createMockManager(async function* () {
      yield { type: 'text_delta', delta: 'AI 覆盖标题' }
      yield { type: 'done', finishReason: 'stop' }
    })
    expect(
      await scheduleAutoSessionTitleGeneration(
        {
          sessionId: preRenamed.id,
          rawUserContent: '帮我看看登录逻辑',
          executionRoute: directRoute,
          providerConfig,
          sessionMetadata: preRenamed.metadata,
        },
        { createProviderManager: () => preMock.manager, broadcastSessionTitleUpdate: vi.fn() },
      ),
    ).toBe(false)
    expect(preMock.configureForExecutionRoute).not.toHaveBeenCalled()
    expect(getSessionById(preRenamed.id)?.title).toBe('用户手写标题')

    // Now start an in-flight generation and rename mid-stream via renameMainOwnedSession.
    const liveSession = createMainOwnedSession({ title: '新对话', provisional: false })
    let releaseStream!: () => void
    const streamGate = new Promise<void>((resolve) => { releaseStream = resolve })
    let observedSignal: AbortSignal | undefined
    const liveMock = createMockManager(async function* (request) {
      observedSignal = request.signal
      await streamGate
      yield { type: 'text_delta', delta: '迟到的 AI 标题' }
      yield { type: 'done', finishReason: 'stop' }
    })
    const broadcast = vi.fn()

    const pending = scheduleAutoSessionTitleGeneration(
      {
        sessionId: liveSession.id,
        rawUserContent: '帮我分析一下性能瓶颈',
        executionRoute: directRoute,
        providerConfig,
        sessionMetadata: liveSession.metadata,
      },
      { createProviderManager: () => liveMock.manager, broadcastSessionTitleUpdate: broadcast },
    )

    await vi.waitFor(() => expect(liveMock.stream).toHaveBeenCalledOnce())
    renameMainOwnedSession({ sessionId: liveSession.id, title: '手写性能排查' })
    expect(observedSignal?.aborted).toBe(true)
    releaseStream()

    expect(await pending).toBe(false)
    expect(broadcast).not.toHaveBeenCalled()
    expect(getSessionById(liveSession.id)?.title).toBe('手写性能排查')
    expect(liveMock.release).toHaveBeenCalledOnce()
    expect(liveMock.destroyAll).toHaveBeenCalledOnce()
  })

  it('skips non-conversation sessions and isolates provider failures without throwing or leaking secrets', async () => {
    const childSession = createMainOwnedSession({ title: '新对话', provisional: false })
    const skippedMock = createMockManager(async function* () {
      yield { type: 'text_delta', delta: '不应生成' }
    })
    expect(
      await scheduleAutoSessionTitleGeneration(
        {
          sessionId: childSession.id,
          rawUserContent: '子代理任务',
          executionRoute: directRoute,
          providerConfig,
          sessionMetadata: { [AGENT_TASK_METADATA_KEY]: { parentSessionId: 'parent' } },
        },
        { createProviderManager: () => skippedMock.manager },
      ),
    ).toBe(false)
    expect(skippedMock.configureForExecutionRoute).not.toHaveBeenCalled()

    const failingSession = createMainOwnedSession({ title: '原始回退标题', provisional: false })
    getDb().prepare('UPDATE sessions SET title = ? WHERE id = ?').run('新对话', failingSession.id)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failingMock = createMockManager(async function* () {
      yield {
        type: 'error',
        code: 'upstream_error',
        message: `Upstream failed with Bearer ${providerConfig.apiKey}`,
        retryable: false,
      }
    })
    try {
      expect(
        await scheduleAutoSessionTitleGeneration(
          {
            sessionId: failingSession.id,
            rawUserContent: '测试异常隔离',
            executionRoute: directRoute,
            providerConfig,
          },
          { createProviderManager: () => failingMock.manager, broadcastSessionTitleUpdate: vi.fn() },
        ),
      ).toBe(false)
      expect(getSessionById(failingSession.id)?.title).toBe('新对话')
      expect(warnSpy).toHaveBeenCalledOnce()
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(providerConfig.apiKey)
      expect(failingMock.release).toHaveBeenCalledOnce()
      expect(failingMock.destroyAll).toHaveBeenCalledOnce()
    } finally {
      warnSpy.mockRestore()
    }

    const nonEmptyHistorySession = createMainOwnedSession({ title: '新对话', provisional: false })
    getDb().prepare('UPDATE sessions SET message_count = 2 WHERE id = ?').run(nonEmptyHistorySession.id)
    expect(
      await scheduleAutoSessionTitleGeneration(
        {
          sessionId: nonEmptyHistorySession.id,
          rawUserContent: '清空上下文后的下一轮提问',
          executionRoute: directRoute,
          providerConfig,
          sessionMetadata: nonEmptyHistorySession.metadata,
        },
        { createProviderManager: () => skippedMock.manager },
      ),
    ).toBe(false)
    expect(skippedMock.configureForExecutionRoute).not.toHaveBeenCalled()

    expect(buildExpectedInitialSessionTitles('你好').has('你好')).toBe(true)
  })

  it('masks sensitive content before the 960-byte title cutoff, rehydrates streamed vault tokens, and formats persisted titles', async () => {
    const idNumber = '110108199005121234'
    const padding = '常规背景说明内容'.repeat(25)
    const rawUserContent = `请审查李小明的档案。${padding}证件号${idNumber}需要核对`
    const created = createMainOwnedSession({
      title: `${rawUserContent.slice(0, 40)}…`,
      provisional: false,
    })
    const packs = readRegexRulesSettings({
      packs: [{
        id: 'title-privacy',
        name: 'Title Privacy',
        rules: [
          {
            id: 'mask-name',
            name: 'Name',
            pattern: '李小明',
            stages: ['prompt_projection'],
            action: { type: 'vault', category: '人名', remoteOnly: true },
          },
          {
            id: 'mask-id',
            name: 'ID',
            pattern: '(?<![0-9A-Za-z])[1-9]\\d{5}(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\d{3}[0-9Xx](?![0-9A-Za-z])',
            stages: ['prompt_projection'],
            action: { type: 'vault', category: '身份证号', remoteOnly: true },
          },
          {
            id: 'format-year',
            name: 'Year Brackets',
            pattern: '\\[2026\\]',
            stages: ['output_persist'],
            action: { type: 'replace', replacement: '〔2026〕' },
          },
        ],
      }],
    }).packs
    const regex = new SessionRegexRuntime(created.id, { isRemoteProvider: true }, packs)
    let capturedPrompt = ''
    const mock = createMockManager(async function* (request) {
      capturedPrompt = request.messages[0]?.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('') ?? ''
      yield { type: 'text_delta', delta: '审查⟦人' }
      yield { type: 'text_delta', delta: '名#1⟧合同[2026]' }
      yield { type: 'done', finishReason: 'stop' }
    })
    const broadcast = vi.fn()

    try {
      const updated = await scheduleAutoSessionTitleGeneration(
        {
          sessionId: created.id,
          rawUserContent,
          executionRoute: directRoute,
          providerConfig,
          sessionMetadata: created.metadata,
          regex,
        },
        {
          createProviderManager: () => mock.manager,
          broadcastSessionTitleUpdate: broadcast,
        },
      )

      expect(updated).toBe(true)
      expect(capturedPrompt).toContain('⟦人名#1⟧')
      expect(capturedPrompt).toContain('⟦身份证')
      expect(capturedPrompt).not.toContain('李小明')
      expect(capturedPrompt).not.toContain('110108')
      expect(getSessionById(created.id)?.title).toBe('审查李小明合同〔2026〕')
      expect(broadcast).toHaveBeenCalledWith(created.id)
    } finally {
      releaseRegexVault(created.id)
    }
  })

  it('aborts remote auto-title generation before acquiring a model lease when blocked by a regex hook rule', async () => {
    const rawUserContent = '绝密内部批示：禁止发往云端'
    const created = createMainOwnedSession({
      title: '新对话',
      provisional: false,
    })
    const packs = readRegexRulesSettings({
      packs: [{
        id: 'title-block',
        name: 'Title Block',
        rules: [{
          id: 'block-secret',
          name: 'Block Secret',
          pattern: '绝密',
          stages: ['user_input'],
          action: { type: 'hook', effect: 'block', reason: '检测到绝密字样，已阻止外发' },
        }],
      }],
    }).packs
    const regex = new SessionRegexRuntime(created.id, { isRemoteProvider: true }, packs)
    const mock = createMockManager(async function* () {
      yield { type: 'text_delta', delta: '不应生成' }
      yield { type: 'done', finishReason: 'stop' }
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      const updated = await scheduleAutoSessionTitleGeneration(
        {
          sessionId: created.id,
          rawUserContent,
          executionRoute: directRoute,
          providerConfig,
          sessionMetadata: created.metadata,
          regex,
        },
        {
          createProviderManager: () => mock.manager,
          broadcastSessionTitleUpdate: vi.fn(),
        },
      )

      expect(updated).toBe(false)
      expect(mock.configureForExecutionRoute).not.toHaveBeenCalled()
      expect(mock.acquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
      expect(mock.stream).not.toHaveBeenCalled()
      expect(warnSpy).not.toHaveBeenCalled()
      expect(getSessionById(created.id)?.title).toBe('新对话')
    } finally {
      warnSpy.mockRestore()
      releaseRegexVault(created.id)
    }
  })
})

describe('conversation input budget authority', () => {
  const selection = { backendType: 'native_agent', apiProvider: 'fixture', model: 'model-a' }
  let capacity: ContextWindowCapability
  let owner: ConversationContextPolicyService

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    storage.root = fs.mkdtempSync(path.join(parent, 'conversation-context-policy-'))
    capacity = { status: 'known', tokens: 128_000, source: 'provider_metadata' }
    owner = new ConversationContextPolicyService(getDb, () => capacity)
  })

  afterEach(async () => {
    await closeDatabase()
    if (path.dirname(storage.root) !== parent) throw new Error('Unexpected test directory')
    fs.rmSync(storage.root, { recursive: true, force: true })
  })

  const session = (title = 'Conversation') => createMainOwnedSession({
    title,
    provisional: false,
    initialMetadata: { unrelated: { keep: true } },
  })

  it('previews the effective session compaction policy rather than only global defaults', () => {
    const target = { sessionId: session().id, selection }
    const initial = owner.read(target)
    const limited = owner.update({ ...target, expectedRevision: initial.revision, inputBudgetTokens: 30_000 })
    patchMainSessionMetadataFields(target.sessionId, {
      set: {
        runtimeContextPolicyOverride: {
          compaction: { enabled: true, summaryPrompt: 'Custom summary prompt' },
        },
      },
    })
    const current = owner.read(target)
    expect(current).toMatchObject({ effectiveInputBudgetTokens: 30_000, autoCompactTriggerTokens: 28_421, automaticCompaction: true })
    expect(current.revision).not.toBe(limited.revision)
    patchMainSessionMetadataFields(target.sessionId, {
      set: {
        runtimeContextPolicyOverride: {
          compaction: { enabled: false, summaryPrompt: 'Custom summary prompt' },
        },
      },
    })
    expect(owner.read(target)).toMatchObject({ autoCompactTriggerTokens: 28_421, automaticCompaction: false })
  })

  it('reports the next-turn compaction point from the same capacity policy used by dispatch', () => {
    const target = { sessionId: session().id, selection }
    capacity = { status: 'known', tokens: 258_400, autoCompactTriggerTokens: 244_800, source: 'provider_metadata' }
    expect(owner.read(target)).toMatchObject({ modelCapacityTokens: 258_400, autoCompactTriggerTokens: 244_800, automaticCompaction: true })
    capacity = { status: 'known', tokens: 828_400, autoCompactTriggerTokens: 784_800, source: 'user_override' }
    const expanded = owner.read(target)
    expect(expanded).toMatchObject({ effectiveInputBudgetTokens: 828_400, autoCompactTriggerTokens: 784_800 })
    expect(owner.update({ ...target, expectedRevision: expanded.revision, inputBudgetTokens: 100_000 })).toMatchObject({
      modelCapacityTokens: 828_400, effectiveInputBudgetTokens: 100_000, autoCompactTriggerTokens: 94_736,
    })
  })

  it('keeps each conversation independent and preserves settings across restart and reset', async () => {
    const a = session('A'), b = session('B')
    const target = { sessionId: a.id, selection }
    const before = owner.read(target)
    const after = owner.update({ ...target, expectedRevision: before.revision, inputBudgetTokens: 64_000 })
    expect(after).toMatchObject({ sessionTitle: 'A', inputBudgetTokens: 64_000, effectiveInputBudgetTokens: 64_000, modelCapacityTokens: 128_000, appliesFrom: 'next_turn' })
    expect(owner.read({ sessionId: b.id, selection }).inputBudgetTokens).toBeNull()
    await closeDatabase()
    expect(owner.read(target).inputBudgetTokens).toBe(64_000)
    const reset = owner.update({ ...target, expectedRevision: after.revision, inputBudgetTokens: null })
    expect(reset).toMatchObject({ inputBudgetTokens: null, effectiveInputBudgetTokens: 128_000 })
    expect(getSessionMetadata(a.id)?.unrelated).toEqual({ keep: true })
  })

  it('rejects stale writes after another view or the model capability changes', () => {
    const target = { sessionId: session().id, selection }
    const before = owner.read(target)
    const accepted = owner.update({ ...target, expectedRevision: before.revision, inputBudgetTokens: 32_000 })
    expect(() => owner.update({ ...target, expectedRevision: before.revision, inputBudgetTokens: 16_000 })).toThrow('changed')
    capacity = { status: 'known', tokens: 256_000, source: 'provider_metadata' }
    expect(() => owner.update({ ...target, expectedRevision: accepted.revision, inputBudgetTokens: 16_000 })).toThrow('changed')
    expect(owner.read(target).inputBudgetTokens).toBe(32_000)
  })

  it('keeps the requested value while deriving the effective value from known or unknown model capacity', () => {
    const target = { sessionId: session().id, selection }
    let view = owner.read(target)
    view = owner.update({ ...target, expectedRevision: view.revision, inputBudgetTokens: 500_000 })
    expect(view).toMatchObject({ inputBudgetTokens: 500_000, effectiveInputBudgetTokens: 128_000, modelCapacityTokens: 128_000 })
    capacity = { status: 'unknown', tokens: 0, source: 'unknown' }
    expect(owner.read(target)).toMatchObject({ inputBudgetTokens: 500_000, effectiveInputBudgetTokens: 500_000, modelCapacityTokens: null, modelCapacitySource: 'unknown' })
  })

  it('preserves unknown stored fields and refuses to overwrite an unsupported future document', () => {
    const target = { sessionId: session().id, selection }
    patchMainSessionMetadataFields(target.sessionId, {
      set: { [CONVERSATION_CONTEXT_POLICY_KEY]: { version: 1, revision: 'previous', inputBudgetTokens: 9_000, future: { keep: true } } },
    })
    const view = owner.read(target)
    owner.update({ ...target, expectedRevision: view.revision, inputBudgetTokens: 15_000 })
    expect(readConversationInputBudgetPolicy(getSessionMetadata(target.sessionId)).future).toEqual({ keep: true })
    const future = { version: 2, unknown: ['retain'] }
    patchMainSessionMetadataFields(target.sessionId, { set: { [CONVERSATION_CONTEXT_POLICY_KEY]: future } })
    expect(() => owner.update({ ...target, expectedRevision: view.revision, inputBudgetTokens: null })).toThrow('version_unsupported')
    expect(getSessionMetadata(target.sessionId)?.[CONVERSATION_CONTEXT_POLICY_KEY]).toEqual(future)
  })

  it('requires the owned provisional draft token and never creates a session on read', () => {
    expect(owner.read({ sessionId: null, selection })).toMatchObject({ sessionId: null, scope: 'draft', inputBudgetTokens: null })
    expect(getDb().prepare('SELECT count(*) FROM sessions').pluck().get()).toBe(0)
    const draft = createMainOwnedSession({ title: 'Draft', provisional: true })
    if (!draft.provisional) throw new Error('Expected provisional draft')
    expect(() => owner.read({ sessionId: draft.id, selection })).toThrow('owned')
    const target = { sessionId: draft.id, selection, provisionalOwnerToken: draft.provisionalOwnerToken }
    const view = owner.read(target)
    expect(owner.update({ ...target, expectedRevision: view.revision, inputBudgetTokens: 42_000 })).toMatchObject({ scope: 'draft', inputBudgetTokens: 42_000 })
  })

  it('retires an unfinalized draft on first Core admission and continues the same context after reopening', async () => {
    const draft = createMainOwnedSession({ title: '询问助手身份', provisional: true, initialMetadata: { preferredModelId: 'model-a' } })
    if (!draft.provisional) throw new Error('Expected provisional draft')
    const sessionId = draft.id
    const target = { sessionId, selection, provisionalOwnerToken: draft.provisionalOwnerToken }
    const binding = owner.bind(7, target)
    owner.update({ ...target, expectedRevision: binding.revision, inputBudgetTokens: 42_000 })
    const requests: HarnessModelRequest[] = []
    async function send(inputMessageId: string, text: string) {
      const core = createHarnessCore({
        storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
        model: { async *stream(request) {
          requests.push(request)
          yield { type: 'text_delta', delta: '我是鸿宝书里的助手。' }
          yield { type: 'done' }
        } },
      })
      for await (const event of core.runTurn({ sessionId, inputMessageId, message: [{ type: 'text', text }] })) {
        expect(event.type).not.toBe('turn_failed')
      }
    }

    await send('first', '你是谁')
    await closeDatabase()
    expect(() => finalizeMainOwnedSessionDraft({
      sessionId, provisionalOwnerToken: draft.provisionalOwnerToken, title: '覆盖标题', taskDescription: '覆盖任务',
    })).toThrow('finalize_session_draft_owner_mismatch')
    expect(getSessionMetadata(sessionId)).not.toHaveProperty(PROVISIONAL_SESSION_METADATA_KEY)
    expect(owner.read({ sessionId, selection })).toMatchObject({ scope: 'session', inputBudgetTokens: 42_000 })
    expect(owner.read(owner.resolveBinding(7, binding.bindingId!)).scope).toBe('session')
    await send('follow-up', '先帮我看看工作区里有什么文件吧')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ sessionId, messages: [
      { role: 'user', content: [{ text: '你是谁' }] },
      { role: 'assistant', content: [{ text: '我是鸿宝书里的助手。' }] },
      { role: 'user', content: [{ text: '先帮我看看工作区里有什么文件吧' }] },
    ] })
    expect(getSessionById(sessionId)).toMatchObject({
      title: '询问助手身份', messageCount: 4, metadata: { preferredModelId: 'model-a' },
    })
    // A populated row with leftover metadata must still allow session-scoped
    // reads and budget edits without a draft owner token.
    patchMainSessionMetadataFields(sessionId, { set: {
      [PROVISIONAL_SESSION_METADATA_KEY]: {
        schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: draft.provisionalOwnerToken, createdAt: draft.createdAt,
      },
    } })
    const live = owner.read({ sessionId, selection })
    expect(live.scope).toBe('session')
    expect(owner.update({ sessionId, selection, expectedRevision: live.revision, inputBudgetTokens: 38_000 }))
      .toMatchObject({ scope: 'session', inputBudgetTokens: 38_000 })
  })

  it('binds only the issuing frontend owner and revokes released bindings', () => {
    const target = { sessionId: session().id, selection }
    const bound = owner.bind(7, target)
    expect(owner.resolveBinding(7, bound.bindingId!)).toEqual(target)
    expect(() => owner.resolveBinding(8, bound.bindingId!)).toThrow('no longer available')
    owner.releaseBinding(7, bound.bindingId!)
    expect(() => owner.resolveBinding(7, bound.bindingId!)).toThrow('no longer available')
  })

  it('refreshes a bound app against its conversation model after model selection changes', () => {
    owner = new ConversationContextPolicyService(getDb, (selected) => ({
      status: 'known',
      tokens: selected.model === 'model-b' ? 32_000 : 128_000,
      source: 'provider_metadata',
    }))
    const target = { sessionId: session().id, selection, followSessionModel: true }
    const before = owner.read(target)
    owner.update({ ...target, expectedRevision: before.revision, inputBudgetTokens: 64_000 })
    patchMainSessionMetadataFields(target.sessionId, {
      set: { preferredBackendType: 'native_agent', preferredApiProvider: 'fixture', preferredModelId: 'api_fixture::model-b' },
    })
    expect(owner.read(target)).toMatchObject({ modelId: 'model-b', inputBudgetTokens: 64_000, effectiveInputBudgetTokens: 32_000, modelCapacityTokens: 32_000 })
  })
})

describe('session collaboration service', () => {
  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    storage.root = fs.mkdtempSync(path.join(parent, 'collaboration-'))
  })

  afterEach(async () => {
    await closeDatabase()
    if (path.dirname(storage.root) === parent) fs.rmSync(storage.root, { recursive: true, force: true, maxRetries: 3 })
  })

  function choices() {
    return {
      workspaces: [{ id: 'a', name: 'Default', path: storage.root, isBuiltinDefault: true }],
      resolvedDefaultWorkspacePath: storage.root,
    }
  }

  it.each(['codex', 'claude_code'])('creates a %s conversation with a reusable execution route', (family) => {
    const target = collaborationTarget({ backendType: family, model: 'test-model', thinkingTier: 'high' }, 'Review this. Then report.', choices())
    createCollaborationSession(target)
    const meta = getSessionMetadata(target.sessionId)
    expect(meta).toMatchObject({ preferredWorkspacePath: storage.root, preferredThinkingTier: 'high' })
    expect(readPreferredSessionExecutionRoute(meta)).toMatchObject({ backendType: family, model: 'test-model' })
    expect(collaborationSessions()).toContainEqual(expect.objectContaining({ id: target.sessionId, backendType: family, title: 'Review this.' }))
    expect(() => collaborationTarget({ backendType: family, model: 'api_demo::wrong' }, 'message', choices())).toThrow('不匹配')
  })

  it('reads CAS text and pages only visible messages, rejecting a foreign cursor', async () => {
    createSession({ id: 's', title: 'History', createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: 'core_v1', harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    const long = '已核验的工作进展。'.repeat(40)
    const storageInstance = new HbsHarnessStorage({ resolveDatabase: getDb })
    await storageInstance.save(decodeHarnessSessionSnapshot({
      schemaVersion: 1, id: 's', revision: 0, createdAt: 1, updatedAt: 2,
      messages: [
        { id: 'u', role: 'user', content: [{ type: 'text', text: '需求' }], createdAt: 1 },
        { id: 'a', role: 'assistant', content: [{ type: 'text', text: long }], createdAt: 2, reasoning: '内部推理' },
      ],
      turns: [{ id: 'turn', status: 'completed', startedAt: 1, completedAt: 2, inputMessageId: 'u', assistantMessageId: 'a', outputMessageIds: ['a'] }],
      contextCheckpoints: [],
    }), null)
    expect(getDb().prepare("SELECT content FROM messages WHERE id='a'").pluck().get()).toBe('')
    expect(readCollaborationMessages({ sessionId: 's', limit: 1 })).toMatchObject({ messages: [{ id: 'a', text: long }], beforeMessageId: 'a' })
    expect(readCollaborationMessages({ sessionId: 's', beforeMessageId: 'a' }).messages.map((item) => item.id)).toEqual(['u'])
    expect(() => readCollaborationMessages({ sessionId: 's', beforeMessageId: 'foreign' })).toThrow('分页游标')
  })

  it.each([
    { secretaryBackground: true },
    { archivedAt: 1 },
    { sessionProfile: 'extension-agent' },
    { trashKind: 'session', trashedAt: '2026-12-09T00:00:00Z' },
  ])('rejects a private or archived target for both reads and sends', (metadata) => {
    createSession({ id: 's', title: 'Hidden', createdAt: 1, updatedAt: 1 })
    patchMainSessionMetadataFields('s', { set: metadata })
    expect(collaborationSessions()).toEqual([])
    expect(() => readCollaborationMessages({ sessionId: 's' })).toThrow('不可用')
    expect(() => collaborationTarget({ sessionId: 's' }, 'message', choices())).toThrow('不可用')
  })
})

describe('runtime context original and retained history', () => {
  const sessionId = 'context-original-sqlite'
  const input = { kind: 'tool-result' as const, sessionId, messageId: 'assistant-call', toolCallId: 'call-1' }

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    storage.root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'context-original-')))
    storage.throwOnCapabilityBroker = true
  })

  afterEach(async () => {
    storage.throwOnCapabilityBroker = false
    await closeDatabase()
    if (path.dirname(storage.root) !== fs.realpathSync.native(parent)) throw new Error('Unexpected original context fixture path')
    fs.rmSync(storage.root, { recursive: true, force: true })
    storage.root = ''
  })

  async function saveCoreResult(text: string, context?: readonly HarnessExternalContext[], assistantMemory?: { explicit: boolean }) {
    createSession({
      id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const metadataFor = (sourceVersion: string) => assistantMemory && createHbsHarnessCoreAssistantMetadata({
      providerMessageMetadata: {
        projectMemory: { workspaceId: 'project', workspacePath: storage.root, relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready', sourceVersion },
      },
    })
    const snapshot: HarnessSessionSnapshot = {
      schemaVersion: 1, id: sessionId, revision: 0, createdAt: 10, updatedAt: 14, modelId: 'model-1',
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'Read the file.' }], createdAt: 10 },
        { id: 'assistant-call', role: 'assistant', content: [], createdAt: 11, ...(assistantMemory ? { metadata: metadataFor('call') } : {}),
          toolCalls: [{ id: 'call-1', name: 'file_read', arguments: { path: 'example.txt' }, argumentsJson: '{"path":"example.txt"}' }] },
        { id: 'tool-1', role: 'tool', content: [{ type: 'text', text }], createdAt: 12,
          toolResult: { callId: 'call-1', toolName: 'file_read', status: 'completed', isError: false }, metadata: { privateLease: 'must remain in Main' } },
        { id: 'assistant-answer', role: 'assistant', content: [{ type: 'text', text: 'Done.' }], createdAt: 13, ...(assistantMemory ? { metadata: metadataFor('answer') } : {}) },
      ],
      turns: [{
        id: 'turn-1', status: 'completed', startedAt: 10, completedAt: 14, inputMessageId: 'user-1',
        ...(assistantMemory?.explicit ? { assistantMessageId: 'assistant-answer' } : {}),
        ...(context ? { samplingCheckpoint: { requestId: 'turn-1:request:1:1', messageIds: ['user-1'], contextCheckpointIds: [], modelTurn: 1, attempt: 1, context } } : {}),
        outputMessageIds: ['assistant-call', 'tool-1', 'assistant-answer'], runtimeId: 'runtime-1', modelId: 'model-1',
      }],
      contextCheckpoints: [],
    }
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot, null)
  }

  it('reads the exact retained project-memory snapshot after disk changes and a database restart', async () => {
    const content = `# 原文😀\r\n${'历史项目资料'.repeat(15_000)}\r\n`
    const state = {
      workspaceId: 'project', workspacePath: storage.root, relativePath: PROJECT_MEMORY_RELATIVE_PATH as typeof PROJECT_MEMORY_RELATIVE_PATH,
      enabled: true, status: 'ready' as const, sourceVersion: 'sha256:retained',
    }
    await saveCoreResult('ordinary tool result', projectProjectMemoryContext({ ...state, content }))
    const current = path.join(storage.root, PROJECT_MEMORY_RELATIVE_PATH)
    fs.mkdirSync(path.dirname(current), { recursive: true })
    fs.writeFileSync(current, 'A newer file must not replace retained history')
    await closeDatabase()
    expect(readRetainedProjectMemory(sessionId)?.ledger).toMatchObject({ requestKind: 'answer', sourceVersion: 'sha256:retained', originalAvailable: true })
    const request = { kind: 'project-memory' as const, sessionId, turnId: 'turn-1' }
    let page = readRuntimeContextOriginal(request), retained = page.content
    expect(page.sourceKind).toBe('retained-project-memory')
    while (page.nextOffset !== null) {
      page = readRuntimeContextOriginal({ ...request, offset: page.nextOffset, expectedRevision: page.revision })
      retained += page.content
    }
    expect(retained).toBe(content)
    expect(() => readRuntimeContextOriginal({ ...request, turnId: 'another-turn' })).toThrow('尚未保留')
    const harnessStorage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const snapshot = (await harnessStorage.load(sessionId))!
    await harnessStorage.save({
      ...snapshot, revision: snapshot.revision + 1, updatedAt: 20,
      contextCheckpoints: [{
        id: 'manual-compaction', createdAt: 20, sourceMessageCount: 1, sourceMessageIds: ['user-1'], summary: [{ type: 'text', text: 'summary' }],
        estimatedTokensBefore: 100, estimatedTokensAfter: 10, metadata: { hbsProjectMemory: { state: { ...state, enabled: false, status: 'disabled' }, estimatedTokens: 0 } },
      }],
    }, snapshot.revision)
    expect(readLatestProjectMemoryLedger(sessionId)).toMatchObject({ requestKind: 'compaction', status: 'disabled', originalAvailable: false, estimatedTokens: 0 })
    expect(readRetainedProjectMemory(sessionId, 'turn-1')?.content).toBe(content)
    expect(getDb().inTransaction).toBe(false)
  })

  it('selects retained turn and request contexts without fetching transcript bodies', async () => {
    const context = (name: string) => [
      ...projectProjectMemoryContext({
        workspaceId: 'project', workspacePath: storage.root,
        relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready', content: name,
      }),
      {
        id: WORKSPACE_AGENTS_CONTEXT_ID, metadata: { source: WORKSPACE_AGENTS_CONTEXT_ID }, content: [{ type: 'text' as const, text: name }],
      },
    ]
    await saveCoreResult('result', context('first'))
    const harnessStorage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const initial = (await harnessStorage.load(sessionId))!
    await harnessStorage.save({
      ...initial, revision: 1, updatedAt: 21,
      contextCheckpoints: [{
        id: 'early-summary', createdAt: 15, sourceMessageCount: 1, sourceMessageIds: ['user-1'],
        summary: [{ type: 'text', text: 'summary' }], estimatedTokensBefore: 50, estimatedTokensAfter: 5,
      }],
      messages: [
        ...initial.messages,
        { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'next' }], createdAt: 20 },
        { id: 'answer-2', role: 'assistant', content: [{ type: 'text', text: 'done' }], createdAt: 21 },
      ],
      turns: [
        ...initial.turns,
        {
          id: 'turn-2', status: 'completed', startedAt: 20, completedAt: 21, inputMessageId: 'user-2',
          outputMessageIds: ['answer-2'],
          samplingCheckpoint: {
            requestId: 'request-2', attempt: 1, modelTurn: 1,
            messageIds: [...initial.messages.map((message) => message.id), 'user-2'], contextCheckpointIds: [], context: context('second'),
          },
        },
      ],
    }, 0)

    const queries = vi.spyOn(getDb(), 'prepare')
    try {
      expect(readRetainedProjectMemory(sessionId, 'turn-1')?.content).toBe('first')
      expect(readRetainedProjectMemory(sessionId, 'turn-2', 'turn-1:request:1:1')?.content).toBe('first')
      expect(readRetainedProjectMemory(sessionId)?.content).toBe('second')
      expect(readLatestProjectMemoryLedger(sessionId)).toMatchObject({ turnId: 'turn-2', requestId: 'request-2' })
      expect(readRetainedWorkspaceAgentsContext(sessionId, 'turn-1')?.[0]?.content).toEqual(context('first')[1].content)
      expect(readRetainedWorkspaceAgentsContext(sessionId, 'turn-1', 'request-2')?.[0]?.content).toEqual(context('second')[1].content)
      expect(readRetainedWorkspaceAgentsContext(sessionId)?.[0]?.content).toEqual(context('second')[1].content)
      expect(readRetainedProjectMemory(sessionId, 'turn-1', 'missing')).toBeUndefined()
      expect(readRetainedWorkspaceAgentsContext(sessionId, 'missing')).toBeUndefined()
      const sql = queries.mock.calls.map(([statement]) => statement.replace(/\s+/gu, ' ').trim())
      expect(sql.filter((statement) => /FROM hbs_harness_core_turns/iu.test(statement)).every((statement) => /LIMIT 1$/iu.test(statement))).toBe(true)
      expect(sql.some((statement) => /payload_json|FROM session_history_entries/iu.test(statement))).toBe(false)
      for (const select of sql.filter((statement) => /FROM messages/iu.test(statement))) {
        expect(select).toContain('$.harnessCoreMessageV1.metadata.hbsWorkspaceContextSegmentV1')
        expect(select).toContain("WHERE session_id = ? AND id = ? AND role = 'user'")
      }
    } finally { queries.mockRestore() }
  })

  it('restores segment references and update originals after reopening SQLite; clear starts a new baseline', async () => {
    const workspacePath = storage.root
    const before = {
      workspaceId: 'project', workspacePath, relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true,
      status: 'ready', sourceVersion: 'first', content: 'Original project memory.',
    } as const
    const changed = { ...before, content: '  Changed\r\n😀\r\n', sourceVersion: 'second' }
    await saveCoreResult('result', projectProjectMemoryContext(before))
    const plan = () => planWorkspaceContextSegment({
      retained: readWorkspaceContextSegment(sessionId), workspacePath,
      memory: projectProjectMemoryContext(changed), memoryState: projectProjectMemoryState(changed), agents: [],
    })
    const next = plan()
    const text = 'Use the latest file.\n\n' + next.tail
    const harnessStorage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const core = createHarnessCore({ storage: harnessStorage, model: { async *stream() { yield { type: 'text_delta', delta: 'ok' }; yield { type: 'done' } } } })
    for await (const event of core.runTurn({
      sessionId, inputMessageId: 'changed-user', context: next.memory,
      metadata: { [WORKSPACE_CONTEXT_RECEIPT]: next.receipt('changed-user', text) }, message: [{ type: 'text', text }],
    })) {
      expect(event.type).not.toBe('turn_failed')
    }
    await closeDatabase()
    expect(readWorkspaceContextSegment(sessionId).previous?.receipt).toMatchObject({ memoryState: { sourceVersion: 'second' } })
    expect(plan().memory).toEqual(projectProjectMemoryContext(before))
    expect(plan().tail).toBeUndefined()
    // Re-registering a different workspace at the same directory cannot import the old prefix.
    const rebound = { ...changed, workspaceId: 'another-workspace', content: 'Only this workspace is current.' }
    const switched = planWorkspaceContextSegment({
      retained: readWorkspaceContextSegment(sessionId), workspacePath,
      memory: projectProjectMemoryContext(rebound), memoryState: projectProjectMemoryState(rebound), agents: [],
    })
    expect(switched.memory).toEqual(projectProjectMemoryContext(rebound))
    expect(switched.tail).toBeUndefined()
    expect(readLatestProjectMemoryLedger(sessionId)).toMatchObject({ sourceVersion: 'second', originalAvailable: true })
    expect(readRuntimeContextOriginal({
      kind: 'project-memory', sessionId,
      turnId: readLatestProjectMemoryLedger(sessionId)!.turnId,
    }).content).toBe(changed.content)
    expect(resetChatSessionContext({ sessionId, requestId: 'clear-segment', expectedHistoryRevision: getSessionHistoryRevision(sessionId) }).ok).toBe(true)
    expect(plan().memory).toEqual(projectProjectMemoryContext(changed))
    for (const metadata of ['malformed json', JSON.stringify({ harnessCoreMessageV1: { metadata: { [WORKSPACE_CONTEXT_RECEIPT]: 'wrong type' } } })]) {
      getDb().prepare('UPDATE messages SET metadata = ? WHERE session_id = ? AND id = ?').run(metadata, sessionId, 'changed-user')
      expect(readWorkspaceContextReceipt(getDb(), sessionId, 'changed-user')).toBeUndefined()
    }
  })

  it.each([true, false])('reads the bound assistant metadata when the request has no memory context (explicit ID %s)', async (explicit) => {
    await saveCoreResult('result', [], { explicit })
    const selected = explicit ? 'assistant-answer' : 'assistant-call'
    expect(readRetainedProjectMemory(sessionId, undefined, 'turn-1:request:1:1')).toEqual({
      ledger: expect.objectContaining({
        sourceVersion: explicit ? 'answer' : 'call', originalAvailable: false, estimatedTokens: 0,
      }),
    })
    getDb().prepare('UPDATE messages SET content = ? WHERE session_id = ? AND id = ?').run('damaged', sessionId, selected)
    expect(() => readLatestProjectMemoryLedger(sessionId)).toThrow('diverges from its canonical lineage')
  })

  it('reads retained Core result pages through a short real SQLite transaction', async () => {
    const text = `  原文😀\r\n${'retained tool content '.repeat(7000)}\tend `
    await saveCoreResult(text)
    expect(getDb().inTransaction).toBe(false)
    let page = readRuntimeContextOriginal(input), content = page.content, pages = 1
    expect(page.sourceKind).toBe('canonical-tool-result')
    while (page.nextOffset !== null) {
      expect(getDb().inTransaction).toBe(false)
      page = readRuntimeContextOriginal({ ...input, offset: page.nextOffset, expectedRevision: page.revision })
      content += page.content
      pages++
    }
    expect(pages).toBeGreaterThan(1)
    expect(JSON.parse(content)).toEqual([{ type: 'text', text }])
    expect(content).not.toContain('must remain in Main')
    expect(() => readRuntimeContextOriginal({ ...input, toolCallId: 'other-call' })).toThrow('尚未保留')
    expect(() => readRuntimeContextOriginal({ ...input, messageId: 'other-message' })).toThrow('尚未保留')
    expect(getDb().inTransaction).toBe(false)
  })

  it('disambiguates duplicate call IDs by batch message and rejects ambiguous turn-level reads', async () => {
    createSession({
      id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const snapshot: HarnessSessionSnapshot = {
      schemaVersion: 1, id: sessionId, revision: 0, createdAt: 10, updatedAt: 16, modelId: 'model-1',
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'Read twice.' }], createdAt: 10 },
        { id: 'assistant-1', role: 'assistant', content: [], createdAt: 11,
          toolCalls: [{ id: 'same-call', name: 'read_file', arguments: {}, argumentsJson: '{}' }] },
        { id: 'tool-1', role: 'tool', content: [{ type: 'text', text: 'first result' }], createdAt: 12,
          toolResult: { callId: 'same-call', toolName: 'read_file', status: 'completed', isError: false } },
        { id: 'assistant-2', role: 'assistant', content: [], createdAt: 13,
          toolCalls: [{ id: 'same-call', name: 'read_file', arguments: {}, argumentsJson: '{}' }] },
        { id: 'tool-2', role: 'tool', content: [{ type: 'text', text: 'second result' }], createdAt: 14,
          toolResult: { callId: 'same-call', toolName: 'read_file', status: 'completed', isError: false } },
        { id: 'terminal-assistant', role: 'assistant', content: [{ type: 'text', text: 'Done.' }], createdAt: 15 },
      ],
      turns: [{
        id: 'turn-1', status: 'completed', startedAt: 10, completedAt: 16, inputMessageId: 'user-1',
        assistantMessageId: 'terminal-assistant',
        outputMessageIds: ['assistant-1', 'tool-1', 'assistant-2', 'tool-2', 'terminal-assistant'],
        runtimeId: 'runtime-1', modelId: 'model-1',
      }],
      contextCheckpoints: [],
    }
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(snapshot, null)
    const batchOne = readRuntimeContextOriginal({ kind: 'tool-result', sessionId, messageId: 'assistant-1', toolCallId: 'same-call' })
    expect(JSON.parse(batchOne.content)).toEqual([{ type: 'text', text: 'first result' }])
    expect(() => readRuntimeContextOriginal({ kind: 'tool-result', sessionId, messageId: 'terminal-assistant', toolCallId: 'same-call' }))
      .toThrow('标识在该回合重复')
  })

  it('reads retained legacy previews and rejects mixing pages after their source changes', () => {
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'legacy' })
    const retained = 'legacy preview '.repeat(7000)
    const calls = (result: string) => JSON.stringify([{ id: input.toolCallId, name: 'file_read', result }])
    getDb().prepare(`INSERT INTO messages (id, session_id, role, content, timestamp, history_sequence, is_complete, tool_calls)
      VALUES (?, ?, 'assistant', '', 1, 1, 1, ?)`).run(input.messageId, sessionId, calls(retained))
    const first = readRuntimeContextOriginal(input)
    expect(first).toMatchObject({ sourceKind: 'legacy-result-preview', content: retained.slice(0, 64 * 1024) })
    const second = readRuntimeContextOriginal({ ...input, offset: first.nextOffset!, expectedRevision: first.revision })
    expect(first.content + second.content).toBe(retained)
    getDb().prepare('UPDATE messages SET tool_calls = ? WHERE session_id = ? AND id = ?')
      .run(calls('updated result'), sessionId, input.messageId)
    expect(() => readRuntimeContextOriginal({ ...input, offset: first.nextOffset!, expectedRevision: first.revision })).toThrow('读取期间已变化')
    expect(getDb().inTransaction).toBe(false)
  })

  it('preserves canonical integrity errors instead of falling back to a derived preview', async () => {
    await saveCoreResult('canonical result')
    getDb().prepare('UPDATE messages SET content = ? WHERE session_id = ? AND id = ?').run('forged projection', sessionId, 'tool-1')
    expect(() => readRuntimeContextOriginal(input)).toThrow('Core message projection diverges')
    expect(getDb().inTransaction).toBe(false)
  })

  it('rejects unknown transcript ownership instead of treating it as legacy', () => {
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'legacy' })
    getDb().prepare('UPDATE sessions SET metadata = ? WHERE id = ?')
      .run(JSON.stringify({ [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'unknown-owner' } }), sessionId)
    expect(() => readRuntimeContextOriginal(input)).toThrow('harness_session_transcript_owner_')
    expect(getDb().inTransaction).toBe(false)
  })
})
