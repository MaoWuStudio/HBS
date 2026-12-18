// SPDX-License-Identifier: MPL-2.0
import {
  sanitizeRuntimeCommandTerminalText,
  sanitizeRuntimeCommandTerminalTextChunk,
  type RuntimeCommandTerminalTextState,
} from '@shared/commands/runtimeCommandTerminalText'

export const MAX_LEGACY_RUNTIME_TASK_OUTPUT_PREVIEW_CHARS = 4_000

export type RuntimeTaskCenterOutputError =
  | 'runtime_task_output_request_failed'
  | 'runtime_task_output_non_progress'
  | 'runtime_task_output_invalid_response'

export interface RuntimeTaskCenterOutputState {
  readonly content: string
  readonly nextOffset: number
  readonly hasMore: boolean
  readonly truncated: boolean
  readonly loading: boolean
  readonly settled: boolean
  readonly error: RuntimeTaskCenterOutputError | null
  readonly previewOnly: boolean
  readonly terminalTextState: RuntimeCommandTerminalTextState
}

export interface RuntimeTaskCenterOutputScopeInput {
  readonly sessionId: string
  readonly workspacePath: string
  readonly taskKey: string
  readonly generation: number
}

export interface RuntimeTaskCenterOutputScope {
  readonly key: string
  readonly generation: number
}

export interface RuntimeTaskCenterOutputEntry {
  readonly scope: RuntimeTaskCenterOutputScope
  readonly state: RuntimeTaskCenterOutputState
}

export interface LegacyRuntimeTaskOutputPreviewInput {
  readonly content?: string | null
  readonly truncated?: boolean
  readonly maxChars?: number
}

export interface ProviderRuntimeTaskOutputPage {
  readonly content: string
  readonly nextOffset: number
  readonly hasMore: boolean
  readonly truncated?: boolean
}

export interface RuntimeTaskCenterOutputRequest {
  readonly scopeKey: string
  readonly generation: number
  readonly requestedOffset: number
}

export type RuntimeTaskCenterOutputBeginResult =
  | {
      readonly status: 'started'
      readonly entry: RuntimeTaskCenterOutputEntry
      readonly request: RuntimeTaskCenterOutputRequest
    }
  | {
      readonly status: 'rejected'
      readonly reason: 'already_loading'
      readonly entry: RuntimeTaskCenterOutputEntry
    }

export type RuntimeTaskCenterOutputTransitionResult =
  | {
      readonly status: 'applied'
      readonly entry: RuntimeTaskCenterOutputEntry
    }
  | {
      readonly status: 'stale'
      readonly entry: RuntimeTaskCenterOutputEntry
    }
  | {
      readonly status: 'failed'
      readonly reason: RuntimeTaskCenterOutputError
      readonly entry: RuntimeTaskCenterOutputEntry
    }

const freezeState = (
  state: RuntimeTaskCenterOutputState,
): RuntimeTaskCenterOutputState => Object.freeze(state)

const freezeEntry = (
  scope: RuntimeTaskCenterOutputScope,
  state: RuntimeTaskCenterOutputState,
): RuntimeTaskCenterOutputEntry =>
  Object.freeze({
    scope,
    state: freezeState(state),
  })

const replaceEntryState = (
  entry: RuntimeTaskCenterOutputEntry,
  state: RuntimeTaskCenterOutputState,
): RuntimeTaskCenterOutputEntry => freezeEntry(entry.scope, state)

const normalizeRequiredScopePart = (value: string, label: string): string => {
  const normalized = value.trim()
  if (!normalized || normalized.includes('\0')) {
    throw new Error(`Invalid runtime task output ${label}`)
  }
  return normalized
}

export const normalizeRuntimeTaskCenterOutputWorkspacePath = (
  workspacePath: string,
): string => {
  const normalized = normalizeRequiredScopePart(
    workspacePath,
    'workspace path',
  )
    .replace(/\\/g, '/')
    .replace(/\/+$/g, '')
    .toLowerCase()
  if (!normalized) {
    throw new Error('Invalid runtime task output workspace path')
  }
  return normalized
}

export const createRuntimeTaskCenterOutputScopeKey = ({
  sessionId,
  workspacePath,
  taskKey,
}: Pick<
  RuntimeTaskCenterOutputScopeInput,
  'sessionId' | 'workspacePath' | 'taskKey'
>): string =>
  [
    normalizeRequiredScopePart(sessionId, 'session id'),
    normalizeRuntimeTaskCenterOutputWorkspacePath(workspacePath),
    normalizeRequiredScopePart(taskKey, 'task key'),
  ].join('\0')

export const createRuntimeTaskCenterOutputScope = (
  input: RuntimeTaskCenterOutputScopeInput,
): RuntimeTaskCenterOutputScope => {
  if (!Number.isSafeInteger(input.generation) || input.generation < 0) {
    throw new Error('Invalid runtime task output generation')
  }
  return Object.freeze({
    key: createRuntimeTaskCenterOutputScopeKey(input),
    generation: input.generation,
  })
}

export const initializeProviderRuntimeTaskCenterOutput = (
  scope: RuntimeTaskCenterOutputScope,
): RuntimeTaskCenterOutputEntry =>
  freezeEntry(scope, {
    content: '',
    nextOffset: 0,
    hasMore: true,
    truncated: false,
    loading: false,
    settled: false,
    error: null,
    previewOnly: false,
    terminalTextState: 'text',
  })

