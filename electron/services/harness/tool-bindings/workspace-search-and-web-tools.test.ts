// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

const webToolDependencies = vi.hoisted(() => ({
  settings: vi.fn(),
  secretResolver: vi.fn(),
  dnsLookup: vi.fn(),
  githubAuthorization: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

vi.mock('../../tools/programmatic/programmatic-runtime', () => ({ runProgrammaticCode: vi.fn() }))
vi.mock('../../extensions/builtin-module-manager', async (original) => ({
  ...await original<typeof import('../../extensions/builtin-module-manager')>(),
  isBuiltinModuleEnabled: () => false,
}))
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('../../tools/web-fetch/runtime-web-fetch-github-auth', () => ({
  resolveGitHubCliAuthorization: webToolDependencies.githubAuthorization,
}))
vi.mock('../../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/config-store')>(),
  loadRuntimeWebSearchProviderSettingsFromConfig: webToolDependencies.settings,
  lookupRuntimeWebSearchSecretFromConfig: webToolDependencies.secretResolver,
}))
vi.mock('dns/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('dns/promises')>(),
  lookup: webToolDependencies.dnsLookup,
}))

import {
  assertObjectJsonSchema,
  createHarnessCore,
  validateToolArguments,
  type HarnessModelRequest,
  type HarnessTool,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'

import * as storagePaths from '../../persistence/app-storage-paths'
import { createResponsesHarnessModelRequest as createXaiResponsesHarnessModelRequest } from '../../providers/openai-responses/harness-model'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { strictDirectWebFetchTransport } from '../../tools/web-fetch/runtime-web-fetch-runner'
import { clearRuntimeWebFetchSnapshotsForSession } from '../../tools/web-fetch/runtime-web-fetch-snapshots'
import { useGrepInputTestProfile } from '../../tools/workspace-files/grep-input-profile.fixture'
import {
  createHbsHarnessProgrammaticToolBinding,
  projectHbsHarnessWorkspaceToolDefinitions,
} from './workspace-runtime-tools'
import {
  CORE_TURN_ID,
  createWebFetchReply,
  useWorkspaceRuntimeToolsHarness,
  type RuntimeExecutionRecordInput,
} from './test-support/workspace-runtime-tools-harness'

describe('HBS Harness Core workspace search and web tools', () => {
  const harness = useWorkspaceRuntimeToolsHarness({
    beforeEach: () => {
      webToolDependencies.settings.mockReturnValue({
        schemaVersion: '2026-06-15.runtime-web-search-provider-settings.v1', activeProviderId: 'brave',
        providerConfigs: [{ providerId: 'brave', status: 'enabled', maxResults: 5, apiKeyRef: 'secret:web-search:brave:test-key' }],
      })
      webToolDependencies.secretResolver.mockReturnValue({ status: 'resolved', providerId: 'brave', apiKey: 'test-search-secret' })
      webToolDependencies.dnsLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
      webToolDependencies.githubAuthorization.mockReset().mockResolvedValue(undefined)
    },
  })

  describe('filesystem search tools (glob & grep)', () => {
    useGrepInputTestProfile()

    it.each([
      ['.', ['a.txt', 'b.txt']],
      ['a.txt', ['a.txt']],
    ] as const)('exposes filename grep for %s through the native schema and the same retained program business value', async (searchPath, matchingFiles) => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'a.txt'), 'needle body that must stay out of filename results\n'.repeat(300))
      fs.writeFileSync(path.join(harness.workspaceRoot, 'b.txt'), 'needle second body\n')
      const args = { path: searchPath, pattern: 'needle', max_results: 2, output_mode: 'files_with_matches' }
      const leaf = harness.createBinding(['search_files']).binding
      const grep = await harness.resolveTool(leaf, 'grep')
      const native = await grep.execute(harness.toolExecutionContext(args, { callId: 'grep-filenames-native' }))
      const expected = { outputMode: 'files_with_matches', matches: matchingFiles, fileCount: matchingFiles.length, truncated: false }
      expect(native.status).toBe('completed')
      expect(native.metadata?.hbsProgramData).toMatchObject(expected)
      expect(JSON.stringify(native.content)).not.toContain('needle body')
      expect(JSON.stringify(native)).not.toContain('hbs-structured-search-')

      vi.mocked(runProgrammaticCode).mockImplementation(async input => {
        const spec = await input.executeTool('get', { name: 'grep' }, input.signal, 'catalog')
        expect(spec).toMatchObject({
          inputSchema: { properties: { output_mode: { enum: ['content', 'files_with_matches', 'count'] } } },
          outputDescription: expect.stringContaining('fileCount'),
        })
        const result = await input.executeTool('grep', args, input.signal, 'hbs') as { data: { matches: string[] }; resultRef: string }
        expect(result.data).toMatchObject(expected)
        expect(await input.executeTool('read', { resultRef: result.resultRef }, input.signal, 'results')).toEqual(result)
        return { status: 'completed', value: { files: result.data.matches }, logs: [], pendingCalls: 0 }
      })
      const binding = createHbsHarnessProgrammaticToolBinding(leaf)
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            expect(request.tools.find(tool => tool.name === 'grep')?.inputSchema).toMatchObject({
              properties: { output_mode: { enum: ['content', 'files_with_matches', 'count'] } },
            })
            yield { type: 'tool_call', call: { id: 'filename-program', name: 'run_tool_script', arguments: { code: 'filenames' }, argumentsJson: '{"code":"filenames"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Find the matching files.')
      expect(requests).toHaveLength(2)
      expect(JSON.stringify(requests[1]!.messages)).not.toContain('needle body')
      const result = (await core.getSession(harness.sessionId))!.messages.find(message => message.toolResult?.callId === 'filename-program')!
      expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ value: { files: matchingFiles }, logs: [], summary: { total: 1, completed: 1, failed: 0, indeterminate: 0, cancelled: 0 } }) }])
    })

    it.each(['content', 'files_with_matches'] as const)('returns an empty-candidate grep error to the model and permits a corrected search (%s)', async outputMode => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'needle observation\n')
      const { binding } = harness.createBinding(['search_files'])
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          if (requests.length >= 3) { yield { type: 'done' }; return }
          const first = requests.length === 1
          const args = { path: '.', pattern: first ? '[' : 'needle', glob: first ? '*.ts' : '*.txt', output_mode: outputMode }
          yield { type: 'tool_call', call: { id: first ? 'invalid-grep' : 'corrected-grep', name: 'grep', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } },
      })
      const { terminal } = await harness.runCoreTurn(core, 'Search for the note.')
      expect(terminal).toBe('turn_completed')
      expect(requests).toHaveLength(3)
      const failed = requests[1]!.messages.find(message => message.toolResult?.callId === 'invalid-grep')
      expect(failed?.toolResult?.status).toBe('failed')
      expect(JSON.stringify(failed?.content)).toContain('regex parse error')
      const corrected = requests[2]!.messages.find(message => message.toolResult?.callId === 'corrected-grep')
      expect(corrected?.toolResult?.status).toBe('completed')
      expect(JSON.stringify(corrected?.content)).toContain('notes.txt')
    })

    it.each([undefined, 1000])('returns a slow real search to Core and continues with an independent read (timeout_ms=%s)', async timeoutMs => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'slow.txt'), 'codegraph is configured\n')
      let clock = Date.now()
      let delayed = false
      vi.spyOn(Date, 'now').mockImplementation(() => clock)
      const authority = harness.installedFilesystemAuthority!
      const resolve = authority.resolvePathWithinToolExecutionContext
      vi.spyOn(authority, 'resolvePathWithinToolExecutionContext').mockImplementation((context, requested, operation) => {
        if (!delayed && typeof requested === 'string' && requested.endsWith('slow.txt')) { delayed = true; clock += 31_000 }
        return resolve(context, requested, operation)
      })
      const { binding } = harness.createBinding(['search_files', 'file_read'])
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            const args = { path: '.', pattern: 'codegraph', glob: '*.txt', ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }) }
            yield { type: 'tool_call', call: { id: 'slow-grep', name: 'grep', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else if (requests.length === 2) {
            const result = request.messages.find(message => message.toolResult?.callId === 'slow-grep')!
            expect(result.toolResult?.status).toBe('completed')
            const text = result.content.find(part => part.type === 'text')!
            if (text.type !== 'text') throw new Error('Expected search text')
            expect(JSON.parse(text.text).data).toMatchObject({ complete: timeoutMs === undefined, truncated: timeoutMs !== undefined })
            if (timeoutMs === undefined) expect(text.text).toContain('codegraph is configured')
            else expect(text.text).toContain('scan_timeout')
            const args = { path: 'slow.txt' }
            yield { type: 'tool_call', call: { id: 'independent-read', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            const result = request.messages.find(message => message.toolResult?.callId === 'independent-read')!
            expect(result.toolResult?.status).toBe('completed')
            expect(JSON.stringify(result.content)).toContain('codegraph is configured')
            yield { type: 'text_delta', delta: 'The search and independent read finished.' }
            yield { type: 'done' }
          }
        } },
      })
      const { terminal } = await harness.runCoreTurn(core, 'Find the configuration, then read it.')
      expect(delayed).toBe(true)
      expect(terminal).toBe('turn_completed')
      expect(requests).toHaveLength(3)
    })

    it('settles parallel filesystem searches with the caller stop reason and never replays them', async () => {
      for (let index = 0; index < 20; index += 1) {
        fs.writeFileSync(path.join(harness.workspaceRoot, `source-${index}.txt`), 'codegraph observation\n'.repeat(100))
      }
      const controller = new AbortController()
      const reason = new Error('Chat generation was stopped by the user.')
      const { binding } = harness.createBinding(['search_files'])
      let requests = 0
      let scheduled = false
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream() {
          requests += 1
          // A failure before the first progress event must reach the assertions, not replay forever.
          if (requests > 1) { yield { type: 'done' }; return }
          for (const id of ['grep-one', 'grep-two']) {
            const args = { path: '.', pattern: id === 'grep-one' ? 'codegraph' : 'observation', glob: '*.txt' }
            yield { type: 'tool_call', call: { id, name: 'grep', arguments: args, argumentsJson: JSON.stringify(args) } }
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        } },
      })
      let terminal = ''
      for await (const event of core.runTurn({
        sessionId: harness.sessionId,
        turnId: CORE_TURN_ID,
        signal: controller.signal,
        message: [{ type: 'text', text: 'Search both terms until I stop.' }],
      })) {
        terminal = event.type
        if (event.type === 'tool_progress' && !scheduled) {
          scheduled = true
          setImmediate(() => controller.abort(reason))
        }
      }
      expect(scheduled).toBe(true)
      expect(terminal).toBe('turn_cancelled')
      expect(requests).toBe(1)
      const results = (await core.getSession(harness.sessionId))!.messages.filter(message => message.toolResult)
      expect(results.map(message => message.toolResult!.callId).sort()).toEqual(['grep-one', 'grep-two'])
      for (const result of results) {
        expect(['cancelled', 'indeterminate']).toContain(result.toolResult!.status)
        expect(JSON.stringify(result.content)).toContain(reason.message)
      }
    })

    it.each(['*', '*.docx', 'target/*.docx', '**/*.docx', 'a-large/**/*.docx'])(
      'finishes root siblings, recursive prefixes, and prunes impossible subtrees for %s',
      async pattern => {
        fs.mkdirSync(path.join(harness.workspaceRoot, 'a-large/nested'), { recursive: true })
        fs.mkdirSync(path.join(harness.workspaceRoot, 'target'))
        fs.writeFileSync(path.join(harness.workspaceRoot, 'a-large/nested/deep.docx'), 'unrelated subtree')
        fs.writeFileSync(path.join(harness.workspaceRoot, 'z-root.docx'), 'root sibling')
        fs.writeFileSync(path.join(harness.workspaceRoot, 'target/wanted.docx'), 'scoped match')
        let clock = Date.now()
        let nestedVisited = false
        vi.spyOn(Date, 'now').mockImplementation(() => clock)
        const authority = harness.installedFilesystemAuthority!
        const resolve = authority.resolvePathWithinToolExecutionContext
        vi.spyOn(authority, 'resolvePathWithinToolExecutionContext').mockImplementation((context, requested, operation) => {
          if (typeof requested === 'string' && requested.replaceAll('\\', '/').includes('a-large/nested')) { nestedVisited = true; clock += 6_000 }
          return resolve(context, requested, operation)
        })
        const { binding } = harness.createBinding(['glob_files'])
        const result = await (await harness.resolveTool(binding, 'glob')).execute(harness.toolExecutionContext({ path: '.', pattern }))
        expect(result.status).toBe('completed')
        const data = result.metadata!.hbsProgramData as { matches: { path: string }[]; scanLimited: boolean; truncated: boolean }
        expect(data.scanLimited).toBe(false)
        expect(data.truncated).toBe(false)
        if (pattern === '**/*.docx') {
          expect(nestedVisited).toBe(true)
          expect(data.matches.map(match => match.path).sort()).toEqual(['a-large/nested/deep.docx', 'target/wanted.docx', 'z-root.docx'])
        } else if (pattern === 'a-large/**/*.docx') {
          expect(nestedVisited).toBe(true)
          expect(data.matches).toEqual([expect.objectContaining({ path: 'a-large/nested/deep.docx' })])
        } else {
          expect(nestedVisited).toBe(false)
          expect(data.matches.some(match => match.path === (pattern === 'target/*.docx' ? 'target/wanted.docx' : 'z-root.docx'))).toBe(true)
        }
      },
    )

    it('finds preview character classes through the public glob and grep tools', async () => {
      for (const folder of ['preview-1', 'preview-2', 'preview-3']) {
        fs.mkdirSync(path.join(harness.workspaceRoot, '.tmp', folder), { recursive: true })
        for (const name of ['page-001.txt', 'page-002.txt', 'page-003.txt', 'page-004.txt', 'page-[1].txt']) {
          fs.writeFileSync(path.join(harness.workspaceRoot, '.tmp', folder, name), 'preview needle')
        }
      }
      const { binding } = harness.createBinding(['glob_files', 'search_files'])
      const pattern = '.tmp/preview-[12]/page-00[1-3].txt'
      const expected = ['preview-1', 'preview-2'].flatMap(folder => [1, 2, 3].map(index => `.tmp/${folder}/page-00${index}.txt`)).sort()
      const glob = await (await harness.resolveTool(binding, 'glob')).execute(harness.toolExecutionContext({ pattern }))
      expect(glob.status).toBe('completed')
      const data = glob.metadata!.hbsProgramData as { matches: { path: string }[]; scanLimited: boolean }
      expect(data.scanLimited).toBe(false)
      expect(data.matches.map(item => item.path).sort()).toEqual(expected)
      const grep = await (await harness.resolveTool(binding, 'grep')).execute(
        harness.toolExecutionContext({ pattern: 'needle', glob: pattern, output_mode: 'files_with_matches' }),
      )
      expect(grep.status).toBe('completed')
      expect([...(grep.metadata!.hbsProgramData as { matches: string[] }).matches].sort()).toEqual(expected)
    })

    for (const [name, args] of [
      ['glob', { path: '.', pattern: '*.txt', max_results: 200 }],
      ['grep', { path: '.', pattern: 'needle', glob: '*.txt', max_results: 200 }],
    ] as const) {
      const bindingForSearch = () => {
        for (let index = 0; index < 200; index += 1) fs.writeFileSync(path.join(harness.workspaceRoot, `${index}.txt`), 'needle\n')
        const leaf = harness.createBinding(['glob_files', 'search_files']).binding
        return leaf
      }

      it(`retains all 200 ${name} matches in a native search`, async () => {
        const leaf = bindingForSearch()
        const result = await (await harness.resolveTool(leaf, name)).execute(harness.toolExecutionContext(args, { callId: `${name}-native` }))
        expect(result.status).toBe('completed')
        expect((result.metadata!.hbsProgramData as { matches: unknown[] }).matches).toHaveLength(200)
        const text = result.content.find(part => part.type === 'text')
        expect(JSON.parse(text!.text).data).toEqual(result.metadata!.hbsProgramData)
      })

      it(`retains all 200 ${name} matches through the script and result reference`, async () => {
        const leaf = bindingForSearch()
        vi.mocked(runProgrammaticCode).mockImplementation(async input => {
          const program = await input.executeTool(name, args, input.signal, 'hbs') as { data: { matches: unknown[] }; resultRef: string }
          const retained = await input.executeTool('read', { resultRef: program.resultRef }, input.signal, 'results') as typeof program
          expect(retained.data.matches).toHaveLength(200)
          return { status: 'completed', value: program.data.matches.length, logs: [], pendingCalls: 0 }
        })
        const binding = createHbsHarnessProgrammaticToolBinding(leaf)
        let requests = 0
        const core = createHarnessCore({
          resolveTools: binding.resolveTools,
          model: { async *stream() {
            if (++requests === 1) yield { type: 'tool_call', call: { id: `${name}-program`, name: 'run_tool_script', arguments: { code: 'inspect search' }, argumentsJson: '{"code":"inspect search"}' } }
            yield { type: 'done' }
          } },
        })
        await harness.runCoreTurn(core, 'Inspect all matches')
        expect(requests).toBe(2)
        const saved = await core.getSession(harness.sessionId)
        const receipt = saved!.messages.find(message => message.toolResult?.callId === `${name}-program`)!
        expect(receipt.toolResult?.status).toBe('completed')
        expect(JSON.parse((receipt.content[0] as { text: string }).text)).toMatchObject({ value: 200, summary: { completed: 1 } })
      })
    }

    it.runIf(process.platform === 'win32')('preserves a long OS-readable locator through glob and read', async () => {
      const directory = path.join(harness.workspaceRoot, ...Array.from({ length: 30 }, (_, index) => `${index}${'目'.repeat(145)}`))
      fs.mkdirSync(directory, { recursive: true })
      const filename = path.join(directory, 'target.txt')
      fs.writeFileSync(filename, 'long path data')
      const relative = path.relative(harness.workspaceRoot, filename)
      expect(relative.length).toBeGreaterThan(4096)
      const binding = harness.createBinding(['file_read', 'glob_files']).binding
      const result = await (await harness.resolveTool(binding, 'glob')).execute(harness.toolExecutionContext({ path: '.', pattern: '**/target.txt' }))
      expect(result.metadata!.hbsProgramData).toMatchObject({ matchCount: 1, matches: [{ path: relative.replaceAll('\\', '/') }], truncated: false, scanLimited: false })
      const read = await (await harness.resolveTool(binding, 'read')).execute(harness.toolExecutionContext({ path: relative }, { callId: 'long-read' }))
      expect(read.status).toBe('completed')
      expect(JSON.stringify(read.content)).toContain('long path data')
    })

    it.each([':workspace', ':read-only', ':danger-full-access'] as const)('reads and searches outside the workspace through the Provider tool surface (%s)', async profileId => {
      const outside = harness.createWorkspace()
      const filename = path.join(outside, 'reference.txt')
      fs.writeFileSync(filename, 'external browser reference\n', 'utf8')
      const { binding } = harness.createBinding(['file_read', 'glob_files', 'search_files'], undefined, { profileId })
      for (const [name, args] of [
        ['read', { path: filename }],
        ['read', { path: path.relative(harness.workspaceRoot, filename) }],
        ['glob', { path: path.relative(harness.workspaceRoot, outside), pattern: '*.txt' }],
        ['grep', { path: outside, pattern: 'external browser reference', glob: '*.txt' }],
        ['grep', { path: outside, pattern: 'external browser reference', glob: '*.txt', output_mode: 'files_with_matches' }],
        ['grep', { path: filename, pattern: 'external browser reference', glob: '*.txt' }],
        ['grep', { path: path.relative(harness.workspaceRoot, filename), pattern: 'external browser reference', glob: '*.txt' }],
        ['grep', { path: filename, pattern: 'external browser reference', glob: '*.txt', output_mode: 'files_with_matches' }],
        ['grep', { path: path.relative(harness.workspaceRoot, filename), pattern: 'external browser reference', glob: '*.txt', output_mode: 'files_with_matches' }],
      ] as const) {
        const tool = await harness.resolveTool(binding, name)
        const result = await tool.execute(harness.toolExecutionContext(args, { callId: `${name}-${JSON.stringify(args)}` }))
        expect(result.status, JSON.stringify(result)).toBe('completed')
        expect(JSON.stringify(result)).toContain('reference.txt')
        if ('output_mode' in args) {
          expect(result.metadata?.hbsProgramData).toMatchObject({ outputMode: 'files_with_matches', fileCount: 1, matches: [filename.replaceAll('\\', '/')] })
          expect(result.metadata?.hbsProgramData).not.toHaveProperty('content')
        } else if (name !== 'glob') expect(JSON.stringify(result)).toContain('external browser reference')
      }
      const { binding: writable } = harness.createBinding(['file_write'], undefined, { profileId: ':workspace' })
      const result = await (await harness.resolveTool(writable, 'write')).execute(
        harness.toolExecutionContext({ path: path.join(outside, 'new.txt'), content: 'unapproved' }),
      )
      expect(result.status).not.toBe('completed')
      expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false)
    })
  })

  describe('web search and web fetch tools', () => {
    const createBrowserStubTool = (execute: HarnessTool['execute']): HarnessTool => ({
      name: 'browser',
      description: 'Observe an admitted browser page.',
      inputSchema: { type: 'object', properties: { action: { type: 'string' }, url: { type: 'string' } }, required: ['action', 'url'], additionalProperties: false },
      execute,
    })

    it('pages the complete compressed web body with an explicit timeout through the Host tool', async () => {
      const http = (await import('node:http')).default
      const { Socket } = await import('node:net')
      const { EventEmitter } = await import('node:events')
      const { gzipSync, gunzipSync } = await import('node:zlib')
      const { closeDatabase, createSession, getDb } = await import('../../persistence/database/app-database')
      const { HbsHarnessStorage } = await import('../../persistence/database/hbs-harness-storage')
      const { HBS_HARNESS_CORE_SESSION_PROFILE } = await import('../../persistence/database/hbs-harness-core-session-profile')
      const { runWebFetchObservation } = await import('../../tools/web-fetch/runtime-web-fetch-runner')
      const prefix = Buffer.from('Public introduction. '.repeat(200))
      const body = Buffer.from('A legal public UTF-8 document. 中文😀 Next line. '.repeat(16000))
      const plain = Buffer.concat([prefix, body])
      const encoded = Buffer.concat([gzipSync(prefix), gzipSync(body, { level: 0 })])
      expect(gunzipSync(encoded)).toEqual(plain)
      const storageRoot = vi.spyOn(storagePaths, 'resolveAppStorageBaseDir')
      for (const chunkSize of [16_384, 60_000, 65_536, encoded.length]) {
        let calls = 0
        const spy = vi.spyOn(http, 'request').mockImplementation((...args) => {
          calls++
          expect(args[0]).toMatchObject({ timeout: 60_000 })
          const listener = args.at(-1)
          if (typeof listener !== 'function') throw new Error('Missing HTTP response callback')
          const reply = new http.IncomingMessage(new Socket())
          reply.statusCode = 200
          reply.headers = { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' }
          const request = new EventEmitter() as import('node:http').ClientRequest
          request.end = () => request
          request.destroy = () => { reply.destroy(); return request }
          queueMicrotask(() => {
            listener(reply)
            let offset = 0
            const pump = () => {
              if (reply.destroyed) return
              if (offset >= encoded.length) { reply.push(null); return }
              reply.push(encoded.subarray(offset, offset + chunkSize)); offset += chunkSize; setImmediate(pump)
            }
            pump()
          })
          return request
        })
        storageRoot.mockReturnValue(path.join(harness.workspaceRoot, `web-db-${chunkSize}`))
        try {
          createSession({
            id: harness.sessionId, title: 'Synthetic web', createdAt: 1, updatedAt: 1,
            hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1',
          })
          const { binding } = harness.createBinding(['web_fetch'])
          const requests: HarnessModelRequest[] = []
          const core = createHarnessCore({
            storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
            compactor: null,
            resolveTools: binding.resolveTools,
            model: { async *stream(request) {
              if (requests.push(request) === 1) {
                const args = { url: 'http://example.org/chunks', maxChars: 12000, timeoutMs: 60_000 }
                yield { type: 'tool_call', call: { id: 'web-prefix', name: 'web_fetch', arguments: args, argumentsJson: JSON.stringify(args) } }
              }
              yield { type: 'done' }
            } },
          })
          const { terminal } = await harness.runCoreTurn(core, 'Read a public prefix.')
          expect(terminal).toBe('turn_completed')
          expect(requests).toHaveLength(2)
          const row = requests[1].messages.find(message => message.toolResult?.callId === 'web-prefix')!
          expect(row.toolResult?.status).toBe('completed')
          const part = row.content[0]
          if (part.type !== 'text') throw new Error('Missing web projection')
          let page = JSON.parse(part.text).data as Awaited<ReturnType<typeof runWebFetchObservation>>
          let captured = page.excerpt ?? ''
          while (page.nextFetch) { page = await runWebFetchObservation({ sessionId: harness.sessionId, ...page.nextFetch }); captured += page.excerpt ?? '' }
          expect(captured).toBe(new TextDecoder().decode(plain))
          expect(page).toMatchObject({ hasMore: false, sourceTruncated: false })
          await closeDatabase()
          const reopened = createHarnessCore({
            storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
            compactor: null,
            model: { async *stream(request) {
              expect(request.messages.find(message => message.toolResult?.callId === 'web-prefix')?.content).toEqual(row.content)
              yield { type: 'done' }
            } },
          })
          const restored = []
          for await (const event of reopened.runTurn({ sessionId: harness.sessionId, message: [{ type: 'text', text: 'Review the retained result.' }] })) restored.push(event)
          expect(restored.at(-1)?.type).toBe('turn_completed')
          expect(calls).toBe(1)
        } finally { await closeDatabase(); spy.mockRestore() }
      }
    })

    it('executes enabled search and fetch through the normal Host transaction and preserves source results', async () => {
      const fetch = vi.fn().mockResolvedValue({
        ok: true, status: 200,
        json: async () => ({ web: { results: [{ title: 'Official result', url: 'https://example.org/docs', description: 'A useful source.' }] } }),
      })
      vi.stubGlobal('fetch', fetch)
      const transport = vi.spyOn(strictDirectWebFetchTransport, 'fetch').mockResolvedValue(createWebFetchReply('Source body'))
      const record = vi.fn((_entry: RuntimeExecutionRecordInput) => ({ append: { state: 'accepted' as const } }))
      const { binding } = harness.createBinding(['web_search', 'web_fetch'], undefined, { recordRuntimeCapabilityExecution: record })
      expect((await binding.resolveTools(harness.resolverContext())).map(tool => tool.name)).toEqual(['web_search', 'web_fetch'])
      const searchResult = await (await harness.resolveTool(binding, 'web_search')).execute(harness.toolExecutionContext({ query: 'public documentation' }, { callId: 'search' }))
      expect(searchResult.status, JSON.stringify(searchResult)).toBe('completed')
      expect(JSON.stringify(searchResult)).toContain('https://example.org/docs')
      expect(JSON.stringify(searchResult)).not.toContain('test-search-secret')
      expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ headers: expect.objectContaining({ 'X-Subscription-Token': 'test-search-secret' }) }))
      const fetched = await (await harness.resolveTool(binding, 'web_fetch')).execute(harness.toolExecutionContext({ url: 'https://example.org/docs' }, { callId: 'fetch' }))
      expect(fetched.status, JSON.stringify(fetched)).toBe('completed')
      expect(JSON.stringify(fetched)).toContain('Source body')
      expect(transport).toHaveBeenCalledOnce()
      expect(record.mock.calls.map(([entry]) => entry.result.capabilityName)).toEqual(['web_search', 'web_fetch'])
    })

    it.each([
      { name: 'a filtered empty batch', filters: { allowedDomains: ['other.example.org'] }, expectedCount: 0 },
      { name: 'a candidate without a known date', filters: { recency: 1 }, expectedCount: 1 },
    ])('delivers native search guidance together with $name', async ({ filters, expectedCount }) => {
      const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({
        query: { more_results_available: true },
        web: { results: [{ title: 'Unknown source date', url: 'https://example.org/docs', description: 'Search snippet.' }] },
      }) })
      vi.stubGlobal('fetch', fetch)
      const { binding } = harness.createBinding(['web_search'])
      const args: JsonObject = {
        query: 'public docs', maxResults: 1, page: 1, timeoutMs: 60_000,
        ...(filters.allowedDomains ? { allowedDomains: filters.allowedDomains } : {}),
        ...(filters.recency ? { recency: filters.recency } : {}),
      }
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: { id: 'native-search-consumption', name: 'web_search', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Search public documents.')
      expect(requests).toHaveLength(2)
      const search = requests[0]!.tools.find(tool => tool.name === 'web_search')!
      expect(search.description).toContain('candidate batch')
      expect(search.description).toContain('empty')
      expect(search.inputSchema).toMatchObject({ properties: {
        maxResults: { description: expect.stringContaining('before local') },
        allowedDomains: { description: expect.stringContaining('search provider') },
        blockedDomains: { description: expect.stringContaining('search provider') },
        recency: { description: expect.stringContaining('Unknown dates remain') },
      } })
      const result = requests[1]!.messages.find(message => message.toolResult?.callId === 'native-search-consumption')!
      expect(result.toolResult?.status, JSON.stringify(result)).toBe('completed')
      const visible = JSON.parse((result.content[0] as { text: string }).text)
      expect(visible).toMatchObject({ status: 'completed', data: { status: 'completed', resultCount: expectedCount, nextPage: 2 } })
      expect(visible.data.results).toHaveLength(expectedCount)
      if (expectedCount > 0) {
        expect(visible.data.results[0]).toMatchObject({ url: 'https://example.org/docs', snippet: 'Search snippet.' })
        expect(visible.data.results[0]).not.toHaveProperty('publishedAt')
      }
      expect(fetch).toHaveBeenCalledOnce()
      const requestUrl = fetch.mock.calls[0][0] as URL
      expect(requestUrl.searchParams.get('q')).toBe('public docs')
      expect(requestUrl.searchParams.get('count')).toBe('1')
      expect(requestUrl.searchParams.get('offset')).toBe('1')
      expect(requestUrl.searchParams.get('goggles')).toBe(filters.allowedDomains ? '$discard\n$boost,site=other.example.org' : null)
      expect(requestUrl.searchParams.has('freshness')).toBe(false)
    })

    it('describes standalone web data and preview completeness before a program consumes or rereads it', async () => {
      const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({
        web: { results: [{ title: 'Unknown source date', url: 'https://example.org/docs', description: 'Search snippet.' }] },
      }) })
      vi.stubGlobal('fetch', fetch)
      const transport = vi.spyOn(strictDirectWebFetchTransport, 'fetch').mockResolvedValue(createWebFetchReply('Source preview', { truncated: true }))
      const leaf = harness.createBinding(['web_search', 'web_fetch']).binding
      vi.mocked(runProgrammaticCode).mockImplementation(async input => {
        const fetchSpec = await input.executeTool('get', { name: 'web_fetch' }, input.signal, 'catalog') as { outputDescription: string }
        expect(fetchSpec.outputDescription).toContain('excerpt')
        expect(fetchSpec.outputDescription).toContain('truncated')
        const fetched = await input.executeTool('web_fetch', { url: 'https://example.org/docs' }, input.signal, 'hbs') as { data: JsonObject; resultRef: string }
        expect(fetched.data).toMatchObject({ status: 'completed', excerpt: 'Source preview', truncated: true })
        expect(fetched.data).not.toHaveProperty('data')
        expect(await input.executeTool('read', { resultRef: fetched.resultRef }, input.signal, 'results')).toEqual(fetched)
        const searchSpec = await input.executeTool('get', { name: 'web_search' }, input.signal, 'catalog') as { outputDescription: string }
        expect(searchSpec.outputDescription).toContain('candidate')
        expect(searchSpec.outputDescription).toContain('publishedAt')
        const search = await input.executeTool('web_search', { query: 'public docs', allowedDomains: ['example.org'], recency: 1 }, input.signal, 'hbs') as { data: JsonObject }
        expect(search.data).toMatchObject({ status: 'completed', resultCount: 1, results: [{ url: 'https://example.org/docs', snippet: 'Search snippet.' }] })
        expect((search.data.results as JsonObject[])[0]).not.toHaveProperty('publishedAt')
        const empty = await input.executeTool('web_search', { query: 'public docs', allowedDomains: ['other.example.org'] }, input.signal, 'hbs') as { data: JsonObject }
        expect(empty.data).toMatchObject({ status: 'completed', resultCount: 0, results: [] })
        return { status: 'completed', value: { excerpt: fetched.data.excerpt, candidates: search.data.resultCount }, logs: [], pendingCalls: 0 }
      })
      let samples = 0
      const core = createHarnessCore({
        resolveTools: createHbsHarnessProgrammaticToolBinding(leaf).resolveTools,
        model: { async *stream() {
          if (++samples === 1) {
            yield { type: 'tool_call', call: { id: 'web-output-program', name: 'run_tool_script', arguments: { code: 'web previews' }, argumentsJson: '{"code":"web previews"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Read selected web data.')
      const result = (await core.getSession(harness.sessionId))!.messages.find(message => message.toolResult?.callId === 'web-output-program')!
      expect(result.toolResult?.status, JSON.stringify(result)).toBe('completed')
      expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ value: { excerpt: 'Source preview', candidates: 1 }, logs: [], summary: { total: 3, completed: 3, failed: 0, indeterminate: 0, cancelled: 0 } }) }])
      expect(JSON.stringify(result)).not.toContain('test-search-secret')
      expect(transport).toHaveBeenCalledOnce()
      const searches = fetch.mock.calls.map(([url]) => new URL(String(url))).filter(url => url.origin === 'https://api.search.brave.com')
      expect(searches.map(url => url.searchParams.get('goggles'))).toEqual(['$discard\n$boost,site=example.org', '$discard\n$boost,site=other.example.org'])
    })

    it('reuses admitted Host GitHub authentication and keeps its credential out of the public tool result', async () => {
      webToolDependencies.githubAuthorization.mockResolvedValue('Bearer host-only-gh-token')
      const transport = vi.spyOn(strictDirectWebFetchTransport, 'fetch').mockResolvedValue(createWebFetchReply('{"name":"project"}', {
        headers: new Headers({ 'content-type': 'application/json', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999' }),
      }))
      const tool = await harness.resolveTool(harness.createBinding(['web_fetch']).binding, 'web_fetch')
      const result = await tool.execute(harness.toolExecutionContext({ url: 'https://api.github.com/repos/example/project' }))
      expect(webToolDependencies.githubAuthorization).toHaveBeenCalledOnce()
      expect(transport.mock.calls[0]![0].githubAuthorization).toBe('Bearer host-only-gh-token')
      expect(JSON.stringify(result)).toContain('github_cli')
      expect(JSON.stringify(result)).toContain('4999')
      expect(JSON.stringify(result)).not.toContain('host-only-gh-token')
    })

    it.each([
      [403, 'API rate limit exceeded', 'failed_retryable', true],
      [429, 'Too many requests', 'failed_retryable', true],
      [503, 'Service unavailable', 'failed_retryable', true],
      [403, 'Resource not accessible', 'failed_terminal', false],
      [404, 'Not found', 'failed_terminal', false],
    ] as const)('keeps HTTP %s (%s) recovery consistent through the admitted tool result', async (status, message, expectedStatus, retryable) => {
      vi.spyOn(strictDirectWebFetchTransport, 'fetch').mockResolvedValue(createWebFetchReply(JSON.stringify({ message }), { status, ok: false, contentType: 'application/json' }))
      const tool = await harness.resolveTool(harness.createBinding(['web_fetch']).binding, 'web_fetch')
      const result = await tool.execute(harness.toolExecutionContext({ url: 'https://example.org/metadata' }))
      const data = JSON.parse((result.content[0] as { text: string }).text)
      expect(data).toMatchObject({ status: expectedStatus, retryable, data: { statusCode: status, retryable } })
      expect(data).not.toHaveProperty('toolResult')
    })

    it.each([
      { reason: 'empty_html', body: '<title>Roadmap</title><script>self.__next_f.push([1,"NEXT_REDIRECT;replace;https://roadmap.example.net/board;307;"])</script>' },
      { reason: 'layout_dependent', body: '<style>.inline-block{display:block}</style><main><div class="inline-block">2024</div><div class="inline-block">2025</div></main>' },
      { reason: 'dynamic_content', body: '<main aria-busy="true">Loading roadmap</main>' },
      { reason: 'dynamic_content', body: '<div class="flex"><div class="animate-spin"></div><p>Loading...</p></div><script src="/page.js"></script>' },
      { reason: 'dynamic_content', body: '<h1>Downloads</h1><button>Stable release</button><div class="flex gap-8"></div><script src="/downloads.js"></script>' },
      { reason: 'dynamic_content', body: '<section><header class="cursor-pointer">Which payment methods?</header></section><script src="/faq.js"></script>' },
    ])('delivers $reason to the next model step and permits a distinct browser recovery without replaying the fetch', async ({ reason, body }) => {
      const transport = vi.spyOn(strictDirectWebFetchTransport, 'fetch').mockResolvedValue(createWebFetchReply(body, { contentType: 'text/html' }))
      const browser = vi.fn(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'Rendered roadmap observation' }] }))
      const browserTool = createBrowserStubTool(browser)
      const { binding } = harness.createBinding(['web_fetch'])
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: async context => [...await binding.resolveTools(context), browserTool],
        model: { async *stream(request) {
          requests.push(request)
          const step = requests.length
          if (step === 1) {
            const args = { url: 'https://example.org/roadmap' }
            yield { type: 'tool_call', call: { id: 'empty-roadmap', name: 'web_fetch', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else if (step === 2) {
            const fetched = request.messages.find(message => message.toolResult?.callId === 'empty-roadmap')!
            const data = JSON.parse((fetched.content[0] as { text: string }).text)
            expect(data).toMatchObject(reason === 'empty_html'
              ? { ok: false, status: 'requires_observation', retryable: false, nextAction: { kind: 'observe' } }
              : { ok: true, status: 'completed' })
            expect(data).toMatchObject({ data: { statusCode: 200, browserRecovery: { reason }, sourceFetch: { cursor: expect.any(String) } } })
            if (reason === 'empty_html') expect(data.data.browserRecovery.clientRedirectUrl).toBe('https://roadmap.example.net/board')
            if (reason === 'layout_dependent') expect(data.data.excerpt).toBe('2024\n\n2025')
            expect(data.guidance).toContain('browser')
            if (reason === 'dynamic_content') {
              expect(data.guidance).toContain('recover it before declaring it unverified')
              expect(data.guidance).toContain('read a fresh snapshot')
              expect(data.guidance).toContain('hasMore=false')
            }
            const args = { action: 'open', url: data.data.browserRecovery.url }
            yield { type: 'tool_call', call: { id: 'observe-roadmap', name: 'browser', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            expect(request.messages.find(message => message.toolResult?.callId === 'observe-roadmap')!.content)
              .toEqual([{ type: 'text', text: 'Rendered roadmap observation' }])
            yield { type: 'text_delta', delta: 'Answer from the rendered DOM observation.' }
            yield { type: 'done' }
          }
        } },
      })
      await harness.runCoreTurn(core, 'Read the public roadmap.')
      expect(requests).toHaveLength(3)
      expect(browser).toHaveBeenCalledOnce()
      expect(transport).toHaveBeenCalledOnce()
    })

    it('delivers comparison columns and SVG states so the model can answer after one web read without a browser call', async () => {
      const check = '<svg fill="none" stroke="black"><path d="M4 11L9 16L20 5"/></svg>'
      const cross = '<svg stroke="black"><path d="M6 6L18 18"/><path d="M18 6L6 18"/></svg>'
      const cell = (text: string) => '<div class="w-1/3">' + text + '</div>'
      const body = '<button>Yearly</button><script src="/hydrate.js"></script><div><div class="flex justify-end">' + cell('Free') + cell('Pro') + '</div>'
        + '<div class="flex">' + cell('Reading') + cell(check) + cell(check) + '</div>'
        + '<div class="flex">' + cell('Cloud sync') + cell(cross) + cell(check) + '</div></div>'
      const transport = vi.spyOn(strictDirectWebFetchTransport, 'fetch').mockResolvedValue(createWebFetchReply(body, { contentType: 'text/html' }))
      const browser = vi.fn(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'Unneeded screenshot' }] }))
      const browserTool = createBrowserStubTool(browser)
      const { binding } = harness.createBinding(['web_fetch'])
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: async context => [...await binding.resolveTools(context), browserTool],
        model: { async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            const args = { url: 'https://example.org/pricing' }
            yield { type: 'tool_call', call: { id: 'pricing-read', name: 'web_fetch', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            const result = request.messages.find(message => message.toolResult?.callId === 'pricing-read')!
            const visible = JSON.parse((result.content[0] as { text: string }).text)
            expect(visible.data.excerpt).toContain('|  | Free | Pro |')
            expect(visible.data.excerpt).toContain('| Cloud sync | × | ✓ |')
            expect(visible.data.browserRecovery).toMatchObject({ reason: 'dynamic_content', signals: ['scripted_controls'] })
            expect(visible.guidance).toContain('Use the extracted text')
            expect(visible.guidance).toContain('does not require a browser reread')
            yield { type: 'text_delta', delta: 'Reading is present in both plans; Cloud sync is marked × for Free and ✓ for Pro.' }
            yield { type: 'done', finishReason: 'stop' }
          }
        } },
      })
      await harness.runCoreTurn(core, 'Compare these two plans.')
      expect(requests).toHaveLength(2)
      expect(transport).toHaveBeenCalledOnce()
      expect(browser).not.toHaveBeenCalled()
    })

    it('delivers an intact long web window and its schema-valid snapshot continuation to the next model step', async () => {
      const body = 'x'.repeat(6200) + '😀中文 TAIL'
      const transport = vi.spyOn(strictDirectWebFetchTransport, 'fetch').mockResolvedValue(createWebFetchReply(body))
      const { binding } = harness.createBinding(['web_fetch'])
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          const step = requests.length
          if (step <= 2) {
            const previous = request.messages.find(message => message.toolResult?.callId === 'web-window-1')
            const args: JsonObject = step === 1 ? { url: 'https://example.org/document', maxChars: 6000 }
              : JSON.parse((previous!.content[0] as { text: string }).text).data.nextFetch
            yield { type: 'tool_call', call: { id: 'web-window-' + step, name: 'web_fetch', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Read the complete public document.')
      expect(requests).toHaveLength(3)
      const schema = requests[0]!.tools.find(tool => tool.name === 'web_fetch')!
      expect(schema.description).toContain('nextFetch')
      assertObjectJsonSchema(schema.inputSchema)
      const first = JSON.parse((requests[2]!.messages.find(message => message.toolResult?.callId === 'web-window-1')!.content[0] as { text: string }).text).data
      const last = JSON.parse((requests[2]!.messages.find(message => message.toolResult?.callId === 'web-window-2')!.content[0] as { text: string }).text).data
      expect(first.excerpt).toHaveLength(6000)
      expect(validateToolArguments(schema.inputSchema, first.nextFetch).valid).toBe(true)
      expect(validateToolArguments(schema.inputSchema, { ...first.nextFetch, sessionId: 'another-session' }).valid).toBe(false)
      expect(first.excerpt + last.excerpt).toBe(body)
      expect(last).toMatchObject({ sourceVersion: first.sourceVersion, fetchedAt: first.fetchedAt, hasMore: false, truncated: false })
      expect(transport).toHaveBeenCalledOnce()
    })

    it('returns an expired cursor failure to the model and permits an explicit fresh capture', async () => {
      const transport = vi.spyOn(strictDirectWebFetchTransport, 'fetch').mockResolvedValue(createWebFetchReply('a'.repeat(5000)))
      const { binding } = harness.createBinding(['web_fetch'])
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          const step = requests.length
          if (step <= 3) {
            let args: JsonObject = { url: 'https://example.org/document' }
            if (step === 2) {
              const previous = request.messages.find(message => message.toolResult?.callId === 'expired-page-1')!
              args = JSON.parse((previous.content[0] as { text: string }).text).data.nextFetch
              clearRuntimeWebFetchSnapshotsForSession(harness.sessionId)
            }
            yield { type: 'tool_call', call: { id: 'expired-page-' + step, name: 'web_fetch', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Recover an expired web observation.')
      expect(requests).toHaveLength(4)
      const failure = requests[2]!.messages.find(message => message.toolResult?.callId === 'expired-page-2')!
      expect(failure.toolResult?.status).toBe('failed')
      expect(JSON.parse((failure.content[0] as { text: string }).text)).toMatchObject({
        status: 'failed_retryable',
        reason: { code: 'web_fetch_snapshot_unavailable' },
        nextAction: { kind: 'retry_different_args' },
      })
      expect(requests[3]!.messages.find(message => message.toolResult?.callId === 'expired-page-3')?.toolResult?.status).toBe('completed')
      expect(transport).toHaveBeenCalledTimes(2)
    })

    it('lets a program follow retained web arguments without another network request', async () => {
      const body = 'content '.repeat(800) + 'TAIL'
      const transport = vi.spyOn(strictDirectWebFetchTransport, 'fetch').mockResolvedValue(createWebFetchReply(body))
      const leaf = harness.createBinding(['web_fetch']).binding
      vi.mocked(runProgrammaticCode).mockImplementation(async input => {
        const first = await input.executeTool('web_fetch', { url: 'https://example.org/document', maxChars: 6000 }, input.signal, 'hbs') as { data: JsonObject }
        const last = await input.executeTool('web_fetch', first.data.nextFetch as JsonObject, input.signal, 'hbs') as { data: JsonObject }
        expect(first.data.excerpt).toHaveLength(6000)
        expect(String(first.data.excerpt) + String(last.data.excerpt)).toBe(body)
        expect(last.data.sourceVersion).toBe(first.data.sourceVersion)
        return { status: 'completed', value: { complete: true }, logs: [], pendingCalls: 0 }
      })
      let samples = 0
      const core = createHarnessCore({
        resolveTools: createHbsHarnessProgrammaticToolBinding(leaf).resolveTools,
        model: { async *stream() {
          if (++samples === 1) {
            yield { type: 'tool_call', call: { id: 'read-web-program', name: 'run_tool_script', arguments: { code: 'read full saved web content' }, argumentsJson: '{"code":"read full saved web content"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Read the saved web document.')
      const result = (await core.getSession(harness.sessionId))!.messages.find(message => message.toolResult?.callId === 'read-web-program')!
      expect(result.toolResult?.status, JSON.stringify(result)).toBe('completed')
      expect(transport).toHaveBeenCalledOnce()
    })

    it('sends compact search results for distinct executions of the same query', async () => {
      const fetch = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ web: { results: [{ title: 'Version one', url: 'https://example.org/docs', description: 'First capture.' }] } }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ web: { results: [{ title: 'Version two', url: 'https://example.org/docs', description: 'Second capture.' }] } }) })
      vi.stubGlobal('fetch', fetch)
      const record = vi.fn((_entry: RuntimeExecutionRecordInput) => ({ append: { state: 'accepted' as const } }))
      const { binding } = harness.createBinding(['web_search'], undefined, { recordRuntimeCapabilityExecution: record })
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          const step = requests.length
          if (step <= 2) {
            const args = { query: 'public docs' }
            yield { type: 'tool_call', call: { id: 'fresh-search-' + step, name: 'web_search', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Observe the updated source.')
      const wire = createXaiResponsesHarnessModelRequest({ provider: 'xai', model: 'grok-4.7' }, requests[2]!)
      const results = wire.input.flatMap(item => 'type' in item && item.type === 'function_call_output' && typeof item.output === 'string'
        ? [JSON.parse(item.output)] : [])
      for (const result of results) {
        expect(result).toEqual({ ok: true, status: 'completed', capabilityName: 'web_search', reasonCode: 'web_search_completed', data: expect.any(Object) })
      }
      expect(results.map(result => result.data.results[0].title)).toEqual(['Version one', 'Version two'])
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(record).toHaveBeenCalledTimes(2)
      for (const [entry] of record.mock.calls) expect(entry.result.auditEvents.length).toBeGreaterThan(0)
    })

    it.each([
      { status: 422, body: { error: { detail: 'private-upstream-detail' } }, reasonCode: 'web_search_provider_http_failed' },
      { status: 429, body: { error: { code: 'QUOTA_LIMITED', detail: 'private-upstream-detail' } }, reasonCode: 'web_search_provider_quota_exceeded' },
      { status: 200, body: { unexpected: 'private-upstream-detail' }, reasonCode: 'web_search_provider_malformed_response' },
    ])('delivers HTTP $status search failure to Core and permits the next model step', async ({ status, body, reasonCode }) => {
      const fetch = vi.fn().mockResolvedValue({ ok: status < 400, status, json: async () => body })
      vi.stubGlobal('fetch', fetch)
      const { binding } = harness.createBinding(['web_search'])
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            const args = { query: 'public docs', allowedDomains: ['example.org'], blockedDomains: ['blocked.example.org'] }
            yield { type: 'tool_call', call: { id: 'search-failure', name: 'web_search', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Search public documents.')
      expect(requests).toHaveLength(2)
      const result = requests[1]!.messages.find(message => message.toolResult?.callId === 'search-failure')!
      expect(result.toolResult?.status, JSON.stringify(result)).toBe('failed')
      expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ data: { status: 'failed', reasonCode, statusCode: status, results: [] } })
      expect(JSON.stringify(result)).not.toContain('private-upstream-detail')
      expect(JSON.stringify(result)).not.toContain('test-search-secret')
      expect(fetch).toHaveBeenCalledOnce()
      expect((fetch.mock.calls[0][0] as URL).searchParams.get('goggles')).toBe('$discard\n$boost,site=example.org\n$discard,site=blocked.example.org')
    })

    it('lets a program catch a search HTTP failure and return the disclosed cause', async () => {
      const fetch = vi.fn().mockResolvedValue({ ok: false, status: 422, json: async () => ({ error: { detail: 'private-upstream-detail' } }) })
      vi.stubGlobal('fetch', fetch)
      const leaf = harness.createBinding(['web_search']).binding
      vi.mocked(runProgrammaticCode).mockImplementation(async input => {
        await expect(input.executeTool('web_search', { query: 'public docs', allowedDomains: ['example.org'] }, input.signal, 'hbs')).rejects.toMatchObject({
          details: { status: 'failed', data: { status: 'failed', reasonCode: 'web_search_provider_http_failed', statusCode: 422 } },
        })
        return { status: 'completed', value: { observedHttpStatus: 422 }, logs: [], pendingCalls: 0 }
      })
      let samples = 0
      const core = createHarnessCore({
        resolveTools: createHbsHarnessProgrammaticToolBinding(leaf).resolveTools,
        model: { async *stream() {
          if (++samples === 1) {
            yield { type: 'tool_call', call: { id: 'search-failure-program', name: 'run_tool_script', arguments: { code: 'inspect search failure' }, argumentsJson: '{"code":"inspect search failure"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Inspect search failure.')
      expect(samples).toBe(2)
      const result = (await core.getSession(harness.sessionId))!.messages.find(message => message.toolResult?.callId === 'search-failure-program')!
      expect(result.toolResult?.status, JSON.stringify(result)).toBe('completed')
      expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
        value: { observedHttpStatus: 422 }, logs: [], summary: { total: 1, completed: 0, failed: 1 },
        toolCalls: [{ toolName: 'web_search', status: 'failed', resultRef: expect.stringMatching(/^tool-result:/u) }],
      })
      expect(JSON.stringify(result)).not.toContain('private-upstream-detail')
      expect(fetch).toHaveBeenCalledOnce()
    })

    it('preserves web policy and provider failures through Core without a fallback command', async () => {
      const fetch = vi.fn()
      vi.stubGlobal('fetch', fetch)
      const transport = vi.spyOn(strictDirectWebFetchTransport, 'fetch')
      const { binding } = harness.createBinding(['web_search', 'web_fetch'])
      const blocked = await (await harness.resolveTool(binding, 'web_fetch')).execute(harness.toolExecutionContext({ url: 'http://127.0.0.1/private' }, { callId: 'private' }))
      expect(blocked.status).toBe('failed')
      expect(JSON.stringify(blocked)).toContain('web_fetch_private_address_blocked')
      expect(transport).not.toHaveBeenCalled()
      webToolDependencies.secretResolver.mockReturnValue({ status: 'blocked', reasonCode: 'web_search_secret_not_found', safeSummary: 'Missing search key.', nextAllowedActions: [] })
      const missing = await (await harness.resolveTool(binding, 'web_search')).execute(harness.toolExecutionContext({ query: 'public query' }, { callId: 'missing-key' }))
      expect(missing.status).toBe('failed')
      expect(JSON.stringify(missing)).toContain('web_search_secret_not_found')
      expect(fetch).not.toHaveBeenCalled()
      expect(() => harness.createBinding(['web_search'], [{ ...createBuiltinCapability('web_search'), enabled: false }])).toThrow()
      expect(projectHbsHarnessWorkspaceToolDefinitions(['file_read']).map((tool) => tool.name)).not.toContain('web_search')
    })

    it.each(['tool', 'dispatch'] as const)('cancels the ongoing search while retaining the %s cancellation reason', async source => {
      const controller = new AbortController()
      const dispatch = new AbortController()
      const reason = new Error(source === 'tool' ? 'Chat generation was stopped by the user.' : 'The chat runtime is shutting down.')
      const cancelling = source === 'tool' ? controller : dispatch
      let observedSignal: AbortSignal | null | undefined
      const fetch = vi.fn(async (_url: unknown, init: RequestInit) => {
        observedSignal = init.signal
        cancelling.abort(reason)
        throw new DOMException('Cancelled', 'AbortError')
      })
      vi.stubGlobal('fetch', fetch)
      const { binding } = harness.createBinding(['web_search'], undefined, { dispatchSignal: dispatch.signal })
      const result = await (await harness.resolveTool(binding, 'web_search')).execute(harness.toolExecutionContext({ query: 'public query' }, { signal: controller.signal }))
      expect(result.status).toBe('cancelled')
      expect(fetch).toHaveBeenCalledOnce()
      expect(observedSignal?.aborted).toBe(true)
      expect(observedSignal?.reason).toBe(reason)
    })
  })
})
