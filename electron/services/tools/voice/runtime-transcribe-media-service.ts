// SPDX-License-Identifier: MPL-2.0
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { readSessionFileAttachment } from '../../persistence/database/session-file-attachments'
import { openChatStoredFile, readChatAttachmentBytes } from '../../persistence/chat-stored-file'
import { hasInitializedDatabase } from '../../persistence/database/app-database'
import { isDeepStrictEqual } from 'node:util'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  isVoiceProviderId,
  resolveSpeechToTextExecutionPreference,
  type VoiceProviderId, type VoiceTranscribeResultDto,
} from '@shared/contracts/voiceRouting'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { parseTranscription, transcriptionOptions } from '../../voice/transcription-contract'
import {
  transcribeSpeech,
  type ConnectVoiceWebSocket,
} from '../../voice/runtime-voice-service'
import type { WorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'

const INLINE_TRANSCRIPTION_BYTES = 8 * 1024 * 1024

const SUPPORTED_MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.mpga': 'audio/mpeg',
  '.mpeg': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/m4a',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'audio/webm',
  '.mov': 'video/quicktime',
})

export interface TranscribeMediaToolExecutionInput {
  readonly args: Readonly<Record<string, unknown>>
  readonly sessionId: string
  readonly sessionPreference?: unknown
  readonly activeChatProvider?: string | undefined
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly filesystemAuthority: WorkspaceFilesystemAuthorityPort
  readonly readOnlySandbox?: boolean | undefined
  readonly configSnapshot?: AppConfig | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly connectWebSocket?: ConnectVoiceWebSocket | undefined
  readonly signal?: AbortSignal | undefined
  readonly onFileMutationTargetStart?: (() => void) | undefined
}

export interface TranscribeMediaToolSuccessData extends Pick<VoiceTranscribeResultDto, 'words' | 'segments' | 'acousticEvents'> {
  readonly status: 'completed'
  readonly path: string
  readonly mimeType: string
  readonly byteLength: number
  readonly provider: string
  readonly channelId: string
  readonly model: string
  readonly text: string
  readonly charCount: number
  readonly durationMs?: number | undefined
  readonly savedToPath?: string | undefined
  readonly saveError?: string | undefined
  readonly reasonCode?: string | undefined
}

export type TranscribeMediaServiceOutcome =
  | {
      readonly status: 'completed'
      readonly data: TranscribeMediaToolSuccessData
    }
  | {
      readonly status: 'blocked' | 'failed'
      readonly reasonCode: string
      readonly message: string
      readonly retryable: boolean
      readonly data: {
        readonly status: 'blocked' | 'failed'
        readonly reasonCode: string
        readonly message: string
      }
    }

function fail(
  status: 'blocked' | 'failed',
  reasonCode: string,
  message: string,
  retryable = false,
): TranscribeMediaServiceOutcome {
  return {
    status,
    reasonCode,
    message,
    retryable,
    data: { status, reasonCode, message },
  }
}

function inferMediaMimeType(filePath: string, bytes: Buffer): string | null {
  if (
    bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav'
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg'
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'fLaC') {
    return 'audio/flac'
  }
  if (
    (bytes.length >= 3 && bytes.subarray(0, 3).toString('ascii') === 'ID3')
    || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  ) {
    return 'audio/mpeg'
  }
  const ext = path.extname(filePath).toLowerCase()
  return SUPPORTED_MEDIA_MIME_BY_EXT[ext] ?? null
}

