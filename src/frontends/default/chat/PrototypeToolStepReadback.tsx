// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { SessionImagePreview } from '@shared/chat/rendererMessagePage'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { DELIVER_ARTIFACT_TOOL_NAME, readChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import type { RendererToolResultLocator, RendererToolResultTextPage } from '@shared/chat/rendererToolResultReadback'
import { readToolCallFileChange, readToolCallSourceIcons } from '@shared/runtime/readback/toolCallDisplay'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { formatToolDisplayName } from '@shared/tools/toolUserPresentation'
import { hasExactWorkspaceDiffCounts, type WorkspaceTextDiff } from '@shared/workspace/workspaceTextDiff'
import { getMergedCommandCalls } from '@/features/chat/activity/activityDisplayGrouping'
import { resolveWorkspaceReference } from '@/features/chat/activity/chatRichContent'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import { isToolResultRecord, parseToolResultRecord, readCompletedToolData } from '@/features/chat/activity/toolResultReadback'
import { parseFrozenWorkspaceDiff } from '@/features/chat/attachments/editedFilesProjection'
import {
  historyImageCrossOrigin,
  readToolCallHistoryImagePreviews,
  useToolCallImageOwners,
} from '@/features/chat/attachments/historyImageReadback'
import { TimelineImage } from '@/features/chat/attachments/TimelineImage'
import type { WorkbenchMediaLightboxItem } from '@/features/chat/attachments/WorkbenchMediaLightbox'
import { buildWorkspaceImageLightboxItem } from '@/features/chat/attachments/workspaceImageLightboxBridge'
import { extractRecordingAttachmentId, isRunningToolCall, type Translator } from '@/features/chat/message-list/toolCallPresentation'
import { useBuiltinModuleEnabled } from '@/features/extensions/BuiltinModuleRegistry'
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
import { resolveInlinePreviewSource } from '@/features/files/components/fileViewerFormatting'
import { resolveRegisteredWorkspaceSystemPathRequest } from '@/features/workspace/workspaceSystemPathRequest'
import { usePrototypeText, type PrototypeText } from '@/i18n/usePrototypeText'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { useWorkbenchStore } from '@/store'
import { PrototypeInlineDiffView } from './PrototypeInlineDiffView'
import { GenerationDetailsButton, useGenerationAction } from '../content/GenerationDetails'
import { ArtifactTurnContext } from '../content/PrototypeArtifacts'
import './PrototypeEditedFiles.css'
import './PrototypeViewImageActivity.css'
import './PrototypeToolStepReadback.css'

const WorkbenchMediaLightbox = lazy(() =>
  import('@/features/chat/attachments/WorkbenchMediaLightbox').then((module) => ({
    default: module.WorkbenchMediaLightbox,
  })),
)

const PROTOCOL_ENVELOPE_KEYS = new Set([
  'ok',
  'status',
  'capabilityName',
  'toolName',
  'guidance',
  'nextAction',
  'sourceStatus',
])

const GENERIC_RETRY_GUIDANCE = 'Inspect the typed reason before issuing a distinct corrected tool call.'

interface UnwrappedToolPayload {
  readonly ok: boolean
  readonly data: Record<string, unknown> | null
  readonly textFallback: string | null
  readonly errorMessage: string | null
  readonly guidance: string | null
}

function readActionableGuidance(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed === GENERIC_RETRY_GUIDANCE) return null
  return trimmed
}

function formatUnwrappedToolFailure(unwrapped: UnwrappedToolPayload | null, fallback: string): string {
  const primary = unwrapped?.errorMessage ?? unwrapped?.textFallback ?? fallback
  const guidance = unwrapped?.guidance
  if (!guidance || primary.includes(guidance)) return primary
  return `${primary}\n\n${guidance}`
}

function unwrapToolPayload(rawResult: string | undefined): UnwrappedToolPayload | null {
  if (!rawResult) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawResult)
  } catch {
    return { ok: true, data: null, textFallback: rawResult, errorMessage: null, guidance: null }
  }
  if (!isToolResultRecord(parsed)) {
    return { ok: true, data: null, textFallback: typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2), errorMessage: null, guidance: null }
  }
  let current: Record<string, unknown> = parsed
  if (Array.isArray(current.content)) {
    const joined = current.content
      .filter((part) => isToolResultRecord(part) && part.type === 'text' && typeof part.text === 'string')
      .map((part) => String(part.text))
      .join('')
    if (joined) {
      try {
        const inner: unknown = JSON.parse(joined)
        if (isToolResultRecord(inner)) current = inner
        else return { ok: current.status !== 'failed', data: null, textFallback: joined, errorMessage: current.status === 'failed' ? joined : null, guidance: null }
      } catch {
        return { ok: current.status !== 'failed', data: null, textFallback: joined, errorMessage: current.status === 'failed' ? joined : null, guidance: null }
      }
    }
  }
  let ok = true
  let errorMessage: string | null = null
  let guidance: string | null = readActionableGuidance(current.guidance)
  for (let depth = 0; depth < 2; depth += 1) {
    if (current.ok === false || current.success === false || current.status === 'failed' || current.status === 'blocked') {
      ok = false
    }
    guidance ??= readActionableGuidance(current.guidance)
    if (isToolResultRecord(current.error) && typeof current.error.message === 'string') {
      errorMessage = current.error.message
    } else if (!ok && typeof current.message === 'string') {
      errorMessage = current.message
    }
    if (isToolResultRecord(current.data) && (typeof current.ok === 'boolean' || typeof current.toolName === 'string' || typeof current.capabilityName === 'string')) {
      current = current.data
    } else {
      break
    }
  }
  guidance ??= readActionableGuidance(current.guidance)
  if (!ok && !errorMessage && typeof current.message === 'string') {
    errorMessage = current.message
  }
  return { ok, data: current, textFallback: null, errorMessage, guidance }
}

function stripProtocolKeys(record: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (PROTOCOL_ENVELOPE_KEYS.has(key)) continue
    cleaned[key] = value
  }
  return cleaned
}

function formatRawPayload(call: ToolCall): string {
  const merged = getMergedCommandCalls(call)
  if (merged.length > 1) {
    return JSON.stringify(
      merged.map((entry) => {
        let parsedResult: unknown = entry.result
        if (typeof entry.result === 'string') {
          try { parsedResult = JSON.parse(entry.result) } catch { parsedResult = entry.result }
        }
        return {
          id: entry.id,
          name: entry.name,
          status: entry.status,
          arguments: entry.arguments,
          result: parsedResult,
        }
      }),
      null,
      2,
    )
  }
  const source = call.result ?? call.argumentsJson
  if (typeof source === 'string') {
    try {
      return JSON.stringify(JSON.parse(source), null, 2)
    } catch {
      return source
    }
  }
  return JSON.stringify(call.arguments ?? {}, null, 2)
}

function readArgString(args: Record<string, unknown> | null | undefined, keys: readonly string[]): string | undefined {
  if (!args) return undefined
  for (const key of keys) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return undefined
}

export interface AssembledCommandReadback {
  readonly commandText: string
  readonly output: string
  readonly exitCode?: number
  readonly wallSeconds?: number
  readonly stillRunning: boolean
}

