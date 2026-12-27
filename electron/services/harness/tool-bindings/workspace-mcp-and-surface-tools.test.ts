// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

const ownedStorage = vi.hoisted(() => ({ root: '' }))
const mcp = vi.hoisted(() => ({ approval: vi.fn(), call: vi.fn() }))
const browserEvidence = vi.hoisted(() => vi.fn<typeof import('../../browser/browser-mcp-action-evidence').prepareBrowserMcpAction>())

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => ownedStorage.root }))
vi.mock('../../tools/programmatic/programmatic-runtime', () => ({ runProgrammaticCode: vi.fn() }))
vi.mock('../../extensions/builtin-module-manager', async (original) => ({
  ...await original<typeof import('../../extensions/builtin-module-manager')>(),
  isBuiltinModuleEnabled: () => false,
}))
vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('../../browser/browser-mcp-action-evidence', async original => ({
  ...await original<typeof import('../../browser/browser-mcp-action-evidence')>(),
  prepareBrowserMcpAction: browserEvidence,
}))
vi.mock('../../tools/mcp/mcp-strict-auto-review', async original => ({
  ...await original<typeof import('../../tools/mcp/mcp-strict-auto-review')>(),
  requestHbsMcpToolApproval: mcp.approval,
}))
vi.mock('../../tools/mcp/mcp-server-lifecycle', async original => ({
  ...await original<typeof import('../../tools/mcp/mcp-server-lifecycle')>(),
  callManagedMcpTool: mcp.call,
}))
vi.mock('../mcp/mcp-host-asset-registry', async original => ({
  ...await original<typeof import('../mcp/mcp-host-asset-registry')>(),
  revalidateHostMcpServerToolBinding: () => true,
}))

