// SPDX-License-Identifier: MPL-2.0
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from 'quickjs-emscripten-core'
import releaseSync from '@jitl/quickjs-wasmfile-release-sync'
import { openPureTransform } from './quickjs-pure-transform'
import type { ProgrammaticCompletion, ProgrammaticDiagnostic, ProgrammaticHostMessage, ProgrammaticToolDescription, ProgrammaticWorkerMessage } from './programmatic-protocol'

// This entry runs only in a utility process. No Node object is installed in the guest.
const port = process.parentPort!
const pending = new Map<string, QuickJSDeferredPromise>()
const waits = new Map<QuickJSDeferredPromise, ReturnType<typeof setTimeout>>()
const logs: string[] = []
const fieldHints = new Map<string, string>()
let context: QuickJSContext | undefined
let program: QuickJSHandle | undefined
let serialize: QuickJSHandle | undefined
let parse: QuickJSHandle | undefined
let nextId = 0
let closed = false
let mode: 'tools' | 'pure' | undefined
let pure: ReturnType<typeof openPureTransform> | undefined

function programDiagnostic(error: unknown): ProgrammaticDiagnostic {
  return error instanceof Error ? { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) }
    : { name: 'ProgramError', message: String(error) }
}

function send(message: ProgrammaticWorkerMessage) { port.postMessage(message) }

function diagnostic(handle: QuickJSHandle): ProgrammaticDiagnostic {
  const value: unknown = context!.dump(handle)
  if (value && typeof value === 'object') {
    const error = value as Record<string, unknown>
    return { name: typeof error.name === 'string' ? error.name : 'Error',
      message: typeof error.message === 'string' ? error.message : String(value),
      ...(typeof error.stack === 'string' ? { stack: error.stack } : {}) }
  }
  return { name: 'Error', message: String(value) }
}

function safeDispose(label: string, target: { dispose(): void } | undefined) {
  if (!target) return
  try {
    target.dispose()
  } catch (error) {
    console.warn(`[programmatic-worker] QuickJS dispose failed (${label}):`, error)
  }
}

function finish(result: ProgrammaticCompletion) {
  if (closed) return
  closed = true
  for (const promise of pending.values()) safeDispose('pendingPromise', promise)
  pending.clear()
  for (const [promise, timer] of waits) {
    clearTimeout(timer)
    safeDispose('sleep', promise)
  }
  waits.clear()
  safeDispose('program', program)
  safeDispose('serialize', serialize)
  safeDispose('parse', parse)
  const runtime = context?.runtime
  safeDispose('context', context)
  safeDispose('runtime', runtime)
  send({ type: 'result', result: fieldHints.size ? { ...result, fieldHints: [...fieldHints.values()] } : result })
}

function pump() {
  if (closed || !context || !program) return
  try {
    const jobs = context.runtime.executePendingJobs()
    if (jobs.error) {
      const error = diagnostic(jobs.error)
      safeDispose('jobs', jobs)
      finish({ status: 'failed', error, logs, pendingCalls: pending.size })
      return
    }
    safeDispose('jobs', jobs)
    const state = context.getPromiseState(program)
    if (state.type === 'pending') return
    if (state.type === 'rejected') {
      const error = diagnostic(state.error)
      safeDispose('rejectedError', state.error)
      finish({ status: 'failed', error, logs, pendingCalls: pending.size })
      return
    }
    let completion: ProgrammaticCompletion
    try {
      const encoded = context.unwrapResult(context.callFunction(serialize!, context.undefined, state.value))
      let value: unknown
      try {
        value = JSON.parse(context.getString(encoded))
      } finally {
        safeDispose('encodedResult', encoded)
      }
      completion = { status: 'completed', value: value as Extract<ProgrammaticCompletion, { status: 'completed' }>['value'], logs, pendingCalls: pending.size }
    } finally {
      safeDispose('resolvedValue', state.value)
    }
    finish(completion)
  } catch (error) {
    finish({ status: 'failed', error: programDiagnostic(error), logs, pendingCalls: pending.size })
  }
}