export function assembleCommandStepReadback(call: ToolCall): AssembledCommandReadback {
  const calls = getMergedCommandCalls(call)
  const root = calls[0] ?? call
  const rootArgs = root.arguments ?? {}
  const rawCommand = readArgString(rootArgs, ['command', 'cmd'])
  const rawSession = rootArgs.session_id ?? rootArgs.task_id
  const commandText = rawCommand ?? (rawSession !== undefined ? `#${String(rawSession)}` : root.name)

  const chunks: string[] = []
  const seenByteWindows = new Set<string>()
  let exitCode: number | undefined
  let wallSeconds: number | undefined
  let processComplete: boolean | undefined

  for (const entry of calls) {
    const unwrapped = unwrapToolPayload(entry.result)
    const data = unwrapped?.data
    if (!data) {
      if (unwrapped?.textFallback) chunks.push(unwrapped.textFallback)
      continue
    }
    const startOffset = typeof data.start_offset === 'number' && Number.isSafeInteger(data.start_offset) ? data.start_offset : undefined
    const nextOffset = typeof data.next_offset === 'number' && Number.isSafeInteger(data.next_offset) ? data.next_offset : undefined
    const piece = typeof data.output === 'string'
      ? data.output
      : [typeof data.stdout === 'string' ? data.stdout : '', typeof data.stderr === 'string' ? data.stderr : ''].filter(Boolean).join('\n')

    if (piece.length > 0) {
      if (startOffset !== undefined && nextOffset !== undefined && nextOffset > startOffset) {
        const windowKey = `${startOffset}:${nextOffset}`
        if (!seenByteWindows.has(windowKey)) {
          seenByteWindows.add(windowKey)
          chunks.push(piece)
        }
      } else {
        chunks.push(piece)
      }
    }

    const code = typeof data.exit_code === 'number' && Number.isSafeInteger(data.exit_code)
      ? data.exit_code
      : typeof data.exitCode === 'number' && Number.isSafeInteger(data.exitCode)
        ? data.exitCode
        : undefined
    if (code !== undefined) exitCode = code

    if (typeof data.wall_time_seconds === 'number' && Number.isFinite(data.wall_time_seconds)) {
      wallSeconds = data.wall_time_seconds
    } else if (typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)) {
      wallSeconds = data.durationMs / 1000
    }
    if (typeof data.process_complete === 'boolean') {
      processComplete = data.process_complete
    }
  }

  const anyRunning = calls.some(isRunningToolCall)
  const stillRunning = anyRunning || (processComplete === false && exitCode === undefined)
  return {
    commandText,
    output: chunks.join(''),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(wallSeconds !== undefined ? { wallSeconds } : {}),
    stillRunning,
  }
}

interface GrepFileGroup {
  readonly path: string
  readonly count: number
  readonly hits: readonly { readonly line?: number; readonly text: string }[]
}

function extractGrepGroups(data: Record<string, unknown>): { readonly groups: readonly GrepFileGroup[]; readonly totalMatches: number } | null {
  const byFile = new Map<string, { count: number; hits: { line?: number; text: string }[] }>()

  if (Array.isArray(data.rows)) {
    for (const row of data.rows) {
      if (!isToolResultRecord(row) || typeof row.path !== 'string') continue
      const entry = byFile.get(row.path) ?? { count: 0, hits: [] }
      entry.count += 1
      if (typeof row.text === 'string' && entry.hits.length < 4) {
        entry.hits.push({
          ...(typeof row.line === 'number' && Number.isSafeInteger(row.line) ? { line: row.line } : {}),
          text: row.text,
        })
      }
      byFile.set(row.path, entry)
    }
  } else if (Array.isArray(data.counts)) {
    for (const row of data.counts) {
      if (!isToolResultRecord(row) || typeof row.path !== 'string') continue
      const count = typeof row.count === 'number' && Number.isSafeInteger(row.count) ? row.count : 1
      byFile.set(row.path, { count, hits: [] })
    }
  } else if (Array.isArray(data.matches)) {
    for (const raw of data.matches) {
      if (typeof raw !== 'string' || !raw.trim()) continue
      const parsed = raw.match(/^(.+?):(\d+):(.*)$/u)
      if (parsed) {
        const [, path, lineStr, snippet] = parsed
        const entry = byFile.get(path!) ?? { count: 0, hits: [] }
        entry.count += 1
        if (entry.hits.length < 4) {
          entry.hits.push({ line: Number(lineStr), text: snippet ?? '' })
        }
        byFile.set(path!, entry)
      } else {
        const path = raw.trim()
        const entry = byFile.get(path) ?? { count: 0, hits: [] }
        entry.count += 1
        byFile.set(path, entry)
      }
    }
  } else if (Array.isArray(data.files)) {
    for (const raw of data.files) {
      if (typeof raw !== 'string' || !raw.trim()) continue
      byFile.set(raw.trim(), { count: 1, hits: [] })
    }
  } else {
    return null
  }

  const groups: GrepFileGroup[] = [...byFile.entries()].map(([path, info]) => ({
    path,
    count: info.count,
    hits: info.hits,
  }))
  const reportedMatches = typeof data.matchCount === 'number' && Number.isSafeInteger(data.matchCount)
    ? data.matchCount
    : typeof data.totalMatches === 'number' && Number.isSafeInteger(data.totalMatches)
      ? data.totalMatches
      : groups.reduce((sum, item) => sum + item.count, 0)
  return { groups, totalMatches: reportedMatches }
}

export function extractStepEditSnapshot(call: ToolCall): {
  readonly path?: string
  readonly frozenDiff?: WorkspaceTextDiff
  readonly diffTooLarge: boolean
} {
  const displayChange = readToolCallFileChange(call.displayJson)
  const completed = readCompletedToolData(call)
  const data = completed?.data
  const summary = isToolResultRecord(data?.writeSummary) ? data.writeSummary : null
  const rawPath = displayChange?.path
    ?? (typeof data?.workspaceFile === 'string' ? data.workspaceFile : undefined)
    ?? (typeof summary?.workspaceFile === 'string' ? summary.workspaceFile : undefined)
    ?? (typeof data?.path === 'string' ? data.path : undefined)
    ?? readArgString(call.arguments, ['file_path', 'filePath', 'target_file', 'targetFile', 'path', 'file'])
  const validPath = rawPath && resolveWorkspaceReference(rawPath).ok ? rawPath : rawPath

  const rawDiff = displayChange?.frozenDiff ?? data?.editDiff ?? data?.frozenDiff
  const diffTooLarge = isToolResultRecord(rawDiff) && rawDiff.tooLarge === true
  const frozenDiff = parseFrozenWorkspaceDiff(rawDiff) ?? undefined
  return {
    ...(validPath ? { path: validPath } : {}),
    ...(frozenDiff ? { frozenDiff } : {}),
    diffTooLarge,
  }
}