export async function runRuntimeTranscribeMedia(
  input: TranscribeMediaToolExecutionInput,
): Promise<TranscribeMediaServiceOutcome> {
  const args = input.args
  const requestedPath = typeof args.path === 'string' ? args.path.trim() : ''
  if (!requestedPath) {
    return fail('failed', 'transcribe_media_path_required', 'path is required and must be a workspace-relative media path or a current-session attachment address.')
  }

  let explicitProvider: VoiceProviderId | undefined
  if (args.provider != null) {
    if (!isVoiceProviderId(args.provider) || args.provider === 'minimax') {
      return fail('failed', 'transcribe_media_provider_invalid', 'provider must be one of "deepseek", "google", "xiaomi_mimo", or "openai".')
    }
    explicitProvider = args.provider
  }

  const explicitModel = typeof args.model === 'string' && args.model.trim()
    ? args.model.trim()
    : undefined
  let options: ReturnType<typeof transcriptionOptions>
  try {
    options = transcriptionOptions(args)
  } catch {
    return fail('failed', 'invalid_transcription_options', 'Expected a language, prompt, and timestamps of none, segment or word.')
  }
  const saveToPath = typeof args.saveToPath === 'string' && args.saveToPath.trim()
    ? args.saveToPath.trim()
    : undefined

  if (saveToPath && input.readOnlySandbox) {
    return fail(
      'blocked',
      'transcribe_media_save_blocked_read_only',
      'saveToPath cannot write into the workspace while the session sandbox is read-only. Omit saveToPath to return the transcript directly.',
    )
  }

  let writeTarget: ReturnType<WorkspaceFilesystemAuthorityPort['resolvePathWithinToolExecutionContext']> | undefined
  if (saveToPath) {
    try {
      writeTarget = input.filesystemAuthority.resolvePathWithinToolExecutionContext(
        input.executionContext,
        saveToPath,
        'write',
      )
    } catch (error) {
      return fail(
        'failed',
        'transcribe_media_save_path_invalid',
        error instanceof Error ? error.message : 'Requested saveToPath is outside the allowed workspace.',
      )
    }
  }

  const config = input.configSnapshot ?? loadConfig()
  const execution = resolveSpeechToTextExecutionPreference(input.sessionPreference,
    resolveSpeechToTextExecutionPreference(config.voiceSettings?.speechToText?.execution))
  if (execution === 'off') return fail('blocked', 'speech_to_text_disabled', 'Speech transcription is disabled.')
  let mediaPath = requestedPath
  let mediaName: string
  let mediaBytes = Buffer.alloc(0) as Buffer
  let mediaFile: { absolutePath: string; byteLength: number; sha256?: string } | undefined
  let dispose: (() => void | Promise<void>) | undefined
  let verify: (() => Promise<void>) | undefined
  let readOriginal: (() => Promise<Buffer>) | undefined
  try {
    if (isChatAttachmentReadAddress(requestedPath)) {
      const file = readSessionFileAttachment(input.sessionId, requestedPath)
      mediaName = file.name
      if (file.storedFile) {
        const opened = await openChatStoredFile(file.storedFile)
        readOriginal = () => opened.handle.readFile({ signal: input.signal })
        verify = opened.verify
        dispose = () => opened.handle.close()
        mediaFile = { absolutePath: opened.absolutePath, byteLength: file.storedFile.byteLength, sha256: file.storedFile.sha256 }
      } else mediaBytes = await readChatAttachmentBytes(file)
    } else {
      const readTarget = input.filesystemAuthority.resolvePathWithinToolExecutionContext(
        input.executionContext,
        requestedPath,
        'read',
      )
      const identity = input.filesystemAuthority.captureHostReadableFileIdentity({
        context: input.executionContext,
        target: readTarget,
      })
      verify = async () => {
        const current = input.filesystemAuthority.captureHostReadableFileIdentity({
          context: input.executionContext, target: readTarget,
        })
        if (!isDeepStrictEqual(identity, current)) throw new Error('transcription_file_changed')
      }
      if (Number(identity.byteLength) > INLINE_TRANSCRIPTION_BYTES) {
        const snapshot = await input.filesystemAuthority.createHostReadableFileSnapshot({ context: input.executionContext, source: readTarget,
          expectedSourceIdentity: identity, maxBytes: Number(identity.byteLength), ...(input.signal && { signal: input.signal }) })
        mediaFile = snapshot
        dispose = () => snapshot.dispose()
      } else {
        mediaBytes = input.filesystemAuthority.readHostReadableFile({ context: input.executionContext, target: readTarget,
          expectedIdentity: identity, maxBytes: INLINE_TRANSCRIPTION_BYTES })
      }
      mediaPath = readTarget.relativePath
      mediaName = path.basename(readTarget.absolutePath)
    }
  } catch (error) {
    return fail(
      'failed',
      'transcribe_media_file_read_failed',
      error instanceof Error ? error.message : `Failed to read media file '${requestedPath}'.`,
    )
  }

  try {
    const byteLength = mediaFile?.byteLength ?? mediaBytes.length
    if (byteLength === 0) {
      return fail('failed', 'transcribe_media_file_empty', `Media file '${mediaPath}' is empty.`)
    }

    const mimeType = inferMediaMimeType(mediaName, mediaBytes)
    if (!mimeType) {
      return fail(
        'failed',
        'transcribe_media_unsupported_format',
        `Unsupported media format for '${mediaPath}'. Supported formats: wav, mp3, m4a, aac, ogg, opus, flac, webm, mp4, mov.`,
      )
    }

    let result: VoiceTranscribeResultDto | undefined
    let publicProvider: string | undefined
    if (execution === 'auto' && !explicitProvider && !explicitModel && !args.channelId && hasInitializedDatabase()) {
      const { inspectPublicCapability, executePublicCapability, publicUsage } = await import('../../extensions/public-capabilities')
      const scope = { installationId: '@chat', appId: '@chat', taskId: 'transcribe_media',
        publicCapability: 'speech.transcribe', mediaTypes: [mimeType] }
      const route = inspectPublicCapability(scope)
      if (route.reason !== 'unbound') {
        if (!route.available) return fail('blocked', route.reason ?? 'binding_expired', 'The selected transcription service is unavailable. Check its binding and permissions.')
        const signal = input.signal ?? new AbortController().signal
        const assertCurrent = () => {
          signal.throwIfAborted()
          if (inspectPublicCapability(scope).revision !== route.revision) throw new Error('binding_expired')
        }
        try {
          const bytes = readOriginal ? await readOriginal()
            : mediaFile ? await fs.readFile(mediaFile.absolutePath, { signal }) : mediaBytes
          await verify?.()
          assertCurrent()
          const value = await executePublicCapability({
            ...scope, data: options, signal, assertCurrent, checkFiles: verify,
            usage: { ...publicUsage(scope), sessionId: input.sessionId },
            media: [{ name: path.basename(mediaName), bytes, mimeType }],
          })
          assertCurrent()
          publicProvider = route.provider
          result = { ok: true, ...parseTranscription(value, options.timestamps), channelId: route.provider, model: route.model }
        } catch (error) {
          const reason = signal.aborted ? 'voice_stt_aborted' : error instanceof Error &&
            /^(?:usage_budget|transcription_file_changed|binding_expired|missing_transcription_timeline|invalid_transcription_\w+)$/u.test(error.message)
            ? error.message : 'transcription_service_failed'
          return fail(reason === 'usage_budget' || reason === 'binding_expired' ? 'blocked' : 'failed', reason,
            'The selected transcription service did not complete this request. Check the file, permissions and required timeline.')
        }
      }
    }
    result ??= await transcribeSpeech(
      {
        audioBase64: mediaBytes.toString('base64'),
        mimeType,
        fileName: path.basename(mediaName),
        sessionId: input.sessionId,
        ...(typeof args.channelId === 'string' && { channelId: args.channelId }),
        ...options,
        ...(explicitProvider ? { provider: explicitProvider } : {}),
        ...(explicitModel ? { model: explicitModel } : {}),
      },
      {
        agentSelection: true, mediaFile, configSnapshot: config,
        fetchImpl: input.fetchImpl,
        connectWebSocket: input.connectWebSocket,
        signal: input.signal,
        readSessionMetadata: () => ({
          ...(input.sessionPreference !== undefined ? { speechToTextExecution: input.sessionPreference } : {}),
          ...(input.activeChatProvider ? { apiProvider: input.activeChatProvider } : {}),
        }),
      },
    )

    if (!result.ok) {
      const reasonCode = result.reasonCode ?? 'transcribe_media_failed'
      const isBlocked = reasonCode === 'speech_to_text_disabled' || reasonCode === 'voice_stt_no_channel_configured'
      return fail(
        isBlocked ? 'blocked' : 'failed',
        reasonCode,
        result.error ?? 'Media transcription failed.',
        !isBlocked && reasonCode === 'voice_stt_upstream_http_error',
      )
    }
    try {
      parseTranscription(result, options.timestamps)
    } catch {
      return fail('failed', 'missing_transcription_timeline', 'The selected service did not return a valid requested timeline.')
    }
    if (input.signal?.aborted) return fail('failed', 'voice_stt_aborted', 'Transcription cancelled.')

    let savedRelativePath: string | undefined
    let saveError: string | undefined
    if (writeTarget) {
      try {
        let existingIdentity = null
        try {
          existingIdentity = input.filesystemAuthority.captureHostAuthorizedPathIdentity({
            context: input.executionContext,
            target: writeTarget,
            allowedKinds: ['file'],
          })
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code
          if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            throw error
          }
        }
        input.filesystemAuthority.writeHostAuthorizedFile({
          context: input.executionContext,
          target: writeTarget,
          expectedIdentity: existingIdentity,
          content: Buffer.from(result.text, 'utf8'),
          ...(input.onFileMutationTargetStart ? { onTargetStart: input.onFileMutationTargetStart } : {}),
        })
        savedRelativePath = writeTarget.relativePath
      } catch (error) {
        saveError = error instanceof Error ? error.message : `Failed to write transcript to '${writeTarget.relativePath}'.`
      }
    }

    return {
      status: 'completed',
      data: {
        status: 'completed',
        path: mediaPath,
        mimeType,
        byteLength,
        ...(result.words && { words: result.words }), ...(result.segments && { segments: result.segments }), ...(result.acousticEvents && { acousticEvents: result.acousticEvents }),
        provider: publicProvider ?? result.provider ?? result.channelId ?? '',
        channelId: result.channelId ?? 'google',
        model: result.model ?? '',
        text: result.text,
        charCount: result.text.length,
        ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
        ...(savedRelativePath ? { savedToPath: savedRelativePath } : {}),
        ...(saveError
          ? {
              saveError,
              reasonCode: 'transcribe_media_save_failed',
            }
          : {}),
      },
    }
  } finally { await dispose?.() }
}
