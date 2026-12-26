// SPDX-License-Identifier: MPL-2.0

import { randomUUID } from 'node:crypto'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import type { DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import { createStreamingVaultRehydrator } from '@shared/regex'
import { createReasoningRuntimeConfig } from '@shared/runtime/reasoningRuntime'
import { RegexRuleBlockedError, type SessionRegexRuntime } from '../regex/session-regex-runtime'
import type { ProviderConfig } from '../../ai/types'
import { ProviderManager } from '../../ai/provider-manager'
import {
  getDb,
  getSessionById,
  isSessionTrashedMetadata,
  type DbSession,
} from '../../persistence/database/app-database'
import { deriveFirstUserSessionTitle } from '../../persistence/database/first-user-session-title'
import { broadcastRendererSessionIndexUpdate } from '../../persistence/session-index-broadcast'
import {
  hasMainSessionTitleUserEdit,
  registerMainSessionTitleUserEditObserver,
} from '../../persistence/session-title-lifecycle'
import { resolveMainModelReasoningCapability } from '../../providers/capabilities/main-context-capability-registry'
import { projectHbsHarnessReasoningOptions } from '../model-adapters/harness-reasoning'

const SESSION_TITLE_SYSTEM_PROMPT = [
  '根据首条用户消息生成不超 36 字的单行任务标题。',
  '使用与用户相同的语言，保留关键文件名、符号或单号。',
  '只输出纯文本标题，不回答请求，不加引号、书名号、Markdown、「标题：」前缀或句末标点。',
].join('\n')

const MAX_GENERATED_TITLE_CODE_POINTS = 36
export const SESSION_TITLE_PROMPT_MAX_BYTES = 960
const DEFAULT_TITLE_GENERATION_TIMEOUT_MS = 25_000

const WRAPPING_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ['\'', '\''],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
  ['`', '`'],
]

export type SessionTitleProviderManager = Pick<
  ProviderManager,
  | 'configureForExecutionRoute'
  | 'acquireHarnessCoreSessionModelLease'
  | 'destroyAll'
>

export interface ScheduleAutoSessionTitleInput {
  readonly sessionId: string
  readonly rawUserContent: string
  readonly executionRoute: DirectModelExecutionRoute
  readonly providerConfig: ProviderConfig
  readonly modelId?: string
  readonly sessionMetadata?: Record<string, unknown> | null
  readonly regex?: SessionRegexRuntime | undefined
}

export interface AutoSessionTitleDependencies {
  readonly createProviderManager: () => SessionTitleProviderManager
  readonly getSessionById: (sessionId: string) => DbSession | null
  readonly commitGeneratedTitle: (input: Readonly<{
    sessionId: string
    nextTitle: string
    expectedTitles: ReadonlySet<string>
  }>) => boolean
  readonly broadcastSessionTitleUpdate: (sessionId: string) => void
  readonly timeoutMs: number
}

