// SPDX-License-Identifier: MPL-2.0
import type { HarnessCoreConfig } from './defaultConfig.js'
import { cloneFrozenJsonValue } from './json.js'
import { synchronousToolHistoryWithTurnStart } from './synchronousToolHistory.js'
import { HarnessModelProtocolError } from './runtimeErrors.js'
import {
  createLinkedAbortController,
  HarnessAbortError,
  HarnessTimeoutError,
  runWithTimeout,
  throwIfAborted,
} from './runtimeServices.js'
import { errorMessage, normalizeToolResult } from './runtimeValues.js'
import type {
  HarnessModel,
  HarnessModelEvent,
  HarnessModelRequest,
  HarnessTool,
  JsonObject,
  JsonValue,
} from './types.js'

export type ModelRequestWithoutSignal = Omit<HarnessModelRequest, 'signal'>

export function createTimedTools(
  tools: readonly HarnessTool[],
  signal: AbortSignal,
  config: Readonly<HarnessCoreConfig>,
): readonly HarnessTool[] {
  return Object.freeze(tools.map((tool) => {
    const validate = tool.validate?.bind(tool)
    const isAvailable = tool.isAvailable?.bind(tool)
    const execute = tool.execute.bind(tool)
    return Object.freeze({
      name: tool.name,
      ...(tool.openCommandStream && { openCommandStream: tool.openCommandStream.bind(tool) }),
      ...(tool.resultMetadata === undefined ? {} : { resultMetadata: cloneFrozenJsonValue(tool.resultMetadata) }),
      ...(tool.modelVisibility === undefined ? {} : { modelVisibility: tool.modelVisibility }),
      ...(tool.async === undefined ? {} : { async: tool.async }),
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema: cloneFrozenJsonValue(
        tool.inputSchema as unknown as JsonValue,
      ) as unknown as HarnessTool['inputSchema'],
      ...(tool.concurrency === undefined ? {} : { concurrency: tool.concurrency }),
      ...(tool.asyncSampling === undefined ? {} : { asyncSampling: tool.asyncSampling }),
      ...(tool.executionKind === undefined ? {} : { executionKind: tool.executionKind }),
      ...(tool.schemaValidation === undefined ? {} : { schemaValidation: tool.schemaValidation }),
      ...(isAvailable === undefined ? {} : { isAvailable: (context: Parameters<NonNullable<HarnessTool['isAvailable']>>[0]) => runWithTimeout(
        `Tool ${tool.name} availability`, config.timeout.toolMs, context.signal, async (signal) => isAvailable({ ...context, signal }),
      ) }),
      ...(validate === undefined ? {} : {
        validate: (argumentsValue: JsonObject) => runWithTimeout(
          `Tool ${tool.name} validation`,
          config.timeout.toolMs,
          signal,
          async () => validate(argumentsValue),
        ),
      }),
      execute: async (context: Parameters<HarnessTool['execute']>[0]) => {
        // A leaf execution deadline is not a total program deadline. The
        // orchestration owner drains its children/process on parent abort;
        // each invoked leaf still honors an explicitly configured deadline.
        if (tool.executionKind === 'orchestration') return await execute(context)
        let targetState: 'not_started' | 'started' | undefined
        let result: Awaited<ReturnType<HarnessTool['execute']>>
        try {
          result = await runWithTimeout(
            `Tool ${tool.name}`,
            config.timeout.toolMs,
            context.signal,
            async (executionSignal, waitForUser) => execute({
              ...context,
              signal: executionSignal,
              waitForUser,
              reportTargetState: (state) => {
                if (targetState !== 'started') targetState = state
                context.reportTargetState?.(state)
              },
            }),
          )
        } catch (error) {
          if (!(error instanceof HarnessTimeoutError)) throw error
          return Object.freeze({
            status: targetState === 'not_started' ? 'failed' as const : 'indeterminate' as const,
            content: Object.freeze([Object.freeze({
              type: 'text' as const,
              text: `${error.message} ${targetState === 'not_started' ? 'The target operation did not start.' : 'The target operation may have started; its final outcome is unknown.'}`,
            })]),
            metadata: Object.freeze({ code: 'tool_execution_timeout', ...(targetState === 'not_started' ? { executed: false, targetStarted: false } : targetState === 'started' ? { targetStarted: true } : {}) }),
            retryable: false,
          })
        }
        try {
          return normalizeToolResult(result)
        } catch {
          return Object.freeze({
            status: targetState === 'not_started' ? 'failed' as const : 'indeterminate' as const,
            content: Object.freeze([Object.freeze({
              type: 'text' as const,
              text: `Tool ${JSON.stringify(tool.name)} returned an invalid result. ${targetState === 'not_started' ? 'The target operation did not start.' : 'Its final outcome is unknown.'}`,
            })]),
            metadata: Object.freeze({ code: targetState === 'not_started' ? 'invalid_tool_result' : 'invalid_tool_result_outcome_unknown', ...(targetState === 'not_started' ? { executed: false, targetStarted: false } : {}) }),
            retryable: false,
          })
        }
      },
    })
  }))
}

