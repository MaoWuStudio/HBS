// SPDX-License-Identifier: MPL-2.0
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  HarnessAbortError,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessTool,
} from '@hongbaoshu/harness-core'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE } from '@shared/providers/provider-context-window-error'
import { describe, expect, it, vi } from 'vitest'
import {
  collectModelEvents,
  createTestHarnessModelRequest,
  ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT,
  textPart,
} from './harness-request-builder'

export type HarnessErrorEvent = Extract<HarnessModelEvent, { type: 'error' }>

export interface AbortedModelFixture {
  readonly model: HarnessModel
  assertNotDispatched?(): void
  assertCleanedUp?(): void
}

export interface StructuredOutputModelFixture {
  readonly model: HarnessModel
  assertSuccessEvents?(events: readonly HarnessModelEvent[]): void
  assertFailureEvents?(events: readonly HarnessModelEvent[], label: string): void
}

export interface ContextOverflowModelFixture {
  readonly model: HarnessModel
  assertError?(errorEvent: HarnessErrorEvent, events: readonly HarnessModelEvent[]): void
}

export interface RateLimitModelFixture {
  readonly model: HarnessModel
  assertError?(errorEvent: HarnessErrorEvent, events: readonly HarnessModelEvent[]): void
}

export interface IdleStreamModelFixture {
  readonly model: HarnessModel
  readonly timeoutMs: number
  assertError?(errorEvent: HarnessErrorEvent, events: readonly HarnessModelEvent[]): void
  assertAborted?(): void
  assertCleanedUp?(): void
}

export interface ToolLoopExecutionSummary {
  readonly toolCallIds: readonly string[]
  readonly toolArguments: readonly Readonly<Record<string, unknown>>[]
}

export interface ToolLoopModelFixture {
  readonly model: HarnessModel
  readonly modelId?: string
  readonly toolName?: string
  readonly expectedToolOutput?: string
  readonly expectedFinalText?: string
  readonly expectedToolCallIds?: readonly string[]
  assertRequests?(
    requests: readonly HarnessModelRequest[],
    summary: ToolLoopExecutionSummary,
  ): void
}

/**
 * Strict shared contract for HBS's core HarnessModel providers.
 * All capability factories are required so removing an adapter hook fails
 * type-checking instead of silently dropping contract coverage.
 */
export interface CoreProviderHarnessModelContractAdapter {
  readonly name: string
  createTextModel(text: string): HarnessModel
  createAbortedModel(): HarnessModel | AbortedModelFixture
  createRequest?(overrides?: Partial<HarnessModelRequest>): HarnessModelRequest
  createStructuredOutputModel(jsonText: string): HarnessModel | StructuredOutputModelFixture
  createContextOverflowModel(): HarnessModel | ContextOverflowModelFixture
  createRateLimitModel(secret: string): HarnessModel | RateLimitModelFixture
  createIdleStreamModel(): IdleStreamModelFixture
  createToolLoopModel(): ToolLoopModelFixture
}

/**
 * Partial contract adapter for secondary providers with genuine capability
 * differences from the core HarnessModel set.
 */
export interface PartialHarnessModelContractAdapter {
  readonly name: string
  createTextModel(text: string): HarnessModel
  createAbortedModel(): HarnessModel | AbortedModelFixture
  createRequest?(overrides?: Partial<HarnessModelRequest>): HarnessModelRequest
  createStructuredOutputModel?(jsonText: string): HarnessModel | StructuredOutputModelFixture
  createContextOverflowModel?(): HarnessModel | ContextOverflowModelFixture
  createRateLimitModel?(secret: string): HarnessModel | RateLimitModelFixture
  createIdleStreamModel?(): IdleStreamModelFixture
  createToolLoopModel?(): ToolLoopModelFixture
}

export type HarnessModelContractAdapter = CoreProviderHarnessModelContractAdapter

function normalizeFixture<TFixture extends { readonly model: HarnessModel }>(
  value: HarnessModel | TFixture,
): TFixture {
  return ('model' in value ? value : { model: value }) as TFixture
}

