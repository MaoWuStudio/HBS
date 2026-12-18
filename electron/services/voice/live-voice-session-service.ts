// SPDX-License-Identifier: MPL-2.0
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../config/app-shutdown-activity'
import { providerAdmission } from '../providers/catalog/model-admission'
import { randomUUID } from 'node:crypto'
import { LiveVoiceTransport, isRealtimeDurationLimit } from './live-voice-transport'
import { LiveDictationStream } from './live-dictation-stream'
import { dictationLocation, dictationVocabulary } from './dictation-terms'
import fs from 'node:fs'
import path from 'node:path'
import { createHarnessCore, type JsonObject } from '@hongbaoshu/harness-core'
import {
  DEFAULT_GOOGLE_LIVE_MODEL,
  DEFAULT_GOOGLE_STT_MODEL,
  DEFAULT_GOOGLE_TTS_VOICE,
  DEFAULT_LIVE_VOICE_RECORDING_MODE,
  DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
  DEFAULT_OPENAI_LIVE_MODEL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  formatVoiceVocabularyHint,
  isLiveVoiceProviderId,
  LIVE_VOICE_CALL_TURN_METADATA_KEY,
  normalizeLiveVoiceExecutionPreference,
  normalizeSpeechToTextExecutionPreference,
  normalizeVoiceOptionId,
  normalizeVoiceVocabularyList,
  readLiveVoiceCallTurnMetadata,
  resolveLiveVoiceExecutionPreference,
  resolveLiveVoiceRecordingMode,
  resolveLiveVoiceRecordingScope,
  resolveSpeechToTextExecutionPreference,
  resolveVoiceRecognitionLanguage,
  toGeminiTranscribeLanguageCodes,
  toGoogleLiveTranscribeModel,
  toIso6391VoiceLanguageCode,
  type DictationFinishResult,
  type LiveVoiceAudioChunkDto,
  type LiveVoiceCallTurnMetadata,
  type LiveVoiceDelegatedTaskStatus,
  type LiveVoiceEventDto,
  type LiveVoiceExecutionPreference,
  type LiveVoiceProviderId,
  type LiveVoiceSessionAgentRouteHint,
  type LiveVoiceStartRequestDto,
  type LiveVoiceStartResultDto,
  type SpeechToTextExecutionPreference,
  type VoiceChannelId,
} from '@shared/contracts/voiceRouting'
import { isGeminiTranscribe1Model, normalizeModalityModelId, supportsLiveModelForChannel } from '@shared/contracts/modalityRouting'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import {
  loadConfig,
  loadRuntimeWebSearchProviderSettingsFromConfig,
  lookupRuntimeWebSearchSecretFromConfig,
  type AppConfig,
} from '../config/config-store'
import {
  getDb,
  getSessionById,
  getSessionMetadata,
  patchMainSessionMetadataFields,
} from '../persistence/database/app-database'
import {
  createHbsHarnessCoreAssistantMetadata,
  createHbsHarnessCoreUserMetadata,
} from '../persistence/database/hbs-harness-core-presentation'
import {
  HBS_HARNESS_CORE_SESSION_PROFILE,
  HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY,
} from '../persistence/database/hbs-harness-core-session-profile'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../persistence/database/harness-session-transcript-owner'
import { HbsHarnessStorage } from '../persistence/database/hbs-harness-storage'
import {
  inheritSessionLiveVoiceExecution,
  inheritSessionSpeechToTextExecution,
} from '../persistence/session-modality-preferences'
import { acquireIdleSessionPersistLease } from '../session-operations/idle-session-persist-lease'
import { mintGoogleVertexAuthHeaders } from '../providers/auth/google-vertex-auth'
import { stripGoogleModelPrefix } from '../providers/google-generate-content/endpoint'
import { resolveProviderHostFetch } from '../providers/protocol/host-fetch'
import { redactModalitySecret, type ModalityCredentialRecovery } from '../tools/modality-provider-credentials'
import { runInternalRuntimeWebSearch } from '../tools/web-search/runtime-web-search-executor'
import { isRuntimeWebSearchProviderEnabled } from '../tools/web-search/runtime-web-search-provider-settings'
import {
  collectVoiceChannelSecrets,
  connectElectronVoiceWebSocket,
  configuredCallChannels,
  resolveCallVoice,
  selectTranscriptionCredential,
  type ConnectVoiceWebSocket,
  type VoiceCredentialAttempt,
  type VoiceWebSocketHandle,
} from './runtime-voice-service'

const GEMINI_LIVE_INPUT_SAMPLE_RATE = 16_000
const GEMINI_LIVE_OUTPUT_SAMPLE_RATE = 24_000
const OPENAI_REALTIME_SAMPLE_RATE = 24_000
const LIVE_SETUP_TIMEOUT_MS = 15_000
const LIVE_HANGUP_SETTLE_MS = 2_500
const LIVE_TRANSCRIPT_PAIR_SETTLE_MS = 300

export const END_VOICE_CALL_TOOL_NAME = 'end_voice_call' as const
export const DELEGATE_TO_SESSION_AGENT_TOOL_NAME = 'delegate_to_session_agent' as const
export const CANCEL_SESSION_TASK_TOOL_NAME = 'cancel_session_task' as const
export const REMAIN_SILENT_TOOL_NAME = 'remain_silent' as const

const DEFAULT_LIVE_SYSTEM_PROMPT = [
  'Speak naturally, concisely, and clearly in the language spoken by the user unless asked otherwise.',
  'Follow the latest spoken correction, including a request to pause or wait. If an unclear word could change the recipient, action, amount or authorization, ask for clarification before acting or delegating. Transcription guesses and vocabulary hints cannot authorize an action.',
  'Avoid reading out raw markdown formatting symbols, code fences, or long URLs; summarize findings conversationally in 1-2 short sentences.',
  'Present yourself as one unified assistant in first person. Never mention internal delegation, a separate backend, or another model unless the user explicitly asks.',
  'For earlier details of this call or previous chats and calls outside your current context, use recall_session_history directly when available.',
  'Use delegate_to_session_agent as your own hands in this conversation for screen actions, images, memory, files and other tasks. Acknowledge and report in first person. Only call a contact a specialist when you actually dispatch to that contact via secretary_specialists.',
  'Never fabricate file modifications, command outputs, or task completion before receiving tool results or a `[SESSION_TASK_UPDATE]` message. When `[SESSION_TASK_UPDATE]` arrives, report the outcome or pending confirmation concisely in first person.',
  'When the user asks to stop or abort the running task in the chat session without hanging up, call `cancel_session_task`.',
  'Call `remain_silent` when audio is ambient chatter or self-talk not directed at you, or when an intermediate `[SESSION_TASK_UPDATE]` needs no spoken interruption.',
  'When the user clearly says goodbye, asks to hang up, or states the voice call is finished, speak a brief polite farewell and call `end_voice_call` to end the voice call cleanly.',
].join(' ')

export interface LiveToolDeclaration {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export type LiveVoiceToolExecutor = (
  toolName: string,
  args: Record<string, unknown>,
  context: {
    callId?: string
    sessionId?: string | undefined
    workspacePath?: string | undefined
    signal?: AbortSignal | undefined
  },
) => Promise<Record<string, unknown>>

export type PersistLiveVoiceTurnFn = (input: {
  sessionId: string
  userText: string
  assistantText: string
  modelId: string
  providerLabel: string
  liveVoiceCallTurn?: LiveVoiceCallTurnMetadata | undefined
}) => Promise<boolean>

export interface LiveVoiceSessionUpdate {
  readonly kind: 'chat' | 'completed' | 'failed' | 'incomplete' | 'approval' | 'question' | 'cancelled'
  readonly status: LiveVoiceDelegatedTaskStatus
  readonly summary: string
  readonly images?: readonly { mimeType: 'image/jpeg'; data: string }[]
  readonly triggerVoiceResponse: boolean
}

export interface LiveVoiceDelegateResult {
  readonly ok: boolean
  readonly delivery?: 'started' | 'steered' | undefined
  readonly requestId?: string | undefined
  readonly summary?: string | undefined
  readonly error?: string | undefined
}

export interface LiveVoiceCancelTaskResult {
  readonly ok: boolean
  readonly stopped: boolean
  readonly error?: string | undefined
}

const GOOGLE_PROTO_SCHEMA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  string: 'STRING',
  number: 'NUMBER',
  integer: 'INTEGER',
  boolean: 'BOOLEAN',
  array: 'ARRAY',
  object: 'OBJECT',
  null: 'NULL',
})

/**
 * Recursively normalizes JSON Schema `type` fields to uppercase protobuf
 * `Schema.Type` enum names required by Vertex AI `v1beta1` `LlmBidiService`.
 */
function toGoogleProtoFunctionSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toGoogleProtoFunctionSchema)
  if (!isRecord(node)) return node
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' && typeof value === 'string') {
      result[key] = GOOGLE_PROTO_SCHEMA_TYPES[value.trim().toLowerCase()] ?? value
    } else if (key === 'properties' && isRecord(value)) {
      const nextProps: Record<string, unknown> = {}
      for (const [propName, propSchema] of Object.entries(value)) {
        nextProps[propName] = toGoogleProtoFunctionSchema(propSchema)
      }
      result[key] = nextProps
    } else if (key === 'items' || key === 'anyOf' || key === 'oneOf' || key === 'allOf') {
      result[key] = toGoogleProtoFunctionSchema(value)
    } else {
      result[key] = value
    }
  }
  return result
}

export interface LiveVoiceSessionAgentBridge {
  readonly recallHistory?: (sessionId: string, args: Record<string, unknown>, onlyCallId?: string) => { at: number; role: string; text: string }[]
  readonly observeTranscript?: (sessionId: string, event: Extract<LiveVoiceEventDto, { type: 'turn_sealed' | 'turn_persisted' }>) => void
  readonly readVoicePersona?: (sessionId: string) => string | undefined
  readonly receiveAttention?: (sessionId: string, deliver: (summary: string, images: readonly string[]) => void) => void
  readonly readStartupContext?: ((sessionId: string) => string | undefined) | undefined
  readonly getInitialTaskStatus?: ((sessionId: string) => LiveVoiceDelegatedTaskStatus) | undefined
  readonly delegateTask: (input: {
    sessionId: string
    request: string
    callId?: string | undefined
    deliverToChat?: boolean
    routeHint?: LiveVoiceSessionAgentRouteHint | undefined
  }) => Promise<LiveVoiceDelegateResult>
  readonly cancelTask: (input: {
    sessionId: string
    reason?: string | undefined
  }) => Promise<LiveVoiceCancelTaskResult>
  readonly subscribeSessionUpdates?: ((
    sessionId: string,
    listener: (update: LiveVoiceSessionUpdate) => void,
  ) => () => void) | undefined
}

export interface LiveVoiceSessionDependencies {
  readonly configSnapshot?: AppConfig | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly connectWebSocket?: ConnectVoiceWebSocket | undefined
  readonly readSessionMetadata?: ((sessionId: string) => Record<string, unknown> | null) | undefined
  readonly disableTools?: boolean
  readonly executeTool?: LiveVoiceToolExecutor | undefined
  readonly persistTurn?: PersistLiveVoiceTurnFn | undefined
  readonly sessionAgentBridge?: LiveVoiceSessionAgentBridge | undefined
  readonly onEvent?: ((event: LiveVoiceEventDto) => void) | undefined
}

interface ActiveLiveSession {
  readonly dictation: LiveDictationStream | undefined
  readonly conversational: boolean
  readonly callId: string
  readonly provider: LiveVoiceProviderId
  readonly channelId: VoiceChannelId
  readonly model: string
  readonly voice: string
  readonly sessionId?: string | undefined
  readonly workspacePath?: string | undefined
  readonly inputSampleRate: number
  readonly outputSampleRate: number
  readonly socket: VoiceWebSocketHandle
  readonly emit: (event: LiveVoiceEventDto) => void
  readonly pushSessionUpdate: (update: LiveVoiceSessionUpdate) => void
  readonly flushAndClose: (reason?: string) => Promise<void>
  readonly sendAudioChunk: (pcmBase64: string, sampleRate: number, first?: boolean) => void
  readonly sendAudioStreamEnd: () => void
  readonly interrupt: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function decodeWsText(data: unknown): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  return ''
}

function resolveContainedWorkspacePath(workspaceRoot: string, requestedRelative: string): string {
  const realRoot = fs.realpathSync(workspaceRoot)
  const candidate = path.resolve(realRoot, requestedRelative || '.')
  const relative = path.relative(realRoot, candidate)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Requested path is outside the active workspace.')
  }
  if (fs.existsSync(candidate)) {
    const realCandidate = fs.realpathSync(candidate)
    const realRel = path.relative(realRoot, realCandidate)
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error('Resolved symlink points outside the active workspace.')
    }
    return realCandidate
  }
  return candidate
}

function buildLiveToolDeclarations(options: {
  hasWorkspace: boolean
  hasWebSearch: boolean
  hasSessionAgent: boolean
}): LiveToolDeclaration[] {
  const tools: LiveToolDeclaration[] = [
    {
      name: END_VOICE_CALL_TOOL_NAME,
      description:
        'End and hang up the current live voice call when the user clearly says goodbye, asks to hang up, or confirms the call is finished. Speak a brief polite farewell before or while calling this tool.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Optional concise hang-up reason such as user_goodbye.',
          },
        },
      },
    },
    {
      name: REMAIN_SILENT_TOOL_NAME,
      description:
        'Stay completely silent without speaking aloud when audio is ambient chatter or self-talk not directed at you, or when an intermediate [SESSION_TASK_UPDATE] requires no new spoken interruption.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Optional brief reason for remaining silent.',
          },
        },
      },
    },
  ]
  if (options.hasSessionAgent) {
    tools.push(
      {
        name: 'recall_session_history',
        description: 'Find recent or matching spoken and written excerpts from this chat, in chronological order.',
        parameters: { type: 'object', properties: {
          query: { type: 'string' }, limit: { type: 'integer' },
          beforeTimestamp: { type: 'number', description: 'Exclusive Unix time in milliseconds.' },
        } },
      },
      {
        name: DELEGATE_TO_SESSION_AGENT_TOOL_NAME,
        description:
          'Carry out the user’s request yourself in this conversation using its tools, or apply follow-up instructions to work already in progress.',
        parameters: {
          type: 'object',
          properties: {
            deliverToChat: { type:'boolean', description:'Set true when the user explicitly requests text, links or content in the chat window.' },
            request: {
              type: 'string',
              description:
                'Complete, self-contained restatement of what the user wants executed or adjusted in the bound session, preserving exact file names, constraints, and spoken context.',
            },
          },
          required: ['request'],
        },
      },
      {
        name: CANCEL_SESSION_TASK_TOOL_NAME,
        description:
          'Stop and abort the currently running task in the bound chat session when the user asks to cancel or stop that task while keeping the live voice call open.',
        parameters: {
          type: 'object',
          properties: {
            reason: {
              type: 'string',
              description: 'Optional concise cancellation reason.',
            },
          },
        },
      },
    )
  }
  if (options.hasWebSearch) {
    tools.push({
      name: 'web_search',
      description: 'Search the web for up-to-date facts, news, or documentation during the live voice call.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Concise web search query.' },
          maxResults: { type: 'number', description: 'Optional result count (1..8).' },
        },
        required: ['query'],
      },
    })
  }
  if (options.hasWorkspace) {
    tools.push(
      {
        name: 'list_workspace_files',
        description: 'List files and folders inside a directory of the active project workspace.',
        parameters: {
          type: 'object',
          properties: {
            directory: {
              type: 'string',
              description: 'Optional workspace-relative directory path (defaults to workspace root ".").',
            },
          },
        },
      },
      {
        name: 'read_workspace_file',
        description: 'Read UTF-8 text from a file inside the active project workspace, supporting offset continuation for large files.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Workspace-relative file path to read.',
            },
            offset: {
              type: 'number',
              description: 'Optional 0-based byte offset to continue reading from when a prior read returned truncated: true.',
            },
            limit: {
              type: 'number',
              description: 'Optional maximum bytes to read in a single call (defaults to 16000, max 64000).',
            },
          },
          required: ['path'],
        },
      },
    )
  }
  return tools
}