export function describeCompletedStepMeta(
  call: ToolCall,
  _t: Translator,
  uiText: PrototypeText,
): ReactNode | undefined {
  if (call.status !== 'completed' && call.status !== 'failed') return undefined
  const logical = resolveBuiltinToolLogicalName(call.name)
  const lower = call.name.toLowerCase()

  if (logical === 'file_edit' || logical === 'file_write' || lower === 'file_edit' || lower === 'file_write') {
    const { frozenDiff } = extractStepEditSnapshot(call)
    if (frozenDiff && hasExactWorkspaceDiffCounts(frozenDiff)) {
      return (
        <span className="hbs-tool-step-diff-stat">
          <span className="hbs-edited-files__add">+{frozenDiff.additions}</span>
          <span className="hbs-edited-files__del">−{frozenDiff.deletions}</span>
        </span>
      )
    }
    return undefined
  }

  if (logical === 'grep' || lower === 'grep' || lower === 'search_files') {
    const completed = readCompletedToolData(call)
    if (!completed) return undefined
    const parsed = extractGrepGroups(completed.data)
    if (parsed) return uiText('{{count}} 处匹配', { count: parsed.totalMatches })
    return undefined
  }

  if (logical === 'glob' || lower === 'glob' || lower === 'glob_files' || lower === 'list_files') {
    const completed = readCompletedToolData(call)
    if (!completed) return undefined
    const reportedCount = typeof completed.data.totalCount === 'number'
      && Number.isSafeInteger(completed.data.totalCount)
      && completed.data.totalCount >= 0
      ? completed.data.totalCount
      : undefined
    const list = Array.isArray(completed.data.entries)
      ? completed.data.entries
      : Array.isArray(completed.data.matches)
        ? completed.data.matches
        : Array.isArray(completed.data.files)
          ? completed.data.files
          : undefined
    if (reportedCount !== undefined) return uiText('{{count}} 项', { count: reportedCount })
    if (list) return uiText('{{count}} 项', { count: list.length })
    return undefined
  }

  if (logical === 'run_command' || lower === 'exec_command' || lower === 'run_command') {
    const assembled = assembleCommandStepReadback(call)
    if (assembled.exitCode !== undefined && assembled.exitCode !== 0) {
      return uiText('退出码 {{code}}', { code: assembled.exitCode })
    }
  }

  if (logical === 'media_read' || lower === 'media_read') {
    const completed = readCompletedToolData(call)
    if (!completed) return undefined
    const range = readMediaSliceRange(completed.data, call.arguments)
    if (range) return range.label
    if (typeof completed.data.durationSec === 'number' && Number.isFinite(completed.data.durationSec) && completed.data.durationSec > 0) {
      return formatMediaTimestamp(completed.data.durationSec)
    }
    return undefined
  }

  if (logical === 'extract_keyframes' || lower === 'extract_keyframes') {
    const completed = readCompletedToolData(call)
    if (!completed) return undefined
    const count = Array.isArray(completed.data.frames)
      ? completed.data.frames.length
      : typeof completed.data.frameCount === 'number' && Number.isSafeInteger(completed.data.frameCount) && completed.data.frameCount > 0
        ? completed.data.frameCount
        : 0
    if (count > 0) return uiText('{{count}} 帧', { count })
    return undefined
  }

  return undefined
}