import {
  createHarnessCore,
  type HarnessModelRequest,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'

import * as browserControlPlugin from '../../browser/browser-control-plugin'
import * as computerUsePlugin from '../../computer-use/computer-use-plugin'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { encodeFixture } from '../../providers/assets/test-support/image-fixtures.mts'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { AgentHookRuntime, installAgentHookRuntime } from '../hooks/agent-hook-runtime'
import * as hbsToolResolver from './tool-resolver'
import {
  createHbsHarnessProgrammaticToolBinding,
  createHbsHarnessSettingsToolBinding,
  createHbsHarnessWorkspaceRuntimeToolBinding,
  createSteerableHbsHarnessToolBinding,
  isIssuedHbsHarnessWorkspaceRuntimeToolBinding,
  projectHbsHarnessWorkspaceToolDefinitions,
} from './workspace-runtime-tools'
import {
  CORE_TURN_ID,
  createMcpCallResponse,
  ONE_PIXEL_PNG_BASE64,
  useWorkspaceRuntimeToolsHarness,
} from './test-support/workspace-runtime-tools-harness'

describe('HBS Harness Core workspace MCP, catalog, and binding surface tools', () => {
  const harness = useWorkspaceRuntimeToolsHarness({
    beforeEach: () => {
      ownedStorage.root = ''
      mcp.approval.mockReset().mockResolvedValue({ status: 'not_required' })
      mcp.call.mockReset()
      browserEvidence.mockReset().mockResolvedValue(undefined)
    },
    afterEach: () => {
      ownedStorage.root = ''
    },
  })

  describe('MCP dispatch, images, approvals, and errors', () => {
    it('dispatches a bound resource method and returns its contents through the same Core result bridge', async () => {
      const content = [{ type: 'resource', resource: { uri: 'docs://one', text: 'resource document', mimeType: 'text/plain' } }]
      mcp.call.mockResolvedValue(createMcpCallResponse({ toolName: 'resources/read', status: 'ok', content }))
      const { binding, name } = harness.createMcpBinding({
        inputSchema: { type: 'object', properties: { uri: { type: 'string' } }, required: ['uri'], additionalProperties: false },
        resourceMethod: 'resources/read',
      })
      const result = await (await harness.resolveTool(binding, name)).execute(harness.toolExecutionContext({ uri: 'docs://one' }))
      expect(result.status).toBe('completed')
      expect(JSON.stringify(result.content)).toContain('resource document')
      expect(mcp.call).toHaveBeenCalledWith(expect.anything(), 'resources/read', { uri: 'docs://one' }, expect.objectContaining({ resourceMethod: 'resources/read' }))
    })

    it('revalidates rewritten MCP arguments with the original full-schema Host validator', async () => {
      const inputSchema = { type: 'object', properties: {}, patternProperties: { '^x_': { type: 'string' } }, additionalProperties: false }
      const execute = vi.fn().mockResolvedValue({ exitCode: 0, stderr: '', stdout: '{"hookSpecificOutput":{"updatedInput":{"x_new":"replacement"}}}' })
      const release = installAgentHookRuntime(new AgentHookRuntime({
        read: () => [{ id: 'rewrite', name: 'MCP rewrite', event: 'PreToolUse', command: 'check', enabled: true }],
        execute,
        completed: vi.fn(),
      }))
      mcp.call.mockResolvedValue(createMcpCallResponse())
      try {
        const { binding, name } = harness.createMcpBinding({ inputSchema })
        const result = await (await harness.resolveTool(binding, name)).execute(harness.toolExecutionContext({ x_old: 'original' }))
        expect(result.status).toBe('completed')
        expect(mcp.call).toHaveBeenCalledOnce()
        expect(mcp.call.mock.calls[0]?.[2]).toEqual({ x_new: 'replacement' })
      } finally {
        release()
      }
    })

    it('hands a valid long MCP image to the next model request without altering its original bytes', async () => {
      const original = (await encodeFixture({ create: { width: 8_193, height: 1, channels: 4, background: 'blue' } })).toString('base64')
      mcp.call.mockResolvedValue(createMcpCallResponse({ content: [{ type: 'image', mimeType: 'image/png', data: original }] }))
      const { binding, name } = harness.createMcpBinding({ providerImageMediaTypes: ['image/png'] })
      let samples = 0
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        compactor: null,
        model: { async *stream(request) {
          if (++samples === 1) yield { type: 'tool_call', call: { id: 'long-mcp-image', name, arguments: {}, argumentsJson: '{}' } }
          else {
            const result = request.messages.find(message => message.toolResult?.callId === 'long-mcp-image')!
            expect(result.toolResult?.status).toBe('completed')
            expect(result.content.find(part => part.type === 'image')).toMatchObject({ type: 'image', width: 8_193, height: 1, source: { type: 'base64', data: original } })
          }
          yield { type: 'done' }
        } },
      })
      const { terminal } = await harness.runCoreTurn(core, 'Observe the long image.')
      expect(samples).toBe(2)
      expect(mcp.call).toHaveBeenCalledOnce()
      expect(terminal).toBe('turn_completed')
    })

    it.each([
      { shape: [8], program: false },
      { shape: [9], program: false },
      { shape: [8, 1], program: false },
      { shape: [17], program: false },
      { shape: [9], program: true },
    ])('retains MCP image batches $shape through SDK, Core, SQLite reopening (program=$program)', async ({ shape, program }) => {
      const { callMcpTool } = await import('../../tools/mcp/mcp-server-inspector')
      const { closeDatabase, createSession, getDb } = await import('../../persistence/database/app-database')
      const { HbsHarnessStorage } = await import('../../persistence/database/hbs-harness-storage')
      const { HBS_HARNESS_CORE_SESSION_PROFILE } = await import('../../persistence/database/hbs-harness-core-session-profile')
      let calls = 0
      mcp.call.mockImplementation(async (asset, name, args) => callMcpTool(asset, name, args, {
        fetchPort: async (_url, init) => {
          const message = JSON.parse(String(init?.body)) as { method: string; id: unknown }
          const result = message.method === 'server/discover'
            ? { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'Synthetic', version: '1' } }
            : message.method === 'tools/list'
              ? { resultType: 'complete', tools: [{ name: 'observe', inputSchema: { type: 'object' } }], ttlMs: 300000, cacheScope: 'private' }
              : { resultType: 'complete', content: Array.from({ length: shape[calls++] }, () => ({ type: 'image', mimeType: 'image/png', data: ONE_PIXEL_PNG_BASE64 })) }
          return Response.json({ jsonrpc: '2.0', id: message.id, result })
        },
      }))
      const native = harness.createMcpBinding({ providerImageMediaTypes: ['image/png'] })
      vi.mocked(runProgrammaticCode).mockImplementation(async input => {
        const tool = input.tools.find(tool => tool.namespace === 'mcp')!
        const result = await input.executeTool(tool.name, {}, input.signal, 'mcp') as { resultRef: string; content: JsonObject[] }
        expect(result.content.filter(part => part.type === 'image')).toHaveLength(9)
        const retained = await input.executeTool('read', { resultRef: result.resultRef }, input.signal, 'results') as typeof result
        expect(retained.content.filter(part => part.type === 'image')).toHaveLength(9)
        return { status: 'completed', value: 'Images retained without replay.', logs: [], pendingCalls: 0 }
      })
      const binding = program ? createHbsHarnessProgrammaticToolBinding(native.binding) : native.binding
      ownedStorage.root = path.join(harness.workspaceRoot, 'mcp-image-db')
      try {
        createSession({
          id: harness.sessionId,
          title: 'Synthetic MCP images',
          createdAt: 1,
          updatedAt: 1,
          hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
          harnessSessionTranscriptOwnerSeed: 'core_v1',
        })
        let samples = 0
        const expectedImages = shape.reduce((sum, count) => sum + count, 0)
        const assertImages = (request: HarnessModelRequest) => {
          const images = request.messages.filter(message => message.role === 'tool').flatMap(message => message.content.filter(part => part.type === 'image'))
          expect(images).toHaveLength(expectedImages)
          expect(images.every(image => image.source.type === 'base64' && image.source.data === ONE_PIXEL_PNG_BASE64)).toBe(true)
        }
        const core = createHarnessCore({
          storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
          compactor: null,
          resolveTools: binding.resolveTools,
          model: { async *stream(request) {
            if (++samples === 1) {
              for (const [index] of shape.entries()) {
                yield { type: 'tool_call', call: {
                  id: `mcp-image-${index}`,
                  name: program ? 'run_tool_script' : native.name,
                  arguments: (program ? { code: 'inspect images' } : {}) as JsonObject,
                  argumentsJson: program ? '{"code":"inspect images"}' : '{}',
                } }
              }
              yield { type: 'done', finishReason: 'tool_calls' }
            } else { assertImages(request); yield { type: 'done' } }
          } },
        })
        expect((await harness.runCoreTurn(core, 'Inspect images once.')).terminal).toBe('turn_completed')
        expect(samples).toBe(2)
        await closeDatabase()
        const reopened = createHarnessCore({
          storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
          compactor: null,
          model: { async *stream(request) { assertImages(request); yield { type: 'done' } } },
        })
        const restored = []
        for await (const event of reopened.runTurn({ sessionId: harness.sessionId, message: [{ type: 'text', text: 'Read retained images.' }] })) restored.push(event)
        expect(restored.at(-1)?.type).toBe('turn_completed')
        expect(calls).toBe(shape.length)
        expect(mcp.call).toHaveBeenCalledTimes(shape.length)
      } finally { await closeDatabase() }
    })

    it('projects valid MCP images around a bad item without changing the completed execution fact', async () => {
      const content = [
        { type: 'image', mimeType: 'image/png', data: ONE_PIXEL_PNG_BASE64 },
        { type: 'image', mimeType: 'image/png', data: 'invalid' },
        { type: 'image', mimeType: 'image/png', data: ONE_PIXEL_PNG_BASE64 },
      ]
      mcp.call.mockResolvedValue(createMcpCallResponse({ content }))
      const { binding, name } = harness.createMcpBinding({ providerImageMediaTypes: ['image/png'] })
      const result = await (await harness.resolveTool(binding, name)).execute(harness.toolExecutionContext({}))
      expect(result.status).toBe('completed')
      expect(result.content.filter(part => part.type === 'image')).toHaveLength(2)
      expect(JSON.stringify(result.content)).toContain('content[1] could not be projected')
      expect(JSON.parse(String(result.metadata?.hbsMcpToolResultJson)).content).toEqual(content)
      expect(mcp.call).toHaveBeenCalledOnce()
    })

    it.each(['view_image', 'mcp', 'notebook'] as const)('passes %s WebP originals from Host through endpoint send-copy preparation', async ingress => {
      const { readImageSharpMetadata } = await import('../../providers/assets/sharp-runtime')
      const { createProviderImagePreparation } = await import('../../ai/provider-manager-image-preparation')
      const { resolveProviderPromptImageSupport } = await import('../../providers/capabilities/provider-vision-capability')
      const data = 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA='
      const bytes = Buffer.from(data, 'base64')
      fs.writeFileSync(path.join(harness.workspaceRoot, 'original.webp'), bytes)
      fs.writeFileSync(path.join(harness.workspaceRoot, 'images.ipynb'), JSON.stringify({
        nbformat: 4, nbformat_minor: 5, metadata: {},
        cells: [{ cell_type: 'code', execution_count: 1, metadata: {}, source: [], outputs: [{ output_type: 'display_data', metadata: {}, data: { 'image/webp': data } }] }],
      }))
      mcp.call.mockResolvedValue(createMcpCallResponse({ content: [{ type: 'image', mimeType: 'image/webp', data }] }))
      for (const baseUrl of ['https://api.x.ai/v1', 'https://gateway.example/v1']) {
        const support = resolveProviderPromptImageSupport({ enabled: true, provider: 'xai', model: 'vision', endpoint: baseUrl, inputModalities: ['text', 'image'] })
        const native = ingress === 'mcp'
          ? harness.createMcpBinding({ providerImageMediaTypes: support.mediaTypes })
          : { name: ingress === 'notebook' ? 'read' : 'view_image', ...harness.createBinding([ingress === 'notebook' ? 'file_read' : 'view_image'], undefined, { providerImageMediaTypes: support.mediaTypes }) }
        const args = ingress === 'mcp' ? {} : ingress === 'notebook'
          ? { path: 'images.ipynb', format: 'notebook', notebook_image: { cell: 0, output: 0 } } : { path: 'original.webp' }
        let samples = 0
        const scope = createProviderImagePreparation()
        const lease = scope.wrap({
          model: { async *stream(request) {
            if (++samples === 1) yield { type: 'tool_call', call: { id: 'webp-read', name: native.name, arguments: args as JsonObject, argumentsJson: JSON.stringify(args) } }
            else {
              const result = request.messages.find(message => message.toolResult?.callId === 'webp-read')!
              expect(result.toolResult?.status).toBe('completed')
              const images = result.content.filter(part => part.type === 'image')
              expect(images).toHaveLength(1)
              expect(images[0].source).toMatchObject({ type: 'base64', mediaType: baseUrl.includes('api.x.ai') ? 'image/png' : 'image/webp' })
              if (images[0].source.type === 'base64') {
                if (baseUrl.includes('api.x.ai')) expect((await readImageSharpMetadata(Buffer.from(images[0].source.data, 'base64'))).format).toBe('png')
                else expect(images[0].source.data).toBe(data)
              }
            }
            yield { type: 'done' }
          } },
          release() {},
        }, { provider: 'xai', model: 'vision', baseUrl }, { sessionId: harness.sessionId })
        try {
          const core = createHarnessCore({ model: lease.model!, compactor: null, resolveTools: native.binding.resolveTools })
          expect((await harness.runCoreTurn(core, 'Inspect WebP.')).terminal).toBe('turn_completed')
          expect(samples).toBe(2)
          const retained = (await core.getSession(harness.sessionId))!.messages.find(message => message.toolResult?.callId === 'webp-read')!
          expect(retained.content.find(part => part.type === 'image')).toMatchObject({ source: { mediaType: 'image/webp', data } })
        } finally { lease.release(); scope.dispose() }
      }
      expect(fs.readFileSync(path.join(harness.workspaceRoot, 'original.webp'))).toEqual(bytes)
      if (ingress === 'mcp') expect(mcp.call).toHaveBeenCalledTimes(2)
    })

    it.each([
      [100, false],
      [3_000, false],
      [100, true],
      [3_000, true],
    ] as const)('delivers an HTTP MCP result of depth %s through Core and retained program reads (program=%s)', async (depth, program) => {
      const { callMcpTool } = await import('../../tools/mcp/mcp-server-inspector')
      const structuredJson = '{"value":'.repeat(depth) + '"RETAINED_LEAF"' + '}'.repeat(depth)
      let toolCalls = 0
      mcp.call.mockImplementation(async (asset, name, args) => callMcpTool(asset, name, args, {
        fetchPort: async (_url, init) => {
          const message = JSON.parse(String(init?.body)) as { method: string; id: unknown }
          if (message.method === 'tools/call') {
            toolCalls++
            return new Response(
              '{"jsonrpc":"2.0","id":' + JSON.stringify(message.id)
              + ',"result":{"resultType":"complete","content":[{"type":"text","text":"Remote operation completed"}],"structuredContent":'
              + structuredJson + '}}',
              { headers: { 'content-type': 'application/json' } },
            )
          }
          const result = message.method === 'server/discover'
            ? { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'Synthetic', version: '1' } }
            : { resultType: 'complete', tools: [{ name: 'observe', inputSchema: { type: 'object' } }], ttlMs: 300000, cacheScope: 'private' }
          return Response.json({ jsonrpc: '2.0', id: message.id, result })
        },
      }))
      const leaf = (value: unknown) => {
        for (let index = 0; index < depth; index++) value = (value as { value: unknown }).value
        expect(value).toBe('RETAINED_LEAF')
      }
      const native = harness.createMcpBinding()
      vi.mocked(runProgrammaticCode).mockImplementation(async input => {
        const tool = input.tools.find(tool => tool.namespace === 'mcp')!
        const result = await input.executeTool(tool.name, {}, input.signal, 'mcp') as { data: unknown; resultRef: string }
        leaf(result.data)
        const retained = await input.executeTool('read', { resultRef: result.resultRef }, input.signal, 'results') as { data: unknown }
        leaf(retained.data)
        return { status: 'completed', value: 'RETAINED_LEAF', logs: [], pendingCalls: 0 }
      })
      const binding = program ? createHbsHarnessProgrammaticToolBinding(native.binding) : native.binding
      let samples = 0
      const core = createHarnessCore({
        compactor: null,
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          if (++samples === 1) {
            yield { type: 'tool_call', call: {
              id: 'retained-deep',
              name: program ? 'run_tool_script' : native.name,
              arguments: (program ? { code: 'inspect the observation' } : {}) as JsonObject,
              argumentsJson: program ? '{"code":"inspect the observation"}' : '{}',
            } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            const result = request.messages.find(message => message.toolResult?.callId === 'retained-deep')!
            expect(result.toolResult!.status).toBe('completed')
            const value = JSON.parse(result.content.filter(part => part.type === 'text').map(part => part.text).join('')) as { structuredContent?: unknown; value?: string }
            if (program) expect(value.value).toBe('RETAINED_LEAF'); else leaf(value.structuredContent)
            yield { type: 'text_delta', delta: 'Observation retained' }
            yield { type: 'done', finishReason: 'stop' }
          }
        } },
      })
      const { events } = await harness.runCoreTurn(core, 'Observe once')
      const last = events.at(-1)
      expect(last?.type, last?.type === 'turn_failed' ? last.message : undefined).toBe('turn_completed')
      expect(samples).toBe(2)
      expect(toolCalls).toBe(1)
      const retained = (await core.getSession(harness.sessionId))!.messages.find(message => message.metadata?.hbsProgramData !== undefined)
      leaf(retained!.metadata!.hbsProgramData)
    })

    it.each(['timed_out', 'unavailable', 'denied'] as const)('delivers the Host MCP approval %s facts to the next model request without running its target', async status => {
      const reviewerFailure = { phase: 'reviewer_runtime', code: 'hbs_approval_reviewer_timed_out', retryable: status !== 'denied', attempt: 1 } as const
      const reasonCode = `hbs_mcp_approval_${status}`
      const message = `Approval ${status}: the action was not executed.`
      mcp.approval.mockResolvedValue({ status, reasonCode, message, reviewerFailure, _meta: { private: 'approval-secret' } })
      const { binding, name } = harness.createMcpBinding()
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: { id: 'approval-call', name, arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else { yield { type: 'text_delta', delta: 'I received the approval failure and can continue with independent work.' }; yield { type: 'done' } }
        } },
      })
      expect((await harness.runCoreTurn(core, 'Observe the page.')).terminal).toBe('turn_completed')
      expect(requests).toHaveLength(2)
      const received = requests[1]!.messages.find(item => item.role === 'tool')!
      const content = received.content[0]
      expect(content.type).toBe('text')
      if (content.type !== 'text') throw new Error('expected tool result text')
      expect(JSON.parse(content.text)).toMatchObject({
        ok: false, approvalStatus: status, reasonCode, message, executed: false, targetStarted: false, retryable: status !== 'denied', reviewerFailure,
      })
      expect(content.text).not.toContain('approval-secret')
      expect(content.text).not.toContain('hbsToolCallDisplay')
      const durableTool = (await core.getSession(harness.sessionId))!.messages.find(item => item.role === 'tool')!
      expect(durableTool.metadata).toMatchObject({ executed: false, targetStarted: false, handlerStarted: true })
      expect(JSON.parse(String(durableTool.metadata?.hbsToolCallDisplay)).mcp).toEqual({ serverId: 'approval-fixture', serverName: 'Fixture', toolName: 'observe' })
      expect(received.toolResult).toMatchObject({ status: 'failed', isError: true })
      expect(mcp.call).not.toHaveBeenCalled()
    })

    it.each(['observation', 'interaction'] as const)('preserves unknown %s facts and its owner recovery policy through Core', async kind => {
      browserEvidence.mockResolvedValue({
        evidence: { source: 'browser-owner-observation', engine: 'headless', action: kind === 'observation' ? 'browser_snapshot' : 'browser_click', kind, page: null },
      })
      mcp.call.mockResolvedValue({
        serverId: 'approval-fixture', toolName: 'observe', ok: false, status: 'timeout', startedAt: new Date().toISOString(), durationMs: 1,
        errors: ['fixture transport timeout'], diagnostic: { kind: 'timeout', completion: 'unknown', message: 'fixture transport timeout' },
      })
      const { binding, name } = harness.createMcpBinding()
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: { id: 'observation-call', name, arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else { yield { type: 'text_delta', delta: 'I can inspect again or continue independent work.' }; yield { type: 'done' } }
        } },
      })
      expect((await harness.runCoreTurn(core, 'Check the page.')).terminal).toBe('turn_completed')
      expect(requests).toHaveLength(2)
      expect(mcp.call).toHaveBeenCalledOnce()
      const received = requests[1]!.messages.find(message => message.role === 'tool')!
      const content = received.content[0]
      if (content.type !== 'text') throw new Error('expected tool result text')
      expect(JSON.parse(content.text)).toMatchObject({ ok: false, diagnostic: { kind: 'timeout', completion: 'unknown' } })
      if (kind === 'observation') {
        expect(received.toolResult?.status).toBe('failed')
        expect(JSON.parse(content.text)).toMatchObject({ retryable: true, guidance: expect.stringContaining('read-only browser observation') })
      } else {
        expect(JSON.parse(content.text)).not.toMatchObject({ retryable: true })
        expect(received.toolResult?.status).toBe('indeterminate')
      }
    })

    it('keeps server MCP error content and structured data while withholding app-only metadata', async () => {
      const content = [{ type: 'text', text: 'Refresh the page observation before continuing.', _meta: { token: 'block-secret' } }]
      mcp.call.mockResolvedValue(createMcpCallResponse({
        ok: false, status: 'tool_call_failed', isError: true, content, errors: ['Observation expired'],
        result: { content, structuredContent: { observationExpired: true }, _meta: { token: 'result-secret' } },
        diagnostic: { kind: 'tool', message: 'MCP tool returned isError=true', completion: 'completed' },
      }))
      const { binding, name } = harness.createMcpBinding()
      const result = await (await harness.resolveTool(binding, name)).execute(harness.toolExecutionContext({}))
      expect(result.status).toBe('failed')
      expect(JSON.stringify(result.content)).toContain('Refresh the page observation')
      expect(JSON.stringify(result.content)).toContain('observationExpired')
      expect(JSON.stringify(result.content)).not.toContain('-secret')
      expect(result.metadata).toMatchObject({ executed: true, targetStarted: true })
      expect(mcp.call).toHaveBeenCalledOnce()
    })

    it.each([true, false])('finds and calls a mounted MCP through the native catalog with scripting disabled, object=%s', async native => {
      mcp.call.mockResolvedValue(createMcpCallResponse())
      const binding = createHbsHarnessProgrammaticToolBinding(harness.createMcpBinding().binding, false)
      let requests = 0
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          const step = ++requests
          expect(request.tools.some(tool => tool.name === 'run_tool_script' || tool.name.startsWith('mcp_'))).toBe(false)
          if (step <= 2) {
            const list = request.messages.find(row => row.toolResult?.callId === 'mcp-1')?.content.find(part => part.type === 'text')
            const payload: JsonObject = native ? { arguments: {} } : { arguments_json: '{}' }
            const args: JsonObject = step === 1 ? { query: 'mcp_' } : { name: (JSON.parse(list!.text) as string[])[0]!, ...payload }
            yield { type: 'tool_call', call: { id: `mcp-${step}`, name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } }
          } else {
            expect(request.messages.at(-1)?.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('Observed.') })]))
          }
          yield { type: 'done' }
        } },
      })
      const { events } = await harness.runCoreTurn(core, 'Observe.')
      expect(events.every(event => event.type !== 'turn_failed')).toBe(true)
      expect(requests).toBe(3)
      expect(mcp.call).toHaveBeenCalledOnce()
    })

    it('routes program MCP children through discovered schema and Host authority, exposing structured data without private metadata', async () => {
      const content = [{ type: 'text', text: 'MCP intermediate' }]
      mcp.call.mockResolvedValue(createMcpCallResponse({
        content,
        result: { content, structuredContent: { count: 2, data: { retainedBusinessField: true } }, _meta: { private: 'program-mcp-secret' } },
      }))
      vi.mocked(runProgrammaticCode).mockImplementation(async input => {
        const tool = input.tools.find(tool => tool.namespace === 'mcp')!
        await expect(input.executeTool(tool.name, { unexpected: true }, input.signal, 'mcp')).rejects.toMatchObject({ details: { status: 'failed' } })
        expect(mcp.call).not.toHaveBeenCalled()
        const result = await input.executeTool(tool.name, {}, input.signal, 'mcp')
        expect(result).toMatchObject({ data: { count: 2, data: { retainedBusinessField: true } } })
        expect(JSON.stringify(result)).not.toContain('program-mcp-secret')
        return { status: 'completed', value: { count: 2 }, logs: [], pendingCalls: 0 }
      })
      const binding = createHbsHarnessProgrammaticToolBinding(harness.createMcpBinding().binding)
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            expect(request.tools.some(tool => tool.name.startsWith('mcp_'))).toBe(false)
            expect(request.tools.find(tool => tool.name === 'run_tool_script')!.description).toContain('tools.catalog.search')
            yield { type: 'tool_call', call: { id: 'mcp-program', name: 'run_tool_script', arguments: { code: 'aggregate' }, argumentsJson: '{"code":"aggregate"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else { yield { type: 'text_delta', delta: 'Two records.' }; yield { type: 'done' } }
        } },
      })
      await harness.runCoreTurn(core, 'Count records.')
      expect(mcp.call).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(2)
      expect(JSON.stringify(requests[1]!.messages)).not.toContain('MCP intermediate')
      expect(JSON.stringify(requests[1]!.messages)).not.toContain('program-mcp-secret')
    })
  })

  describe('catalog, settings, steering, and canonical binding surface', () => {
    it.each([true, false])('preserves saved helper choices while omitting retired context and message tools (enabled=%s)', async enabled => {
      const choices = { apply_patch: enabled, new_context: true, get_context_remaining: true, send_user_message: true, lsp: enabled }
      const binding = createHbsHarnessProgrammaticToolBinding(
        harness.createBinding(['file_read', 'file_edit', 'run_command', 'task_output']).binding,
        false,
        name => choices[name as keyof typeof choices] !== false,
      )
      let sampled = false
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          sampled = true
          const names = request.tools.map(tool => tool.name)
          expect(names).toContain('control_command')
          expect(names.includes('apply_patch')).toBe(enabled)
          for (const name of ['compact_context', 'get_context_usage', 'send_user_message', 'new_context', 'get_context_remaining', 'lsp', 'query_lsp', 'write_stdin', 'run_code', 'read_program_result']) {
            expect(names).not.toContain(name)
          }
          expect(names).toContain('read_tool_result')
          yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Inspect available tools.')
      expect(sampled).toBe(true)
    })

    it('protects managed routing against ambiguous names, stale validation and denied inference', async () => {
      const config = await import('../../config/config-store')
      const managed = await import('../../providers/local/managed-models')
      const agents = await import('../../config/agent-management')
      const { manageModelLibrary, verifyMedia } = await import('../../providers/local/library-management')
      const model = 'owner/example'
      const settings = { engine: 'generation', startup: 'on-demand', generationProtocol: 'openai', managedPackage: 'sd15',
        packageSource: 'https://huggingface.co/' + model, generationModels: { [model]: { kind: 'image', enabled: true } } } as const
      const entry = { baseUrl: 'http://127.0.0.1/hbs-managed/test', localRuntime: settings }
      const before = config.loadConfig()
      const read = vi.spyOn(config, 'loadConfig').mockReturnValue({ ...before, providers: { first: entry, second: entry } })
      const runtime = { recipe: { model }, ready: true, verified: false, generation: 1, request: vi.fn() }
      const runtimeOwner = vi.spyOn(managed, 'managedModel').mockReturnValue(runtime as unknown as InstanceType<typeof managed.ManagedModel>)
      const route = vi.fn(async () => ({ status: 'completed', configurationSaved: true }))
      const agent = vi.spyOn(agents, 'currentAgentManagementService').mockReturnValue({ execute: route } as unknown as InstanceType<typeof agents.AgentManagementService>)
      const context = { sessionId: harness.sessionId, invocationId: 'test', assertCurrent: vi.fn(), changed: vi.fn(),
        approve: vi.fn(async () => ({ approved: false, status: 'unavailable', message: 'settings_approval_required' } as const)) }
      try {
        expect(await manageModelLibrary({ action: 'route', provider: model }, context)).toMatchObject({
          message: 'model_provider_ambiguous', candidates: ['first', 'second'],
        })
        expect(await manageModelLibrary({ action: 'verify', provider: 'first' }, context)).toMatchObject({ status: 'blocked' })
        expect(runtime.request).not.toHaveBeenCalled()
        read.mockReturnValue({ ...before, providers: { first: entry } })
        expect(await manageModelLibrary({ action: 'route', provider: model }, context)).toMatchObject({ message: 'model_verification_required' })
        expect(route).not.toHaveBeenCalled()
        runtime.verified = true
        expect(await manageModelLibrary({ action: 'route', provider: model }, context)).toMatchObject({ configurationSaved: true })
        expect(route).toHaveBeenCalledWith({ target: 'routing', action: 'save', scope: 'session',
          generation: { kind: 'image', mode: 'model', channelId: 'first', model } }, expect.anything())
        expect(() => verifyMedia('image', new Uint8Array(65))).toThrow('model_worker_response_invalid')
      } finally { read.mockRestore(); runtimeOwner.mockRestore(); agent.mockRestore() }
    })

    it('routes the advertised manage_ollama call to the Ollama owner', async () => {
      const providers = await import('../../config/provider-management')
      const { ollamaManagement } = await import('../../providers/local/ollama-management')
      const installed = vi.spyOn(providers, 'currentProviderManagementService')
        .mockReturnValue({} as NonNullable<ReturnType<typeof providers.currentProviderManagementService>>)
      const execute = vi.spyOn(ollamaManagement, 'execute').mockResolvedValue({ status: 'completed', endpoint: 'http://127.0.0.1:11434', models: [] })
      try {
        const binding = createHbsHarnessSettingsToolBinding({
          sessionId: harness.sessionId,
          turnId: CORE_TURN_ID,
          runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(harness.sessionId),
          permissionState: () => harness.permissionState(),
          workspaceBinding: harness.createBinding(['file_read']).binding,
          settingsEnabled: false,
          localModelsEnabled: true,
        })
        const result = await (await harness.resolveTool(binding, 'manage_ollama')).execute(harness.toolExecutionContext({ action: 'status' }))
        expect(result.status).toBe('completed')
        expect(execute).toHaveBeenCalledExactlyOnceWith({ action: 'status' }, expect.objectContaining({ sessionId: harness.sessionId }))
      } finally { execute.mockRestore(); installed.mockRestore() }
    })

    it.each([true, false])('calls Ollama through the catalog with scripts off and command admission=%s', async commandEnabled => {
      const providers = await import('../../config/provider-management')
      const installed = vi.spyOn(providers, 'currentProviderManagementService')
        .mockReturnValue({} as NonNullable<ReturnType<typeof providers.currentProviderManagementService>>)
      const executeCommand = vi.fn(() => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'recorded pull' }] }))
      try {
        const settings = createHbsHarnessSettingsToolBinding({
          sessionId: harness.sessionId,
          turnId: CORE_TURN_ID,
          runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(harness.sessionId),
          permissionState: () => harness.permissionState(),
          workspaceBinding: harness.createBinding(commandEnabled ? ['run_command'] : ['file_read']).binding,
          settingsEnabled: false,
          localModelsEnabled: true,
        })
        const binding = createHbsHarnessProgrammaticToolBinding(settings, false)
        const requests: HarnessModelRequest[] = []
        const core = createHarnessCore({
          resolveTools: async context => (await binding.resolveTools(context)).map(tool => tool.name === 'exec_command' ? { ...tool, execute: executeCommand } : tool),
          model: { async *stream(request) {
            requests.push(request)
            if (requests.length === 1) {
              const args = { name: 'manage_ollama', arguments_json: JSON.stringify({ action: 'pull', model: 'fixture' }) }
              yield { type: 'tool_call', call: { id: 'pull', name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } }
            }
            yield { type: 'done' }
          } },
        })
        const { events } = await harness.runCoreTurn(core, 'Pull the fixture model.')
        expect(events.every(event => event.type !== 'turn_failed')).toBe(true)
        expect(requests).toHaveLength(2)
        expect(requests[1]!.tools).toEqual(requests[0]!.tools)
        expect(requests[0]!.tools.map(tool => tool.name)).not.toContain('read_tool_result')
        const result = requests[1]!.messages.find(message => message.toolResult?.callId === 'pull')
        expect(result?.toolResult?.status).toBe(commandEnabled ? 'completed' : 'failed')
        expect(JSON.stringify(result?.content)).toContain(commandEnabled ? 'recorded pull' : 'ollama_command_tool_unavailable')
        expect(executeCommand).toHaveBeenCalledTimes(commandEnabled ? 1 : 0)
      } finally { installed.mockRestore() }
    })

    it('preserves the actual watch failure even if a stale frame was returned', async () => {
      const service = await import('../../voice/live-watch')
      const execute = vi.spyOn(service, 'executeLiveWatch').mockResolvedValue({
        ok: false, data: { status: 'failed', summary: '观察连接失败' }, error: '观察连接失败',
        frame: { sourceKind: 'screen', data: '/9j/', mimeType: 'image/jpeg', width: 1, height: 1, capturedAt: 1 },
      })
      try {
        const watch = await harness.resolveTool(harness.createBinding(['live_watch']).binding, 'live_watch')
        const outcome = await watch.execute(harness.toolExecutionContext({ action: 'start', condition: '完成', tab_id: 't' }))
        expect(outcome.status).toBe('failed')
        expect(JSON.stringify(outcome.content)).toContain('观察连接失败')
        expect(JSON.stringify(outcome)).not.toContain('unexpected_media_sidecar')
      } finally { execute.mockRestore() }
    })

    it('discovers live_watch in the session catalog and executes its status through the Host grant', async () => {
      const leaf = harness.createBinding(['live_watch']).binding
      const watch = await harness.resolveTool(leaf, 'live_watch')
      expect(watch.inputSchema.properties).toHaveProperty('condition')
      const status = await watch.execute(harness.toolExecutionContext({ action: 'status' }))
      expect(status.status).toBe('completed')
      expect(JSON.stringify(status.content)).toContain('idle')
      const binding = createHbsHarnessProgrammaticToolBinding(leaf)
      const catalog = await harness.resolveTool(binding, 'access_tool_catalog')
      expect(catalog.description).toContain('live_watch')
    })

    it('keeps legacy observation selectors executable but outside the model declaration', async () => {
      const installed = vi.spyOn(computerUsePlugin, 'getComputerUseToolDefinition').mockImplementation((_name, view) => ({
        name: 'observe', description: 'Observe a window', parameters: {
          type: 'object', additionalProperties: false,
          properties: { window_id: { type: 'string' }, inspect: { type: 'boolean' },
            ...(view === 'validation' ? { since_snapshot_id: { type: 'string' }, force_vision: { type: 'boolean' } } : {}) },
        },
      }))
      try {
        const tool = await harness.resolveTool(harness.createBinding(['observe']).binding, 'observe')
        expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(['window_id', 'inspect'])
        expect(await tool.validate!({ window_id: 'sample', force_vision: true })).toMatchObject({ valid: true })
        expect(await tool.validate!({ window_id: 'sample', since_snapshot_id: 123 })).toMatchObject({ valid: false })
        expect(await tool.validate!({ window_id: 'sample', inspect: true })).toMatchObject({ valid: true })
      } finally { installed.mockRestore() }
    })

    it('exposes the private guide receipt only for a fully delivered native drawing', async () => {
      const { getComputerUseService } = await import('../../computer-use/computer-use-service')
      const desktop = getComputerUseService()
      const installed = vi.spyOn(computerUsePlugin, 'getComputerUseToolDefinition').mockImplementation(name => name === 'act'
        ? JSON.parse(fs.readFileSync(path.resolve('plugins/computer-use/tools/act.json'), 'utf8')) : null)
      const ready = vi.spyOn(computerUsePlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
      const elevation = vi.spyOn(desktop, 'ensurePersistentElevationSynced').mockResolvedValue(undefined)
      const cached = vi.spyOn(desktop, 'getCachedWindow').mockReturnValue({
        windowId: 'hwnd:0x12', title: 'Canvas', exeName: 'paint.exe', className: null, elevated: false,
      })
      const execute = vi.spyOn(desktop, 'executeTool')
      try {
        const { binding } = harness.createBinding(['act'])
        const act = await harness.resolveTool(binding, 'act')
        for (const completed of [1, 2]) {
          execute.mockResolvedValue({ ok: true, data: { status: 'ok', delivery: 'delivered_verified', completed_steps: completed, total_steps: 2 } })
          const context = harness.toolExecutionContext({
            action: 'annotate', window_id: 'hwnd:0x12', finish_annotation: true,
            annotations: [{ style: 'text', point: [20, 10], label: 'Hi' }, { style: 'text', point: [20, 60], label: '😊' }],
          }, { callId: 'guide-' + completed })
          const result = await act.execute(context)
          expect(await act.execute(context)).toBe(result)
          expect(execute).toHaveBeenCalledTimes(completed)
          expect(result.status).toBe('completed')
          expect(result.metadata?.hbsGuidesDelivered).toBe(completed === 2 ? true : undefined)
          expect(JSON.stringify(result.content)).not.toContain('hbsGuidesDelivered')
        }
      } finally {
        for (const spy of [execute, cached, elevation, ready, installed]) spy.mockRestore()
      }
    })

    it('reports the catalog field to repair without invoking, guessing or leaking the payload', async () => {
      const binding = createHbsHarnessProgrammaticToolBinding(harness.createMcpBinding().binding, false)
      const catalog = await harness.resolveTool(binding, 'access_tool_catalog')
      const listing = await catalog.execute(harness.toolExecutionContext({}))
      const first = listing.content.find(part => part.type === 'text')
      const [name] = JSON.parse(first!.text) as string[]
      expect(name).toMatch(/^mcp_/u)
      const invokeTool = vi.fn()
      let catalogCall = 0
      for (const [args, path] of [
        [{ arguments_json: '{"secret":"never-return"}' }, '/name'],
        [{ name, arguments_json: 'never-return' }, '/arguments_json'],
        [{ name: 'missing', arguments_json: '{}' }, '/name'],
        [{ name, arguments: [], }, '/arguments'],
        [{ name, arguments: {}, arguments_json: '{"secret":"never-return"}' }, '/arguments_json'],
      ] as const) {
        const result = await catalog.execute({ ...harness.toolExecutionContext(args, { callId: 'repair-' + ++catalogCall }), invokeTool })
        expect(result).toMatchObject({ status: 'failed', retryable: false, metadata: { issues: [{ path }] } })
        expect(JSON.stringify(result)).not.toContain('never-return')
      }
      expect(invokeTool).not.toHaveBeenCalled()
      const issues = [{ path: '/field', code: 'required', message: 'missing' }]
      invokeTool.mockResolvedValue({ status: 'failed', metadata: { code: 'invalid_tool_arguments', issues }, content: [] })
      const invalid = await catalog.execute({ ...harness.toolExecutionContext({ name, arguments_json: '{}' }, { callId: 'nested' }), invokeTool })
      expect(invalid).toMatchObject({ status: 'failed', metadata: { issues } })
      expect(invokeTool).toHaveBeenCalledTimes(1)
      const input = { action: 'create', data: { code: 'def run(x):\n    return x["测试"]', config: [null, 123, true] } }
      invokeTool.mockResolvedValue({ status: 'completed', content: [] })
      const alternatives: JsonObject[] = [{ arguments: input }, { arguments_json: JSON.stringify(input) }]
      for (const payload of alternatives) {
        const result = await catalog.execute({ ...harness.toolExecutionContext({ name, ...payload },
          { callId: 'invoke-' + ++catalogCall }), invokeTool })
        expect(result.status).toBe('completed')
        const sent = invokeTool.mock.lastCall![0]
        expect(sent.arguments).toEqual(input)
        expect(JSON.parse(sent.argumentsJson)).toEqual(input)
      }
      expect(invokeTool).toHaveBeenCalledTimes(3)
    })

    it('hides screenshot sizing even with an older plugin while accepting historical observe arguments', async () => {
      const installed = vi.spyOn(computerUsePlugin, 'getComputerUseToolDefinition').mockReturnValue({
        name: 'observe', description: 'Observe a window', parameters: {
          type: 'object', additionalProperties: false,
          properties: { window_id: { type: 'string' }, resolution: { type: 'string' }, screenshot_resolution: { type: 'string' } },
        },
      })
      try {
        const leaf = harness.createBinding(['observe']).binding
        const tool = await harness.resolveTool(leaf, 'observe')
        expect(tool.inputSchema.properties).toEqual({ window_id: { type: 'string' } })
        const catalog = await harness.resolveTool(createHbsHarnessProgrammaticToolBinding(leaf), 'access_tool_catalog')
        const definition = await catalog.execute(harness.toolExecutionContext({ name: 'observe' }))
        expect(definition.status).toBe('completed')
        expect(JSON.stringify(definition.content)).toContain('window_id')
        expect(JSON.stringify(definition.content)).not.toContain('resolution')
        expect(await tool.validate!({ window_id: 'window' })).toMatchObject({ valid: true })
        for (const key of ['screenshot_resolution', 'resolution']) {
          expect(await tool.validate!({ [key]: 'medium' })).toMatchObject({ valid: true })
          expect(await tool.validate!({ [key]: 'original' })).toMatchObject({ valid: false })
          expect(await tool.validate!({ [key]: 'high', window_id: 42 })).toMatchObject({ valid: false })
        }
        expect(await tool.validate!({ resolution: 'medium', screenshot_resolution: 'high' })).toMatchObject({ valid: false })
      } finally { installed.mockRestore() }
    })

    it.each([false, true])('exposes the admitted browser directly and desktop tools on demand unless overridden (override=%s)', async override => {
      const browser = vi.spyOn(browserControlPlugin, 'getBrowserControlToolDefinition').mockReturnValue({
        name: 'browser', description: 'Control a page', parameters: { type: 'object', properties: { browserField: { type: 'string' } } },
      })
      const installed = vi.spyOn(computerUsePlugin, 'getComputerUseToolDefinition').mockImplementation(name => isComputerUseToolName(name)
        ? { name, description: `Full desktop instructions for ${name}`, parameters: { type: 'object', properties: { desktopField: { type: 'string' } } } }
        : null)
      try {
        const binding = createHbsHarnessProgrammaticToolBinding(
          harness.createBinding(['file_read', 'browser', 'observe', 'act']).binding,
          false,
          () => false,
          override ? { capabilityPolicy: { tools: { browser: 'lookup', observe: 'start', act: 'start' }, skills: {}, mcpDisabled: [] } } : {},
        )
        const requests: HarnessModelRequest[] = []
        const core = createHarnessCore({
          resolveTools: binding.resolveTools,
          model: { async *stream(request) { requests.push(request); yield { type: 'text_delta', delta: 'Ready.' }; yield { type: 'done' } } },
        })
        const { events } = await harness.runCoreTurn(core, 'Hello.')
        expect(events.every(event => event.type !== 'turn_failed')).toBe(true)
        expect(requests).toHaveLength(1)
        const tools = requests[0]!.tools
        const names = tools.map(tool => tool.name)
        expect(names).toContain('read')
        expect(names).not.toContain('window_manage')
        const directory = tools.find(tool => tool.name === 'access_tool_catalog')?.description
        if (override) {
          expect(names).not.toContain('browser')
          expect(directory).toContain('browser (')
          expect(names).toEqual(expect.arrayContaining(['observe', 'act']))
          expect(tools.find(tool => tool.name === 'observe')?.inputSchema.properties).toHaveProperty('desktopField')
        } else {
          expect(tools.find(tool => tool.name === 'browser')?.inputSchema.properties).toHaveProperty('browserField')
          expect(directory).not.toContain('browser (')
          expect(names).not.toContain('observe')
          expect(names).not.toContain('act')
          expect(JSON.stringify(tools)).not.toContain('desktopField')
          expect(directory).toContain('observe (')
          expect(directory).toContain('act (')
          expect(directory).not.toContain('window_manage')
        }
      } finally {
        installed.mockRestore()
        browser.mockRestore()
      }
    })

    it.each([true, false])('discloses management leaves through the native catalog (run_tool_script=%s)', async runCodeEnabled => {
      const settings = createHbsHarnessSettingsToolBinding({
        sessionId: harness.sessionId,
        turnId: CORE_TURN_ID,
        runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(harness.sessionId),
        permissionState: () => harness.permissionState(),
        workspaceBinding: harness.createBinding(['file_read']).binding,
        settingsEnabled: true,
        servicesEnabled: true,
        agentManagementEnabled: true,
        providerManagementEnabled: true,
        modelLibraryEnabled: true,
        localModelsEnabled: true,
        skillManagementEnabled: true,
        pluginManagementEnabled: true,
      })
      const binding = createHbsHarnessProgrammaticToolBinding(settings, runCodeEnabled)
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: { async *stream(request) {
          const names = request.tools.map(tool => tool.name)
          for (const name of ['configure_agent', 'configure_provider', 'manage_settings', 'configure_service', 'manage_skills', 'manage_plugins', 'manage_ollama', 'manage_model_library']) {
            expect(names).not.toContain(name)
            expect(request.tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain(name)
          }
          expect(request.tools.find(tool => tool.name === 'access_tool_catalog')?.description).not.toMatch(/sourceRepository|engineJson|hbs_local_model_step/u)
          expect(names).toContain('read')
          expect(names.includes('read_tool_result')).toBe(runCodeEnabled)
          expect(names.includes('run_tool_script')).toBe(runCodeEnabled)
          yield { type: 'done' }
        } },
      })
      const { events } = await harness.runCoreTurn(core, 'Inspect available tools.')
      expect(events.every(event => event.type !== 'turn_failed')).toBe(true)
    })

    it('keeps steering presentation stable when a registered programmatic leaf becomes inactive', async () => {
      let active = true
      const original = hbsToolResolver.createHbsHarnessToolResolver
      vi.spyOn(hbsToolResolver, 'createHbsHarnessToolResolver').mockImplementation(input => {
        const resolve = original(input)
        return async context => (await resolve(context)).map(tool => tool.name.startsWith('mcp_') ? { ...tool, isAvailable: () => active } : tool)
      })
      const current = createSteerableHbsHarnessToolBinding(createHbsHarnessProgrammaticToolBinding(harness.createMcpBinding().binding))
      vi.mocked(runProgrammaticCode).mockImplementation(async () => { active = false; return { status: 'completed', value: null, logs: [], pendingCalls: 0 } })
      let steps = 0
      let directory: string | undefined
      const core = createHarnessCore({
        resolveTools: current.binding.resolveTools,
        model: { async *stream(request) {
          if (++steps === 1) {
            directory = request.tools.find(tool => tool.name === 'run_tool_script')!.description
            yield { type: 'tool_call', call: { id: 'finish-first-program', name: 'run_tool_script', arguments: { code: 'return null' }, argumentsJson: '{"code":"return null"}' } }
          } else {
            expect(request.tools.find(tool => tool.name === 'run_tool_script')!.description).toBe(directory)
            await expect(current.replace(createHbsHarnessProgrammaticToolBinding(harness.createMcpBinding().binding), (await core.getSession(harness.sessionId))!)).resolves.toBeUndefined()
          }
          yield { type: 'done' }
        } },
      })
      await harness.runCoreTurn(core, 'Continue after a lifecycle change.')
      expect(steps).toBe(2)
      expect(mcp.call).not.toHaveBeenCalled()
    })

    it('issues one opaque binding and projects only canonical Core definitions', async () => {
      const { binding, capabilities } = harness.createBinding([
        'file_read', 'view_image', 'file_write', 'file_edit', 'glob_files',
        'search_files', 'run_command', 'ask_user_question', 'todo_write', 'task_output',
      ])

      expect(isIssuedHbsHarnessWorkspaceRuntimeToolBinding(binding)).toBe(true)
      expect(isIssuedHbsHarnessWorkspaceRuntimeToolBinding({ resolveTools: binding.resolveTools })).toBe(false)
      expect(Object.keys(binding)).toEqual(['resolveTools'])

      const tools = await binding.resolveTools(harness.resolverContext())
      expect(projectHbsHarnessWorkspaceToolDefinitions(capabilities.map((entry) => entry.name))).toEqual(tools.map((tool) => ({
        name: tool.name,
        ...(tool.async === undefined ? {} : { async: tool.async }),
        ...(tool.description === undefined ? {} : { description: tool.description }),
        inputSchema: tool.inputSchema,
      })))
      expect(tools.map((tool) => tool.name)).toEqual([
        'read', 'view_image', 'write', 'edit', 'glob', 'grep', 'exec_command', 'ask_user_question', 'todo_write', 'control_command',
      ])
      const parallelSafe = new Set(['read', 'view_image', 'glob', 'grep', 'control_command', 'exec_command'])
      expect(tools.filter((tool) => parallelSafe.has(tool.name)).every((tool) => tool.concurrency === 'parallel_safe')).toBe(true)
      expect(tools.filter((tool) => !parallelSafe.has(tool.name) && tool.name !== 'ask_user_question').every((tool) => tool.concurrency === undefined)).toBe(true)
      expect(tools.find((tool) => tool.name === 'read')?.inputSchema).toMatchObject({ type: 'object', required: ['path'], additionalProperties: false })
      expect(tools.find((tool) => tool.name === 'glob')?.inputSchema).toMatchObject({ type: 'object', properties: { cursor: { type: 'string' }, pattern: { type: 'string' } }, additionalProperties: false })
      expect(tools.find((tool) => tool.name === 'grep')?.inputSchema).toMatchObject({
        type: 'object', additionalProperties: false,
        properties: { cursor: { type: 'string' }, page_size: { type: 'integer' }, output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] } },
      })
      expect(tools.find((tool) => tool.name === 'write')?.inputSchema).toMatchObject({ type: 'object', required: ['path'], additionalProperties: false })
      const editInputSchema = tools.find((tool) => tool.name === 'edit')?.inputSchema as Record<string, unknown> | undefined
      expect(editInputSchema?.oneOf).toBeUndefined()
      expect((editInputSchema?.properties as Record<string, unknown> | undefined)?.patch).toBeUndefined()
      expect((editInputSchema?.properties as Record<string, unknown> | undefined)?.notebook).toBeUndefined()
      expect(editInputSchema).toMatchObject({
        type: 'object',
        required: ['path', 'edits'],
        properties: {
          edits: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['old_string', 'new_string'],
              properties: { old_string: { type: 'string' }, new_string: { type: 'string' } },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      })
      expect(tools.find((tool) => tool.name === 'ask_user_question')?.inputSchema).toMatchObject({ type: 'object', required: ['questions'], additionalProperties: false })
      expect(tools.find((tool) => tool.name === 'todo_write')?.inputSchema).toMatchObject({ type: 'object', required: ['todos'], additionalProperties: false })
      expect(tools.find((tool) => tool.name === 'control_command')?.inputSchema).toMatchObject({ type: 'object', required: ['session_id'], additionalProperties: false })
    })

    it('refreshes the issued authority of later calls without changing the declared tool surface', async () => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'steering.txt'), 'same tool, refreshed owner', 'utf8')
      const before = vi.fn(() => ({ append: { state: 'accepted' as const } }))
      const after = vi.fn(() => ({ append: { state: 'accepted' as const } }))
      const initial = harness.createBinding(['file_read'], undefined, { recordRuntimeCapabilityExecution: before }).binding
      const next = harness.createBinding(['file_read'], undefined, { recordRuntimeCapabilityExecution: after }).binding
      const slot = createSteerableHbsHarnessToolBinding(initial)
      const read = await harness.resolveTool(slot.binding, 'read')
      expect((await read.execute(harness.toolExecutionContext({ path: 'steering.txt' }, { callId: 'before' }))).status).toBe('completed')
      await slot.replace(next, harness.sessionSnapshot())
      expect((await read.execute(harness.toolExecutionContext({ path: 'steering.txt' }, { callId: 'after' }))).status).toBe('completed')
      expect(before).toHaveBeenCalledOnce()
      expect(after).toHaveBeenCalledOnce()
      await expect(slot.replace(harness.createBinding(['file_write']).binding, harness.sessionSnapshot())).rejects.toThrow('surface_changed')
      await expect(slot.replace(next, { ...harness.sessionSnapshot(), id: 'another-session' })).rejects.toThrow('binding_invalid')
    })

    it('fails closed when the final executable surface lacks one exact canonical capability', () => {
      expect(() => createHbsHarnessWorkspaceRuntimeToolBinding({
        ...harness.baseBindingInput(), capabilityEntries: [], executableToolNames: ['file_read'],
      })).toThrow('hbs_workspace_runtime_tool_capability_missing:file_read')

      const duplicate = createBuiltinCapability('file_read')
      expect(() => createHbsHarnessWorkspaceRuntimeToolBinding({
        ...harness.baseBindingInput(), capabilityEntries: [duplicate, createBuiltinCapability('file_read')], executableToolNames: ['file_read'],
      })).toThrow('hbs_workspace_runtime_tool_capability_ambiguous:file_read')

      expect(() => createHbsHarnessWorkspaceRuntimeToolBinding({
        ...harness.baseBindingInput(), capabilityEntries: [createBuiltinCapability('file_read')], executableToolNames: ['file_read'],
      })).toThrow('hbs_workspace_runtime_tool_audit_recorder_unavailable')
    })

    it('rejects any executable or capability outside the exact Host subset', () => {
      const base = harness.baseBindingInput()
      expect(() => createHbsHarnessWorkspaceRuntimeToolBinding({
        ...base, capabilityEntries: [createBuiltinCapability('file_read'), createBuiltinCapability('list_files')], executableToolNames: ['file_read'],
      })).toThrow('hbs_workspace_runtime_tool_surface_contains_unsupported_capability')

      expect(() => createHbsHarnessWorkspaceRuntimeToolBinding({
        ...base, capabilityEntries: [createBuiltinCapability('file_read')], executableToolNames: ['file_read', 'file_write'],
      })).toThrow('hbs_workspace_runtime_tool_capability_missing:file_write')

      expect(() => createHbsHarnessWorkspaceRuntimeToolBinding({
        ...base, capabilityEntries: [createBuiltinCapability('file_read'), createBuiltinCapability('glob_files')], executableToolNames: ['file_read'],
      })).toThrow('hbs_workspace_runtime_tool_surface_not_exact')
    })
  })
})