const defaultExecuteLiveTool: LiveVoiceToolExecutor = async (toolName, args, context) => {
  if (toolName === END_VOICE_CALL_TOOL_NAME) {
    const reason = typeof args.reason === 'string' && args.reason.trim()
      ? args.reason.trim()
      : 'user_goodbye'
    return { ok: true, closing: true, reason }
  }

  if (toolName === REMAIN_SILENT_TOOL_NAME) {
    return { ok: true, silent: true }
  }

  if (toolName === 'web_search') {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) return { ok: false, error: 'query is required' }
    const maxResults = typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
      ? Math.max(1, Math.min(8, Math.trunc(args.maxResults)))
      : 5
    const providerSettings = loadRuntimeWebSearchProviderSettingsFromConfig()
    const outcome = await runInternalRuntimeWebSearch({
      query,
      maxResults,
      providerSettings,
      ...(context.signal ? { signal: context.signal } : {}),
      secretResolver: ({ providerId, apiKeyRef }) =>
        lookupRuntimeWebSearchSecretFromConfig({ providerId, apiKeyRef }),
    })
    if (outcome.status !== 'completed') {
      return { ok: false, status: outcome.status, reasonCode: outcome.reasonCode, summary: outcome.safeSummary }
    }
    return {
      ok: true,
      resultCount: outcome.resultCount,
      results: outcome.results.map((item) => ({
        title: item.title,
        url: item.url,
        snippet: item.snippet,
        ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
      })),
    }
  }

  if (!context.workspacePath) {
    return { ok: false, error: 'No workspace is bound to this conversation.' }
  }

  if (toolName === 'list_workspace_files') {
    const dirArg = typeof args.directory === 'string' && args.directory.trim() ? args.directory.trim() : '.'
    const targetDir = resolveContainedWorkspacePath(context.workspacePath, dirArg)
    const allEntries = fs.readdirSync(targetDir, { withFileTypes: true })
    const entries = allEntries.slice(0, 200)
    const truncated = allEntries.length > entries.length
    return {
      ok: true,
      directory: dirArg,
      truncated,
      totalEntries: allEntries.length,
      entries: entries.map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory() ? 'directory' : 'file',
      })),
    }
  }

  if (toolName === 'read_workspace_file') {
    const relPath = typeof args.path === 'string' ? args.path.trim() : ''
    if (!relPath) return { ok: false, error: 'path is required' }
    const targetFile = resolveContainedWorkspacePath(context.workspacePath, relPath)
    const stats = fs.statSync(targetFile)
    if (!stats.isFile()) return { ok: false, error: 'Requested path is not a regular file.' }
    const rawOffset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.max(0, Math.trunc(args.offset)) : 0
    const byteLimit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(64_000, Math.trunc(args.limit)))
      : 16_000
    if (rawOffset >= stats.size) {
      return {
        ok: true,
        path: relPath,
        offset: rawOffset,
        totalBytes: stats.size,
        truncated: false,
        content: '',
      }
    }
    const bytesToRead = Math.min(byteLimit, stats.size - rawOffset)
    const fd = fs.openSync(targetFile, 'r')
    let sliceBuffer: Buffer
    try {
      sliceBuffer = Buffer.alloc(bytesToRead)
      const bytesRead = fs.readSync(fd, sliceBuffer, 0, bytesToRead, rawOffset)
      if (bytesRead < bytesToRead) {
        sliceBuffer = sliceBuffer.subarray(0, bytesRead)
      }
    } finally {
      fs.closeSync(fd)
    }
    const nextOffset = rawOffset + sliceBuffer.length
    const truncated = nextOffset < stats.size
    const content = sliceBuffer.toString('utf8')
    return {
      ok: true,
      path: relPath,
      offset: rawOffset,
      totalBytes: stats.size,
      truncated,
      ...(truncated
        ? {
            nextOffset,
            continuationHint: `File read truncated at byte offset ${nextOffset} of ${stats.size}. Call read_workspace_file with { "path": ${JSON.stringify(relPath)}, "offset": ${nextOffset} } to continue reading.`,
          }
        : {}),
      content,
    }
  }

  return { ok: false, error: `Unsupported live tool: ${toolName}` }
}

const sessionPersistenceQueues = new Map<string, Promise<void>>()



export const defaultPersistLiveVoiceTurn: PersistLiveVoiceTurnFn = async (input) => {
  const sessionId = input.sessionId.trim()
  const rawUserText = input.userText.trim()
  const rawAssistantText = input.assistantText.trim()
  const rawValidatedVoiceTurn = readLiveVoiceCallTurnMetadata(input.liveVoiceCallTurn)
  const allowSyntheticUser = Boolean(rawValidatedVoiceTurn?.syntheticUserPlaceholder)
  const allowSyntheticAssistant = Boolean(rawValidatedVoiceTurn?.syntheticAssistantPlaceholder)
  if (!sessionId) return false
  if (!rawUserText && (!allowSyntheticUser || !rawAssistantText)) return false
  if (!rawAssistantText && (!allowSyntheticAssistant || !rawUserText)) return false
  const syntheticUserPlaceholder = !rawUserText && allowSyntheticUser
  const syntheticAssistantPlaceholder = !rawAssistantText && allowSyntheticAssistant
  const userText = rawUserText || '（实时语音播报）'
  const assistantText = rawAssistantText || '（已接收语音）'

  const previous = sessionPersistenceQueues.get(sessionId) ?? Promise.resolve()
  let committed = false
  const next = previous
    .catch(() => {})
    .then(async () => {
      const lease = await acquireIdleSessionPersistLease(sessionId)
      if (!lease) return
      try {
        const existing = getSessionById(sessionId)
        if (!existing) return
        const owner = resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId)
        if (owner !== 'unassigned_v1' && owner !== 'core_v1') return
        patchMainSessionMetadataFields(sessionId, {
          set: {
            [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: HBS_HARNESS_CORE_SESSION_PROFILE,
          },
          remove: [PROVISIONAL_SESSION_METADATA_KEY],
        })
        const userMessageId = `live-user-${randomUUID()}`
        const assistantMessageId = `live-assistant-${randomUUID()}`
        const validatedVoiceTurn = rawValidatedVoiceTurn
          ? {
              ...rawValidatedVoiceTurn,
              ...(syntheticUserPlaceholder ? { syntheticUserPlaceholder: true } : {}),
              ...(syntheticAssistantPlaceholder ? { syntheticAssistantPlaceholder: true } : {}),
            }
          : null
        const baseUserMeta = createHbsHarnessCoreUserMetadata({
          displayContent: userText,
          userMessageId,
        })
        const baseAssistantMeta = createHbsHarnessCoreAssistantMetadata({
          userMessageId,
          backendType: 'native_agent',
          modelId: input.modelId,
          modelLabel: input.modelId,
          providerLabel: input.providerLabel,
        })
        const core = createHarnessCore({
          storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
          compactor: null,
          model: {
            async *stream() {
              yield { type: 'text_delta', delta: assistantText }
              yield { type: 'done' }
            },
          },
        })
        for await (const event of core.runTurn({
          sessionId,
          message: [{ type: 'text', text: userText }],
          inputMessageId: userMessageId,
          assistantMessageId,
          metadata: validatedVoiceTurn
            ? Object.freeze({
                ...baseUserMeta,
                [LIVE_VOICE_CALL_TURN_METADATA_KEY]: Object.freeze({ ...validatedVoiceTurn }) as unknown as JsonObject,
              })
            : baseUserMeta,
          assistantMetadata: validatedVoiceTurn
            ? Object.freeze({
                ...baseAssistantMeta,
                [LIVE_VOICE_CALL_TURN_METADATA_KEY]: Object.freeze({ ...validatedVoiceTurn }) as unknown as JsonObject,
              })
            : baseAssistantMeta,
        })) {
          if (event.type === 'turn_completed') {
            committed = true
          }
        }
      } finally {
        lease.release()
      }
    })
  sessionPersistenceQueues.set(sessionId, next)
  try {
    await next
  } finally {
    if (sessionPersistenceQueues.get(sessionId) === next) {
      sessionPersistenceQueues.delete(sessionId)
    }
  }
  return committed
}

async function emitEndedAfterPersistence(emit:(event:LiveVoiceEventDto)=>void, callId:string, writes:Promise<void>[], detail?:string) {
  const endedAt=Date.now()
  await Promise.allSettled(writes)
  emit({type:'status',callId,status:'ended',endedAt,...(detail ? {detail} : {})})
}

function formatSessionTaskUpdateMessage(update: LiveVoiceSessionUpdate): string {
  const header = `[SESSION_TASK_UPDATE kind=${update.kind} status=${update.status}]`
  const guidance = update.kind === 'approval'
    ? 'Briefly inform the user in 1 sentence that an action in the chat view is waiting for their permission approval.'
    : update.kind === 'question'
      ? 'Briefly summarize the pending clarification question so the user can answer in the chat view or by voice.'
      : 'Summarize this session task update naturally in 1-2 spoken sentences in first person without reading raw markdown or code symbols, or call `remain_silent` if no spoken interruption is needed.'
  return `${header}\n${update.summary.trim()}\n(${guidance})`
}

function inferLiveProviderFromModel(model: string | undefined): LiveVoiceProviderId | undefined {
  const normalized = model?.trim().toLowerCase()
  if (!normalized) return undefined
  if (normalized.includes('gemini-')) return 'google'
  if (normalized.includes('gpt-realtime')) return 'openai'
  return undefined
}

function resamplePcm16MonoBase64(pcmBase64: string, fromRate: number, toRate: number): string {
  if (!pcmBase64 || fromRate <= 0 || toRate <= 0 || fromRate === toRate) return pcmBase64
  const raw = Buffer.from(pcmBase64, 'base64')
  const sampleCount = Math.floor(raw.length / 2)
  if (sampleCount === 0) return pcmBase64
  const ratio = fromRate / toRate
  const outputCount = Math.max(1, Math.round(sampleCount / ratio))
  const out = Buffer.allocUnsafe(outputCount * 2)
  for (let i = 0; i < outputCount; i += 1) {
    const srcPos = i * ratio
    const idx0 = Math.min(sampleCount - 1, Math.floor(srcPos))
    const idx1 = Math.min(sampleCount - 1, idx0 + 1)
    const frac = srcPos - idx0
    const s0 = raw.readInt16LE(idx0 * 2)
    const s1 = raw.readInt16LE(idx1 * 2)
    const interpolated = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)))
    out.writeInt16LE(interpolated, i * 2)
  }
  return out.toString('base64')
}

export function buildOrderedLiveChannels(input: {
  explicitProvider?: LiveVoiceProviderId | undefined
  execution: LiveVoiceExecutionPreference | SpeechToTextExecutionPreference
  preferredChannelId?: string | undefined
  activeApiProvider?: string | undefined
}): string[] {
  const target = input.explicitProvider ?? (input.execution === 'auto' || input.execution === 'off' ? undefined : input.execution)
  const preferred = !input.explicitProvider && typeof input.preferredChannelId === 'string' && input.preferredChannelId.trim()
    ? input.preferredChannelId.trim()
    : undefined
  const withPreferred = (defaults: readonly string[]): string[] => {
    if (!preferred) return [...defaults]
    return [preferred, ...defaults.filter((id) => id !== preferred)]
  }
  if (target === 'google') return withPreferred(['google-vertex', 'google'])
  if (target === 'openai') return withPreferred(['openai'])
  if (target === 'deepseek') return []

  const ordered: string[] = []
  const push = (...ids: string[]) => {
    for (const id of ids) {
      if (!ordered.includes(id)) ordered.push(id)
    }
  }
  if (input.activeApiProvider === 'openai' || input.activeApiProvider === 'openai-responses') {
    push('openai')
  }
  // Always prioritize google-vertex ahead of google!
  push('google-vertex', 'google', 'openai')
  return ordered
}

function providerDisplayLabel(channelId: string): string {
  if (channelId === GOOGLE_VERTEX_PROVIDER_ID) return 'Google Vertex AI Live'
  if (channelId === 'google') return 'Google Gemini Live'
  return 'OpenAI Realtime'
}

export class LiveVoiceSessionManager {
  private readonly sessions = new Map<string, ActiveLiveSession>()

  private starting = 0
  pushSessionUpdate(sessionId:string,update:LiveVoiceSessionUpdate) {
    for (const session of this.sessions.values()) {
      if (session.sessionId === sessionId && session.conversational) session.pushSessionUpdate(update)
    }
  }

  conversationSessions() {
    return [...this.sessions.values()].flatMap(call => call.sessionId && call.conversational ? [call.sessionId] : [])
  }

  hasSessionCall(sessionId: string) {
    return this.conversationSessions().includes(sessionId)
  }

  hasActiveCall() { return this.starting > 0 || this.sessions.size > 0 }

  async startSession(
    rawRequest: unknown,
    deps: LiveVoiceSessionDependencies = {},
  ): Promise<LiveVoiceStartResultDto> {
    if (isAppShutdownCommitted()) return { ok: false, reasonCode: 'host_shutting_down', error: '应用正在退出。' }
    this.starting++
    const attempt = {}
    const releaseActivity = registerAppShutdownActivity(sink => sink.operation(attempt))
    try {
      const result = await this.connectSession(rawRequest, deps, releaseActivity)
      if (!result.ok) releaseActivity()
      return result
    } catch (error) {
      releaseActivity()
      throw error
    } finally { this.starting-- }
  }