async function closeModelIterator(
  iterator: AsyncIterator<HarnessModelEvent> | undefined,
  timeoutMs: number,
  abortedByBoundary: boolean,
): Promise<void> {
  if (!iterator?.return) {
    throw new HarnessModelProtocolError(
      'model_stream_cleanup_unavailable',
      'The model stream ended early but its iterator has no return method.',
    )
  }
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined
  const cleanupTimeout = new Promise<never>((_resolve, reject) => {
    cleanupTimer = setTimeout(() => reject(new HarnessModelProtocolError(
      'model_stream_cleanup_timeout',
      `Model stream cleanup exceeded ${timeoutMs}ms.`,
    )), timeoutMs)
  })
  try {
    let cleanupResult: IteratorResult<HarnessModelEvent>
    try {
      cleanupResult = await Promise.race([
        Promise.resolve(iterator.return()),
        cleanupTimeout,
      ])
    } catch (error) {
      if (abortedByBoundary && error instanceof Error && error.name === 'AbortError') {
        return
      }
      if (error instanceof HarnessModelProtocolError) throw error
      throw new HarnessModelProtocolError(
        'model_stream_cleanup_failed',
        `Model stream cleanup failed: ${errorMessage(error)}`,
      )
    }
    if (!cleanupResult || cleanupResult.done !== true) {
      throw new HarnessModelProtocolError(
        'model_stream_cleanup_incomplete',
        'Model stream cleanup did not confirm that the iterator is done.',
      )
    }
  } finally {
    if (cleanupTimer !== undefined) clearTimeout(cleanupTimer)
  }
}

function nextModelEvent(
  iterator: AsyncIterator<HarnessModelEvent>,
  parentSignal: AbortSignal,
  timeoutController: AbortController,
  deadline: number | null,
  timeoutMs: number | null,
): Promise<IteratorResult<HarnessModelEvent>> {
  throwIfAborted(parentSignal)
  const remainingMs = deadline === null ? null : deadline - Date.now()
  if (remainingMs !== null && remainingMs <= 0 && timeoutMs !== null) {
    const error = new HarnessTimeoutError(timeoutMs, 'Model request')
    timeoutController.abort()
    return Promise.reject(error)
  }
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      parentSignal.removeEventListener('abort', onAbort)
    }
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      settle()
    }
    const onAbort = () => finish(() => reject(new HarnessAbortError()))
    parentSignal.addEventListener('abort', onAbort, { once: true })
    if (remainingMs !== null && timeoutMs !== null) {
      timer = setTimeout(() => {
        const error = new HarnessTimeoutError(timeoutMs, 'Model request')
        finish(() => reject(error))
        timeoutController.abort()
      }, remainingMs)
    }

    let pending: PromiseLike<IteratorResult<HarnessModelEvent>>
    try {
      pending = iterator.next()
    } catch (error) {
      finish(() => reject(parentSignal.aborted ? new HarnessAbortError() : error))
      return
    }
    Promise.resolve(pending).then(
      (result) => finish(() => resolve(result)),
      (error: unknown) => finish(() => reject(
        parentSignal.aborted ? new HarnessAbortError() : error,
      )),
    )
  })
}

export async function* streamHarnessModel(
  model: HarnessModel,
  request: ModelRequestWithoutSignal,
  parentSignal: AbortSignal,
  config: Readonly<Pick<HarnessCoreConfig, 'timeout'>>,
): AsyncGenerator<HarnessModelEvent> {
  throwIfAborted(parentSignal)
  const timeoutController = new AbortController()
  const linked = createLinkedAbortController([parentSignal, timeoutController.signal])
  let iterator: AsyncIterator<HarnessModelEvent> | undefined
  let iteratorFinished = false
  try {
    const syncHistory = model.capabilities?.asyncToolCalls === true
      ? undefined
      : synchronousToolHistoryWithTurnStart(request.messages, request.turnStartMessageIndex)
    const stream = model.stream(Object.freeze({
      ...request,
      ...(syncHistory === undefined
        ? {}
        : {
            messages: syncHistory.messages,
            ...(syncHistory.turnStartMessageIndex === undefined
              ? {}
              : { turnStartMessageIndex: syncHistory.turnStartMessageIndex }),
          }),
      signal: linked.controller.signal,
    }))
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      throw new HarnessModelProtocolError(
        'invalid_model_stream',
        'The model adapter did not return an async iterable.',
      )
    }
    iterator = stream[Symbol.asyncIterator]()
    if (!iterator || typeof iterator.next !== 'function') {
      throw new HarnessModelProtocolError(
        'invalid_model_iterator',
        'The model adapter returned an invalid async iterator.',
      )
    }
    const deadline = config.timeout.modelMs === null ? null : Date.now() + config.timeout.modelMs
    while (true) {
      const next = await nextModelEvent(
        iterator,
        parentSignal,
        timeoutController,
        deadline,
        config.timeout.modelMs,
      )
      if (next.done) {
        iteratorFinished = true
        return
      }
      yield next.value
    }
  } finally {
    const abortedByBoundary = parentSignal.aborted || timeoutController.signal.aborted
    timeoutController.abort()
    try {
      if (iterator && !iteratorFinished) {
        await closeModelIterator(iterator, config.timeout.streamCleanupMs, abortedByBoundary || timeoutController.signal.aborted)
      }
    } finally {
      linked.dispose()
    }
  }
}