let autoSessionTitleEnabled = false
let unsubscribeUserEditObserver: (() => void) | null = null
const inFlightControllers = new Map<string, AbortController>()

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseSessionMetadataJson(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return isPlainRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function redactProviderDiagnostic(message: string, config: ProviderConfig): string {
  let redacted = message
  for (const secret of [
    config.apiKey,
    config.authToken,
    config.oauthCredentials?.access,
    config.oauthCredentials?.refresh,
  ]) {
    if (!secret) continue
    for (const literal of [secret, encodeURIComponent(secret)]) {
      redacted = redacted.split(literal).join('[redacted]')
    }
  }
  return redacted
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
}

function ensureUserEditObserverSubscribed(): void {
  if (unsubscribeUserEditObserver) return
  unsubscribeUserEditObserver = registerMainSessionTitleUserEditObserver((sessionId) => {
    cancelAutoSessionTitleGeneration(sessionId)
  })
}

function escapePromptXmlChar(char: string): string {
  if (char === '&') return '&amp;'
  if (char === '<') return '&lt;'
  if (char === '>') return '&gt;'
  return char
}

/** Bounds system instructions + user message within 960 UTF-8 bytes without splitting code points or XML entities. */
export function buildTitlePromptUserMessage(rawUserContent: string): string {
  const openTag = '<user_message>\n'
  const closeTag = '\n</user_message>'
  const fixedBytes =
    Buffer.byteLength(SESSION_TITLE_SYSTEM_PROMPT, 'utf8')
    + Buffer.byteLength(openTag, 'utf8')
    + Buffer.byteLength(closeTag, 'utf8')
  const budgetBytes = Math.max(0, SESSION_TITLE_PROMPT_MAX_BYTES - fixedBytes)

  const normalized = rawUserContent.trim()
  let usedBytes = 0
  let excerpt = ''
  for (const char of normalized) {
    const escaped = escapePromptXmlChar(char)
    const charBytes = Buffer.byteLength(escaped, 'utf8')
    if (usedBytes + charBytes > budgetBytes) break
    excerpt += escaped
    usedBytes += charBytes
  }
  return `${openTag}${excerpt}${closeTag}`
}

/** Collects every automatic initial title variant so custom user titles are never overwritten. */
export function buildExpectedInitialSessionTitles(rawUserContent: string): ReadonlySet<string> {
  const candidates = new Set<string>(['', '新对话', 'New Chat'])
  if (!rawUserContent) return candidates

  const rendererDraftTitle = rawUserContent.slice(0, 40) + (rawUserContent.length > 40 ? '…' : '')
  candidates.add(rendererDraftTitle)
  candidates.add(rendererDraftTitle.trim())

  const trimmed = rawUserContent.trim()
  if (trimmed) {
    const ensuredTitle = trimmed.slice(0, 40) + (trimmed.length > 40 ? '...' : '')
    candidates.add(ensuredTitle)
    candidates.add(ensuredTitle.trim())
  }

  const coreInitialTitle = deriveFirstUserSessionTitle({
    currentTitle: '新对话',
    messageCount: 1,
    userContent: rawUserContent,
  })
  if (coreInitialTitle) {
    candidates.add(coreInitialTitle)
    candidates.add(coreInitialTitle.trim())
  }

  const collapsed = rawUserContent.replace(/\s+/gu, ' ').trim()
  if (collapsed) {
    const codePoints = Array.from(collapsed)
    const derivedUiTitle = codePoints.length > 36
      ? `${codePoints.slice(0, 36).join('')}…`
      : collapsed
    candidates.add(derivedUiTitle)
    candidates.add(derivedUiTitle.trim())
  }

  return candidates
}

/** Normalizes raw model text into a clean single-line session title, or null if unusable. */
export function sanitizeGeneratedSessionTitle(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const withoutThink = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
  const firstLine = withoutThink
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) return null

  let cleaned = firstLine
    .replace(/^#+\s*/u, '')
    .replace(/^[-*•]\s+/u, '')
    .replace(/^\*\*(.+)\*\*$/u, '$1')
    .replace(/^__(.+)__$/u, '$1')
    .replace(/^(?:会话标题|对话标题|标题|session\s+title|chat\s+title|title)\s*[:：-]\s*/iu, '')
    .trim()

  for (let pass = 0; pass < 2; pass += 1) {
    let unwrapped = false
    for (const [open, close] of WRAPPING_PAIRS) {
      if (cleaned.startsWith(open) && cleaned.endsWith(close) && cleaned.length > open.length + close.length) {
        cleaned = cleaned.slice(open.length, cleaned.length - close.length).trim()
        unwrapped = true
      }
    }
    if (!unwrapped) break
  }

  cleaned = cleaned.replace(/\s+/gu, ' ').trim()
  const strippedPunctuation = cleaned.replace(/[。.!！?？;；,，、:：]+$/u, '').trim()
  if (strippedPunctuation) cleaned = strippedPunctuation

  if (
    !cleaned
    || cleaned.includes('\0')
    || cleaned === '新对话'
    || cleaned.toLowerCase() === 'new chat'
    || cleaned.toLowerCase() === 'untitled'
  ) {
    return null
  }

  const codePoints = Array.from(cleaned)
  if (codePoints.length > MAX_GENERATED_TITLE_CODE_POINTS) {
    cleaned = codePoints.slice(0, MAX_GENERATED_TITLE_CODE_POINTS).join('').trim()
  }
  return cleaned || null
}

function commitGeneratedTitleInDatabase(input: Readonly<{
  sessionId: string
  nextTitle: string
  expectedTitles: ReadonlySet<string>
}>): boolean {
  const database = getDb()
  return database.transaction(() => {
    if (hasMainSessionTitleUserEdit(input.sessionId)) return false
    const row = database
      .prepare('SELECT title, metadata FROM sessions WHERE id = ?')
      .get(input.sessionId) as { title?: string; metadata?: string | null } | undefined
    if (!row || typeof row.title !== 'string') return false
    if (isSessionTrashedMetadata(parseSessionMetadataJson(row.metadata))) return false
    if (!input.expectedTitles.has(row.title) && !input.expectedTitles.has(row.title.trim())) {
      return false
    }
    if (row.title === input.nextTitle) return false
    // Update only `title` via CAS so concurrent Core metadata/snapshot CAS writes never conflict.
    const result = database
      .prepare('UPDATE sessions SET title = ? WHERE id = ? AND title = ?')
      .run(input.nextTitle, input.sessionId, row.title)
    return result.changes === 1
  }).immediate()
}

const defaultDependencies: AutoSessionTitleDependencies = {
  createProviderManager: () => new ProviderManager(),
  getSessionById,
  commitGeneratedTitle: commitGeneratedTitleInDatabase,
  broadcastSessionTitleUpdate: (sessionId) => {
    broadcastRendererSessionIndexUpdate({
      source: 'SessionTitleGenerator',
      reason: 'session_title_generated',
      changedSessionIds: [sessionId],
    })
  },
  timeoutMs: DEFAULT_TITLE_GENERATION_TIMEOUT_MS,
}

export function enableAutoSessionTitleGeneration(): void {
  autoSessionTitleEnabled = true
  ensureUserEditObserverSubscribed()
}

export function isAutoSessionTitleGenerationEnabled(): boolean {
  return autoSessionTitleEnabled
}

export function cancelAutoSessionTitleGeneration(sessionIdInput: string): void {
  const sessionId = sessionIdInput.trim()
  if (!sessionId) return
  const active = inFlightControllers.get(sessionId)
  if (!active) return
  inFlightControllers.delete(sessionId)
  active.abort()
}

export function shutdownAutoSessionTitleGenerations(): void {
  for (const controller of inFlightControllers.values()) {
    controller.abort()
  }
  inFlightControllers.clear()
}

export function resetAutoSessionTitleGeneratorForTests(): void {
  shutdownAutoSessionTitleGenerations()
  unsubscribeUserEditObserver?.()
  unsubscribeUserEditObserver = null
  autoSessionTitleEnabled = false
}

/**
 * Generates a concise AI conversation title in an isolated, tool-free model session
 * and commits it via SQLite CAS if the user has not manually renamed the session.
 */
export async function scheduleAutoSessionTitleGeneration(
  input: ScheduleAutoSessionTitleInput,
  dependencies?: Partial<AutoSessionTitleDependencies>,
): Promise<boolean> {
  const deps: AutoSessionTitleDependencies = { ...defaultDependencies, ...dependencies }
  const sessionId = input.sessionId.trim()
  const rawUserContent = input.rawUserContent
  if (!sessionId || !rawUserContent.trim()) return false
  if (hasMainSessionTitleUserEdit(sessionId)) return false
  if (inFlightControllers.has(sessionId)) return false
  if (
    projectSessionIndexNavigationFields(input.sessionMetadata).sessionKind !== 'conversation'
    || isPlainRecord(input.sessionMetadata?.[AGENT_TASK_METADATA_KEY])
  ) {
    return false
  }

  const expectedTitles = buildExpectedInitialSessionTitles(rawUserContent)
  const existingSession = deps.getSessionById(sessionId)
  if (!existingSession || isSessionTrashedMetadata(existingSession.metadata)) return false
  if (typeof existingSession.messageCount === 'number' && existingSession.messageCount > 1) {
    return false
  }
  if (
    !expectedTitles.has(existingSession.title)
    && !expectedTitles.has(existingSession.title.trim())
  ) {
    return false
  }

  const modelId = (input.modelId ?? input.executionRoute.modelId ?? input.providerConfig.model)?.trim()
  if (!modelId) return false

  ensureUserEditObserverSubscribed()
  const controller = new AbortController()
  inFlightControllers.set(sessionId, controller)
  const providerSessionId = `${sessionId}:title:${randomUUID()}`
  const turnId = `title-${randomUUID()}`
  let manager: SessionTitleProviderManager | undefined
  let lease: ReturnType<SessionTitleProviderManager['acquireHarnessCoreSessionModelLease']> | undefined

  try {
    let projectedUserContent = rawUserContent
    if (input.regex) {
      const admitted = input.regex.userInput({ message: [{ type: 'text', text: rawUserContent }] })
      const admittedText = admitted.message
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('')
      const projected = input.regex.project({
        sessionId: providerSessionId,
        turnId,
        modelId,
        systemPrompt: SESSION_TITLE_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: [{ type: 'text', text: admittedText }] }],
        context: [],
        tools: [],
        cacheHint: { key: turnId, stablePrefixMessageCount: 0 },
        signal: controller.signal,
      })
      projectedUserContent = projected.messages[0]?.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('') ?? admittedText
    }

    manager = deps.createProviderManager()
    manager.configureForExecutionRoute(input.executionRoute, {
      providerConfig: input.providerConfig,
      sessionId: providerSessionId,
      persistedState: null,
    })

    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(deps.timeoutMs),
    ])
    const userMessageText = buildTitlePromptUserMessage(projectedUserContent)
    const selection = {
      backendType: input.executionRoute.backendType,
      provider: input.providerConfig.provider,
      apiProvider: input.executionRoute.providerId,
      model: modelId,
      endpoint: input.providerConfig.baseUrl,
      modelCapability: resolveMainModelReasoningCapability({
        backendType: input.executionRoute.backendType,
        apiProvider: input.executionRoute.providerId,
        model: modelId,
        endpoint: input.providerConfig.baseUrl,
      }),
    }
    const reasoningConfig = createReasoningRuntimeConfig({
      ...selection,
      tier: 'low',
    })
    const projectedReasoning = projectHbsHarnessReasoningOptions(reasoningConfig)
    const reasoning = projectedReasoning === undefined
      ? undefined
      : Object.freeze({
          ...projectedReasoning,
          ...(projectedReasoning.budgetTokens === undefined
            ? {}
            : { budgetTokens: Math.min(projectedReasoning.budgetTokens, 1_024) }),
          summary: 'none' as const,
        })
    const maxOutputTokens = input.providerConfig.provider === 'openai-codex'
      ? input.providerConfig.maxTokens
      : reasoning?.enabled
        ? Math.max(1_024, (reasoning.budgetTokens ?? 0) + 256)
        : 256

    lease = manager.acquireHarnessCoreSessionModelLease({
      sessionId: providerSessionId,
      executionRoute: input.executionRoute,
      model: modelId,
    })
    if (!lease.model) return false

    let generatedRaw = ''
    const rehydrator = input.regex ? createStreamingVaultRehydrator(input.regex.vault) : undefined
    for await (const event of lease.model.stream({
      sessionId: providerSessionId,
      turnId,
      modelId,
      systemPrompt: SESSION_TITLE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: userMessageText }] }],
      context: [],
      tools: [],
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      cacheHint: { key: turnId, stablePrefixMessageCount: 0 },
      signal,
    })) {
      if (event.type === 'error') {
        throw new Error(event.message)
      }
      if (event.type === 'tool_call') {
        return false
      }
      if (event.type === 'text_delta') {
        generatedRaw += rehydrator ? rehydrator.push(event.delta) : event.delta
      }
    }
    if (rehydrator) {
      generatedRaw += rehydrator.flush()
    }

    if (signal.aborted || hasMainSessionTitleUserEdit(sessionId)) return false
    const persistedRaw = input.regex ? input.regex.persist(generatedRaw) : generatedRaw
    const sanitized = sanitizeGeneratedSessionTitle(persistedRaw)
    if (!sanitized) return false

    const committed = deps.commitGeneratedTitle({
      sessionId,
      nextTitle: sanitized,
      expectedTitles,
    })
    if (!committed) return false

    deps.broadcastSessionTitleUpdate(sessionId)
    return true
  } catch (error) {
    if (error instanceof RegexRuleBlockedError) {
      return false
    }
    if (!controller.signal.aborted) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(
        '[SessionTitleGenerator] Failed to generate session title:',
        redactProviderDiagnostic(message, input.providerConfig),
      )
    }
    return false
  } finally {
    if (inFlightControllers.get(sessionId) === controller) {
      inFlightControllers.delete(sessionId)
    }
    try {
      lease?.release()
    } finally {
      manager?.destroyAll()
    }
  }
}