function assertTerminalErrorEvent(events: readonly HarnessModelEvent[]): HarnessErrorEvent {
  const errorEvents = events.filter((event): event is HarnessErrorEvent => event.type === 'error')
  expect(errorEvents).toHaveLength(1)
  expect(events.at(-1)?.type).toBe('error')
  expect(events.some((event) => event.type === 'done')).toBe(false)
  return errorEvents[0]!
}

function registerHarnessModelContractTests(adapter: PartialHarnessModelContractAdapter): void {
  const makeRequest = (overrides?: Partial<HarnessModelRequest>) => (
    adapter.createRequest ? adapter.createRequest(overrides) : createTestHarnessModelRequest(overrides)
  )

  describe(`${adapter.name} HarnessModel shared contract`, () => {
    it('streams text deltas and terminates with a single done event at the end', async () => {
      const model = adapter.createTextModel('Hello from contract')
      const events = await collectModelEvents(model.stream(makeRequest()))
      const text = events
        .filter((event) => event.type === 'text_delta')
        .map((event) => event.delta)
        .join('')
      expect(text).toBe('Hello from contract')
      expect(events.filter((event) => event.type === 'done')).toHaveLength(1)
      expect(events.at(-1)?.type).toBe('done')
    })

    it('rejects with HarnessAbortError without dispatching when the request signal is already aborted', async () => {
      const controller = new AbortController()
      controller.abort('cancelled-by-contract-test')
      const fixture = normalizeFixture<AbortedModelFixture>(adapter.createAbortedModel())
      await expect(
        collectModelEvents(fixture.model.stream(makeRequest({ signal: controller.signal }))),
      ).rejects.toThrow(HarnessAbortError)
      fixture.assertNotDispatched?.()
      fixture.assertCleanedUp?.()
    })

    if (adapter.createStructuredOutputModel) {
      const createStructured = adapter.createStructuredOutputModel.bind(adapter)

      it('emits a single frozen structured final_output object before done when finalOutput is requested', async () => {
        const fixture = normalizeFixture<StructuredOutputModelFixture>(createStructured('{"direction":"left"}'))
        const events = await collectModelEvents(
          fixture.model.stream(makeRequest({ finalOutput: ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT })),
        )
        const finalOutputs = events.filter((event) => event.type === 'final_output')
        expect(finalOutputs).toHaveLength(1)
        expect(finalOutputs[0]).toEqual({
          type: 'final_output',
          value: { direction: 'left' },
        })
        expect(Object.isFrozen(finalOutputs[0]!.value)).toBe(true)
        expect(events.at(-1)?.type).toBe('done')
        fixture.assertSuccessEvents?.(events)
      })

      it.each([
        ['malformed JSON', '{"direction":'],
        ['a JSON array instead of an object', '["left"]'],
        ['a JSON primitive instead of an object', 'null'],
      ])('fails closed with a terminal retryable error when structured final_output is %s', async (label, payload) => {
        const fixture = normalizeFixture<StructuredOutputModelFixture>(createStructured(payload))
        const events = await collectModelEvents(
          fixture.model.stream(makeRequest({ finalOutput: ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT })),
        )
        const errorEvent = assertTerminalErrorEvent(events)
        expect(errorEvent.retryable).toBe(true)
        expect(events.some((event) => event.type === 'final_output')).toBe(false)
        fixture.assertFailureEvents?.(events, label)
      })
    }

    if (adapter.createContextOverflowModel) {
      const createOverflow = adapter.createContextOverflowModel.bind(adapter)

      it('normalizes provider context-window overflow into a non-retryable structured error event', async () => {
        const fixture = normalizeFixture<ContextOverflowModelFixture>(createOverflow())
        const events = await collectModelEvents(fixture.model.stream(makeRequest()))
        const errorEvent = assertTerminalErrorEvent(events)
        expect(errorEvent.retryable).toBe(false)
        expect(errorEvent.message).toBe(FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE)
        expect(errorEvent.failure).toEqual({ kind: 'context_window_exceeded' })
        fixture.assertError?.(errorEvent, events)
      })
    }

    if (adapter.createRateLimitModel) {
      const createRateLimit = adapter.createRateLimitModel.bind(adapter)

      it('emits a retryable error on HTTP 429 and redacts secret material from failure diagnostics', async () => {
        const secret = 'sk-contract-secret-do-not-leak-987654321'
        const fixture = normalizeFixture<RateLimitModelFixture>(createRateLimit(secret))
        const events = await collectModelEvents(fixture.model.stream(makeRequest()))
        const errorEvent = assertTerminalErrorEvent(events)
        expect(errorEvent.retryable).toBe(true)
        expect(JSON.stringify(events)).not.toContain(secret)
        fixture.assertError?.(errorEvent, events)
      })
    }

    if (adapter.createIdleStreamModel) {
      const createIdle = adapter.createIdleStreamModel.bind(adapter)

      it('aborts stalled streams after the idle timeout and emits a terminal retryable error', async () => {
        vi.useFakeTimers()
        try {
          const fixture = createIdle()
          const eventsPromise = collectModelEvents(fixture.model.stream(makeRequest()))
          await vi.advanceTimersByTimeAsync(fixture.timeoutMs + 250)
          const events = await eventsPromise
          const errorEvent = assertTerminalErrorEvent(events)
          expect(errorEvent.retryable).toBe(true)
          fixture.assertError?.(errorEvent, events)
          fixture.assertAborted?.()
          fixture.assertCleanedUp?.()
        } finally {
          vi.useRealTimers()
        }
      })
    }

    if (adapter.createToolLoopModel) {
      const createToolLoop = adapter.createToolLoopModel.bind(adapter)

      it('round-trips a single tool call through HarnessCore without executing tools inside the provider', async () => {
        const fixture = createToolLoop()
        const toolName = fixture.toolName ?? 'read'
        const expectedToolOutput = fixture.expectedToolOutput ?? 'contract-file-contents'
        const expectedFinalText = fixture.expectedFinalText ?? 'Done after reading file'
        const seenRequests: HarnessModelRequest[] = []
        const observedModel: HarnessModel = {
          capabilities: fixture.model.capabilities,
          stream(request) {
            seenRequests.push(request)
            return fixture.model.stream(request)
          },
          ...(fixture.model.releaseTurn
            ? { releaseTurn: (sessionId: string, turnId: string) => fixture.model.releaseTurn?.(sessionId, turnId) }
            : {}),
        }
        const toolCallIds: string[] = []
        const toolArguments: Array<Readonly<Record<string, unknown>>> = []
        const readTool: HarnessTool = {
          name: toolName,
          description: 'Read a file for the HarnessModel contract test',
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
          async execute(context) {
            toolCallIds.push(context.callId)
            toolArguments.push(context.arguments)
            return {
              status: 'completed',
              content: [textPart(expectedToolOutput)],
            }
          },
        }

        const storage = createInMemoryHarnessStorage()
        const core = createHarnessCore({
          storage,
          model: observedModel,
          tools: [readTool],
          compactor: null,
        })
        const sessionId = 'contract-tool-loop'
        const coreEvents: HarnessEvent[] = []
        for await (const event of core.runTurn({
          sessionId,
          modelId: fixture.modelId ?? makeRequest().modelId,
          message: [textPart('Read notes.txt and summarize')],
        })) {
          coreEvents.push(event)
        }

        expect(coreEvents.map((event) => event.type)).toEqual(expect.arrayContaining([
          'tool_call',
          'tool_result',
          'turn_completed',
        ]))
        expect(coreEvents.at(-1)?.type).toBe('turn_completed')
        expect(toolArguments).toHaveLength(1)
        if (fixture.expectedToolCallIds) {
          expect(toolCallIds).toEqual(fixture.expectedToolCallIds)
        }
        expect(seenRequests).toHaveLength(2)
        expect(seenRequests[1]!.messages.some((message) => message.role === 'tool')).toBe(true)
        const session = await core.getSession(sessionId)
        const assistantTexts = (session?.messages ?? [])
          .filter((message) => message.role === 'assistant')
          .flatMap((message) => message.content)
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('')
        expect(assistantTexts).toContain(expectedFinalText)
        fixture.assertRequests?.(seenRequests, { toolCallIds, toolArguments })
      })
    }
  })
}

export function defineHarnessModelContractTests(adapter: CoreProviderHarnessModelContractAdapter): void {
  registerHarnessModelContractTests(adapter)
}

export function definePartialHarnessModelContractTests(adapter: PartialHarnessModelContractAdapter): void {
  registerHarnessModelContractTests(adapter)
}
