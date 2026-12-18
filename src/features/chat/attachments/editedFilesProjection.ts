// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { hasExactWorkspaceDiffCounts, type WorkspaceTextDiff, type WorkspaceTextDiffLine } from '@shared/workspace/workspaceTextDiff'
import { getRuntimeCapabilityChainItems, collectRuntimeCapabilitySystemAttachments, type RuntimeCapabilityChainItem } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { readToolCallFileChange, type ToolCallDisplayData } from '@shared/runtime/readback/toolCallDisplay'
import { getCanonicalToolRegistryEntry, getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'
import { normalizeProviderToolCallReference, providerToolCallIdentityKey } from '@shared/providers/providerToolCallReference'
import { getCapturedConversationContextFromMessage } from '../context/conversationContext'
import { isToolResultRecord, readCompletedToolData } from '../activity/toolResultReadback'
import { resolveWorkspaceReference } from '../activity/chatRichContent'

export interface ChatEditedFile {
  path: string
  workspacePath?: string
  additions?: number
  deletions?: number
  /** Canonical logical name of the tool that produced the edit, for attribution in review surfaces. */
  toolName?: string
  /** Chronological frozen diffs captured for this turn when `includeDiffSnapshots` is enabled. */
  frozenDiffs?: readonly WorkspaceTextDiff[]
  /** True when at least one edit in this turn omitted line hunks due to size. */
  diffTooLarge?: boolean
}

export function parseFrozenWorkspaceDiff(raw: unknown): WorkspaceTextDiff | null {
  if (!isToolResultRecord(raw) || raw.tooLarge === true || !Array.isArray(raw.lines)) return null
  if (
    !Number.isSafeInteger(raw.additions) || Number(raw.additions) < 0
    || !Number.isSafeInteger(raw.deletions) || Number(raw.deletions) < 0
    || typeof raw.truncated !== 'boolean'
  ) {
    return null
  }
  const lines: WorkspaceTextDiffLine[] = []
  for (const row of raw.lines) {
    if (
      !isToolResultRecord(row)
      || typeof row.id !== 'string'
      || (row.type !== 'context' && row.type !== 'add' && row.type !== 'remove')
      || typeof row.content !== 'string'
    ) {
      return null
    }
    lines.push({
      id: row.id,
      type: row.type,
      content: row.content,
      ...(Number.isSafeInteger(row.oldLineNumber) && Number(row.oldLineNumber) > 0 ? { oldLineNumber: Number(row.oldLineNumber) } : {}),
      ...(Number.isSafeInteger(row.newLineNumber) && Number(row.newLineNumber) > 0 ? { newLineNumber: Number(row.newLineNumber) } : {}),
    })
  }
  return {
    lines,
    additions: Number(raw.additions),
    deletions: Number(raw.deletions),
    truncated: raw.truncated,
    ...(typeof raw.countsExact === 'boolean' ? { countsExact: raw.countsExact } : {}),
  }
}

function fileChange(
  data: Record<string, unknown>,
  workspacePath?: string,
  includeDiffSnapshots = false,
  displayChange?: ToolCallDisplayData['fileChange'],
): ChatEditedFile | null {
  const summary = isToolResultRecord(data.writeSummary) ? data.writeSummary : null
  const path = displayChange?.path
    ?? (typeof data.workspaceFile === 'string' ? data.workspaceFile : typeof summary?.workspaceFile === 'string' ? summary.workspaceFile : data.path)
  if (typeof path !== 'string' || !resolveWorkspaceReference(path).ok) return null
  const rawDiff: unknown = displayChange?.frozenDiff ?? data.editDiff ?? data.frozenDiff
  const diff = isToolResultRecord(rawDiff) ? rawDiff : null
  const counted = diff && diff.tooLarge !== true && hasExactWorkspaceDiffCounts(diff)
    && Number.isSafeInteger(diff.additions) && Number(diff.additions) >= 0
    && Number.isSafeInteger(diff.deletions) && Number(diff.deletions) >= 0
  const parsedSnapshot = includeDiffSnapshots ? parseFrozenWorkspaceDiff(diff) : null
  const diffTooLarge = includeDiffSnapshots && diff?.tooLarge === true
  return {
    path,
    ...(workspacePath ? { workspacePath } : {}),
    ...(counted ? { additions: Number(diff.additions), deletions: Number(diff.deletions) } : {}),
    ...(parsedSnapshot ? { frozenDiffs: [parsedSnapshot] } : {}),
    ...(diffTooLarge ? { diffTooLarge: true } : {}),
  }
}

interface EditOperation { id: string; file: ChatEditedFile; toolName: string; scoped: boolean }

function readMessageChanges(
  message: ChatMessage,
  workspacePath: string | undefined,
  attachedItems: readonly RuntimeCapabilityChainItem[],
  includeDiffSnapshots: boolean,
): EditOperation[] {
  const runtime = [...getRuntimeCapabilityChainItems(message), ...attachedItems].flatMap((item) => {
    const tool = typeof item.outputSummary?.toolName === 'string' ? item.outputSummary.toolName : item.capabilityName
    const name = (getCanonicalToolRegistryEntry(tool) ?? getCanonicalToolRegistryEntryByWireName(tool))?.logicalName ?? tool
    if (!item.ok || item.status !== 'completed' || (name !== 'file_write' && name !== 'file_edit') || !item.outputSummary) return []
    const result = fileChange(item.outputSummary, workspacePath, includeDiffSnapshots)
    return result ? [{ id: item.providerToolCallRef ? providerToolCallIdentityKey(item.providerToolCallRef.toolCallId, item.providerToolCallRef) : `runtime:${item.id}`, file: result, toolName: name, scoped: Boolean(item.providerToolCallRef) }] : []
  })
  const operations = new Map(runtime.map((operation) => [operation.id, operation]))
  for (const call of message.toolCalls ?? []) {
    const toolName = (getCanonicalToolRegistryEntry(call.name) ?? getCanonicalToolRegistryEntryByWireName(call.name))?.logicalName ?? call.name
    if (toolName !== 'file_write' && toolName !== 'file_edit') continue
    const result = readCompletedToolData(call)
    if (!result) continue
    const change = fileChange(result.data, workspacePath, includeDiffSnapshots, readToolCallFileChange(call.displayJson))
    if (!change) continue
    const reference = normalizeProviderToolCallReference(call.providerToolCallRef)
    const scoped = reference?.toolCallId === call.id
    const id = scoped ? providerToolCallIdentityKey(call.id, reference) : `provider:${message.id}:${call.id}`
    if (operations.has(id)) {
      operations.set(id, { id, file: change, toolName, scoped })
      continue
    }
    const ambiguous = runtime.filter((operation) => operation.file.path === change.path && operation.toolName === toolName && (!operation.scoped || !scoped))
    if (ambiguous.length) {
      // Old carriers may lack transaction identities: keep the file, without guessing duplicate line totals.
      for (const operation of ambiguous) {
        operations.set(operation.id, {
          ...operation,
          file: {
            path: change.path,
            ...(workspacePath ? { workspacePath } : {}),
            ...(includeDiffSnapshots && change.frozenDiffs ? { frozenDiffs: change.frozenDiffs } : {}),
            ...(includeDiffSnapshots && change.diffTooLarge ? { diffTooLarge: true } : {}),
          },
        })
      }
    } else operations.set(id, { id, file: change, toolName, scoped })
  }
  return [...operations.values()]
}

/** Aggregate recorded edit operations per user turn; unknown line counts stay unknown. */
export function collectTurnEditedFiles(
  messages: readonly ChatMessage[],
  visibleReplyIds?: ReadonlySet<string>,
  options?: { readonly includeDiffSnapshots?: boolean },
): Map<string, ChatEditedFile[]> {
  const includeDiffSnapshots = options?.includeDiffSnapshots === true
  const result = new Map<string, ChatEditedFile[]>()
  const attachments = collectRuntimeCapabilitySystemAttachments(messages)
  let files = new Map<string, ChatEditedFile>()
  let seenOperations = new Set<string>()
  let lastAssistant: string | null = null
  let workspacePath: string | undefined
  const flush = () => {
    if (lastAssistant && files.size) result.set(lastAssistant, [...files.values()])
    files = new Map()
    seenOperations = new Set()
    lastAssistant = null
  }
  for (const message of messages) {
    if (message.role === 'user') {
      flush()
      workspacePath = getCapturedConversationContextFromMessage(message)?.workspace?.path
    }
    if (message.role !== 'assistant') continue
    if (message.role === 'assistant' && (!visibleReplyIds || visibleReplyIds.has(message.id))) lastAssistant = message.id
    for (const operation of readMessageChanges(message, workspacePath, attachments.get(message.id) ?? [], includeDiffSnapshots)) {
      if (seenOperations.has(operation.id)) continue
      seenOperations.add(operation.id)
      const change = { ...operation.file, toolName: operation.toolName }
      const key = `${change.workspacePath ?? ''}\n${change.path}`
      const previous = files.get(key)
      if (previous) {
        const mergedDiffs = includeDiffSnapshots
          ? [...(previous.frozenDiffs ?? []), ...(change.frozenDiffs ?? [])]
          : []
        const mergedTooLarge = includeDiffSnapshots && Boolean(previous.diffTooLarge || change.diffTooLarge)
        files.set(key, {
          path: change.path,
          ...(change.workspacePath ? { workspacePath: change.workspacePath } : {}),
          toolName: change.toolName,
          ...(previous.additions !== undefined && change.additions !== undefined
            ? { additions: previous.additions + change.additions, deletions: previous.deletions! + change.deletions! }
            : {}),
          ...(mergedDiffs.length > 0 ? { frozenDiffs: mergedDiffs } : {}),
          ...(mergedTooLarge ? { diffTooLarge: true } : {}),
        })
      } else {
        files.set(key, change)
      }
    }
  }
  flush()
  return result
}

/** A workbench subscriber needs edit facts, not every streamed text revision. */
export function createTurnEditedFilesSelector() {
  let previous: readonly ChatMessage[] | undefined
  let projection = new Map<string, ChatEditedFile[]>()
  return (messages: readonly ChatMessage[]) => {
    if (messages === previous) return projection
    const unchanged = previous?.length === messages.length && messages.every((message, index) => {
      const old = previous![index]
      // Non-assistant carriers may encode runtime observations in their text.
      return old === message || message.role === 'assistant' && old.role === 'assistant'
        && old.id === message.id && old.meta === message.meta && old.toolCalls === message.toolCalls
    })
    previous = messages
    if (!unchanged) projection = collectTurnEditedFiles(messages)
    return projection
  }
}