const quickJsModulePromise = newQuickJSWASMModuleFromVariant(releaseSync)
quickJsModulePromise.catch(() => undefined)

async function run(message: Extract<ProgrammaticHostMessage, { type: 'run' }>) {
  const module = await quickJsModulePromise
  if (closed) return
  const runtime = module.newRuntime()
  runtime.setInterruptHandler(() => closed)
  if (message.memoryLimitBytes !== undefined) runtime.setMemoryLimit(message.memoryLimitBytes)
  context = runtime.newContext()
  const vm = context
  serialize = vm.unwrapResult(vm.evalCode('((stringify) => (value) => stringify(value === undefined ? null : value))(JSON.stringify)', 'serialize.js'))
  parse = vm.unwrapResult(vm.evalCode('((parse) => (text) => parse(text))(JSON.parse)', 'parse.js'))
  const call = vm.newFunction('__hbs_call', (namespace, name, json) => {
    const id = String(++nextId)
    const promise = vm.newPromise()
    pending.set(id, promise)
    send({ type: 'tool_call', id, name: vm.getString(name!), namespace: vm.getString(namespace!) as ProgrammaticToolDescription['namespace'], arguments: JSON.parse(vm.getString(json!)) })
    return promise.handle
  })
  // A passive delay owns no Host tool, permission, result or durable timer.
  // Cancelling the script tears down this utility process and all its waits.
  const sleep = vm.newFunction('__hbs_sleep', duration => {
    const ms = duration && vm.typeof(duration) === 'number' ? vm.getNumber(duration) : NaN
    if (!Number.isSafeInteger(ms) || ms < 0) {
      return { error: vm.newError({ name: 'TypeError', message: 'tools.sleep(ms) expects non-negative integer milliseconds.' }) }
    }
    const promise = vm.newPromise()
    const arm = (remaining: number) => {
      // Node would turn an overflowing timer into a near-immediate timeout.
      const segment = Math.min(remaining, 0x7fffffff)
      waits.set(promise, setTimeout(() => {
        if (closed) return
        if (remaining > segment) return arm(remaining - segment)
        waits.delete(promise)
        try { promise.resolve(vm.undefined) } finally { safeDispose('sleep', promise) }
        pump()
      }, segment))
    }
    arm(ms)
    return promise.handle
  })
  vm.setProp(vm.global, '__hbs_sleep', sleep)
  safeDispose('sleepFn', sleep)
  const log = vm.newFunction('__hbs_log', (value) => { logs.push(vm.getString(value!)) })
  // One hint per tool per batch, separate from script output. Keep only the
  // most recent reference so the caller can inspect it without repeating work.
  const missingData = vm.newFunction('__hbs_missing_data', (tool, ref) => {
    const name = vm.getString(tool!)
    fieldHints.set(name, `${name}: result.data.data was undefined. Check result.data via tools.results.read({resultRef:${JSON.stringify(vm.getString(ref!))}}).`)
  })
  vm.setProp(vm.global, '__hbs_missing_data', missingData)
  safeDispose('missingDataFn', missingData)
  vm.setProp(vm.global, '__hbs_call', call)
  vm.setProp(vm.global, '__hbs_log', log)
  safeDispose('callFn', call)
  safeDispose('logFn', log)
  const bootstrap = `(() => {
    const call = globalThis.__hbs_call, log = globalThis.__hbs_log;
    const stringify = JSON.stringify, entries = ${JSON.stringify(message.tools)};
    const missing = globalThis.__hbs_missing_data, get = Reflect.get, wrap = Proxy;
    delete globalThis.__hbs_call; delete globalThis.__hbs_log; delete globalThis.__hbs_missing_data;
    // Diagnose actual reads, including optional chaining. Preserve JS missing
    // values, native nested payloads, property enumeration and serialization.
    const view = (entry, result) => {
      const ref = result?.resultRef, data = result?.data;
      if (typeof ref !== 'string' || !data || typeof data !== 'object' || 'data' in data) return result;
      let reported = false;
      result.data = new wrap(data, {
        get(target, key, receiver) {
          if (!reported && key === 'data' && !(key in target)) {
            reported = true;
            missing(entry.namespace + '.' + entry.name, ref);
          }
          return get(target, key, receiver);
        }
      });
      return result;
    };
    const tools = Object.create(null);
    Object.defineProperty(tools, 'sleep', { value: globalThis.__hbs_sleep, enumerable: true });
    delete globalThis.__hbs_sleep;
    for (const namespace of ['hbs', 'mcp', 'catalog', 'results']) tools[namespace] = Object.create(null);
    for (const entry of entries) Object.defineProperty(tools[entry.namespace], entry.name, {
      value: async (args = {}) => {
        if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Tool arguments must be an object.');
        const json = stringify(args);
        if (typeof json !== 'string' || json[0] !== '{') throw new TypeError('Tool arguments must serialize to a JSON object.');
        try { return view(entry, await call(entry.namespace, entry.name, json)); }
        catch (data) { const error = new Error(data.message); Object.assign(error, data); throw error; }
      }, enumerable: true
    });
    for (const namespace of Object.keys(tools)) Object.freeze(tools[namespace]); Object.freeze(tools);
    Object.defineProperty(globalThis, 'tools', { value: tools, enumerable: true });
    const output = (...values) => log(values.map(value => typeof value === 'string' ? value : stringify(value)).join(' '));
    Object.defineProperty(globalThis, 'console', { value: Object.freeze({ log: output, info: output, warn: output, error: output }) });
  })()`
  safeDispose('bootstrap', vm.unwrapResult(vm.evalCode(bootstrap, 'tool-sdk.js')))
  program = vm.unwrapResult(vm.evalCode(`(async () => {\n${message.code}\n})()`, 'run_tool_script.js'))
  pump()
}