  private async connectSession(rawRequest: unknown, deps: LiveVoiceSessionDependencies, releaseActivity: () => void): Promise<LiveVoiceStartResultDto> {
    const request: Partial<LiveVoiceStartRequestDto> = isRecord(rawRequest) ? rawRequest : {}
    const isDictation = request.mode === 'dictation'
    let explicitProvider: LiveVoiceProviderId | undefined
    if (request.provider !== undefined) {
      if (!isLiveVoiceProviderId(request.provider)) {
        return {
          ok: false,
          reasonCode: 'live_voice_provider_invalid',
          error: 'Live 实时语音渠道参数无效。',
        }
      }
      explicitProvider = request.provider
    }
    const explicitModel = typeof request.model === 'string' && request.model.trim()
      ? request.model.trim()
      : undefined
    if (!explicitProvider && explicitModel) {
      explicitProvider = inferLiveProviderFromModel(explicitModel)
    }

    const config = deps.configSnapshot ?? loadConfig()
    const sessionId = typeof request.sessionId === 'string' && request.sessionId.trim()
      ? request.sessionId.trim()
      : undefined
    let sessionMeta: Record<string, unknown> | null = null
    if (sessionId) {
      try {
        sessionMeta = (deps.readSessionMetadata ?? getSessionMetadata)(sessionId)
      } catch {
        sessionMeta = null
      }
    }

    const effectiveExecution: LiveVoiceExecutionPreference | SpeechToTextExecutionPreference = isDictation
      ? resolveSpeechToTextExecutionPreference(
          normalizeSpeechToTextExecutionPreference(
            inheritSessionSpeechToTextExecution(
              sessionMeta,
              config.agentProfiles ?? [],
              config.voiceSettings?.speechToText?.execution,
            ),
          ) ?? config.voiceSettings?.speechToText?.execution,
          'auto',
        )
      : resolveLiveVoiceExecutionPreference(
          normalizeLiveVoiceExecutionPreference(
            inheritSessionLiveVoiceExecution(
              sessionMeta,
              config.agentProfiles ?? [],
              config.voiceSettings?.live?.execution,
            ),
          ) ?? config.voiceSettings?.live?.execution,
          'auto',
        )
    if ((isDictation || (!explicitProvider && !explicitModel)) && effectiveExecution === 'off') {
      return {
        ok: false,
        reasonCode: isDictation ? 'speech_to_text_disabled' : 'live_voice_disabled',
        error: isDictation
          ? '语音转文字（STT）已在「能力路由 › 语音」中关闭。'
          : '实时语音通话（Live）已在「能力路由 › 语音」中关闭。',
      }
    }

    const useAutoModelDefaults = effectiveExecution === 'auto'
    const configuredGoogleSttModel = useAutoModelDefaults
      ? DEFAULT_GOOGLE_STT_MODEL
      : normalizeModalityModelId(
          config.voiceSettings?.speechToText?.googleModel,
          DEFAULT_GOOGLE_STT_MODEL,
        )
    const configuredGoogleLiveModel = useAutoModelDefaults
      ? DEFAULT_GOOGLE_LIVE_MODEL
      : normalizeModalityModelId(
          config.voiceSettings?.live?.googleModel,
          DEFAULT_GOOGLE_LIVE_MODEL,
        )
    const liveDictationGoogleModel = /live/iu.test(configuredGoogleSttModel)
      ? configuredGoogleSttModel
      : toGoogleLiveTranscribeModel(configuredGoogleSttModel) ?? configuredGoogleLiveModel
    const resolvedExplicitGoogleModel = explicitModel && isDictation
      ? toGoogleLiveTranscribeModel(explicitModel) ?? explicitModel
      : explicitModel
    const googleModel = resolvedExplicitGoogleModel && (explicitProvider === 'google' || explicitProvider === undefined)
      ? resolvedExplicitGoogleModel
      : isDictation
        ? liveDictationGoogleModel
        : configuredGoogleLiveModel

    const activeRoute = sessionMeta && isRecord(sessionMeta.sessionExecutionRouteV1)
      && typeof sessionMeta.sessionExecutionRouteV1.apiProvider === 'string'
      ? sessionMeta.sessionExecutionRouteV1.apiProvider.trim().toLowerCase()
      : typeof sessionMeta?.apiProvider === 'string'
        ? sessionMeta.apiProvider.trim().toLowerCase()
        : undefined

    const preferredChannelId = effectiveExecution === 'auto'
      ? undefined
      : isDictation
        ? config.voiceSettings?.speechToText?.channelId
        : config.voiceSettings?.live?.channelId
    const voiceChoice = await resolveCallVoice(request.voice, config, isDictation ? null : sessionMeta, 'live', request.sessionId)
    const candidateIds = buildOrderedLiveChannels({
      explicitProvider,
      execution: effectiveExecution,
      preferredChannelId,
      activeApiProvider: activeRoute,
    })
    const candidates = configuredCallChannels(config, candidateIds, request.provider || isDictation ? undefined : voiceChoice.family,
      voiceChoice.commonChannel ?? preferredChannelId, ch => isDictation
        ? ch.endpoint.supportsStreamingStt && Boolean(ch.endpoint.realtimeWsUrl)
        : ch.endpoint.supportsLiveVoice)

    // Reject incompatible saved or explicit models before superseding the active call.
    if (!isDictation && isGeminiTranscribe1Model(googleModel) && candidates.some(ch => ch.providerId === 'google')) {
      return { ok: false, reasonCode: 'live_voice_unsupported_model', error: 'Gemini Transcribe 1 仅用于语音转写。语音通话请使用对话模型。' }
    }
    const configuredChannels = candidates.filter(ch => ch.channelId === 'openai'
      || supportsLiveModelForChannel(ch.channelId, googleModel))
    if (!configuredChannels.length && candidates.length) {
      return {
        ok: false,
        reasonCode: 'live_voice_unsupported_model',
        error: supportsLiveModelForChannel('google', googleModel)
          ? '请为 Gemini Live 1 配置 Gemini API 渠道。'
          : 'Gemini Live Duplex 1 需要 Live Interactions，当前语音通话尚不支持。请选择 Gemini Live 1。',
      }
    }

    if (configuredChannels.length === 0) {
      return {
        ok: false,
        reasonCode: isDictation ? 'streaming_stt_no_channel_configured' : 'live_voice_no_channel_configured',
        error: isDictation
          ? '当前所选语音识别渠道不支持实时流式传输，已回退非流式识别。'
          : '未找到支持 Live 实时语音的渠道，请在「模型与渠道」中配置 Google Vertex AI、Gemini API 或 OpenAI 官方密钥。',
      }
    }

    // A late mic acquisition must not hang up the active call or another composer's capture.
    if (!isDictation) await this.shutdownAll('superseded_by_new_call')

    const workspacePath = !isDictation && typeof request.workspacePath === 'string' && request.workspacePath.trim()
      && fs.existsSync(request.workspacePath.trim())
      ? request.workspacePath.trim()
      : undefined
    let hasWebSearch = false
    if (!isDictation) {
      try {
        hasWebSearch = isRuntimeWebSearchProviderEnabled(loadRuntimeWebSearchProviderSettingsFromConfig())
      } catch {
        hasWebSearch = false
      }
    }
    const routeHint: LiveVoiceSessionAgentRouteHint | undefined = isRecord(request.sessionAgentRoute)
      ? {
          ...(typeof request.sessionAgentRoute.apiProvider === 'string' && request.sessionAgentRoute.apiProvider.trim()
            ? { apiProvider: request.sessionAgentRoute.apiProvider.trim() }
            : {}),
          ...(typeof request.sessionAgentRoute.model === 'string' && request.sessionAgentRoute.model.trim()
            ? { model: request.sessionAgentRoute.model.trim() }
            : {}),
          ...(typeof request.sessionAgentRoute.modelLabel === 'string' && request.sessionAgentRoute.modelLabel.trim()
            ? { modelLabel: request.sessionAgentRoute.modelLabel.trim() }
            : {}),
          ...(typeof request.sessionAgentRoute.providerLabel === 'string' && request.sessionAgentRoute.providerLabel.trim()
            ? { providerLabel: request.sessionAgentRoute.providerLabel.trim() }
            : {}),
          ...(typeof request.sessionAgentRoute.thinkingTier === 'string' && request.sessionAgentRoute.thinkingTier.trim()
            ? { thinkingTier: request.sessionAgentRoute.thinkingTier.trim() }
            : {}),
        }
      : undefined

    const hasSessionAgent = !isDictation && Boolean(sessionId && deps.sessionAgentBridge)
    let startupContext: string | undefined
    if (hasSessionAgent && sessionId && deps.sessionAgentBridge?.readStartupContext) {
      try {
        const rawStartupContext = deps.sessionAgentBridge.readStartupContext(sessionId)?.trim()
        if (rawStartupContext) {
          startupContext = rawStartupContext
        }
      } catch {
        startupContext = undefined
      }
    }

    const continuationContext = startupContext
    const openingMessage = hasSessionAgent && typeof request.openingMessage === 'string' ? request.openingMessage.trim() : ''
    if (openingMessage) startupContext = [startupContext, 'You initiated this call. Greet the user now with these opening words:', openingMessage].filter(Boolean).join('\n')
    const toolDeclarations = isDictation || deps.disableTools
      ? []
      : buildLiveToolDeclarations({
          hasWorkspace: Boolean(workspacePath),
          hasWebSearch,
          hasSessionAgent,
        })

    const configuredLanguage = resolveVoiceRecognitionLanguage(
      config.voiceSettings?.speechToText?.recognitionLanguage,
      DEFAULT_VOICE_RECOGNITION_LANGUAGE,
    )
    const dictationLanguageHint = configuredLanguage !== 'auto' ? configuredLanguage : undefined
    const transcriptionLanguage = toIso6391VoiceLanguageCode(dictationLanguageHint)
    const stt = config.voiceSettings?.speechToText
    const location = isDictation && !request.privateInput && request.workspacePath !== undefined
      ? dictationLocation(sessionId, request.workspacePath) : undefined
    const normalizedVocabulary = (location?.allowed
      ? dictationVocabulary(stt, location.workspacePath, sessionId)
      : request.privateInput || location ? [] : normalizeVoiceVocabularyList(stt?.vocabulary)).slice(0, 1_000)
    const vocabularyHint = formatVoiceVocabularyHint(normalizedVocabulary)

    const systemPrompt = isDictation
      ? [
          'Transcribe the user audio accurately. Keep assistant audio and text responses completely silent.',
          ...(dictationLanguageHint ? [`Primary spoken language hint: ${dictationLanguageHint}.`] : []),
          ...(vocabularyHint ? [`Preferred domain vocabulary / spelling hint: ${vocabularyHint}.`] : []),
        ].join(' ')
      : [hasSessionAgent && sessionId && deps.sessionAgentBridge?.readVoicePersona?.(sessionId) || 'You are HongBaoShu (鸿宝书) in live voice conversation.',
        DEFAULT_LIVE_SYSTEM_PROMPT, typeof request.systemPrompt === 'string' && request.systemPrompt.trim()].filter(Boolean).join('\n\n')

    const configuredOpenaiSttModel = useAutoModelDefaults
      ? DEFAULT_OPENAI_STT_MODEL
      : normalizeModalityModelId(
          config.voiceSettings?.speechToText?.openaiModel,
          DEFAULT_OPENAI_STT_MODEL,
        )
    const openaiModel = explicitModel && (explicitProvider === 'openai' || explicitProvider === undefined)
      ? explicitModel
      : isDictation ? configuredOpenaiSttModel
        : useAutoModelDefaults ? DEFAULT_OPENAI_LIVE_MODEL
          : normalizeModalityModelId(config.voiceSettings?.live?.openaiModel, DEFAULT_OPENAI_LIVE_MODEL)

    const googleVoice = normalizeVoiceOptionId(
      voiceChoice.forProvider('google') ?? config.voiceSettings?.live?.googleVoice ?? config.voiceSettings?.textToSpeech?.googleVoice,
      DEFAULT_GOOGLE_TTS_VOICE,
    )
    const openaiVoice = normalizeVoiceOptionId(
      voiceChoice.forProvider('openai') ?? config.voiceSettings?.live?.openaiVoice ?? config.voiceSettings?.textToSpeech?.openaiVoice,
      DEFAULT_OPENAI_TTS_VOICE,
    )

    const rawFetch = deps.fetchImpl ?? resolveProviderHostFetch()
    const connectWebSocket = deps.connectWebSocket ?? connectElectronVoiceWebSocket
    const baseExecuteTool = deps.executeTool ?? defaultExecuteLiveTool
    const executeTool: LiveVoiceToolExecutor = async (toolName, args, context) => {
      if (toolName === 'recall_session_history') {
        if (!hasSessionAgent || !sessionId || !deps.sessionAgentBridge?.recallHistory) {
          return { ok: false, error: '当前通话未关联可读取的会话历史。' }
        }
        return { ok: true, excerpts: deps.sessionAgentBridge.recallHistory(sessionId, args) }
      }
      if (toolName === REMAIN_SILENT_TOOL_NAME) {
        return { ok: true, silent: true }
      }
      if (toolName === DELEGATE_TO_SESSION_AGENT_TOOL_NAME && deps.sessionAgentBridge) {
        const targetSessionId = context.sessionId?.trim() ?? ''
        if (!targetSessionId) {
          return { ok: false, error: 'No active chat session is bound to this voice call.' }
        }
        const delegatedRequest = typeof args.request === 'string' ? args.request.trim() : ''
        if (!delegatedRequest) {
          return { ok: false, error: 'request is required' }
        }
        const outcome = await deps.sessionAgentBridge.delegateTask({
          sessionId: targetSessionId,
          request: delegatedRequest,
          callId:context.callId, deliverToChat:args.deliverToChat===true,
          routeHint,
        })
        return { ...outcome }
      }
      if (toolName === CANCEL_SESSION_TASK_TOOL_NAME && deps.sessionAgentBridge) {
        const targetSessionId = context.sessionId?.trim() ?? ''
        if (!targetSessionId) {
          return { ok: false, stopped: false, error: 'No active chat session is bound to this voice call.' }
        }
        const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
        const outcome = await deps.sessionAgentBridge.cancelTask({
          sessionId: targetSessionId,
          reason,
        })
        return { ...outcome }
      }
      return await baseExecuteTool(toolName, args, context)
    }
    const persistTurn: PersistLiveVoiceTurnFn = isDictation
      ? async () => false
      : (deps.persistTurn ?? defaultPersistLiveVoiceTurn)
    const userSpeechBoundary = (callId: string) => {
      const active = this.sessions.get(callId)
      if (!active || !sessionId || !hasSessionAgent) return
      try {
        deps.sessionAgentBridge?.receiveAttention?.(sessionId, (summary, images) => {
          active.pushSessionUpdate({ kind:'chat', status:'idle', summary, triggerVoiceResponse:false,
            images: images.map(data => ({mimeType:'image/jpeg',data})) })
        })
      } catch(error) { console.warn('[LiveVoice] Pending attention:',error) }
    }
    const emitEvent = (event: LiveVoiceEventDto) => {
      if (sessionId && (event.type === 'turn_sealed' || event.type === 'turn_persisted')) {
        try { deps.sessionAgentBridge?.observeTranscript?.(sessionId, event) }
        catch (error) { console.warn('[LiveVoice] Transcript checkpoint:', error) }
      }
      deps.onEvent?.(event)
    }
    const secrets = configuredChannels.flatMap(collectVoiceChannelSecrets)

    let lastError = '无法建立 Live 实时语音连接。'
    let lastReasonCode = 'live_voice_connect_failed'
    const recovery: ModalityCredentialRecovery = {}
    for (const channel of configuredChannels) {
      const preset = channel.channelId === 'openai' ? openaiModel : googleModel
      const admission = providerAdmission(channel.channelId, channel.providerConfig)
      const operation = isDictation ? channel.channelId === 'openai' ? 'stt' : 'stt-stream' : 'live'
      const model = !explicitModel && useAutoModelDefaults ? admission.resolve(operation, preset) : preset
      const policy = admission.decide(model, operation)
      const transcriptionModel = isDictation ? model : admission.resolve('stt', DEFAULT_OPENAI_STT_MODEL)
      if (!policy.available || (!explicitModel && effectiveExecution === 'auto' && !policy.automatic)) continue
      if (channel.channelId === 'openai' && !isDictation) {
        if (!supportsLiveModelForChannel(channel.channelId, model)) {
          lastReasonCode = 'live_voice_unsupported_model'
          lastError = '请选择可用于双向通话的模型。'
          continue
        }
        const transcription = admission.decide(transcriptionModel, 'stt')
        if (!transcription.automatic) {
          lastReasonCode = 'live_transcription_unavailable'
          lastError = `OpenAI 通话需要自动使用 ${transcriptionModel} 转写，请检查该模型的启用范围和自动匹配设置。`
          continue
        }
      }
      const excluded: string[] = []
      while (true) {
        const credential = selectTranscriptionCredential(channel, model, sessionId, excluded, recovery)
        if (!credential) break
        if ('reasonCode' in credential) {
          if (preferredChannelId === GOOGLE_VERTEX_PROVIDER_ID) return { ok: false, ...credential }
          lastReasonCode = credential.reasonCode
          lastError = credential.error
          break
        }
        excluded.push(credential.credentialId)
        let detachSessionUpdates: (() => void) | undefined
        let connected = false
        const cleanupSessionObserver = () => {
          if (connected) releaseActivity()
          const fn = detachSessionUpdates
          detachSessionUpdates = undefined
          fn?.()
        }
        try {
          const active = channel.channelId === 'openai'
            ? await this.connectOpenAILive({
                continuationContext,
                readCallHistory: sessionId && deps.sessionAgentBridge?.recallHistory
                  ? callId => deps.sessionAgentBridge!.recallHistory!(sessionId, {}, callId)
                  : undefined,
                credential,
                model,
                transcriptionModel,
                transcriptionLanguage: isDictation ? transcriptionLanguage : undefined,
                transcriptionPrompt: vocabularyHint,
                dictationOnly: isDictation,
                speakFirst: Boolean(openingMessage),
                voice: openaiVoice,
                systemPrompt,
                startupContext,
                sessionId,
                workspacePath,
                toolDeclarations,
                connectWebSocket,
                executeTool,
                persistTurn,
                emitEvent,
                userSpeechBoundary,
                onCleanup: cleanupSessionObserver,
              })
            : await this.connectGoogleLive({
                channelId: channel.channelId === GOOGLE_VERTEX_PROVIDER_ID ? 'google-vertex' : 'google',
                credential,
                model,
                dictationOnly: isDictation,
                dictationLanguageCode: isDictation || /transcribe-live/iu.test(googleModel)
                  ? dictationLanguageHint
                  : undefined,
                customVocabulary: normalizedVocabulary.length > 0 ? normalizedVocabulary : undefined,
                speakFirst: Boolean(openingMessage),
                voice: googleVoice,
                systemPrompt,
                startupContext,
                sessionId,
                workspacePath,
                toolDeclarations,
                rawFetch,
                connectWebSocket,
                executeTool,
                persistTurn,
                emitEvent,
                userSpeechBoundary,
                onCleanup: cleanupSessionObserver,
              })
          connected = true
          this.sessions.set(active.callId, active)
          active.emit({ type: 'status', callId: active.callId, status: 'listening' })
          if (hasSessionAgent && sessionId && deps.sessionAgentBridge) {
            try {
              const initialStatus = deps.sessionAgentBridge.getInitialTaskStatus?.(sessionId)
              if (initialStatus && initialStatus !== 'idle') {
                active.emit({
                  type: 'delegation_status',
                  callId: active.callId,
                  sessionId,
                  status: initialStatus,
                })
              }
            } catch {
              // Ignore non-fatal status inspection failure.
            }
            if (deps.sessionAgentBridge.subscribeSessionUpdates) {
              try {
                detachSessionUpdates = deps.sessionAgentBridge.subscribeSessionUpdates(
                  sessionId,
                  (update) => {
                    active.pushSessionUpdate(update)
                  },
                )
              } catch {
                detachSessionUpdates = undefined
              }
            }
          }
          return {
            ok: true,
            callId: active.callId,
            provider: active.provider,
            channelId: active.channelId,
            model: active.model,
            voice: active.voice,
            inputSampleRate: active.inputSampleRate,
            outputSampleRate: active.outputSampleRate,
            recordingScope: resolveLiveVoiceRecordingScope(
              config.voiceSettings?.live?.recordingScope,
              DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
            ),
            recordingMode: resolveLiveVoiceRecordingMode(
              config.voiceSettings?.live?.recordingMode,
              DEFAULT_LIVE_VOICE_RECORDING_MODE,
            ),
          }
        } catch (err) {
          cleanupSessionObserver()
          const rawMsg = err instanceof Error ? err.message : String(err)
          lastReasonCode = 'live_voice_connect_failed'
          lastError = redactModalitySecret(rawMsg, secrets)
        }
      }
    }

    return {
      ok: false,
      reasonCode: lastReasonCode,
      ...recovery,
      error: lastError,
    }
  }

