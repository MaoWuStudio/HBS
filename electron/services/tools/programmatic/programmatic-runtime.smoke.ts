// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import path from 'node:path'
import { app } from 'electron'
import { runProgrammaticCode } from './programmatic-runtime'
import { ProgrammaticToolError } from './programmatic-protocol'
import type { JsonValue } from '@hongbaoshu/harness-core'
import { describeProgrammaticToolOutput } from '@shared/tools/programmaticToolModelDefinitions'
import { runWebFetchObservation } from '../web-fetch/runtime-web-fetch-runner'

app.setPath('userData', path.join(__dirname, '..', 'user-data'))

async function smoke() {
  await app.whenReady()
  const controller = new AbortController()
  const tools = [{ name: 'echo', namespace: 'hbs' as const }]
  let utilityWorkingSetKiB: number | undefined
  const started = performance.now()
  const standard = await runProgrammaticCode({ signal: controller.signal, tools,
    code: `const { values: [first, ...rest] } = { values: [1, 2, 3] };
      class Counter { #n = 1; value() { return this.#n; } }
      const map = new Map(rest.map(n => [n, n * 2]));
      const unique = new Set([first, ...rest, first]);
      const result = await tools.hbs.echo({ values: [...map.values()], size: unique.size });
      console.log('ready', first);
      return { result, count: new Counter().value(), regex: /a+/u.test('aaa'), big: String(1n + 2n) };`,
    executeTool: async (_name, args) => {
      utilityWorkingSetKiB = app.getAppMetrics().find(metric => metric.name === 'HBS tool program')?.memory.workingSetSize
      return args
    } })
  const coldMs = performance.now() - started
  assert.equal(standard.status, 'completed', JSON.stringify(standard))
  if (standard.status === 'completed') assert.deepEqual(standard.value, { result: { values: [4, 6], size: 3 }, count: 1, regex: true, big: '3' })
  assert.deepEqual(standard.logs, ['ready 1'])

  const jsonExample = describeProgrammaticToolOutput('web_fetch', 'hbs').split('```javascript\n')[1].split('\n```')[0]
  const jsonBody = JSON.stringify({ items: [{ id: 1, body: 'Quoted error: chat content is empty (2013). ' + '正文😀'.repeat(5000) }, { id: 2 }] })
  let jsonRequests = 0, jsonReads = 0
  const jsonResult = await runProgrammaticCode({ signal: controller.signal, tools: [{ name: 'web_fetch', namespace: 'hbs' }], code: jsonExample,
    executeTool: async (_name, args) => {
      jsonReads++
      const data = await runWebFetchObservation({ sessionId: 'json-example-smoke', url: String(args.url), cursor: args.cursor, maxChars: Number(args.maxChars),
        resolver: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: { id: 'json-fixture', fetch: async () => { jsonRequests++; return { ok: true, status: 200,
          headers: new Headers({ 'content-type': 'application/json' }), text: jsonBody, bodyBytes: Buffer.from(jsonBody), bytes: Buffer.byteLength(jsonBody), truncated: false } } },
      })
      assert.equal(data.status, 'completed')
      assert.equal(data.observation?.source, 'http_response')
      return { status: 'completed', content: [], data: JSON.parse(JSON.stringify(data)), resultRef: 'json-example' }
    } })
  assert.equal(jsonResult.status, 'completed', JSON.stringify(jsonResult))
  if (jsonResult.status === 'completed') assert.deepEqual(jsonResult.value, { count: 2 })
  assert.ok(jsonReads > 1)
  assert.equal(jsonRequests, 1, 'The documented JSON continuation must not refetch the response')
  if (process.argv.includes('--json-only')) {
    console.log(JSON.stringify({ checks: ['documented-json-continuation'], windows: jsonReads, networkRequests: jsonRequests }))
    return
  }

  let normalizedCalls = 0
  const normalizedArguments = await runProgrammaticCode({ signal: controller.signal, tools,
    code: `const failures = [];
      for (const value of [null, [], false, 'text', undefined]) {
        try { await tools.hbs.echo({ toJSON: () => value }); }
        catch (error) { failures.push(error.name); }
      }
      return { failures, corrected: await tools.hbs.echo({ value: 7 }) };`,
    executeTool: async (_name, args) => { normalizedCalls += 1; return args } })
  assert.equal(normalizedArguments.status, 'completed', JSON.stringify(normalizedArguments))
  if (normalizedArguments.status === 'completed') assert.deepEqual(normalizedArguments.value, { failures: Array(5).fill('TypeError'), corrected: { value: 7 } })
  assert.equal(normalizedCalls, 1)

  const releases: Array<(value: JsonValue) => void> = []
  let bothStarted!: () => void
  const both = new Promise<void>(resolve => { bothStarted = resolve })
  const concurrent = runProgrammaticCode({ signal: controller.signal, tools,
    code: `const values = await Promise.all([tools.hbs.echo({ n: 1 }), tools.hbs.echo({ n: 2 })]); return await tools.hbs.echo({ values });`,
    executeTool: async (_name, args) => {
      if ('values' in args) return args.values!
      return await new Promise<JsonValue>(resolve => { releases.push(resolve); if (releases.length === 2) bothStarted() })
    } })
  await both
  releases[1]!(2); releases[0]!(1)
  const concurrentResult = await concurrent
  assert.equal(concurrentResult.status, 'completed', JSON.stringify(concurrentResult))
  if (concurrentResult.status === 'completed') assert.deepEqual(concurrentResult.value, [1, 2])

  const caught = await runProgrammaticCode({ signal: controller.signal, tools,
    code: `try { await tools.hbs.echo({}); } catch (error) { return { name: error.name, status: error.status }; }`,
    executeTool: async () => { throw new ProgrammaticToolError({ name: 'ToolOutcomeUnknown', message: 'Observe before retrying.', status: 'indeterminate' }) } })
  assert.equal(caught.status, 'completed', JSON.stringify(caught))
  if (caught.status === 'completed') assert.deepEqual(caught.value, { name: 'ToolOutcomeUnknown', status: 'indeterminate' })

  const io = await runProgrammaticCode({ signal: controller.signal, tools: [], code: `return [typeof process, typeof require, typeof fetch, typeof tools.constructor, ({}).constructor.constructor('return typeof process')()];`, executeTool: async () => null })
  assert.equal(io.status, 'completed', JSON.stringify(io))
  if (io.status === 'completed') assert.deepEqual(io.value, Array(5).fill('undefined'))
  const syntax = await runProgrammaticCode({ signal: controller.signal, tools: [], code: 'const = ;', executeTool: async () => null })
  assert.equal(syntax.status, 'failed')
  if (syntax.status === 'failed') assert.ok(syntax.error.stack?.includes('run_tool_script.js'), JSON.stringify(syntax))
  const memory = await runProgrammaticCode({ signal: controller.signal, tools: [], memoryLimitBytes: 8 * 1024 * 1024,
    code: `const data = []; while (true) data.push(new Array(10000).fill('payload'));`, executeTool: async () => null })
  assert.equal(memory.status, 'failed', JSON.stringify(memory))

  const abandoned = await runProgrammaticCode({ signal: controller.signal, tools, code: 'void tools.hbs.echo({}); return 42;',
    executeTool: async (_name, _args, signal) => {
      if (!signal.aborted) await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }) })
      return null
    } })
  assert.equal(abandoned.pendingCalls, 1)

  for (const prefix of ['', 'await ']) {
    const stop = new AbortController()
    let markStarted!: () => void
    const entered = new Promise<void>(resolve => { markStarted = resolve })
    const busy = runProgrammaticCode({ signal: stop.signal, tools, code: `${prefix}tools.hbs.echo({}); while (true) {}`,
      executeTool: async () => { markStarted(); return null } })
    await entered
    stop.abort('user stop')
    assert.equal((await busy).status, 'cancelled')
  }
  for (let index = 0; index < 3; index += 1) {
    const repeat = await runProgrammaticCode({ signal: controller.signal, tools: [], code: 'return 42;', executeTool: async () => null })
    assert.equal(repeat.status, 'completed', JSON.stringify(repeat))
  }
  // Chromium's metrics snapshot can lag the already-confirmed process exit.
  const metricsDeadline = Date.now() + 2000
  while (app.getAppMetrics().some(metric => metric.name === 'HBS tool program') && Date.now() < metricsDeadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(app.getAppMetrics().filter(metric => metric.name === 'HBS tool program').length, 0)
  const { smokeProgrammaticProviders, measureProgrammaticWorkloads, smokeProgrammaticCoreCancellation } = await import('./programmatic-provider.fixture')
  await smokeProgrammaticProviders()
  await measureProgrammaticWorkloads()
  await smokeProgrammaticCoreCancellation()
  const { smokeProgrammaticWorkspace } = await import('./programmatic-workspace.fixture')
  await smokeProgrammaticWorkspace(path.dirname(__dirname))
  const { smokeProgrammaticApproval } = await import('./programmatic-approval.fixture')
  await smokeProgrammaticApproval(path.dirname(__dirname))
  const { smokeProgrammaticCommands } = await import('./test-support/programmatic-command.fixture')
  await smokeProgrammaticCommands(path.dirname(__dirname))
  console.log(JSON.stringify({ checks: ['standard-js', 'serialized-argument-errors', 'concurrent-promises', 'catch-unknown', 'no-direct-io', 'syntax-error', 'explicit-memory-budget', 'unawaited-cleanup', 'stop-sync-loop', 'stop-after-await', 'repeat-cleanup', 'core-parent-cancellation', 'workspace-http-sqlite'], coldMs: Math.round(coldMs), ...(utilityWorkingSetKiB === undefined ? {} : { utilityWorkingSetKiB }) }))
}

void smoke().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