function formatMediaTimestamp(seconds: number, fractional = false): string {
  const safe = Math.max(0, seconds)
  const totalSeconds = Math.floor(safe)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const secs = totalSeconds % 60
  const frac = fractional ? `.${Math.floor((safe - totalSeconds) * 10)}` : ''
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}${frac}`
  }
  return `${minutes}:${String(secs).padStart(2, '0')}${frac}`
}

function readMediaSliceRange(
  data: Record<string, unknown> | null,
  args: Record<string, unknown> | null | undefined,
): { readonly startSec: number; readonly endSec?: number; readonly label: string } | null {
  const slice = isToolResultRecord(data?.slice) ? data.slice : null
  const track = isToolResultRecord(slice?.audio)
    ? slice.audio
    : isToolResultRecord(slice?.video)
      ? slice.video
      : slice
  const rawStart = typeof track?.startOffsetSeconds === 'number' && Number.isFinite(track.startOffsetSeconds)
    ? track.startOffsetSeconds
    : typeof args?.start_sec === 'number' && Number.isFinite(args.start_sec)
      ? args.start_sec
      : typeof args?.start_offset_seconds === 'number' && Number.isFinite(args.start_offset_seconds)
        ? args.start_offset_seconds
        : undefined
  const rawEnd = typeof track?.endOffsetSeconds === 'number' && Number.isFinite(track.endOffsetSeconds)
    ? track.endOffsetSeconds
    : typeof args?.end_sec === 'number' && Number.isFinite(args.end_sec)
      ? args.end_sec
      : typeof args?.end_offset_seconds === 'number' && Number.isFinite(args.end_offset_seconds)
        ? args.end_offset_seconds
        : undefined
  if (rawStart === undefined && rawEnd === undefined) return null
  const startSec = Math.max(0, rawStart ?? 0)
  const endSec = rawEnd !== undefined && rawEnd > startSec ? rawEnd : undefined
  const label = endSec !== undefined
    ? `${formatMediaTimestamp(startSec)}–${formatMediaTimestamp(endSec)}`
    : `${formatMediaTimestamp(startSec)}+`
  return { startSec, ...(endSec !== undefined ? { endSec } : {}), label }
}

function formatCompactByteSize(byteLength: unknown): string {
  if (typeof byteLength !== 'number' || !Number.isFinite(byteLength) || byteLength < 0) return ''
  if (byteLength < 1024) return `${byteLength} B`
  if (byteLength < 1024 * 1024) return `${(byteLength / 1024).toFixed(1)} KB`
  return `${(byteLength / (1024 * 1024)).toFixed(2)} MB`
}

function readMediaReviewSummary(review: unknown): string | null {
  if (typeof review === 'string' && review.trim()) return review.trim()
  if (!isToolResultRecord(review)) return null
  for (const key of ['answer', 'summary', 'text', 'output', 'response']) {
    const value = review[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function MediaReadStepPreview({
  call,
  data,
  workspaceRoot,
  sessionId,
  rawToggle,
}: {
  readonly call: ToolCall
  readonly data: Record<string, unknown>
  readonly workspaceRoot?: string
  readonly sessionId?: string
  readonly rawToggle: ReactNode
}) {
  const uiText = usePrototypeText()
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const rawPath = (typeof data.path === 'string' && data.path.trim() ? data.path.trim() : undefined)
    ?? readArgString(call.arguments, ['path', 'file_path', 'filePath', 'uri', 'attachmentUri'])
    ?? ''
  const displayName = (typeof data.name === 'string' && data.name.trim() ? data.name.trim() : undefined)
    ?? (rawPath ? rawPath.split(/[/\\]/u).filter(Boolean).pop() ?? rawPath : formatToolDisplayName(call.name))
  const category = data.category === 'audio' ? 'audio' : 'video'
  const transfer = typeof data.transfer === 'string' ? data.transfer : ''
  const isRemoteUrl = /^https?:\/\//iu.test(rawPath)
  const isMetadataOnly = transfer === 'metadata_only'
  const attachmentId = rawPath ? extractRecordingAttachmentId(rawPath) : undefined
  const sliceRange = readMediaSliceRange(data, call.arguments)
  const durationLabel = typeof data.durationSec === 'number' && Number.isFinite(data.durationSec) && data.durationSec > 0
    ? formatMediaTimestamp(data.durationSec)
    : ''
  const sizeLabel = formatCompactByteSize(data.byteLength)
  const reviewText = readMediaReviewSummary(data.review)
  const canJump = Boolean(rawPath && !isRemoteUrl && !attachmentId && workspaceRoot && resolveWorkspaceReference(rawPath).ok)

  const resolvedWorkspaceSource = useMemo(() => {
    if (!rawPath || isRemoteUrl || attachmentId) return null
    const roots = [
      ...(workspaceRoot ? [{ path: workspaceRoot }] : []),
      ...workspaces,
      ...Object.values(worktrees),
    ]
    const matched = resolveRegisteredWorkspaceSystemPathRequest(roots, rawPath)
    if (matched) return { workspacePath: matched.folderPath, relativePath: matched.relativePath }
    const cleaned = rawPath.replace(/^(?:\.[\\/])+/u, '').replace(/^[\\/]+/u, '')
    if (workspaceRoot && cleaned && !/^[a-zA-Z]:[\\/]/u.test(rawPath) && !cleaned.split(/[/\\]/u).includes('..')) {
      return { workspacePath: workspaceRoot, relativePath: cleaned }
    }
    return null
  }, [attachmentId, isRemoteUrl, rawPath, workspaceRoot, workspaces, worktrees])

  const shouldLoadPlayer = !isMetadataOnly && !isRemoteUrl && Boolean(resolvedWorkspaceSource || (attachmentId && sessionId))
  const [playerState, setPlayerState] = useState<{ status: 'idle' | 'loading' | 'ready' | 'unavailable'; url?: string }>(() => ({
    status: shouldLoadPlayer ? 'loading' : 'idle',
  }))

  useEffect(() => {
    if (!shouldLoadPlayer) {
      setPlayerState({ status: 'idle' })
      return
    }
    let active = true
    setPlayerState({ status: 'loading' })
    void (async () => {
      try {
        if (attachmentId && sessionId && typeof window !== 'undefined' && typeof window.workbench?.readChatStoredAttachmentPreview === 'function') {
          const preview = await window.workbench.readChatStoredAttachmentPreview({
            sessionId,
            messageId: attachmentId,
            attachmentIndex: 0,
          })
          if (!active) return
          if (preview && 'url' in preview && typeof preview.url === 'string' && preview.url) {
            setPlayerState({ status: 'ready', url: preview.url })
            return
          }
        }
        if (resolvedWorkspaceSource && typeof window !== 'undefined' && typeof window.workbench?.readWorkspaceFile === 'function') {
          const state = useWorkbenchStore.getState()
          const session = state.sessions.find((item) => item.id === sessionId)
          const workspace = [...workspaces, ...Object.values(worktrees)].find(
            (ws) => ws.path.replace(/\\/gu, '/').toLowerCase() === resolvedWorkspaceSource.workspacePath.replace(/\\/gu, '/').toLowerCase(),
          )
          const context = buildWorkspaceFileOperationContext({
            session,
            sessionId,
            workspace,
            workspaceRoot: resolvedWorkspaceSource.workspacePath,
            source: 'chat',
            actor: 'user',
          })
          const file = await window.workbench.readWorkspaceFile(
            resolvedWorkspaceSource.workspacePath,
            resolvedWorkspaceSource.relativePath,
            context,
          )
          if (!active) return
          const url = resolveInlinePreviewSource(file)
          if (url) {
            setPlayerState({ status: 'ready', url })
            return
          }
        }
      } catch {
        // Degrade gracefully when the source file was moved or deleted.
      }
      if (active) setPlayerState({ status: 'unavailable' })
    })()
    return () => { active = false }
  }, [attachmentId, resolvedWorkspaceSource, sessionId, shouldLoadPlayer, workspaces, worktrees])

  const metaParts = [
    sliceRange ? sliceRange.label : durationLabel,
    sliceRange && durationLabel ? `/ ${durationLabel}` : '',
    isMetadataOnly ? uiText('仅元数据') : '',
    sizeLabel,
  ].filter(Boolean)

  return (
    <div className="hbs-tool-readback" data-hbs-tool-readback="media-read">
      <div className="hbs-tool-readback__bar">
        <div className="hbs-tool-readback__summary">
          {!isRemoteUrl && <FileTypeIcon path={rawPath || displayName} size={13} />}
          {canJump ? (
            <button
              type="button"
              className="hbs-tool-readback__link"
              onClick={() => openWorkspacePath(workspaceRoot, rawPath)}
            >
              <span className="hbs-tool-readback__truncate">{displayName}</span>
            </button>
          ) : isRemoteUrl ? (
            <a href={rawPath} target="_blank" rel="noreferrer noopener" className="hbs-tool-readback__link">
              <span className="hbs-tool-readback__truncate">{displayName}</span>
            </a>
          ) : (
            <span className="hbs-tool-readback__truncate">{displayName}</span>
          )}
          {metaParts.length > 0 && <span className="hbs-tool-readback__meta">· {metaParts.join(' · ')}</span>}
        </div>
        {rawToggle}
      </div>
      {(shouldLoadPlayer || reviewText) && (
        <div className="hbs-tool-readback__media-body">
          {playerState.status === 'loading' && (
            <div className="hbs-tool-readback__media-skeleton" role="status" aria-label={uiText('正在加载媒体预览…')} />
          )}
          {playerState.status === 'ready' && playerState.url && (
            category === 'audio' ? (
              <audio
                className="hbs-tool-readback__media-player hbs-tool-readback__media-player--audio"
                controls
                preload="metadata"
                src={playerState.url}
                onLoadedMetadata={(event) => {
                  if (sliceRange && sliceRange.startSec > 0 && Number.isFinite(event.currentTarget.duration)) {
                    event.currentTarget.currentTime = Math.min(sliceRange.startSec, event.currentTarget.duration)
                  }
                }}
                onError={() => setPlayerState({ status: 'unavailable' })}
              />
            ) : (
              <video
                className="hbs-tool-readback__media-player hbs-tool-readback__media-player--video"
                controls
                preload="metadata"
                playsInline
                src={playerState.url}
                onLoadedMetadata={(event) => {
                  if (sliceRange && sliceRange.startSec > 0 && Number.isFinite(event.currentTarget.duration)) {
                    event.currentTarget.currentTime = Math.min(sliceRange.startSec, event.currentTarget.duration)
                  }
                }}
                onError={() => setPlayerState({ status: 'unavailable' })}
              />
            )
          )}
          {playerState.status === 'unavailable' && (
            <div className="hbs-tool-readback__meta">{uiText('原媒体文件已移动或不可用')}</div>
          )}
          {reviewText && <p className="hbs-tool-readback__media-review">{reviewText}</p>}
        </div>
      )}
    </div>
  )
}

function ExtractKeyframesStepPreview({
  call,
  data,
  workspaceRoot,
  sessionId,
  rawToggle,
}: {
  readonly call: ToolCall
  readonly data: Record<string, unknown>
  readonly workspaceRoot?: string
  readonly sessionId?: string
  readonly rawToggle: ReactNode
}) {
  const uiText = usePrototypeText()
  const toolCallOwners = useToolCallImageOwners()
  const owner = toolCallOwners?.get(call.id)
  const rawPath = (typeof data.path === 'string' && data.path.trim() ? data.path.trim() : undefined)
    ?? readArgString(call.arguments, ['path', 'file_path', 'filePath', 'uri', 'attachmentUri'])
    ?? ''
  const displayName = (typeof data.name === 'string' && data.name.trim() ? data.name.trim() : undefined)
    ?? (rawPath ? rawPath.split(/[/\\]/u).filter(Boolean).pop() ?? rawPath : formatToolDisplayName(call.name))
  const modeLabel = data.mode === 'scene' ? uiText('场景变化') : uiText('定长采样')
  const timesOnly = data.timesOnly === true
  const frames = useMemo(
    () => (Array.isArray(data.frames) ? data.frames : [])
      .filter(isToolResultRecord)
      .map((frame, index) => ({
        index: typeof frame.index === 'number' && Number.isSafeInteger(frame.index) ? frame.index : index + 1,
        timestampSec: typeof frame.timestampSec === 'number' && Number.isFinite(frame.timestampSec) ? frame.timestampSec : 0,
      })),
    [data.frames],
  )
  const canJump = Boolean(rawPath && !extractRecordingAttachmentId(rawPath) && workspaceRoot && resolveWorkspaceReference(rawPath).ok)
  const canReadHistory = !timesOnly && frames.length > 0 && Boolean(sessionId)
    && typeof window !== 'undefined' && typeof window.workbench?.readHistoryImagePreviews === 'function'
  const [previews, setPreviews] = useState<readonly SessionImagePreview[] | null>(null)
  const [loading, setLoading] = useState(canReadHistory)
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  useEffect(() => {
    if (!canReadHistory || !sessionId) {
      setLoading(false)
      setPreviews(null)
      return
    }
    let active = true
    setLoading(true)
    void readToolCallHistoryImagePreviews({
      sessionId,
      messageId: owner?.messageId ?? sessionId,
      toolCallId: call.id,
    }).then((items) => {
      if (!active) return
      setPreviews(items.length > 0 ? items : [])
      setLoading(false)
    }).catch(() => {
      if (!active) return
      setPreviews([])
      setLoading(false)
    })
    return () => { active = false }
  }, [call.id, canReadHistory, owner?.messageId, sessionId])

  const lightboxItems = useMemo<readonly WorkbenchMediaLightboxItem[]>(() => {
    if (!previews?.length) return []
    return previews.map((image, idx) => {
      const frame = frames[idx]
      const timeSuffix = frame ? ` · ${formatMediaTimestamp(frame.timestampSec, true)}` : ''
      const artifact: ChatDeliveredArtifact = {
        id: `keyframe:${call.id}:${idx}`,
        kind: 'image',
        name: `${displayName}${timeSuffix}`,
        path: rawPath || displayName,
        ...(workspaceRoot ? { workspacePath: workspaceRoot } : {}),
        byteLength: image.byteLength,
      }
      return buildWorkspaceImageLightboxItem({
        id: `${call.id}:frame:${idx}`,
        artifact,
        source: null,
        previewUrl: image.src,
        callId: call.id,
      })
    })
  }, [call.id, displayName, frames, previews, rawPath, workspaceRoot])

  return (
    <>
      <div className="hbs-tool-readback" data-hbs-tool-readback="keyframes">
        <div className="hbs-tool-readback__bar">
          <div className="hbs-tool-readback__summary">
            <FileTypeIcon path={rawPath || displayName} size={13} />
            {canJump ? (
              <button
                type="button"
                className="hbs-tool-readback__link"
                onClick={() => openWorkspacePath(workspaceRoot, rawPath)}
              >
                <span className="hbs-tool-readback__truncate">{displayName}</span>
              </button>
            ) : (
              <span className="hbs-tool-readback__truncate">{displayName}</span>
            )}
            <span className="hbs-tool-readback__meta">
              · {modeLabel}{frames.length > 0 ? ` · ${uiText('{{count}} 帧', { count: frames.length })}` : ''}
            </span>
          </div>
          {rawToggle}
        </div>
        <div className="hbs-tool-readback__keyframes-body">
          {loading ? (
            <div className="hbs-view-image-strip" role="list">
              {frames.slice(0, 6).map((frame) => (
                <div key={frame.index} role="listitem" className="hbs-view-image-tile hbs-view-image-tile--placeholder hbs-view-image-tile--loading">
                  <span className="hbs-view-image-tile__name">{formatMediaTimestamp(frame.timestampSec, true)}</span>
                </div>
              ))}
            </div>
          ) : previews && previews.length > 0 ? (
            <div className="hbs-view-image-strip" role="list" data-hbs-keyframe-strip={previews.length}>
              {previews.map((image, idx) => {
                const frame = frames[idx]
                const timeLabel = frame ? formatMediaTimestamp(frame.timestampSec, true) : `#${idx + 1}`
                const src = image.thumbnailSrc ?? image.src
                return (
                  <button
                    key={`${image.digest}-${idx}`}
                    type="button"
                    role="listitem"
                    className="hbs-view-image-tile hbs-tool-readback__keyframe-tile"
                    title={`${displayName} · ${timeLabel}`}
                    aria-label={`${uiText('查看关键帧')} ${timeLabel}`}
                    onClick={() => setLightboxIndex(idx)}
                  >
                    <TimelineImage
                      owner={call}
                      className="hbs-view-image-tile__img"
                      src={src}
                      crossOrigin={historyImageCrossOrigin(src)}
                      alt={`${displayName} ${timeLabel}`}
                      width={image.width}
                      height={image.height}
                      decoding="async"
                      draggable={false}
                    />
                    <span className="hbs-tool-readback__keyframe-time">{timeLabel}</span>
                  </button>
                )
              })}
            </div>
          ) : frames.length > 0 ? (
            <div className="hbs-tool-readback__time-chips">
              {frames.map((frame) => (
                <span key={frame.index} className="hbs-tool-readback__time-chip">
                  #{frame.index} · {formatMediaTimestamp(frame.timestampSec, true)}
                </span>
              ))}
            </div>
          ) : (
            <div className="hbs-tool-readback__meta">{uiText('未提取到关键帧')}</div>
          )}
        </div>
      </div>
      {lightboxIndex !== null && lightboxItems.length > 0 && (
        <Suspense fallback={null}>
          <WorkbenchMediaLightbox
            items={lightboxItems}
            initialIndex={Math.min(lightboxIndex, lightboxItems.length - 1)}
            screenLabel={uiText('关键帧预览')}
            onClose={() => setLightboxIndex(null)}
          />
        </Suspense>
      )}
    </>
  )
}

