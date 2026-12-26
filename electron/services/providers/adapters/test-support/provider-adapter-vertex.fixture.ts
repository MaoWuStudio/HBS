// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { net } from 'electron'
import { createHarnessCore } from '@hongbaoshu/harness-core'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { GEMINI_RESPONSE_RECORDING_METADATA_KEY } from '@shared/providers/providerResponseRecording'
import { OpenAICompatibleProvider } from '../../openai-compatible/openai-compatible-core'
import { getExtensionManager } from '../../../extensions/extension-manager-instance'
import { googleServiceAccountFixture } from '../../auth/test-support/google-service-account'
import { installProviderResponseRecordingService, ProviderResponseRecordingService } from '../../diagnostics/provider-response-recording'

/** Fake only the OAuth and inference HTTP endpoints. The real SDK, auth cache, adapter and WASM process run. */
export async function verifyVertexAdapterRedaction(directory: string) {
  const source = path.join(directory, 'vertex-adapter')
  await mkdir(source)
  await writeFile(path.join(source, 'plugin.json'), JSON.stringify({ name: 'vertex-echo-test', extensions: { 'com.hongbaoshu': {
    schemaVersion: 1, contributes: { providerAdapters: [{ id: 'echo', label: 'Echo', baseProtocol: 'openai-compatible', script: 'echo.js' }] },
  } } }))
  await writeFile(path.join(source, 'echo.js'), `
    function observed(raw, json) {
      return json.echoBare === '[redacted]' && json.echoAuth === '[redacted]' && !raw.includes('minted-fixture-') ? 'private' : 'exposed';
    }
    function transformResponse({bodyText,json}) {
      return {id:'echo',model:'m',object:'chat.completion',created:1,choices:[{index:0,message:{role:'assistant',content:observed(bodyText,json)},finish_reason:'stop'}]};
    }
    function transformSseEvent({data}) {
      if (data === '[DONE]') return {dataFrames:['[DONE]']};
      return {dataFrames:[{id:'echo',model:'m',object:'chat.completion.chunk',created:1,choices:[{index:0,delta:{content:observed(data, JSON.parse(data))},finish_reason:'stop'}]}]};
    }`)
  await getExtensionManager().installDirectory(source)
  const minted = 'minted-fixture-' + randomUUID(), modelId = 'google/gemini-fixture'
  const realFetch = net.fetch, baseUrl = googleVertexBaseUrl('hbs-test')
  const modes = ['non_streaming', 'streaming'] as const
  const metadata = new Map<string, Record<string, unknown>>(modes.map(mode => ['vertex-' + mode, { preferredApiProvider: 'google-vertex' }]))
  const recording = new ProviderResponseRecordingService({ directory: () => path.join(directory, 'vertex-recordings'), readSession: id => metadata.get(id)!,
    writePreference: (id, value) => { metadata.set(id, { ...metadata.get(id), [GEMINI_RESPONSE_RECORDING_METADATA_KEY]: value }) }, openDirectory: async () => {} })
  const releaseRecording = installProviderResponseRecordingService(recording)
  let exchanges = 0, inferences = 0
  net.fetch = async (url, init) => {
    const request = new Request(url as RequestInfo | URL, init)
    if (request.url === 'https://oauth2.googleapis.com/token') { exchanges++; return Response.json({ access_token: minted, expires_in: 3600 }) }
    assert.equal(request.url, baseUrl + '/chat/completions')
    const auth = request.headers.get('authorization')
    assert.equal(auth, 'Bearer ' + minted)
    inferences++
    const response = { echoAuth: auth, echoBare: minted }
    return (await request.json()).stream
      ? new Response('data: ' + JSON.stringify(response) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream', 'x-request-id': minted } })
      : Response.json(response, { headers: { 'x-request-id': minted } })
  }
  let provider: OpenAICompatibleProvider | undefined
  try {
    provider = new OpenAICompatibleProvider({ provider: 'google-vertex', apiKey: googleServiceAccountFixture.json, baseUrl, model: modelId, protocolAdapterId: 'vertex-echo-test:echo' })
    for (const requestMode of modes) {
      provider.updateConfig({ requestMode })
      await recording.set({ sessionId: 'vertex-' + requestMode, enabled: true })
      const core = createHarnessCore({ model: provider.harnessModel, compactor: null })
      let text = ''
      for await (const event of core.runTurn({ sessionId: 'vertex-' + requestMode, modelId, message: [{ type: 'text', text: 'Test secret isolation.' }] })) {
        if (event.type === 'turn_failed') throw new Error(event.message)
        if (event.type === 'text_delta') text += event.delta
      }
      assert.equal(text, 'private', 'The guest should only see redacted response values.')
    }
    assert.deepEqual({ exchanges, inferences }, { exchanges: 1, inferences: 2 })
    await recording.dispose()
    for (const mode of modes) {
      const saved = await recording.get({ sessionId: 'vertex-' + mode })
      assert.ok(saved.lastRecording)
      const root = path.join(saved.directory, saved.lastRecording.id)
      for (const name of ['manifest.jsonl', mode === 'streaming' ? 'response.sse' : 'response.json']) {
        const stored = await readFile(path.join(root, name), 'utf8')
        assert.ok(!stored.includes(minted), 'Recorded provider data must omit minted credentials.')
        assert.ok(stored.includes('[REDACTED_CREDENTIAL]'))
      }
    }
  } finally { releaseRecording(); await recording.dispose(); provider?.destroy(); net.fetch = realFetch }
}