port.on('message', (event: { data: ProgrammaticHostMessage }) => {
  const message = event.data
  if (closed) return
  if (message.type === 'open_pure_transform' && !mode) {
    mode = 'pure'
    void quickJsModulePromise.then(module => {
      if (!closed) { pure = openPureTransform(module, message.code); send({ type: 'pure_transform_ready', hooks: pure.availableHooks }) }
    }).catch(error => send({ type: 'pure_transform_failed', message: programDiagnostic(error).message }))
  } else if (message.type === 'close_pure_transform' && mode === 'pure') {
    closed = true
    pure?.dispose()
    send({ type: 'pure_transform_closed' })
    process.exit(0)
  } else if (message.type === 'run_pure_transform' && pure) {
    try { send({ type: 'pure_transform_result', id: message.id, outputJson: pure.invoke(message.hook, message.inputJson) }) }
    catch (error) { pure.dispose(); pure = undefined; send({ type: 'pure_transform_failed', message: programDiagnostic(error).message }) }
  } else if (message.type === 'run' && !mode) {
    mode = 'tools'
    void run(message).catch(error => finish({ status: 'failed', error: programDiagnostic(error), logs, pendingCalls: pending.size }))
  } else if (message.type === 'tool_result' && context) {
    const promise = pending.get(message.id)
    if (!promise) return
    pending.delete(message.id)
    const json = context.newString(JSON.stringify(message.error ?? message.value))
    try {
      const value = context.unwrapResult(context.callFunction(parse!, context.undefined, json))
      try { if (message.error) promise.reject(value); else promise.resolve(value) }
      finally { safeDispose('toolReplyValue', value); safeDispose('toolReplyPromise', promise) }
    } finally { safeDispose('toolReplyJson', json) }
    pump()
  }
})
send({ type: 'ready' })
