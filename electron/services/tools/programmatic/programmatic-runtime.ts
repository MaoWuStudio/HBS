// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { utilityProcess, type UtilityProcess } from 'electron'
import { isJsonObject, isJsonValue, type JsonObject, type JsonValue } from '@hongbaoshu/harness-core'
import { ProgrammaticToolError, type ProgrammaticCompletion, type ProgrammaticHostMessage, type ProgrammaticToolDescription } from './programmatic-protocol'

export interface RunProgrammaticCodeInput {
  readonly code: string
  readonly tools: readonly ProgrammaticToolDescription[]
  readonly signal: AbortSignal
  /** Explicit caller resource budget; absent for ordinary chat. */
  readonly memoryLimitBytes?: number
  readonly executeTool: (name: string, args: JsonObject, signal: AbortSignal, namespace: ProgrammaticToolDescription['namespace']) => Promise<JsonValue>
}

/** Each invocation owns one process, context and tool bridge; it never evaluates code in Main. */
export async function runProgrammaticCode(input: RunProgrammaticCodeInput): Promise<ProgrammaticCompletion> {
  if (input.signal.aborted) return { status: 'cancelled', error: { name: 'AbortError', message: 'Program execution cancelled.' }, logs: [], pendingCalls: 0 }
  let child: UtilityProcess
  try { child = utilityProcess.fork(path.join(__dirname, 'programmatic-worker.js'), [], { serviceName: 'HBS tool program', stdio: 'pipe' }) }
  catch (error) { return { status: 'failed', error: { name: 'ProgramProcessStartFailed', message: error instanceof Error ? error.message : String(error) }, logs: [], pendingCalls: 0 } }
  const controller = new AbortController()
  const pending = new Set<Promise<void>>()
  let result: ProgrammaticCompletion | undefined
  let closing = false
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const close = () => {
    closing = true
    controller.abort()
    if (child.pid !== undefined) child.kill()
  }
  const cancelled = () => {
    result = { status: 'cancelled', error: { name: 'AbortError', message: 'Program execution cancelled.' }, logs: [], pendingCalls: pending.size }
    close()
  }
  const fail = (message: string) => {
    result = { status: 'failed', error: { name: 'ProgramRuntimeError', message }, logs: [], pendingCalls: pending.size }
    close()
  }
  const post = (message: ProgrammaticHostMessage) => {
    if (closing) return
    try { child.postMessage(message) } catch (error) { fail(`Program IPC failed: ${error instanceof Error ? error.message : String(error)}`) }
  }
  child.on('spawn', () => { if (closing) child.kill() })
  input.signal.addEventListener('abort', cancelled, { once: true })
  child.on('message', (message: unknown) => {
    if (closing) return
    if (!isJsonObject(message)) { fail('Program process sent an invalid message.'); return }
    if (message.type === 'ready') {
      post({ type: 'run', code: input.code, tools: input.tools, ...(input.memoryLimitBytes === undefined ? {} : { memoryLimitBytes: input.memoryLimitBytes }) })
    } else if (message.type === 'tool_call') {
      if (typeof message.id !== 'string' || typeof message.name !== 'string' || !isJsonObject(message.arguments)
          || typeof message.namespace !== 'string' || !['hbs', 'mcp', 'catalog', 'results'].includes(message.namespace)) {
        fail('Program process sent an invalid tool call.'); return
      }
      const id = message.id, name = message.name, args = message.arguments
      const namespace = message.namespace as ProgrammaticToolDescription['namespace']
      const work = Promise.resolve().then(async () => {
        if (closing) return
        try { post({ type: 'tool_result', id, value: await input.executeTool(name, args, controller.signal, namespace) }) }
        catch (error) { post({ type: 'tool_result', id, error: error instanceof ProgrammaticToolError ? error.details : { name: 'ToolError', message: error instanceof Error ? error.message : String(error) } }) }
      }).finally(() => { pending.delete(work) })
      pending.add(work)
    } else if (message.type === 'result') {
      const completion = message.result
      if (!isJsonObject(completion) || !Array.isArray(completion.logs) || !completion.logs.every(log => typeof log === 'string')
        || completion.fieldHints !== undefined && (!Array.isArray(completion.fieldHints) || !completion.fieldHints.every(hint => typeof hint === 'string'))
        || typeof completion.pendingCalls !== 'number' || !Number.isSafeInteger(completion.pendingCalls) || completion.pendingCalls < 0
        || completion.status !== 'completed' && completion.status !== 'failed'
        || completion.status === 'completed' && !isJsonValue(completion.value)
        || completion.status === 'failed' && (!isJsonObject(completion.error) || typeof completion.error.name !== 'string' || typeof completion.error.message !== 'string')) {
        fail('Program process sent an invalid completion.'); return
      }
      result = completion as unknown as ProgrammaticCompletion
      close()
    } else fail('Program process sent an unknown message.')
  })
  try {
    const exitCode = await new Promise<number>(resolve => { child.once('exit', resolve) })
    close()
    await Promise.allSettled(pending)
    return result ?? { status: 'failed', error: { name: 'ProgramProcessExited', message: `Program process exited (${exitCode}).${stderr ? ` ${stderr}` : ''}` }, logs: [], pendingCalls: pending.size }
  } finally { input.signal.removeEventListener('abort', cancelled) }
}