function openWorkspacePath(workspaceRoot: string | undefined, relativePath: string, startLine?: number) {
  if (!workspaceRoot || !resolveWorkspaceReference(relativePath).ok) return
  useWorkbenchStore.getState().openWorkbenchSurface('files', {
    workspacePath: workspaceRoot,
    path: relativePath,
    ...(startLine && startLine > 0 ? { startLine } : {}),
  })
}

function RetainedToolResult({ locator }: { locator: RendererToolResultLocator }) {
  const uiText = usePrototypeText()
  const [offsets, setOffsets] = useState<readonly number[]>([])
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<RendererToolResultTextPage | 'unavailable' | null>(null)
  const [reader] = useState(() => crypto.randomUUID())
  const offset = offsets.at(-1)
  const opened = offset !== undefined
  useEffect(() => {
    if (opened) return () => { void window.workbench.releaseToolResultText?.(reader).catch(() => {}) }
  }, [opened, reader])
  useEffect(() => {
    if (offset === undefined) return
    let current = true
    void Promise.resolve().then(() => {
      if (!current) return null
      const request = { ...locator, offset }
      return typeof window.workbench.releaseToolResultText === 'function'
        ? window.workbench.readToolResultText(request, reader)
        : window.workbench.readToolResultText(request)
    }).then(
      (page) => { if (current && page) setResult(page) },
      () => { if (current) setResult('unavailable') },
    )
    return () => { current = false }
  }, [attempt, locator, offset, reader])
  const show = (next: readonly number[]) => { setResult(null); setOffsets(next) }

  return <div className="hbs-tool-readback" data-hbs-tool-readback="retained-output">
    <div className="hbs-tool-readback__bar">
      <button type="button" className="hbs-tool-readback__link" aria-expanded={offset !== undefined} onClick={() => show(offset === undefined ? [0] : [])}>{uiText('读取完整输出')}</button>
      {result && result !== 'unavailable' && <>
        <button type="button" className="hbs-tool-readback__link" disabled={offsets.length < 2} onClick={() => show(offsets.slice(0, -1))}>{uiText('上一页')}</button>
        <button type="button" className="hbs-tool-readback__link" disabled={result.nextOffset === null} onClick={() => { if (result.nextOffset !== null) show([...offsets, result.nextOffset]) }}>{uiText('下一页')}</button>
      </>}
    </div>
    {offset !== undefined && (result === 'unavailable'
      ? <div className="hbs-tool-readback__empty" role="status">{uiText('暂时无法读取保存的输出。')} <button type="button" className="hbs-tool-readback__link" onClick={() => { setResult(null); setAttempt((value) => value + 1) }}>{uiText('重试')}</button></div>
      : result === null
        ? <div className="hbs-tool-readback__empty" role="status">{uiText('正在读取输出…')}</div>
        : <div className="hbs-tool-readback__scroll"><pre className="hbs-tool-readback__pre">{result.text}</pre></div>)}
  </div>
}

export function PrototypeToolStepReadback(props: {
  readonly call: ToolCall
  readonly workspaceRoot?: string
  readonly sessionId?: string
}) {
  return <>
    <PrototypeToolStepPreview {...props} />
    {getMergedCommandCalls(props.call).map(({ resultReadback }) => resultReadback && (
      <RetainedToolResult key={JSON.stringify(resultReadback)} locator={resultReadback} />
    ))}
  </>
}