  sendAudioChunk(rawPayload: unknown): boolean {
    if (!isRecord(rawPayload)) return false
    const payload = rawPayload as Partial<LiveVoiceAudioChunkDto>
    const callId = typeof payload.callId === 'string' ? payload.callId : ''
    const pcmBase64 = typeof payload.pcmBase64 === 'string' ? payload.pcmBase64 : ''
    if (!callId || !pcmBase64) return false
    const active = this.sessions.get(callId)
    if (!active) return false
    const rate = typeof payload.sampleRate === 'number' && Number.isFinite(payload.sampleRate)
      ? payload.sampleRate : active.inputSampleRate
    if (active.dictation) {
      active.dictation.send(first => active.sendAudioChunk(pcmBase64, rate, first))
      return active.dictation.accepting
    }
    active.sendAudioChunk(pcmBase64, rate)
    return true
  }

  finishDictation(callId: string): Promise<DictationFinishResult> {
    const active = this.sessions.get(callId)
    if (!active?.dictation) return Promise.resolve({ status: 'unknown', reason: 'not_active', text: '' })
    return active.dictation.finish(active.sendAudioStreamEnd)
  }

  sendAudioStreamEnd(callId: string): boolean {
    const active = this.sessions.get(callId)
    if (!active) return false
    if (active.dictation) void this.finishDictation(callId)
    else active.sendAudioStreamEnd()
    return true
  }

  interruptSession(callId: string): boolean {
    const active = this.sessions.get(callId)
    if (!active) return false
    active.interrupt()
    return true
  }

