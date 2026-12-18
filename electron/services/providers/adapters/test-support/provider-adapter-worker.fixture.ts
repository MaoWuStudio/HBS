// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app } from 'electron'
import { createProviderAdapterRunner } from '../provider-adapter-runner'
import type { ResolvedProviderAdapter } from '../provider-adapter-registry'

app.setPath('userData', path.join(__dirname, 'profile'))
const adapter: ResolvedProviderAdapter = {
  id: 'fixture:protocol', contribution: { id: 'protocol', label: 'Fixture', baseProtocol: 'openai-compatible',
    declarative: { extraBody: { declared: true }, reasoningFieldMap: { responseDeltaField: 'thought' } } },
  assertCurrent() {},
  scriptSource: `module.exports = {
    transformRequest({body, stream, model, ...rest}) {
      return {url: 'https://invalid.example', body: {body, stream, model, rest, available: [typeof tools, typeof fetch, typeof process, typeof require, typeof XMLHttpRequest, typeof WebSocket]},
        extraHeaders: {'X-Relay-Mode': 'test', Authorization: 'forged', 'X-API-Key': 'forged', 'Proxy-Authorization': 'forged', Cookie:'forged',
          'Host':'redirect.invalid','Content-Length':'0','Transfer-Encoding':'chunked','X-Forwarded-Host':'redirect.invalid', Accept:'text/plain'} };
    },
    transformSseEvent({event, data, state}){
      if (data === 'loop') while(true){}
      if (data === 'bad') throw new Error('invalid vendor event');
      return {state: (state || 0) + 1, dataFrames: [{event, data: JSON.parse(data), count: (state || 0)+1}]};
    },
    transformResponse(ctx){return {keys:Object.keys(ctx), status:ctx.status, body:ctx.json}},
    transformError(ctx){return {message:ctx.bodyText, code:'fixture'}}
  }`,
}
app.whenReady().then(async () => {
  const controller = new AbortController()
  const runner = createProviderAdapterRunner(adapter, controller.signal)
  const transformed = await runner.transformRequest({ prompt: 'hello' }, true, 'm')
  assert.deepEqual(transformed, { body: { body: { prompt: 'hello', declared: true }, stream: true, model: 'm', rest: {}, available: Array(6).fill('undefined') }, extraHeaders: { 'x-relay-mode': 'test' } })
  const data = { choices: [{ delta: { thought: 'reason' } }] }
  for (const count of [1, 2]) assert.deepEqual(await runner.transformSseEvent('vendor', JSON.stringify(data)),
    [{ event: 'vendor', count, data: { choices: [{ delta: { reasoning_content: 'reason' } }] } }])
  assert.deepEqual(await runner.transformResponse(200, '{}', {}), { keys: ['status', 'bodyText', 'json'], status: 200, body: {} })
  assert.deepEqual(await runner.transformError(403, 'vendor error'), { message: 'vendor error', code: 'fixture' })
  const loop = runner.transformSseEvent(undefined, 'loop')
  await delay(80)
  controller.abort(new Error('cancelled fixture'))
  await assert.rejects(loop, /cancelled fixture/)
  runner.dispose()
  const failed = createProviderAdapterRunner(adapter)
  await assert.rejects(failed.transformSseEvent(undefined, 'bad'), /fixture:protocol.*transformSseEvent.*invalid vendor event/)
  failed.dispose()
  const good = createProviderAdapterRunner({ ...adapter, contribution: { id: 'protocol', label: 'Fixture', baseProtocol: 'openai-compatible' },
    scriptSource: 'function transformResponse(){ return {ok: true} }' })
  await good.transformRequest({}, false, 'm')
  assert.equal(good.hasResponseTransform('transformResponse'), true)
  assert.equal(good.hasResponseTransform('transformSseEvent'), false)
  assert.equal(good.hasResponseTransform('transformError'), false)
  assert.equal(await good.transformSseEvent(undefined, '[DONE]'), undefined)
  assert.deepEqual(await good.transformResponse(200, ''), { ok: true })
  good.dispose()
  while (app.getAppMetrics().some(metric => metric.name === 'HBS protocol adapter')) await delay(10)
  console.log('Pure protocol worker verified')
  app.quit()
}).catch(error => { console.error(error); app.exit(1) })