function PrototypeToolStepPreview({
  call,
  workspaceRoot,
  sessionId,
}: {
  readonly call: ToolCall
  readonly workspaceRoot?: string
  readonly sessionId?: string
}) {
  const uiText = usePrototypeText()
  const turnContext = useContext(ArtifactTurnContext)
  const effectiveSessionId = sessionId ?? turnContext?.sessionId
  const diffEnabled = useBuiltinModuleEnabled('diff')
  const generation = useGenerationAction()
  const [showRaw, setShowRaw] = useMessagePresentationState('raw-tool-output', false)

  const rawText = useMemo(() => formatRawPayload(call), [call])
  const unwrapped = useMemo(() => unwrapToolPayload(call.result), [call.result])
  const logical = resolveBuiltinToolLogicalName(call.name)
  const lower = call.name.toLowerCase()

  const rawToggle = (
    <button
      type="button"
      className="hbs-tool-readback__raw-toggle"
      aria-pressed={showRaw}
      aria-label={uiText('查看原始输出')}
      data-hbs-tooltip={uiText('查看原始输出')}
      onClick={(event) => {
        event.stopPropagation()
        setShowRaw((prev) => !prev)
      }}
    >
      {'{}'}
    </button>
  )

  if (showRaw) {
    return (
      <div className="hbs-tool-readback" data-hbs-tool-readback="raw">
        <div className="hbs-tool-readback__bar">
          <div className="hbs-tool-readback__summary">
            <span className="hbs-tool-readback__mono hbs-tool-readback__truncate">{call.name}</span>
          </div>
          {rawToggle}
        </div>
        <div className="hbs-tool-readback__scroll">
          <pre className="hbs-tool-readback__pre">{rawText}</pre>
        </div>
      </div>
    )
  }

  // 1. Command execution & session polling
  const isCommand = logical === 'run_command'
    || logical === 'task_output'
    || lower === 'exec_command'
    || lower === 'run_command'
    || lower === 'control_command'
    || lower === 'write_stdin'
  if (isCommand) {
    const assembled = assembleCommandStepReadback(call)
    const exitFailed = (assembled.exitCode !== undefined && assembled.exitCode !== 0) || call.status === 'failed'
    const durationText = assembled.wallSeconds !== undefined
      ? `${assembled.wallSeconds < 10 ? assembled.wallSeconds.toFixed(1) : Math.round(assembled.wallSeconds)}s`
      : undefined
    const statusLabel = assembled.stillRunning
      ? uiText('后台运行中')
      : assembled.exitCode !== undefined
        ? [uiText('退出码 {{code}}', { code: assembled.exitCode }), durationText].filter(Boolean).join(' · ')
        : durationText

    return (
      <div className="hbs-tool-readback" data-hbs-tool-readback="command">
        <div className="hbs-tool-readback__bar">
          <div className="hbs-tool-readback__summary">
            <span className="hbs-tool-readback__mono hbs-tool-readback__truncate" title={assembled.commandText}>
              $ {assembled.commandText}
            </span>
          </div>
          {statusLabel && (
            <span
              className={`hbs-tool-readback__badge${exitFailed ? ' hbs-tool-readback__badge--danger' : assembled.exitCode === 0 ? ' hbs-tool-readback__badge--success' : ''}`}
            >
              {statusLabel}
            </span>
          )}
          {rawToggle}
        </div>
        <div className="hbs-tool-readback__scroll">
          {assembled.output.trim() ? (
            <pre className="hbs-tool-readback__pre">{assembled.output}</pre>
          ) : unwrapped?.errorMessage ? (
            <pre className="hbs-tool-readback__pre hbs-tool-readback__pre--error">{formatUnwrappedToolFailure(unwrapped, rawText)}</pre>
          ) : (
            <div className="hbs-tool-readback__empty">
              {uiText(assembled.stillRunning || call.status === 'running' ? '等待命令输出…' : '无标准输出')}
            </div>
          )}
        </div>
      </div>
    )
  }

  // 2. File Edit / Write inline diff
  if (logical === 'file_edit' || logical === 'file_write' || lower === 'file_edit' || lower === 'file_write' || lower === 'apply_patch') {
    const { path, frozenDiff, diffTooLarge } = extractStepEditSnapshot(call)
    const canOpen = Boolean(path && (diffEnabled || workspaceRoot))
    const openTarget = () => {
      if (!path) return
      if (diffEnabled) {
        useWorkbenchStore.getState().openWorkbenchSurface('diff', { path, workspacePath: workspaceRoot })
      } else {
        openWorkspacePath(workspaceRoot, path)
      }
    }
    return (
      <div className="hbs-tool-readback" data-hbs-tool-readback="edit">
        <div className="hbs-tool-readback__bar">
          <div className="hbs-tool-readback__summary">
            {path && <FileTypeIcon path={path} size={13} />}
            {path && canOpen ? (
              <button type="button" className="hbs-tool-readback__link" onClick={openTarget}>
                <span className="hbs-tool-readback__truncate">{path}</span>
              </button>
            ) : (
              <span className="hbs-tool-readback__truncate">{path ?? formatToolDisplayName(call.name)}</span>
            )}
            {frozenDiff && (
              <span className="hbs-tool-step-diff-stat">
                <span className="hbs-edited-files__add">+{frozenDiff.additions}</span>
                <span className="hbs-edited-files__del">−{frozenDiff.deletions}</span>
              </span>
            )}
          </div>
          {rawToggle}
        </div>
        {call.status === 'failed' || unwrapped?.ok === false ? (
          <pre className="hbs-tool-readback__pre hbs-tool-readback__pre--error">
            {formatUnwrappedToolFailure(unwrapped, rawText)}
          </pre>
        ) : (
          <PrototypeInlineDiffView
            diffs={frozenDiff ? [frozenDiff] : undefined}
            diffTooLarge={diffTooLarge}
            canOpenDiffSurface={canOpen}
            onOpenDiffSurface={openTarget}
          />
        )}
      </div>
    )
  }

  // Handle generic failure cleanly for remaining tools
  if (call.status === 'failed' || unwrapped?.ok === false) {
    return (
      <div className="hbs-tool-readback" data-hbs-tool-readback="error">
        <div className="hbs-tool-readback__bar">
          <div className="hbs-tool-readback__summary">
            <span className="hbs-tool-readback__truncate">{formatToolDisplayName(call.name)}</span>
          </div>
          {rawToggle}
        </div>
        <div className="hbs-tool-readback__scroll">
          <pre className="hbs-tool-readback__pre hbs-tool-readback__pre--error">
            {formatUnwrappedToolFailure(unwrapped, rawText)}
          </pre>
        </div>
      </div>
    )
  }

  const data = unwrapped?.data ?? null

  // 3. File Read
  if (logical === 'file_read' || lower === 'read' || lower === 'read_file' || lower === 'file_read') {
    const path = (typeof data?.workspaceFile === 'string' ? data.workspaceFile : typeof data?.path === 'string' ? data.path : undefined)
      ?? readArgString(call.arguments, ['file_path', 'filePath', 'path', 'file'])
    const startLine = typeof data?.startLine === 'number' && data.startLine > 0
      ? data.startLine
      : typeof call.arguments?.offset === 'number' && call.arguments.offset > 0
        ? call.arguments.offset
        : 1
    const endLine = typeof data?.endLine === 'number' && data.endLine >= startLine ? data.endLine : undefined
    const pageCount = typeof data?.pageCount === 'number' && data.pageCount > 0 ? data.pageCount : undefined
    const ranges: { readonly startLine: number; readonly lines: readonly string[]; readonly label?: string }[] = []

    if (Array.isArray(data?.ranges)) {
      for (const range of data.ranges) {
        if (!isToolResultRecord(range) || typeof range.content !== 'string') continue
        const sLine = typeof range.startLine === 'number' && range.startLine > 0 ? range.startLine : 1
        const eLine = typeof range.endLine === 'number' ? range.endLine : undefined
        const rawLines = range.content.split(/\r?\n/u)
        if (range.content.endsWith('\n')) rawLines.pop()
        ranges.push({
          startLine: sLine,
          lines: rawLines,
          label: eLine ? `L${sLine}–L${eLine}` : `L${sLine}`,
        })
      }
    } else if (typeof data?.content === 'string') {
      const rawLines = data.content.split(/\r?\n/u)
      if (data.content.endsWith('\n')) rawLines.pop()
      ranges.push({ startLine, lines: rawLines })
    } else if (unwrapped?.textFallback !== null && unwrapped?.textFallback !== undefined) {
      const rawLines = unwrapped.textFallback.split(/\r?\n/u)
      ranges.push({ startLine, lines: rawLines })
    }

    const canJump = Boolean(path && workspaceRoot && resolveWorkspaceReference(path).ok)
    const rangeMeta = endLine
      ? `L${startLine}–L${endLine}`
      : pageCount
        ? `${pageCount} pages`
        : !call.resultReadback && ranges.length === 1 && ranges[0]!.lines.length > 0
          ? uiText('{{count}} 行', { count: ranges[0]!.lines.length })
          : undefined

    if (ranges.length > 0) {
      return (
        <div className="hbs-tool-readback" data-hbs-tool-readback="read">
          <div className="hbs-tool-readback__bar">
            <div className="hbs-tool-readback__summary">
              {path && <FileTypeIcon path={path} size={13} />}
              {path && canJump ? (
                <button
                  type="button"
                  className="hbs-tool-readback__link"
                  onClick={() => openWorkspacePath(workspaceRoot, path, startLine)}
                >
                  <span className="hbs-tool-readback__truncate">{path}</span>
                </button>
              ) : (
                <span className="hbs-tool-readback__truncate">{path ?? formatToolDisplayName(call.name)}</span>
              )}
              {rangeMeta && <span className="hbs-tool-readback__meta">· {rangeMeta}</span>}
            </div>
            {rawToggle}
          </div>
          <div className="hbs-tool-readback__scroll">
            <div className="hbs-tool-readback__code-table">
              {ranges.map((range, rIdx) => (
                <div key={rIdx}>
                  {ranges.length > 1 && range.label && (
                    <div className="hbs-tool-readback__code-sep">{range.label}</div>
                  )}
                  {range.lines.map((lineText, lIdx) => (
                    <div key={lIdx} className="hbs-tool-readback__code-row">
                      <span className="hbs-tool-readback__code-num" aria-hidden="true">
                        {range.startLine + lIdx}
                      </span>
                      <span className="hbs-tool-readback__code-text">
                        {lineText === '' ? ' ' : lineText}
                      </span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
      )
    }
  }

  // 4. Search / Grep
  if ((logical === 'grep' || lower === 'grep' || lower === 'search_files') && data) {
    const parsed = extractGrepGroups(data)
    if (parsed) {
      const pattern = readArgString(call.arguments, ['pattern', 'query', 'regex']) ?? (typeof data.pattern === 'string' ? data.pattern : '')
      return (
        <div className="hbs-tool-readback" data-hbs-tool-readback="search">
          <div className="hbs-tool-readback__bar">
            <div className="hbs-tool-readback__summary">
              {pattern && <span className="hbs-tool-readback__mono hbs-tool-readback__truncate">{pattern}</span>}
              <span className="hbs-tool-readback__meta">
                {uiText('{{count}} 处匹配', { count: parsed.totalMatches })}
              </span>
            </div>
            {rawToggle}
          </div>
          <div className="hbs-tool-readback__scroll">
            {parsed.groups.length === 0 ? (
              <div className="hbs-tool-readback__empty">{uiText('{{count}} 处匹配', { count: 0 })}</div>
            ) : (
              parsed.groups.map((group) => {
                const canJump = Boolean(workspaceRoot && resolveWorkspaceReference(group.path).ok)
                const firstLine = group.hits[0]?.line
                return (
                  <div key={group.path} className="hbs-tool-readback__search-group">
                    <div className="hbs-tool-readback__search-header">
                      <div className="hbs-tool-readback__summary">
                        <FileTypeIcon path={group.path} size={13} />
                        {canJump ? (
                          <button
                            type="button"
                            className="hbs-tool-readback__link"
                            onClick={() => openWorkspacePath(workspaceRoot, group.path, firstLine)}
                          >
                            <span className="hbs-tool-readback__truncate">{group.path}</span>
                          </button>
                        ) : (
                          <span className="hbs-tool-readback__truncate">{group.path}</span>
                        )}
                      </div>
                      <span className="hbs-tool-readback__badge">{group.count}</span>
                    </div>
                    {group.hits.length > 0 && (
                      <div className="hbs-tool-readback__search-lines">
                        {group.hits.map((hit, idx) => (
                          <div key={idx} className="hbs-tool-readback__search-hit">
                            {hit.line !== undefined && (
                              <span className="hbs-tool-readback__search-line-no">{hit.line}</span>
                            )}
                            <span className="hbs-tool-readback__search-snippet">{hit.text.trim()}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </div>
      )
    }
  }

  // 5. List Files / Glob
  if ((logical === 'glob' || lower === 'glob' || lower === 'glob_files' || lower === 'list_files') && data) {
    const rawEntries = Array.isArray(data.entries)
      ? data.entries
      : Array.isArray(data.matches)
        ? data.matches
        : Array.isArray(data.files)
          ? data.files
          : null
    if (rawEntries) {
      const entries = rawEntries.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      const totalCount = typeof data.totalCount === 'number'
        && Number.isSafeInteger(data.totalCount)
        && data.totalCount >= entries.length
        ? data.totalCount
        : entries.length
      const scopeLabel = readArgString(call.arguments, ['pattern', 'path']) ?? '.'
      return (
        <div className="hbs-tool-readback" data-hbs-tool-readback="list">
          <div className="hbs-tool-readback__bar">
            <div className="hbs-tool-readback__summary">
              <span className="hbs-tool-readback__mono hbs-tool-readback__truncate">{scopeLabel}</span>
              <span className="hbs-tool-readback__meta">· {uiText('{{count}} 项', { count: totalCount })}</span>
            </div>
            {rawToggle}
          </div>
          <div className="hbs-tool-readback__scroll">
            <div className="hbs-tool-readback__list">
              {entries.map((entry) => {
                const isDir = entry.endsWith('/') || entry.endsWith('\\')
                const canJump = !isDir && Boolean(workspaceRoot && resolveWorkspaceReference(entry).ok)
                const icon = isDir ? (
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flex: 'none', color: 'var(--text-faint)' }}>
                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                  </svg>
                ) : (
                  <FileTypeIcon path={entry} size={13} />
                )
                if (canJump) {
                  return (
                    <button
                      key={entry}
                      type="button"
                      className="hbs-tool-readback__list-item hbs-tool-readback__list-item--clickable"
                      onClick={() => openWorkspacePath(workspaceRoot, entry)}
                    >
                      {icon}
                      <span className="hbs-tool-readback__mono hbs-tool-readback__truncate">{entry}</span>
                    </button>
                  )
                }
                return (
                  <div key={entry} className="hbs-tool-readback__list-item">
                    {icon}
                    <span className="hbs-tool-readback__mono hbs-tool-readback__truncate">{entry}</span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )
    }
  }

  // 6. Web Search & Web Fetch
  if (lower === 'web_search' && data && Array.isArray(data.results)) {
    const icons = readToolCallSourceIcons(call.displayJson)
    const results = data.results.filter(isToolResultRecord)
    const query = readArgString(call.arguments, ['query']) ?? (typeof data.query === 'string' ? data.query : '')
    return (
      <div className="hbs-tool-readback" data-hbs-tool-readback="web-search">
        <div className="hbs-tool-readback__bar">
          <div className="hbs-tool-readback__summary">
            <span className="hbs-tool-readback__truncate">{query || formatToolDisplayName(call.name)}</span>
            <span className="hbs-tool-readback__meta">· {results.length}</span>
          </div>
          {rawToggle}
        </div>
        <div className="hbs-tool-readback__scroll">
          {results.map((item, idx) => {
            const url = typeof item.url === 'string' ? item.url : ''
            const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : url
            const snippet = typeof item.snippet === 'string' ? item.snippet.trim() : ''
            const iconSrc = typeof item.sourceId === 'string' ? icons.get(item.sourceId) : undefined
            let host = ''
            try { host = url ? new URL(url).hostname : '' } catch { host = '' }
            const safeHref = /^https?:\/\//iu.test(url) ? url : undefined
            return safeHref ? (
              <a
                key={`${url}-${idx}`}
                href={safeHref}
                target="_blank"
                rel="noreferrer noopener"
                className="hbs-tool-readback__web-item"
              >
                <div className="hbs-tool-readback__web-top">
                  {iconSrc && <img src={iconSrc} alt="" className="hbs-tool-readback__web-icon" />}
                  <span className="hbs-tool-readback__web-title">{title}</span>
                  {host && <span className="hbs-tool-readback__web-host">{host}</span>}
                </div>
                {snippet && <div className="hbs-tool-readback__web-snippet">{snippet}</div>}
              </a>
            ) : (
              <div key={`${title}-${idx}`} className="hbs-tool-readback__web-item">
                <div className="hbs-tool-readback__web-top">
                  <span className="hbs-tool-readback__web-title">{title}</span>
                </div>
                {snippet && <div className="hbs-tool-readback__web-snippet">{snippet}</div>}
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  if (lower === 'web_fetch' && data) {
    const url = typeof data.finalUrl === 'string'
      ? data.finalUrl
      : typeof data.url === 'string'
        ? data.url
        : readArgString(call.arguments, ['url']) ?? ''
    const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : url
    const excerpt = typeof data.excerpt === 'string'
      ? data.excerpt
      : typeof data.content === 'string'
        ? data.content
        : ''
    const safeHref = /^https?:\/\//iu.test(url) ? url : undefined
    return (
      <div className="hbs-tool-readback" data-hbs-tool-readback="web-fetch">
        <div className="hbs-tool-readback__bar">
          <div className="hbs-tool-readback__summary">
            {safeHref ? (
              <a href={safeHref} target="_blank" rel="noreferrer noopener" className="hbs-tool-readback__link">
                <span className="hbs-tool-readback__truncate">{title || url}</span>
              </a>
            ) : (
              <span className="hbs-tool-readback__truncate">{title || formatToolDisplayName(call.name)}</span>
            )}
          </div>
          {rawToggle}
        </div>
        <div className="hbs-tool-readback__scroll">
          {excerpt.trim() ? (
            <pre className="hbs-tool-readback__pre">{excerpt}</pre>
          ) : (
            <div className="hbs-tool-readback__empty">{url}</div>
          )}
        </div>
      </div>
    )
  }

  // 6.5 Delivered artifacts and generated media (e.g. inside ApprovalReviewStep)
  if (
    call.name === DELIVER_ARTIFACT_TOOL_NAME
    || call.name === GENERATE_IMAGE_TOOL_NAME
    || logical === 'deliver_artifact'
    || logical === 'generate_image'
    || logical === 'generate_video'
    || logical === 'generate_audio'
    || logical === 'generate_3d'
  ) {
    const delivered = readChatArtifactDeliveryResult(parseToolResultRecord(call))?.artifact
    if (delivered) {
      const safeHref = delivered.kind === 'web' && /^https?:\/\//iu.test(delivered.path) ? delivered.path : undefined
      const canJump = delivered.kind !== 'web' && Boolean(workspaceRoot && resolveWorkspaceReference(delivered.path).ok)
      const byteLabel = delivered.byteLength === undefined
        ? ''
        : delivered.byteLength < 1024
          ? `${delivered.byteLength} B`
          : delivered.byteLength < 1024 * 1024
            ? `${(delivered.byteLength / 1024).toFixed(1)} KB`
            : `${(delivered.byteLength / (1024 * 1024)).toFixed(2)} MB`
      const lineLabel = delivered.lineCount === undefined
        ? ''
        : delivered.lineCount === 1 ? uiText('1 行') : uiText('{{count}} 行', { count: delivered.lineCount })
      const modelLabel = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : ''
      const metaText = [byteLabel, lineLabel, modelLabel].filter(Boolean).join(' · ')
      return (
        <div className="hbs-tool-readback" data-hbs-tool-readback="artifact">
          <div className="hbs-tool-readback__bar">
            <div className="hbs-tool-readback__summary">
              {delivered.kind !== 'web' && <FileTypeIcon path={delivered.path} size={13} />}
              {safeHref ? (
                <a href={safeHref} target="_blank" rel="noreferrer noopener" className="hbs-tool-readback__link">
                  <span className="hbs-tool-readback__truncate">{delivered.name}</span>
                </a>
              ) : canJump ? (
                <button
                  type="button"
                  className="hbs-tool-readback__link"
                  onClick={() => openWorkspacePath(workspaceRoot, delivered.path)}
                >
                  <span className="hbs-tool-readback__truncate">{delivered.name}</span>
                </button>
              ) : (
                <span className="hbs-tool-readback__truncate">{delivered.name}</span>
              )}
              {metaText && <span className="hbs-tool-readback__meta">· {metaText}</span>}
            </div>
            <GenerationDetailsButton source={call} />
            {rawToggle}
          </div>
        </div>
      )
    }
    if (data?.delivery === 'file_only' && generation(call)) {
      return <div className="hbs-tool-readback" data-hbs-tool-readback="generation">
        <div className="hbs-tool-readback__bar">
          <div className="hbs-tool-readback__summary">
            <span className="hbs-tool-readback__truncate">{typeof data.name === 'string' ? data.name : uiText('仅保存文件')}</span>
          </div>
          <GenerationDetailsButton source={call} />
          {rawToggle}
        </div>
      </div>
    }
  }

  // 6.7 Media Read & Keyframe Extraction
  if ((logical === 'media_read' || lower === 'media_read') && data) {
    return (
      <MediaReadStepPreview
        call={call}
        data={data}
        workspaceRoot={workspaceRoot}
        sessionId={effectiveSessionId}
        rawToggle={rawToggle}
      />
    )
  }

  if ((logical === 'extract_keyframes' || lower === 'extract_keyframes') && data) {
    return (
      <ExtractKeyframesStepPreview
        call={call}
        data={data}
        workspaceRoot={workspaceRoot}
        sessionId={effectiveSessionId}
        rawToggle={rawToggle}
      />
    )
  }

  // 7. Clean Generic / MCP Fallback (stripped of protocol keys)
  const cleanBody = (() => {
    if (data) {
      const stripped = stripProtocolKeys(data)
      const keys = Object.keys(stripped)
      if (keys.length === 1) {
        const single = stripped[keys[0]!]
        if (typeof single === 'string') return single
      }
      if (keys.length > 0) {
        return JSON.stringify(stripped, null, 2)
      }
    }
    if (unwrapped?.textFallback) return unwrapped.textFallback
    if (call.arguments && Object.keys(call.arguments).length > 0) {
      return JSON.stringify(call.arguments, null, 2)
    }
    return rawText
  })()

  return (
    <div className="hbs-tool-readback" data-hbs-tool-readback="generic">
      <div className="hbs-tool-readback__bar">
        <div className="hbs-tool-readback__summary">
          <span className="hbs-tool-readback__truncate">{formatToolDisplayName(call.name)}</span>
        </div>
        {rawToggle}
      </div>
      <div className="hbs-tool-readback__scroll">
        <pre className="hbs-tool-readback__pre">{cleanBody}</pre>
      </div>
    </div>
  )
}