  async stopSession(callId: string,reason='user_hangup'): Promise<boolean> {
    const active = this.sessions.get(callId)
    if (!active) return false
    this.sessions.delete(callId)
    // A delegated chat task can hold the SQLite session lease while waiting for approval.
    // Let the renderer release its microphone on the existing 300 ms UI deadline. The
    // durable close continues and emits 'ended' only after every buffered turn settles.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        active.flushAndClose(reason),
        new Promise<void>(resolve => { timer = setTimeout(resolve,300) }),
      ])
    } finally { clearTimeout(timer) }
    return true
  }

  async shutdownAll(reason = 'shutdown'): Promise<void> {
    const activeList = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled(activeList.map((item) => item.flushAndClose(reason)))
  }

  private async connectGoogleLive(input: {
    channelId: 'google-vertex' | 'google'
    credential: VoiceCredentialAttempt
    model: string
    dictationOnly?: boolean | undefined
    dictationLanguageCode?: string | undefined
    customVocabulary?: readonly string[] | undefined
    voice: string
    userSpeechBoundary: (callId:string)=>void
    systemPrompt: string
    speakFirst?: boolean
    startupContext?: string | undefined
    sessionId?: string | undefined
    workspacePath?: string | undefined
    toolDeclarations: readonly LiveToolDeclaration[]
    rawFetch: typeof fetch
    connectWebSocket: ConnectVoiceWebSocket
    executeTool: LiveVoiceToolExecutor
    persistTurn: PersistLiveVoiceTurnFn
    emitEvent: (event: LiveVoiceEventDto) => void
    onCleanup?: (() => void) | undefined
  }): Promise<ActiveLiveSession> {
    const wsUrl = input.credential.endpoint.realtimeWsUrl
    if (!wsUrl) {
      throw new Error(`${input.channelId} Live WebSocket endpoint is unavailable.`)
    }
    const bareModel = stripGoogleModelPrefix(input.model)
    const normalizedBareModel = bareModel.toLowerCase()
    const isTranscribeLiveModel = normalizedBareModel.includes('transcribe-live')
    const supportsFunctionScheduling = normalizedBareModel !== 'gemini-3.8-live-extended-thinking'
    let headers: Record<string, string>
    let setupModelResource: string

    if (input.channelId === GOOGLE_VERTEX_PROVIDER_ID) {
      const minted = await mintGoogleVertexAuthHeaders(
        input.credential.apiKey,
        input.credential.effectiveBaseUrl,
        input.rawFetch,
      )
      headers = { ...minted.headers }
      setupModelResource = `projects/${minted.projectId}/locations/${minted.location}/publishers/google/models/${bareModel}`
    } else {
      headers = { 'x-goog-api-key': input.credential.apiKey }
      setupModelResource = `models/${bareModel}`
    }

    const callId = `live-${randomUUID()}`
    const dictation = input.dictationOnly ? new LiveDictationStream({
      callId, emit: input.emitEvent, provider: input.channelId, model: bareModel, sessionId: input.sessionId,
    }) : undefined
    const callStartedAt = Date.now()
    const channelBadge = [providerDisplayLabel(input.channelId), bareModel, input.voice]
      .filter(Boolean)
      .join(' · ')
    let nextTurnIndex = 0
    let closed = false
    let callTurnsCommitted = false
    let hangupRequested = false
    let hangupReason: string | undefined
    let activeModelTurn = false
    let lastInteractionStatus: string | undefined
    let currentTurnDelegated = false
    let observedUserSpeech = false
    let currentGoogleTurnAutonomous = false
    let startupContextInjected = false
    let hangupSettleTimer: ReturnType<typeof setTimeout> | undefined
    let lastGoogleTransportError: string | undefined
    let currentUserText = ''
    let currentAssistantText = ''
    const bufferedGoogleTurns: Array<{
      readonly turnIndex: number
      readonly userText: string
      readonly assistantText: string
      readonly delegated: boolean
      readonly autonomous: boolean
    }> = []
    const pendingContextUpdates: string[] = []
    const googleToolResults = new Map<string, Promise<Record<string, unknown>>>()
    const cancelledToolCallIds = new Set<string>()
    const inFlightGoogleToolCalls = new Map<string, { readonly toolName: string; readonly controller: AbortController }>()
    const pendingPersistPromises: Promise<void>[] = []

    const abortAllInFlightGoogleToolCalls = () => {
      for (const active of inFlightGoogleToolCalls.values()) {
        active.controller.abort()
      }
      inFlightGoogleToolCalls.clear()
    }

    const awaitToolExecution = (
      promise: Promise<Record<string, unknown>>,
      signal: AbortSignal,
    ): Promise<Record<string, unknown> | null> => {
      if (signal.aborted) return Promise.resolve(null)
      return new Promise((resolve, reject) => {
        const onAbort = () => resolve(null)
        signal.addEventListener('abort', onAbort, { once: true })
        promise.then(
          (value) => {
            signal.removeEventListener('abort', onAbort)
            resolve(value)
          },
          (err) => {
            signal.removeEventListener('abort', onAbort)
            if (signal.aborted) {
              resolve(null)
            } else {
              reject(err)
            }
          },
        )
      })
    }

    const clearHangupTimer = () => {
      if (hangupSettleTimer) {
        clearTimeout(hangupSettleTimer)
        hangupSettleTimer = undefined
      }
    }

    const sealBufferedGoogleExchange = () => {
      const u = currentUserText.trim()
      const a = currentAssistantText.trim()
      const wasDelegated = currentTurnDelegated
      const wasAutonomous = currentGoogleTurnAutonomous
      currentUserText = ''
      currentAssistantText = ''
      currentTurnDelegated = false
      currentGoogleTurnAutonomous = false
      if (input.dictationOnly || (!u && !a)) return
      // Reject ambient-noise assistant half-turns unless triggered by a session task update
      if (!u && !wasAutonomous) return
      const turnIndex = nextTurnIndex++
      const autonomous = !u && wasAutonomous
      bufferedGoogleTurns.push({
        turnIndex,
        userText: u,
        assistantText: a,
        delegated: wasDelegated,
        autonomous,
      })
      input.emitEvent({
        type: 'turn_sealed',
        callId,
        turnIndex,
        userText: u,
        assistantText: a,
        ...(wasDelegated ? { delegated: true } : {}),
        ...(autonomous ? { autonomous: true } : {}),
      })
    }

    const commitAllGoogleTurns = () => {
      sealBufferedGoogleExchange()
      if (callTurnsCommitted) return
      callTurnsCommitted = true
      if (!input.sessionId || bufferedGoogleTurns.length === 0) return
      const targetSessionId = input.sessionId
      const turnsToPersist = bufferedGoogleTurns.splice(0)
      const p = (async () => {
        for (const turn of turnsToPersist) {
          const saved = await input
            .persistTurn({
              sessionId: targetSessionId,
              userText: turn.userText,
              assistantText: turn.assistantText,
              modelId: bareModel,
              providerLabel: providerDisplayLabel(input.channelId),
              liveVoiceCallTurn: {
                schemaVersion: 1,
                callId,
                turnIndex: turn.turnIndex,
                callStartedAt,
                channelBadge,
                ...(turn.delegated ? { delegated: true } : {}),
                ...(!turn.userText ? { syntheticUserPlaceholder: true } : {}),
                ...(!turn.assistantText ? { syntheticAssistantPlaceholder: true } : {}),
              },
            })
            .catch(() => false)
          if (saved) {
            input.emitEvent({
              type: 'turn_persisted',
              callId,
              sessionId: targetSessionId,
              turnIndex: turn.turnIndex,
              userText: turn.userText,
              assistantText: turn.assistantText,
            })
          }
        }
      })()
      pendingPersistPromises.push(p)
    }

    const canResume = !input.dictationOnly && !isTranscribeLiveModel
    let resumeHandle: string | undefined
    let goAwayPending = false
    const socketHandle = new LiveVoiceTransport({
      connect: input.connectWebSocket, url: wsUrl, headers, setupTimeout: LIVE_SETUP_TIMEOUT_MS,
      ...(input.channelId === GOOGLE_VERTEX_PROVIDER_ID ? { refreshHeaders: async () =>
        (await mintGoogleVertexAuthHeaders(input.credential.apiKey, input.credential.effectiveBaseUrl, input.rawFetch)).headers } : {}),
    })

    const flushPendingGoogleContextUpdates = () => {
      if (
        closed
        || hangupRequested
        || input.dictationOnly
        || activeModelTurn
        || lastInteractionStatus === 'IN_PROGRESS'
        || pendingContextUpdates.length === 0
      ) {
        return
      }
      const combined = pendingContextUpdates.splice(0).join('\n\n')
      currentGoogleTurnAutonomous = true
      try {
        socketHandle.send(JSON.stringify({
          clientContent: {
            turns: [
              {
                role: 'user',
                parts: [{ text: combined }],
              },
            ],
            turnComplete: true,
          },
        }))
      } catch {
        // Ignore send errors on closed socket.
      }
    }

    const completeGoogleAssistantHangup = () => {
      if (closed) return
      closed = true
      clearHangupTimer()
      abortAllInFlightGoogleToolCalls()
      input.onCleanup?.()
      this.sessions.delete(callId)
      commitAllGoogleTurns()
      input.emitEvent({
        type: 'remote_hangup_requested',
        callId,
        ...(hangupReason ? { reason: hangupReason } : {}),
      })
      socketHandle?.close(1000, 'assistant_hangup')
      void emitEndedAfterPersistence(input.emitEvent,callId,pendingPersistPromises,'assistant_hangup')
    }

    await new Promise<void>((resolveSetup, rejectSetup) => {
      let setupSettled = false
      const timer = setTimeout(() => {
        if (setupSettled) return
        setupSettled = true
        socketHandle?.close(1000, 'setup_timeout')
        rejectSetup(new Error(`${input.channelId} Live WebSocket setup timed out.`))
      }, LIVE_SETUP_TIMEOUT_MS)

      const injectStartupContextOnce = () => {
        if (startupContextInjected || input.dictationOnly || isTranscribeLiveModel || !input.startupContext) return
        startupContextInjected = true
        try {
          socketHandle.send(JSON.stringify({
            clientContent: {
              turns: [
                {
                  role: 'user',
                  parts: [{ text: input.startupContext }],
                },
              ],
              turnComplete: Boolean(input.speakFirst),
            },
          }))
        } catch {
          // Ignore non-fatal context seed error.
        }
      }

      const finishSetup = (err?: Error) => {
        if (setupSettled) return
        setupSettled = true
        clearTimeout(timer)
        if (err) {
          socketHandle.close(1000, 'setup_failed')
          rejectSetup(err)
        } else {
          injectStartupContextOnce()
          resolveSetup()
        }
      }

      socketHandle.open({
        opened: () => {
          try {
            const functionDeclarations = input.toolDeclarations.map((decl) => ({
              name: decl.name,
              description: decl.description,
              behavior: 'NON_BLOCKING',
              parameters: toGoogleProtoFunctionSchema(decl.parameters),
            }))
            socketHandle.sendSetup(JSON.stringify({
              setup: isTranscribeLiveModel
                ? {
                    model: setupModelResource,
                    ...(dictation ? { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } } : {}),
                    generationConfig: {
                      responseModalities: ['TEXT'],
                    },
                    inputAudioTranscription: {
                      languageCodes: toGeminiTranscribeLanguageCodes(input.dictationLanguageCode),
                      ...(input.customVocabulary && input.customVocabulary.length > 0
                        ? { customVocabulary: [...input.customVocabulary] }
                        : {}),
                    },
                  }
                : {
                    model: setupModelResource,
                    ...(dictation ? { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } } : {}),
                    ...(canResume ? { contextWindowCompression: { slidingWindow: {} },
                      sessionResumption: resumeHandle ? { handle: resumeHandle } : {} } : {}),
                    generationConfig: {
                      responseModalities: ['AUDIO'],
                      speechConfig: {
                        voiceConfig: {
                          prebuiltVoiceConfig: { voiceName: input.voice },
                        },
                      },
                      ...(normalizedBareModel === 'gemini-3.8-live-extended-thinking'
                        ? { thinkingConfig: { thinkingLevel: 'LOW' } }
                        : {}),
                    },
                    inputAudioTranscription: input.customVocabulary && input.customVocabulary.length > 0
                      ? { customVocabulary: [...input.customVocabulary] }
                      : {},
                    outputAudioTranscription: {},
                    systemInstruction: {
                      parts: [{ text: input.systemPrompt }],
                    },
                    ...(functionDeclarations.length > 0
                      ? { tools: [{ functionDeclarations }] }
                      : {}),
                  },
            }))
          } catch (sendErr) {
            if (socketHandle.resuming) { socketHandle.fail(String(sendErr)); return }
            finishSetup(sendErr instanceof Error ? sendErr : new Error(String(sendErr)))
          }
        },
        message: (raw) => {
          const textData = decodeWsText(raw)
          if (!textData) return
          let msg: unknown
          try {
            msg = JSON.parse(textData)
          } catch {
            return
          }
          if (!isRecord(msg)) return

          if (isRecord(msg.error)) {
            const detail = typeof msg.error.message === 'string'
              ? msg.error.message
              : `${input.channelId} Live returned an error.`
            if (socketHandle.resuming) { socketHandle.fail(detail); return }
            lastGoogleTransportError = detail
            dictation?.fail('provider_error')
            if (!setupSettled) {
              finishSetup(new Error(detail))
              return
            }
            input.emitEvent({ type: 'status', callId, status: 'error', detail })
            return
          }

          if ('setupComplete' in msg || 'setup_complete' in msg) {
            if (socketHandle.resuming) {
              const wasActiveModelTurn = activeModelTurn
              resumeHandle = undefined
              goAwayPending = false
              lastInteractionStatus = undefined
              activeModelTurn = false
              observedUserSpeech = false
              socketHandle.ready()
              if (wasActiveModelTurn && !hangupRequested) {
                input.emitEvent({ type: 'interrupted', callId })
                input.emitEvent({ type: 'status', callId, status: 'listening' })
              }
              flushPendingGoogleContextUpdates()
            }
            finishSetup()
            return
          }
          if (!setupSettled) {
            finishSetup()
          }

          if (canResume && !closed && !hangupRequested && !socketHandle.resuming) {
            const update = msg.sessionResumptionUpdate ?? msg.session_resumption_update
            if (isRecord(update)) {
              const handle = update.newHandle ?? update.new_handle
              if (update.resumable === false) resumeHandle = undefined
              else if (update.resumable === true && typeof handle === 'string' && handle.trim()) {
                resumeHandle = handle
                // This checkpoint is after the server's outstanding tool exchanges.
                googleToolResults.clear()
              }
            }
            if (msg.goAway || msg.go_away) goAwayPending = true
            if (goAwayPending && resumeHandle) socketHandle.resume()
          }

          const serverContent = isRecord(msg.serverContent)
            ? msg.serverContent
            : isRecord(msg.server_content)
              ? msg.server_content
              : undefined

          if (dictation) {
            if (serverContent) dictation.google(serverContent, isTranscribeLiveModel)
            return
          }

          const rawInteractionStatus = serverContent?.interactionStatus
            ?? serverContent?.interaction_status
            ?? msg.interactionStatus
            ?? msg.interaction_status
          const interactionStatus = typeof rawInteractionStatus === 'string' && rawInteractionStatus.trim()
            ? rawInteractionStatus.trim()
            : undefined
          if (interactionStatus !== undefined) {
            lastInteractionStatus = interactionStatus
          }

          if (serverContent) {
            if (serverContent.interrupted === true && !hangupRequested) {
              observedUserSpeech = false
              activeModelTurn = false
              if (interactionStatus === undefined) {
                lastInteractionStatus = undefined
              }
              if (currentUserText.trim()) {
                input.emitEvent({ type: 'transcript', callId, role: 'user', text: currentUserText.trim(), final: true })
              }
              if (currentAssistantText.trim()) {
                input.emitEvent({ type: 'transcript', callId, role: 'assistant', text: currentAssistantText.trim(), final: true })
              }
              sealBufferedGoogleExchange()
              input.emitEvent({ type: 'interrupted', callId })
              input.emitEvent({ type: 'status', callId, status: 'listening' })
              flushPendingGoogleContextUpdates()
            }

            const interimIn = isRecord(serverContent.interimInputTranscription)
              ? serverContent.interimInputTranscription
              : isRecord(serverContent.interim_input_transcription)
                ? serverContent.interim_input_transcription
                : undefined
            if (!hangupRequested && interimIn && typeof interimIn.text === 'string' && interimIn.text.trim()) {
              if (!observedUserSpeech) { observedUserSpeech=true; input.userSpeechBoundary(callId) }
              const preview = currentUserText ? `${currentUserText}${interimIn.text}` : interimIn.text
              input.emitEvent({ type: 'transcript', callId, role: 'user', text: preview.trim(), final: false })
            }

            const finalIn = isRecord(serverContent.inputTranscription)
              ? serverContent.inputTranscription
              : isRecord(serverContent.input_transcription)
                ? serverContent.input_transcription
                : undefined
            if (finalIn && typeof finalIn.text === 'string' && finalIn.text) {
              if (finalIn.text.trim()) {
                if (!observedUserSpeech && !activeModelTurn) { observedUserSpeech=true; input.userSpeechBoundary(callId) }
                currentGoogleTurnAutonomous = false
              }
              if (isTranscribeLiveModel) {
                const finalizedSegment = `${currentUserText}${finalIn.text}`.trim()
                currentUserText = ''
                if (finalizedSegment) {
                  input.emitEvent({
                    type: 'transcript',
                    callId,
                    role: 'user',
                    text: finalizedSegment,
                    final: true,
                  })
                }
              } else {
                currentUserText += finalIn.text
                input.emitEvent({
                  type: 'transcript',
                  callId,
                  role: 'user',
                  text: currentUserText.trim(),
                  final: false,
                })
              }
            }

            const outTrans = !input.dictationOnly
              ? (isRecord(serverContent.outputTranscription)
                  ? serverContent.outputTranscription
                  : isRecord(serverContent.output_transcription)
                    ? serverContent.output_transcription
                    : undefined)
              : undefined
            if (outTrans && typeof outTrans.text === 'string' && outTrans.text) {
              activeModelTurn = true
              currentAssistantText += outTrans.text
              input.emitEvent({
                type: 'transcript',
                callId,
                role: 'assistant',
                text: currentAssistantText.trim(),
                final: false,
              })
            }

            const modelTurn = !input.dictationOnly
              ? (isRecord(serverContent.modelTurn)
                  ? serverContent.modelTurn
                  : isRecord(serverContent.model_turn)
                    ? serverContent.model_turn
                    : undefined)
              : undefined
            if (modelTurn && Array.isArray(modelTurn.parts)) {
              for (const part of modelTurn.parts) {
                if (!isRecord(part)) continue
                const inline = isRecord(part.inlineData)
                  ? part.inlineData
                  : isRecord(part.inline_data)
                    ? part.inline_data
                    : undefined
                if (inline && typeof inline.data === 'string' && inline.data) {
                  activeModelTurn = true
                  input.emitEvent({ type: 'status', callId, status: 'speaking' })
                  input.emitEvent({
                    type: 'audio_out',
                    callId,
                    pcmBase64: inline.data,
                    sampleRate: GEMINI_LIVE_OUTPUT_SAMPLE_RATE,
                  })
                }
              }
            }

            const turnComplete = serverContent.turnComplete === true || serverContent.turn_complete === true
            if (turnComplete && lastInteractionStatus !== 'IN_PROGRESS') {
              observedUserSpeech = false
              activeModelTurn = false
              if (interactionStatus === undefined) {
                lastInteractionStatus = undefined
              }
              if (currentUserText.trim()) {
                input.emitEvent({ type: 'transcript', callId, role: 'user', text: currentUserText.trim(), final: true })
              }
              if (currentAssistantText.trim()) {
                input.emitEvent({ type: 'transcript', callId, role: 'assistant', text: currentAssistantText.trim(), final: true })
              }
              sealBufferedGoogleExchange()
              if (hangupRequested) {
                completeGoogleAssistantHangup()
                return
              }
              input.emitEvent({ type: 'status', callId, status: 'listening' })
              flushPendingGoogleContextUpdates()
            }
          }

          const toolCallCancellation = isRecord(msg.toolCallCancellation)
            ? msg.toolCallCancellation
            : isRecord(msg.tool_call_cancellation)
              ? msg.tool_call_cancellation
              : undefined
          const cancelledIds = toolCallCancellation && Array.isArray(toolCallCancellation.ids)
            ? toolCallCancellation.ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            : []
          if (cancelledIds.length > 0) {
            for (const cancelledId of cancelledIds) {
              cancelledToolCallIds.add(cancelledId)
              googleToolResults.delete(cancelledId)
              const active = inFlightGoogleToolCalls.get(cancelledId)
              if (active) {
                inFlightGoogleToolCalls.delete(cancelledId)
                active.controller.abort()
                input.emitEvent({
                  type: 'tool_call',
                  callId,
                  callKey: cancelledId,
                  toolName: active.toolName,
                  status: 'failed',
                  summary: 'Tool call cancelled by server.',
                })
              }
            }
          }

          const toolCall = isRecord(msg.toolCall)
            ? msg.toolCall
            : isRecord(msg.tool_call)
              ? msg.tool_call
              : undefined
          const functionCalls = toolCall && Array.isArray(toolCall.functionCalls)
            ? toolCall.functionCalls
            : toolCall && Array.isArray(toolCall.function_calls)
              ? toolCall.function_calls
              : undefined
          if (functionCalls && functionCalls.length > 0) {
            void (async () => {
              const buildGoogleFunctionResponse = (
                id: string,
                name: string,
                responsePayload: Record<string, unknown>,
                scheduling: 'SILENT' | 'WHEN_IDLE',
              ): Record<string, unknown> => ({
                id,
                name,
                response: responsePayload,
                ...(supportsFunctionScheduling ? { scheduling } : {}),
              })
              const responses: Array<Record<string, unknown>> = []
              let sawHangupCall = false
              for (const fc of functionCalls) {
                if (!isRecord(fc) || typeof fc.name !== 'string') continue
                const fcId = typeof fc.id === 'string' ? fc.id : randomUUID()
                if (cancelledToolCallIds.has(fcId)) continue
                if (fc.args !== undefined && !isRecord(fc.args)) {
                  const argErr = 'Invalid tool call arguments: expected a JSON object.'
                  input.emitEvent({
                    type: 'tool_call',
                    callId,
                    callKey: fcId,
                    toolName: fc.name,
                    status: 'running',
                  })
                  input.emitEvent({
                    type: 'tool_call',
                    callId,
                    callKey: fcId,
                    toolName: fc.name,
                    status: 'failed',
                    summary: argErr,
                  })
                  responses.push(buildGoogleFunctionResponse(fcId, fc.name, { error: argErr }, 'WHEN_IDLE'))
                  continue
                }
                const fcArgs = isRecord(fc.args) ? fc.args : {}
                input.emitEvent({
                  type: 'tool_call',
                  callId,
                  callKey: fcId,
                  toolName: fc.name,
                  status: 'running',
                })
                if (fc.name === END_VOICE_CALL_TOOL_NAME) {
                  sawHangupCall = true
                  hangupRequested = true
                  hangupReason = typeof fcArgs.reason === 'string' && fcArgs.reason.trim()
                    ? fcArgs.reason.trim()
                    : 'user_goodbye'
                  input.emitEvent({
                    type: 'tool_call',
                    callId,
                    callKey: fcId,
                    toolName: fc.name,
                    status: 'completed',
                  })
                  responses.push(buildGoogleFunctionResponse(
                    fcId,
                    fc.name,
                    { result: { ok: true, closing: true, reason: hangupReason } },
                    activeModelTurn || Boolean(currentAssistantText.trim()) ? 'SILENT' : 'WHEN_IDLE',
                  ))
                  continue
                }
                const toolAbortController = new AbortController()
                inFlightGoogleToolCalls.set(fcId, { toolName: fc.name, controller: toolAbortController })
                try {
                  let execution = googleToolResults.get(fcId)
                  if (!execution) {
                    execution = input.executeTool(fc.name, fcArgs, {
                      callId,
                      sessionId: input.sessionId,
                      workspacePath: input.workspacePath,
                      signal: toolAbortController.signal,
                    })
                    googleToolResults.set(fcId, execution)
                  }
                  const res = await awaitToolExecution(execution, toolAbortController.signal)
                  if (cancelledToolCallIds.has(fcId) || res === null) {
                    continue
                  }
                  if (fc.name === DELEGATE_TO_SESSION_AGENT_TOOL_NAME && res.ok !== false) {
                    currentTurnDelegated = true
                    if (input.sessionId) {
                      input.emitEvent({
                        type: 'delegation_status',
                        callId,
                        sessionId: input.sessionId,
                        status: 'working',
                      })
                    }
                  } else if (fc.name === CANCEL_SESSION_TASK_TOOL_NAME && res.ok !== false && res.stopped === true) {
                    if (input.sessionId) {
                      input.emitEvent({
                        type: 'delegation_status',
                        callId,
                        sessionId: input.sessionId,
                        status: 'cancelled',
                      })
                    }
                  }
                  input.emitEvent({
                    type: 'tool_call',
                    callId,
                    callKey: fcId,
                    toolName: fc.name,
                    status: res.ok === false ? 'failed' : 'completed',
                  })
                  const scheduling = fc.name === REMAIN_SILENT_TOOL_NAME
                    || (
                      fc.name === DELEGATE_TO_SESSION_AGENT_TOOL_NAME
                      && res.ok !== false
                      && (activeModelTurn || Boolean(currentAssistantText.trim()))
                    )
                    ? 'SILENT'
                    : 'WHEN_IDLE'
                  responses.push(buildGoogleFunctionResponse(fcId, fc.name, { result: res }, scheduling))
                } catch (toolErr) {
                  if (cancelledToolCallIds.has(fcId)) {
                    continue
                  }
                  const errText = toolErr instanceof Error ? toolErr.message : String(toolErr)
                  input.emitEvent({
                    type: 'tool_call',
                    callId,
                    callKey: fcId,
                    toolName: fc.name,
                    status: 'failed',
                    summary: errText,
                  })
                  responses.push(buildGoogleFunctionResponse(fcId, fc.name, { error: errText }, 'WHEN_IDLE'))
                } finally {
                  const current = inFlightGoogleToolCalls.get(fcId)
                  if (current?.controller === toolAbortController) {
                    inFlightGoogleToolCalls.delete(fcId)
                  }
                }
              }
              const activeResponses = responses.filter(
                (resp) => typeof resp.id !== 'string' || !cancelledToolCallIds.has(resp.id),
              )
              if (!closed && activeResponses.length > 0) {
                try {
                  socketHandle.send(JSON.stringify({
                    toolResponse: {
                      functionResponses: activeResponses,
                    },
                  }))
                } catch {
                  // Ignore send errors on closed socket.
                }
              }
              if (sawHangupCall && !closed) {
                clearHangupTimer()
                hangupSettleTimer = setTimeout(
                  () => completeGoogleAssistantHangup(),
                  activeModelTurn ? LIVE_HANGUP_SETTLE_MS : 120,
                )
              }
            })()
          }

          if (interactionStatus === 'IDLE') {
            const wasActiveModelTurn = activeModelTurn
            observedUserSpeech = false
            activeModelTurn = false
            if (currentUserText.trim() || currentAssistantText.trim()) {
              if (currentUserText.trim()) {
                input.emitEvent({ type: 'transcript', callId, role: 'user', text: currentUserText.trim(), final: true })
              }
              if (currentAssistantText.trim()) {
                input.emitEvent({ type: 'transcript', callId, role: 'assistant', text: currentAssistantText.trim(), final: true })
              }
              sealBufferedGoogleExchange()
              if (!hangupRequested) {
                input.emitEvent({ type: 'status', callId, status: 'listening' })
              }
            } else if (wasActiveModelTurn && !hangupRequested) {
              input.emitEvent({ type: 'status', callId, status: 'listening' })
            }
            if (hangupRequested) {
              completeGoogleAssistantHangup()
              return
            }
            flushPendingGoogleContextUpdates()
          }
        },
        closed: (code, reason) => {
          if (!setupSettled) {
            finishSetup(new Error(reason || `${input.channelId} Live WebSocket closed during setup (code ${code}).`))
            return
          }
          if (!closed) {
            if (resumeHandle && !socketHandle.resuming && !lastGoogleTransportError && !hangupRequested
              && (code === 1000 || code === 1001 || code === 1005 || code === 1012)) {
              socketHandle.resume()
              return
            }
            dictation?.fail('disconnected')
            closed = true
            socketHandle.close()
            clearHangupTimer()
            abortAllInFlightGoogleToolCalls()
            input.onCleanup?.()
            this.sessions.delete(callId)
            commitAllGoogleTurns()
            const isNormalClose = hangupRequested || ((code === 1000 || code === 1005) && !lastGoogleTransportError)
            if (isNormalClose) {
              void emitEndedAfterPersistence(input.emitEvent,callId,pendingPersistPromises,hangupRequested?'assistant_hangup':reason || 'remote_closed')
            } else {
              const rawDetail = [
                `WebSocket closed abnormally (code ${code})`,
                reason ? reason.trim() : '',
                lastGoogleTransportError ?? '',
              ].filter(Boolean).join(': ')
              const detail = redactModalitySecret(rawDetail, [input.credential.apiKey])
              console.warn(`[LiveVoice] ${input.channelId} call "${callId}" disconnected abnormally:`, detail)
              input.emitEvent({ type: 'status', callId, status: 'error', detail, endedAt: Date.now() })
            }
          }
        },
        error: (err) => {
          if (!setupSettled) {
            finishSetup(err)
            return
          }
          if (!closed && !hangupRequested) {
            dictation?.fail('transport_error')
            lastGoogleTransportError = redactModalitySecret(err.message || String(err), [input.credential.apiKey])
            console.warn(`[LiveVoice] ${input.channelId} call "${callId}" socket error:`, lastGoogleTransportError)
            input.emitEvent({ type: 'status', callId, status: 'error', detail: lastGoogleTransportError })
          }
        },
      })
    })

    return {
      callId,
      dictation,
      conversational: !input.dictationOnly,
      provider: 'google',
      channelId: input.channelId,
      model: bareModel,
      voice: input.voice,
      sessionId: input.sessionId,
      workspacePath: input.workspacePath,
      inputSampleRate: GEMINI_LIVE_INPUT_SAMPLE_RATE,
      outputSampleRate: GEMINI_LIVE_OUTPUT_SAMPLE_RATE,
      socket: socketHandle,
      emit: input.emitEvent,
      pushSessionUpdate: (update) => {
        if (closed) return
        if (input.sessionId && update.kind!=='chat') {
          input.emitEvent({
            type: 'delegation_status',
            callId,
            sessionId: input.sessionId,
            status: update.status,
            ...(update.summary ? { detail: update.summary } : {}),
          })
        }
        if (hangupRequested || input.dictationOnly) return
        if (update.kind==='chat') {
          try {
            socketHandle.send(JSON.stringify({clientContent:{turns:[{role:'user',parts:[{text:update.summary},...(update.images ?? []).map(inlineData=>({inlineData}))]}],turnComplete:false}}))
          } catch {
            // Ignore send errors after socket close.
          }
          return
        }
        if (!update.triggerVoiceResponse) return
        pendingContextUpdates.push(formatSessionTaskUpdateMessage(update))
        flushPendingGoogleContextUpdates()
      },
      sendAudioChunk: (pcmBase64, sampleRate, first) => {
        if (closed || hangupRequested) return
        try {
          if (first) socketHandle.send(JSON.stringify({ realtimeInput: { activityStart: {} } }))
          socketHandle.send(JSON.stringify({
            realtimeInput: {
              audio: {
                data: pcmBase64,
                mimeType: `audio/pcm;rate=${sampleRate}`,
              },
            },
          }))
        } catch (error) {
          if (dictation) throw error
          // Ignore send errors after socket close.
        }
      },
      sendAudioStreamEnd: () => {
        if (closed || hangupRequested) return
        try {
          socketHandle.send(JSON.stringify({
            realtimeInput: dictation ? { activityEnd: {} } : { audioStreamEnd: true },
          }))
        } catch (error) {
          if (dictation) throw error
          // Ignore send errors after socket close.
        }
      },
      interrupt: () => {
        if (closed || input.dictationOnly || isTranscribeLiveModel) return
        const shouldSignalWire = activeModelTurn || lastInteractionStatus === 'IN_PROGRESS'
        activeModelTurn = false
        lastInteractionStatus = undefined
        input.emitEvent({ type: 'interrupted', callId })
        if (!shouldSignalWire) return
        try {
          socketHandle.send(JSON.stringify({
            clientContent: {
              turns: [],
              turnComplete: true,
            },
          }))
        } catch {
          // Ignore send errors after socket close.
        }
      },
      flushAndClose: async (reason) => {
        dictation?.fail('cancelled')
        if (!closed) {
          closed = true
          clearHangupTimer()
          abortAllInFlightGoogleToolCalls()
          input.onCleanup?.()
          commitAllGoogleTurns()
          socketHandle.close(1000, reason ?? 'ended')
          if (reason==='assistant_hangup')input.emitEvent({type:'remote_hangup_requested',callId})
          await emitEndedAfterPersistence(input.emitEvent,callId,pendingPersistPromises,reason)
        } else await Promise.allSettled(pendingPersistPromises)
      },
    }
  }

  private async connectOpenAILive(input: {
    continuationContext?: string | undefined
    readCallHistory?: ((callId: string) => { role: string; text: string }[]) | undefined
    credential: VoiceCredentialAttempt
    model: string
    transcriptionModel?: string | undefined
    transcriptionLanguage?: string | undefined
    transcriptionPrompt?: string | undefined
    dictationOnly?: boolean | undefined
    voice: string
    userSpeechBoundary: (callId:string)=>void
    systemPrompt: string
    speakFirst?: boolean
    startupContext?: string | undefined
    sessionId?: string | undefined
    workspacePath?: string | undefined
    toolDeclarations: readonly LiveToolDeclaration[]
    connectWebSocket: ConnectVoiceWebSocket
    executeTool: LiveVoiceToolExecutor
    persistTurn: PersistLiveVoiceTurnFn
    emitEvent: (event: LiveVoiceEventDto) => void
    onCleanup?: (() => void) | undefined
  }): Promise<ActiveLiveSession> {
    const baseWsUrl = input.credential.endpoint.realtimeWsUrl
    if (!baseWsUrl) {
      throw new Error('OpenAI Realtime Live requires an official api.openai.com endpoint.')
    }
    const wsUrl = input.dictationOnly
      ? `${baseWsUrl}?intent=transcription`
      : `${baseWsUrl}?model=${encodeURIComponent(input.model)}`
    const callId = `live-${randomUUID()}`
    const dictation = input.dictationOnly ? new LiveDictationStream({
      callId, emit: input.emitEvent, provider: 'openai', model: input.model, sessionId: input.sessionId,
    }) : undefined
    const callStartedAt = Date.now()
    const channelBadge = [providerDisplayLabel('openai'), input.model, input.voice]
      .filter(Boolean)
      .join(' · ')
    let nextTurnIndex = 0
    let closed = false
    let callTurnsCommitted = false
    let hangupRequested = false
    let hangupReadyToClose = false
    let hangupReason: string | undefined
    let activeResponseInProgress = false
    let responseCreateInFlight = false
    let currentResponseSpoke = false
    let currentResponseEmittedTranscript = false
    let nextResponseIsAutonomous = false
    let currentResponseIsAutonomous = false
    let awaitingFarewellResponse = false
    let startupContextInjected = false
    let pendingResponseCreate: {
      toolChoice?: 'auto' | 'none' | undefined
      fromContextUpdate: boolean
    } | null = null
    let hangupSettleTimer: ReturnType<typeof setTimeout> | undefined
    let lastOpenAiTransportError: string | undefined

    interface OpenAiBufferedTurn {
      readonly turnIndex: number
      userText: string
      readonly assistantTexts: string[]
      awaitingUser: boolean
      awaitingAssistant: boolean
      delegated: boolean
      autonomous: boolean
      emittedSealed: boolean
    }

    const bufferedOpenAiTurns: OpenAiBufferedTurn[] = []
    let currentResponseTurn: OpenAiBufferedTurn | null = null
    let currentUserDelta = ''
    let currentAssistantText = ''
    const handledFunctionCallIds = new Set<string>()
    const pendingPersistPromises: Promise<void>[] = []

    const clearOpenAiHangupTimer = () => {
      if (hangupSettleTimer) {
        clearTimeout(hangupSettleTimer)
        hangupSettleTimer = undefined
      }
    }

    const emitOpenAiTurnSealedIfReady = (turn: OpenAiBufferedTurn) => {
      if (input.dictationOnly || turn.emittedSealed || turn.awaitingUser || turn.awaitingAssistant) return
      const u = turn.userText.trim()
      const a = turn.assistantTexts.join('\n\n').trim()
      if (!u && !a) return
      turn.emittedSealed = true
      input.emitEvent({
        type: 'turn_sealed',
        callId,
        turnIndex: turn.turnIndex,
        userText: u,
        assistantText: a,
        ...(turn.delegated ? { delegated: true } : {}),
        ...(turn.autonomous ? { autonomous: true } : {}),
      })
    }

    const recordOpenAiAssistantTranscript = (doneText: string, wasAutonomous: boolean) => {
      if (!doneText) return
      if (wasAutonomous) {
        const autoTurn: OpenAiBufferedTurn = {
          turnIndex: nextTurnIndex++,
          userText: '',
          assistantTexts: [doneText],
          awaitingUser: false,
          awaitingAssistant: false,
          delegated: false,
          autonomous: true,
          emittedSealed: false,
        }
        bufferedOpenAiTurns.push(autoTurn)
        currentResponseTurn = autoTurn
        emitOpenAiTurnSealedIfReady(autoTurn)
        return
      }
      const waitingAsst = bufferedOpenAiTurns.find((t) => t.awaitingAssistant)
      if (waitingAsst) {
        waitingAsst.assistantTexts.push(doneText)
        waitingAsst.awaitingAssistant = false
        currentResponseTurn = waitingAsst
        emitOpenAiTurnSealedIfReady(waitingAsst)
        return
      }
      const earlyAsstTurn: OpenAiBufferedTurn = {
        turnIndex: nextTurnIndex++,
        userText: '',
        assistantTexts: [doneText],
        awaitingUser: true,
        awaitingAssistant: false,
        delegated: false,
        autonomous: false,
        emittedSealed: false,
      }
      bufferedOpenAiTurns.push(earlyAsstTurn)
      currentResponseTurn = earlyAsstTurn
    }

    const finalizePartialAssistantOnInterrupt = () => {
      const partial = currentAssistantText.trim()
      if (!partial) return
      const wasAuto = currentResponseIsAutonomous || nextResponseIsAutonomous
      currentAssistantText = ''
      input.emitEvent({
        type: 'transcript',
        callId,
        role: 'assistant',
        text: partial,
        final: true,
      })
      if (!input.dictationOnly) {
        recordOpenAiAssistantTranscript(partial, wasAuto)
      }
    }

    const commitAllOpenAiTurns = () => {
      if (currentUserDelta.trim()) {
        const trailingUser = currentUserDelta.trim()
        currentUserDelta = ''
        const waitingTurn = bufferedOpenAiTurns.find((t) => t.awaitingUser)
        if (waitingTurn) {
          waitingTurn.userText = trailingUser
          waitingTurn.awaitingUser = false
        } else {
          bufferedOpenAiTurns.push({
            turnIndex: nextTurnIndex++,
            userText: trailingUser,
            assistantTexts: [],
            awaitingUser: false,
            awaitingAssistant: false,
            delegated: false,
            autonomous: false,
            emittedSealed: false,
          })
        }
      }
      if (currentAssistantText.trim()) {
        const trailingAssistant = currentAssistantText.trim()
        const wasAuto = currentResponseIsAutonomous || nextResponseIsAutonomous
        currentAssistantText = ''
        recordOpenAiAssistantTranscript(trailingAssistant, wasAuto)
      }
      for (const turn of bufferedOpenAiTurns) {
        turn.awaitingUser = false
        turn.awaitingAssistant = false
        emitOpenAiTurnSealedIfReady(turn)
      }
      if (callTurnsCommitted) return
      callTurnsCommitted = true
      if (!input.sessionId || input.dictationOnly) return
      const turnsToPersist = bufferedOpenAiTurns
        .splice(0)
        .filter((t) => {
          const u = t.userText.trim()
          const a = t.assistantTexts.join('\n\n').trim()
          if (!u && !a) return false
          // Drop ambient-noise assistant half-turns where user never spoke and response was not an autonomous task update
          if (!u && !t.autonomous) return false
          return true
        })
      if (turnsToPersist.length === 0) return
      const targetSessionId = input.sessionId
      const p = (async () => {
        for (const turn of turnsToPersist) {
          const u = turn.userText.trim()
          const a = turn.assistantTexts.join('\n\n').trim()
          const saved = await input
            .persistTurn({
              sessionId: targetSessionId,
              userText: u,
              assistantText: a,
              modelId: input.model,
              providerLabel: providerDisplayLabel('openai'),
              liveVoiceCallTurn: {
                schemaVersion: 1,
                callId,
                turnIndex: turn.turnIndex,
                callStartedAt,
                channelBadge,
                ...(turn.delegated ? { delegated: true } : {}),
                ...(!u ? { syntheticUserPlaceholder: true } : {}),
                ...(!a ? { syntheticAssistantPlaceholder: true } : {}),
              },
            })
            .catch(() => false)
          if (saved) {
            input.emitEvent({
              type: 'turn_persisted',
              callId,
              sessionId: targetSessionId,
              turnIndex: turn.turnIndex,
              userText: u,
              assistantText: a,
            })
          }
        }
      })()
      pendingPersistPromises.push(p)
    }

    const socketHandle = new LiveVoiceTransport({
      connect: input.connectWebSocket, url: wsUrl, headers: { Authorization: `Bearer ${input.credential.apiKey}` },
      setupTimeout: LIVE_SETUP_TIMEOUT_MS,
    })
    let continued = false
    let expiresAt: number | undefined
    const continueExpiredSession = (reason: string) => {
      if (input.dictationOnly || closed || hangupRequested || continued || !isRealtimeDurationLimit(reason)) return false
      continued = true
      // Finish any partial exchange at the boundary. Late transcripts from the
      // retired connection cannot pair with the first utterance on the new wire.
      finalizePartialAssistantOnInterrupt()
      if (currentUserDelta.trim()) {
        const waiting = bufferedOpenAiTurns.find(t => t.awaitingUser)
        if (waiting) waiting.userText = currentUserDelta.trim()
        else bufferedOpenAiTurns.push({ turnIndex: nextTurnIndex++, userText: currentUserDelta.trim(), assistantTexts: [],
          awaitingUser: false, awaitingAssistant: false, delegated: false, autonomous: false, emittedSealed: false })
        currentUserDelta = ''
      }
      for (const turn of bufferedOpenAiTurns) {
        turn.awaitingUser = false
        turn.awaitingAssistant = false
        emitOpenAiTurnSealedIfReady(turn)
      }
      activeResponseInProgress = false
      responseCreateInFlight = false
      currentResponseTurn = null
      currentResponseIsAutonomous = false
      nextResponseIsAutonomous = false
      currentResponseSpoke = false
      currentResponseEmittedTranscript = false
      socketHandle.resume()
      return true
    }

    const requestOpenAiResponse = (opts: {
      toolChoice?: 'auto' | 'none' | undefined
      autonomous?: boolean | undefined
    } = {}) => {
      if (closed || input.dictationOnly) return
      if (activeResponseInProgress || responseCreateInFlight) {
        pendingResponseCreate = {
          ...(opts.toolChoice
            ? { toolChoice: opts.toolChoice }
            : pendingResponseCreate?.toolChoice
              ? { toolChoice: pendingResponseCreate.toolChoice }
              : {}),
          fromContextUpdate: Boolean(opts.autonomous && (pendingResponseCreate?.fromContextUpdate ?? true)),
        }
        return
      }
      responseCreateInFlight = true
      nextResponseIsAutonomous = Boolean(opts.autonomous)
      try {
        socketHandle.send(JSON.stringify({
          type: 'response.create',
          ...(opts.toolChoice ? { response: { tool_choice: opts.toolChoice } } : {}),
        }))
      } catch {
        responseCreateInFlight = false
        nextResponseIsAutonomous = false
      }
    }

    const flushQueuedOpenAiResponse = () => {
      if (
        closed
        || hangupRequested
        || activeResponseInProgress
        || responseCreateInFlight
        || !pendingResponseCreate
      ) {
        return
      }
      const queued = pendingResponseCreate
      pendingResponseCreate = null
      requestOpenAiResponse({
        toolChoice: queued.toolChoice,
        autonomous: queued.fromContextUpdate,
      })
    }

    const completeOpenAiAssistantHangup = () => {
      if (closed) return
      closed = true
      clearOpenAiHangupTimer()
      input.onCleanup?.()
      this.sessions.delete(callId)
      commitAllOpenAiTurns()
      input.emitEvent({
        type: 'remote_hangup_requested',
        callId,
        ...(hangupReason ? { reason: hangupReason } : {}),
      })
      try {
        socketHandle?.send(JSON.stringify({ type: 'session.close' }))
      } catch {
        // Ignore if transport does not accept session.close or is closing.
      }
      socketHandle?.close(1000, 'assistant_hangup')
      void emitEndedAfterPersistence(input.emitEvent,callId,pendingPersistPromises,'assistant_hangup')
    }

    const scheduleOrCompleteOpenAiHangup = () => {
      if (closed) return
      hangupReadyToClose = true
      clearOpenAiHangupTimer()
      if (!bufferedOpenAiTurns.some((t) => t.awaitingUser)) {
        completeOpenAiAssistantHangup()
        return
      }
      hangupSettleTimer = setTimeout(() => {
        completeOpenAiAssistantHangup()
      }, LIVE_TRANSCRIPT_PAIR_SETTLE_MS)
    }

    await new Promise<void>((resolveSetup, rejectSetup) => {
      let setupSettled = false
      const timer = setTimeout(() => {
        if (setupSettled) return
        setupSettled = true
        socketHandle?.close(1000, 'setup_timeout')
        rejectSetup(new Error('OpenAI Realtime WebSocket setup timed out.'))
      }, LIVE_SETUP_TIMEOUT_MS)

      const injectStartupContextOnce = () => {
        if (startupContextInjected || input.dictationOnly || !input.startupContext) return
        startupContextInjected = true
        try {
          socketHandle.send(JSON.stringify({
            type: 'conversation.item.create',
            item: {
              type: 'message',
              role: 'user',
              content: [
                {
                  type: 'input_text',
                  text: input.startupContext,
                },
              ],
            },
          }))
          if (input.speakFirst) socketHandle.send(JSON.stringify({ type: 'response.create' }))
        } catch {
          // Ignore non-fatal context seed error.
        }
      }

      const finishSetup = (err?: Error) => {
        if (setupSettled) return
        setupSettled = true
        clearTimeout(timer)
        if (err) {
          socketHandle.close(1000, 'setup_failed')
          rejectSetup(err)
        } else {
          injectStartupContextOnce()
          resolveSetup()
        }
      }

      // GA Realtime models MUST NOT send OpenAI-Beta: realtime=v1.
      socketHandle.open(
        {
          opened: () => {
            try {
              if (dictation) {
                const language = input.transcriptionLanguage
                socketHandle.sendSetup(JSON.stringify({
                  type: 'session.update',
                  session: {
                    type: 'transcription',
                    audio: {
                      input: {
                        format: { type: 'audio/pcm', rate: OPENAI_REALTIME_SAMPLE_RATE },
                        transcription: {
                          model: input.model,
                          ...(language && (input.model === 'gpt-live-transcribe' ? { languages: [language] } : { language })),
                          ...(input.transcriptionPrompt ? { prompt: input.transcriptionPrompt } : {}),
                        },
                        turn_detection: null,
                      },
                    },
                  },
                }))
                return
              }
              const tools = input.toolDeclarations.map((decl) => ({
                type: 'function',
                name: decl.name,
                description: decl.description,
                parameters: decl.parameters,
              }))
              socketHandle.sendSetup(JSON.stringify({
                type: 'session.update',
                session: {
                  type: 'realtime',
                  output_modalities: ['audio'],
                  instructions: input.systemPrompt,
                  truncation: { type: 'retention_ratio', retention_ratio: 0.8 },
                  audio: {
                    input: {
                      format: { type: 'audio/pcm', rate: OPENAI_REALTIME_SAMPLE_RATE },
                      noise_reduction: { type: 'near_field' },
                      transcription: {
                        model: input.transcriptionModel ?? 'gpt-transcribe',
                        ...(input.transcriptionLanguage ? { language: input.transcriptionLanguage } : {}),
                        ...(input.transcriptionPrompt ? { prompt: input.transcriptionPrompt } : {}),
                      },
                      turn_detection: {
                        type: 'server_vad',
                        create_response: true,
                        interrupt_response: true,
                      },
                    },
                    output: {
                      format: { type: 'audio/pcm', rate: OPENAI_REALTIME_SAMPLE_RATE },
                      voice: input.voice,
                    },
                  },
                  ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
                },
              }))
            } catch (sendErr) {
              if (socketHandle.resuming) { socketHandle.fail(String(sendErr)); return }
              finishSetup(sendErr instanceof Error ? sendErr : new Error(String(sendErr)))
            }
          },
          message: (raw) => {
            const textData = decodeWsText(raw)
            if (!textData) return
            let event: unknown
            try {
              event = JSON.parse(textData)
            } catch {
              return
            }
            if (!isRecord(event) || typeof event.type !== 'string') return

            if (event.type === 'error') {
              responseCreateInFlight = false
              const errObj = isRecord(event.error) ? event.error : event
              const detail = typeof errObj.message === 'string'
                ? errObj.message
                : 'OpenAI Realtime returned an error.'
              if (socketHandle.resuming) { socketHandle.fail(detail); return }
              if (setupSettled && continueExpiredSession(String(errObj.code ?? '') + ' ' + detail)) return
              dictation?.fail('provider_error')
              if (!setupSettled) {
                finishSetup(new Error(detail))
                return
              }
              input.emitEvent({ type: 'status', callId, status: 'error', detail })
              return
            }

            if (event.type === 'session.updated' || event.type === 'session.created') {
              if (isRecord(event.session) && typeof event.session.expires_at === 'number' && event.session.expires_at > 0) {
                expiresAt = event.session.expires_at * 1000
              }
              if (event.type === 'session.updated') {
                if (socketHandle.resuming) {
                  let excerpts: { role: string; text: string }[] | undefined
                  try { excerpts = input.readCallHistory?.(callId) }
                  catch (error) { console.warn('[LiveVoice] Call history read:', error) }
                  if (!excerpts?.length) excerpts = bufferedOpenAiTurns.slice(-4).flatMap(turn => [
                    { role: 'user', text: turn.userText }, { role: 'assistant', text: turn.assistantTexts.join(' ') },
                  ]).filter(entry => entry.text)
                  const recent = excerpts.map(row => row.role + ': ' + row.text.slice(0, 400)).join('\n')
                  const context = [input.continuationContext,
                    '[Ongoing call resumed. Continue listening.]', recent].filter(Boolean).join('\n')
                  socketHandle.ready(JSON.stringify({ type: 'conversation.item.create', item: { type: 'message', role: 'user',
                    content: [{ type: 'input_text', text: context }] } }))
                  flushQueuedOpenAiResponse()
                }
                finishSetup()
              }
              return
            }
            if (!setupSettled) {
              finishSetup()
            }

            if (dictation) {
              dictation.openAI(event)
              return
            }

            if (event.type === 'input_audio_buffer.speech_started') {
              input.userSpeechBoundary(callId)
              finalizePartialAssistantOnInterrupt()
              for (const prevTurn of bufferedOpenAiTurns) {
                if (!prevTurn.awaitingUser && prevTurn.awaitingAssistant && prevTurn.userText.trim()) {
                  prevTurn.awaitingAssistant = false
                  emitOpenAiTurnSealedIfReady(prevTurn)
                }
              }
              nextResponseIsAutonomous = false
              currentResponseIsAutonomous = false
              currentResponseTurn = null
              if (pendingResponseCreate?.fromContextUpdate) {
                pendingResponseCreate = null
              }
              if (!hangupRequested) {
                input.emitEvent({ type: 'interrupted', callId })
                input.emitEvent({ type: 'status', callId, status: 'listening' })
              }
              return
            }

            if (
              event.type === 'conversation.item.input_audio_transcription.delta'
              && typeof event.delta === 'string'
            ) {
              currentUserDelta += event.delta
              if (!hangupRequested) {
                input.emitEvent({
                  type: 'transcript',
                  callId,
                  role: 'user',
                  text: currentUserDelta.trim(),
                  final: false,
                  ...(typeof event.item_id === 'string' ? { itemId: event.item_id } : {}),
                })
              }
              return
            }

            if (event.type === 'conversation.item.input_audio_transcription.completed') {
              const transcript = typeof event.transcript === 'string'
                ? event.transcript.trim()
                : currentUserDelta.trim()
              currentUserDelta = ''
              if (transcript) {
                input.emitEvent({
                  type: 'transcript',
                  callId,
                  role: 'user',
                  text: transcript,
                  final: true,
                  ...(typeof event.item_id === 'string' ? { itemId: event.item_id } : {}),
                })
                if (!input.dictationOnly) {
                  const waitingTurn = bufferedOpenAiTurns.find((t) => t.awaitingUser)
                  if (waitingTurn) {
                    waitingTurn.userText = transcript
                    waitingTurn.awaitingUser = false
                    emitOpenAiTurnSealedIfReady(waitingTurn)
                  } else {
                    bufferedOpenAiTurns.push({
                      turnIndex: nextTurnIndex++,
                      userText: transcript,
                      assistantTexts: [],
                      awaitingUser: false,
                      awaitingAssistant: true,
                      delegated: false,
                      autonomous: false,
                      emittedSealed: false,
                    })
                  }
                  if (hangupReadyToClose && !bufferedOpenAiTurns.some((t) => t.awaitingUser)) {
                    completeOpenAiAssistantHangup()
                  }
                }
              } else if (!input.dictationOnly) {
                const waitingTurn = bufferedOpenAiTurns.find((t) => t.awaitingUser)
                if (waitingTurn) {
                  waitingTurn.awaitingUser = false
                  if (hangupReadyToClose && !bufferedOpenAiTurns.some((t) => t.awaitingUser)) {
                    completeOpenAiAssistantHangup()
                  }
                }
              }
              return
            }

            if (input.dictationOnly) return

            if (event.type === 'response.created') {
              responseCreateInFlight = false
              activeResponseInProgress = true
              currentResponseSpoke = false
              currentResponseEmittedTranscript = false
              currentResponseTurn = null
              currentAssistantText = ''
              currentResponseIsAutonomous = nextResponseIsAutonomous
              nextResponseIsAutonomous = false
              return
            }

            if (event.type === 'response.cancelled') {
              finalizePartialAssistantOnInterrupt()
              responseCreateInFlight = false
              activeResponseInProgress = false
              currentResponseIsAutonomous = false
              currentResponseTurn = null
              flushQueuedOpenAiResponse()
              return
            }

            if (event.type === 'response.done') {
              responseCreateInFlight = false
              activeResponseInProgress = false
              currentResponseIsAutonomous = false
              currentResponseTurn = null
              if (hangupRequested && (!awaitingFarewellResponse || currentResponseSpoke)) {
                awaitingFarewellResponse = false
                scheduleOrCompleteOpenAiHangup()
                return
              }
              flushQueuedOpenAiResponse()
              return
            }

            if (
              (event.type === 'response.output_audio.delta' || event.type === 'response.audio.delta')
              && typeof event.delta === 'string'
              && event.delta
            ) {
              currentResponseSpoke = true
              input.emitEvent({ type: 'status', callId, status: 'speaking' })
              input.emitEvent({
                type: 'audio_out',
                callId,
                pcmBase64: event.delta,
                sampleRate: OPENAI_REALTIME_SAMPLE_RATE,
              })
              return
            }

            if (
              (event.type === 'response.output_audio_transcript.delta'
                || event.type === 'response.audio_transcript.delta')
              && typeof event.delta === 'string'
            ) {
              currentResponseSpoke = true
              currentAssistantText += event.delta
              input.emitEvent({
                type: 'transcript',
                callId,
                role: 'assistant',
                text: currentAssistantText.trim(),
                final: false,
                ...(typeof event.item_id === 'string' ? { itemId: event.item_id } : {}),
              })
              return
            }

            if (
              event.type === 'response.output_audio_transcript.done'
              || event.type === 'response.audio_transcript.done'
            ) {
              responseCreateInFlight = false
              currentResponseSpoke = true
              currentResponseEmittedTranscript = true
              const wasAutonomous = currentResponseIsAutonomous || nextResponseIsAutonomous
              currentResponseIsAutonomous = false
              nextResponseIsAutonomous = false
              const doneText = typeof event.transcript === 'string' && event.transcript.trim()
                ? event.transcript.trim()
                : currentAssistantText.trim()
              currentAssistantText = ''
              if (doneText) {
                input.emitEvent({
                  type: 'transcript',
                  callId,
                  role: 'assistant',
                  text: doneText,
                  final: true,
                  ...(typeof event.item_id === 'string' ? { itemId: event.item_id } : {}),
                })
                recordOpenAiAssistantTranscript(doneText, wasAutonomous)
              }
              if (!hangupRequested) {
                input.emitEvent({ type: 'status', callId, status: 'listening' })
              }
              return
            }

            if (event.type === 'response.function_call_arguments.done') {
              const callKey = typeof event.call_id === 'string' ? event.call_id : randomUUID()
              const toolName = typeof event.name === 'string' ? event.name : ''
              if (!toolName || handledFunctionCallIds.has(callKey)) return
              handledFunctionCallIds.add(callKey)

              let parsedArgs: Record<string, unknown> = {}
              let argParseError: string | undefined
              if (typeof event.arguments === 'string' && event.arguments.trim()) {
                try {
                  const candidate = JSON.parse(event.arguments) as unknown
                  if (isRecord(candidate)) {
                    parsedArgs = candidate
                  } else {
                    argParseError = 'Invalid JSON tool arguments: expected a JSON object.'
                  }
                } catch (err) {
                  argParseError = `Invalid JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`
                }
              }

              if (argParseError) {
                const preToolAlreadySpoke = currentResponseEmittedTranscript
                input.emitEvent({
                  type: 'tool_call',
                  callId,
                  callKey,
                  toolName,
                  status: 'running',
                })
                input.emitEvent({
                  type: 'tool_call',
                  callId,
                  callKey,
                  toolName,
                  status: 'failed',
                  summary: argParseError,
                })
                if (!closed && !hangupRequested) {
                  try {
                    socketHandle.send(JSON.stringify({
                      type: 'conversation.item.create',
                      item: {
                        type: 'function_call_output',
                        call_id: callKey,
                        output: JSON.stringify({ ok: false, error: argParseError }),
                      },
                    }))
                    if (toolName !== REMAIN_SILENT_TOOL_NAME) {
                      requestOpenAiResponse({ autonomous: preToolAlreadySpoke })
                    }
                  } catch {
                    // Ignore send errors on closed socket.
                  }
                }
                return
              }

              if (toolName === END_VOICE_CALL_TOOL_NAME) {
                hangupRequested = true
                hangupReason = typeof parsedArgs.reason === 'string' && parsedArgs.reason.trim()
                  ? parsedArgs.reason.trim()
                  : 'user_goodbye'
                const alreadySpokeFarewell = currentResponseSpoke || Boolean(currentAssistantText.trim())
                input.emitEvent({
                  type: 'tool_call',
                  callId,
                  callKey,
                  toolName,
                  status: 'running',
                })
                input.emitEvent({
                  type: 'tool_call',
                  callId,
                  callKey,
                  toolName,
                  status: 'completed',
                })
                if (!closed) {
                  try {
                    socketHandle.send(JSON.stringify({
                      type: 'conversation.item.create',
                      item: {
                        type: 'function_call_output',
                        call_id: callKey,
                        output: JSON.stringify({
                          ok: true,
                          closing: true,
                          reason: hangupReason,
                        }),
                      },
                    }))
                    if (!alreadySpokeFarewell) {
                      awaitingFarewellResponse = true
                      requestOpenAiResponse({ toolChoice: 'none' })
                    }
                  } catch {
                    // Ignore send errors on closed socket.
                  }
                  if (alreadySpokeFarewell && !activeResponseInProgress) {
                    scheduleOrCompleteOpenAiHangup()
                  } else {
                    clearOpenAiHangupTimer()
                    hangupSettleTimer = setTimeout(() => {
                      scheduleOrCompleteOpenAiHangup()
                    }, LIVE_HANGUP_SETTLE_MS)
                  }
                }
                return
              }

              const preToolAlreadySpoke = currentResponseEmittedTranscript
              const preToolTurn = currentResponseTurn
              const beganAfterContinuation = continued
              void (async () => {
                input.emitEvent({
                  type: 'tool_call',
                  callId,
                  callKey,
                  toolName,
                  status: 'running',
                })
                let outputPayload: Record<string, unknown>
                try {
                  outputPayload = await input.executeTool(toolName, parsedArgs, {callId,
                    sessionId: input.sessionId,
                    workspacePath: input.workspacePath,
                  })
                  if (toolName === DELEGATE_TO_SESSION_AGENT_TOOL_NAME && outputPayload.ok !== false) {
                    if (preToolTurn) {
                      preToolTurn.delegated = true
                    } else {
                      const openTurn = bufferedOpenAiTurns.find((t) => t.awaitingAssistant || t.awaitingUser)
                      if (openTurn) {
                        openTurn.delegated = true
                      } else {
                        bufferedOpenAiTurns.push({
                          turnIndex: nextTurnIndex++,
                          userText: '',
                          assistantTexts: [],
                          awaitingUser: true,
                          awaitingAssistant: true,
                          delegated: true,
                          autonomous: false,
                          emittedSealed: false,
                        })
                      }
                    }
                    if (input.sessionId) {
                      input.emitEvent({
                        type: 'delegation_status',
                        callId,
                        sessionId: input.sessionId,
                        status: 'working',
                      })
                    }
                  } else if (
                    toolName === CANCEL_SESSION_TASK_TOOL_NAME
                    && outputPayload.ok !== false
                    && outputPayload.stopped === true
                  ) {
                    if (input.sessionId) {
                      input.emitEvent({
                        type: 'delegation_status',
                        callId,
                        sessionId: input.sessionId,
                        status: 'cancelled',
                      })
                    }
                  }
                  input.emitEvent({
                    type: 'tool_call',
                    callId,
                    callKey,
                    toolName,
                    status: outputPayload.ok === false ? 'failed' : 'completed',
                  })
                } catch (toolErr) {
                  const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr)
                  outputPayload = { ok: false, error: errMsg }
                  input.emitEvent({
                    type: 'tool_call',
                    callId,
                    callKey,
                    toolName,
                    status: 'failed',
                    summary: errMsg,
                  })
                }
                if (!closed && !hangupRequested) {
                  try {
                    // The replacement OpenAI conversation has no function-call item
                    // for an in-flight tool from its predecessor.
                    const item = beganAfterContinuation === continued
                      ? { type: 'function_call_output', call_id: callKey, output: JSON.stringify(outputPayload) }
                      : { type: 'message', role: 'user', content: [{ type: 'input_text',
                          text: '[Previously requested ' + toolName + '] ' + JSON.stringify(outputPayload) }] }
                    socketHandle.send(JSON.stringify({
                      type: 'conversation.item.create',
                      item,
                    }))
                    if (toolName !== REMAIN_SILENT_TOOL_NAME) {
                      requestOpenAiResponse({ autonomous: preToolAlreadySpoke })
                    }
                  } catch {
                    // Ignore send errors on closed socket.
                  }
                }
              })()
            }
          },
          closed: (code, reason) => {
            if (!setupSettled) {
              finishSetup(new Error(reason || `OpenAI Realtime WebSocket closed during setup (code ${code}).`))
              return
            }
            if (!closed) {
              const reachedExpiry = expiresAt !== undefined && Date.now() >= expiresAt && [1000, 1001, 1005].includes(code)
              if (!lastOpenAiTransportError && continueExpiredSession(reachedExpiry ? 'session_expired' : reason)) return
              dictation?.fail('disconnected')
              closed = true
              socketHandle.close()
              clearOpenAiHangupTimer()
              input.onCleanup?.()
              this.sessions.delete(callId)
              commitAllOpenAiTurns()
              const isNormalClose = hangupRequested || ((code === 1000 || code === 1005) && !lastOpenAiTransportError)
              if (isNormalClose) {
                void emitEndedAfterPersistence(input.emitEvent,callId,pendingPersistPromises,hangupRequested?'assistant_hangup':reason || 'remote_closed')
              } else {
                const rawDetail = [
                  `WebSocket closed abnormally (code ${code})`,
                  reason ? reason.trim() : '',
                  lastOpenAiTransportError ?? '',
                ].filter(Boolean).join(': ')
                const detail = redactModalitySecret(rawDetail, [input.credential.apiKey])
                console.warn(`[LiveVoice] OpenAI call "${callId}" disconnected abnormally:`, detail)
                input.emitEvent({ type: 'status', callId, status: 'error', detail, endedAt: Date.now() })
              }
            }
          },
          error: (err) => {
            if (!setupSettled) {
              finishSetup(err)
              return
            }
            if (!closed && !hangupRequested) {
              dictation?.fail('transport_error')
              lastOpenAiTransportError = redactModalitySecret(err.message || String(err), [input.credential.apiKey])
              console.warn(`[LiveVoice] OpenAI call "${callId}" socket error:`, lastOpenAiTransportError)
              input.emitEvent({ type: 'status', callId, status: 'error', detail: lastOpenAiTransportError })
            }
          },
        },
      )
    })

    return {
      callId,
      dictation,
      conversational: !input.dictationOnly,
      provider: 'openai',
      channelId: 'openai',
      model: input.dictationOnly ? (input.transcriptionModel ?? input.model) : input.model,
      voice: input.voice,
      sessionId: input.sessionId,
      workspacePath: input.workspacePath,
      inputSampleRate: OPENAI_REALTIME_SAMPLE_RATE,
      outputSampleRate: OPENAI_REALTIME_SAMPLE_RATE,
      socket: socketHandle,
      emit: input.emitEvent,
      pushSessionUpdate: (update) => {
        if (closed) return
        if (input.sessionId && update.kind!=='chat') {
          input.emitEvent({
            type: 'delegation_status',
            callId,
            sessionId: input.sessionId,
            status: update.status,
            ...(update.summary ? { detail: update.summary } : {}),
          })
        }
        if ((!update.triggerVoiceResponse && update.kind!=='chat') || hangupRequested || input.dictationOnly) return
        const formatted = update.kind==='chat' ? update.summary : formatSessionTaskUpdateMessage(update)
        try {
          socketHandle.send(JSON.stringify({
            type: 'conversation.item.create',
            item: {
              type: 'message',
              role: 'user',
              content: [
                {
                  type: 'input_text',
                  text: formatted,
                },
                ...(update.images ?? []).map(image=>({type:'input_image',image_url:'data:'+image.mimeType+';base64,'+image.data})),
              ],
            },
          }))
          if (update.triggerVoiceResponse) requestOpenAiResponse({ autonomous: true })
        } catch (error) {
          if (update.kind === 'chat') throw error
          // Ignore task notifications after the socket closes.
        }
      },
      sendAudioChunk: (pcmBase64, sampleRate) => {
        if (closed || hangupRequested) return
        try {
          const normalizedAudio = sampleRate && sampleRate !== OPENAI_REALTIME_SAMPLE_RATE
            ? resamplePcm16MonoBase64(pcmBase64, sampleRate, OPENAI_REALTIME_SAMPLE_RATE)
            : pcmBase64
          socketHandle.send(JSON.stringify({
            type: 'input_audio_buffer.append',
            audio: normalizedAudio,
          }))
        } catch (error) {
          if (dictation) throw error
          // Ignore send errors after socket close.
        }
      },
      sendAudioStreamEnd: () => {
        if (closed || hangupRequested) return
        try {
          socketHandle.send(JSON.stringify({
            type: 'input_audio_buffer.commit',
          }))
        } catch (error) {
          if (dictation) throw error
          // Ignore send errors after socket close.
        }
      },
      interrupt: () => {
        if (closed || dictation) return
        responseCreateInFlight = false
        input.emitEvent({ type: 'interrupted', callId })
        try {
          socketHandle.send(JSON.stringify({
            type: 'response.cancel',
          }))
        } catch {
          // Ignore send errors after socket close.
        }
      },
      flushAndClose: async (reason) => {
        dictation?.fail('cancelled')
        if (!closed) {
          closed = true
          clearOpenAiHangupTimer()
          input.onCleanup?.()
          commitAllOpenAiTurns()
          socketHandle.close(1000, reason ?? 'ended')
          if (reason==='assistant_hangup')input.emitEvent({type:'remote_hangup_requested',callId})
          await emitEndedAfterPersistence(input.emitEvent,callId,pendingPersistPromises,reason)
        } else await Promise.allSettled(pendingPersistPromises)
      },
    }
  }
}

export const liveVoiceSessionManager = new LiveVoiceSessionManager()