const normalizePreviewLimit = (value: number | undefined): number => {
  if (value === undefined) {
    return MAX_LEGACY_RUNTIME_TASK_OUTPUT_PREVIEW_CHARS
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invalid legacy runtime task output preview limit')
  }
  return Math.min(value, MAX_LEGACY_RUNTIME_TASK_OUTPUT_PREVIEW_CHARS)
}

const takeTrailingCodePoints = (
  value: string,
  maxChars: number,
): { content: string; wasTruncated: boolean } => {
  // Runtime output is overwhelmingly ASCII. Avoid materializing an array with
  // up to 128k one-character strings for every page on that hot path.
  if (value.length <= maxChars) {
    return { content: value, wasTruncated: false }
  }
  if (maxChars === 0) {
    return { content: '', wasTruncated: value.length > 0 }
  }

  let start = value.length
  let retainedCodePoints = 0
  while (start > 0 && retainedCodePoints < maxChars) {
    start -= 1
    const codeUnit = value.charCodeAt(start)
    if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff && start > 0) {
      const previous = value.charCodeAt(start - 1)
      if (previous >= 0xd800 && previous <= 0xdbff) start -= 1
    }
    retainedCodePoints += 1
  }
  return {
    content: value.slice(start),
    wasTruncated: start > 0,
  }
}

export const initializeLegacyRuntimeTaskCenterOutput = (
  scope: RuntimeTaskCenterOutputScope,
  input: LegacyRuntimeTaskOutputPreviewInput = {},
): RuntimeTaskCenterOutputEntry => {
  const bounded = takeTrailingCodePoints(
    sanitizeRuntimeCommandTerminalText(
      typeof input.content === 'string' ? input.content : '',
    ),
    normalizePreviewLimit(input.maxChars),
  )
  return freezeEntry(scope, {
    content: bounded.content,
    nextOffset: 0,
    hasMore: false,
    truncated: input.truncated === true || bounded.wasTruncated,
    loading: false,
    settled: true,
    error: null,
    previewOnly: true,
    terminalTextState: 'text',
  })
}

export const beginProviderRuntimeTaskCenterOutputRequest = (
  entry: RuntimeTaskCenterOutputEntry,
): RuntimeTaskCenterOutputBeginResult => {
  if (entry.state.loading) {
    return Object.freeze({
      status: 'rejected',
      reason: 'already_loading',
      entry,
    })
  }

  const request = Object.freeze({
    scopeKey: entry.scope.key,
    generation: entry.scope.generation,
    requestedOffset: entry.state.nextOffset,
  })
  return Object.freeze({
    status: 'started',
    entry: replaceEntryState(entry, {
      ...entry.state,
      loading: true,
      error: null,
      previewOnly: false,
    }),
    request,
  })
}

const requestMatchesEntry = (
  entry: RuntimeTaskCenterOutputEntry,
  request: RuntimeTaskCenterOutputRequest,
): boolean =>
  entry.scope.key === request.scopeKey &&
  entry.scope.generation === request.generation &&
  entry.state.loading &&
  entry.state.nextOffset === request.requestedOffset

const failCurrentRequest = (
  entry: RuntimeTaskCenterOutputEntry,
  reason: RuntimeTaskCenterOutputError,
): RuntimeTaskCenterOutputTransitionResult =>
  Object.freeze({
    status: 'failed',
    reason,
    entry: replaceEntryState(entry, {
      ...entry.state,
      loading: false,
      error: reason,
      previewOnly: false,
    }),
  })

const isValidProviderPage = (
  page: ProviderRuntimeTaskOutputPage,
): boolean =>
  typeof page.content === 'string' &&
  Number.isSafeInteger(page.nextOffset) &&
  page.nextOffset >= 0 &&
  typeof page.hasMore === 'boolean' &&
  (page.truncated === undefined || typeof page.truncated === 'boolean')

export const applyProviderRuntimeTaskCenterOutputResponse = (
  entry: RuntimeTaskCenterOutputEntry,
  request: RuntimeTaskCenterOutputRequest,
  page: ProviderRuntimeTaskOutputPage,
): RuntimeTaskCenterOutputTransitionResult => {
  if (!requestMatchesEntry(entry, request)) {
    return Object.freeze({ status: 'stale', entry })
  }
  if (!isValidProviderPage(page)) {
    return failCurrentRequest(entry, 'runtime_task_output_invalid_response')
  }
  if (
    page.nextOffset < request.requestedOffset ||
    (page.hasMore && page.nextOffset <= request.requestedOffset)
  ) {
    return failCurrentRequest(entry, 'runtime_task_output_non_progress')
  }

  const sanitizedPage = sanitizeRuntimeCommandTerminalTextChunk(
    page.content,
    entry.state.terminalTextState,
  )

  return Object.freeze({
    status: 'applied',
    entry: replaceEntryState(entry, {
      content: `${entry.state.content}${sanitizedPage.text}`,
      nextOffset: page.nextOffset,
      hasMore: page.hasMore,
      truncated: entry.state.truncated || page.truncated === true,
      loading: false,
      settled: true,
      error: null,
      previewOnly: false,
      terminalTextState: sanitizedPage.state,
    }),
  })
}

export const failProviderRuntimeTaskCenterOutputRequest = (
  entry: RuntimeTaskCenterOutputEntry,
  request: RuntimeTaskCenterOutputRequest,
): RuntimeTaskCenterOutputTransitionResult => {
  if (!requestMatchesEntry(entry, request)) {
    return Object.freeze({ status: 'stale', entry })
  }
  return failCurrentRequest(entry, 'runtime_task_output_request_failed')
}
