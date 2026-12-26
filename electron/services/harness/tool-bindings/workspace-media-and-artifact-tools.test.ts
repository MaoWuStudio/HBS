// SPDX-License-Identifier: MPL-2.0
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

const ownedStorage = vi.hoisted(() => ({ root: '' }))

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

import {
  createHarnessCore,
  type HarnessModelRequest,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { collectChatDeliveredArtifacts, readChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import { createChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { parseHbsStoredFileContentUrl, readHbsStoredMediaRoute } from '@shared/providers/googleMultimodalFiles'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { createMediaReadParameters, resolveMediaReadRoute } from '@shared/tools/mediaRead'

import * as appResources from '../../app-resources/app-resource-service'
import { projectProviderToolResultBridgePayload } from '../../chat/providers/provider-tool-result-bridge-payload'
import { readChatAttachmentBytes } from '../../persistence/chat-stored-file'
import { projectHarnessCoreMessagesForRenderer } from '../../persistence/database/harness-core-message-renderer-projection'
import { projectHarnessTranscriptToHbsDbMessages } from '../../persistence/database/hbs-harness-message-codec'
import { projectRendererHistoryMessage } from '../../persistence/renderer-message-page-read-model'
import { encodeFixture } from '../../providers/assets/test-support/image-fixtures.mts'
import { invalidViewImageFixtures, validViewImageFixtures } from '../../providers/assets/test-support/view-image-fixtures'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import {
  notebookFixtureBytes,
  notebookImageFixture,
  notebookNumberFixtureBytes,
} from '../../workspace/files/test-support/notebook-fixture'
import * as mediaReadSource from '../../workspace/media/media-read-source'
import {
  createHbsHarnessProgrammaticToolBinding,
  createHbsHarnessWorkspaceRuntimeToolBinding,
} from './workspace-runtime-tools'
import {
  CORE_TURN_ID,
  ONE_PIXEL_PNG_BASE64,
  useWorkspaceRuntimeToolsHarness,
} from './test-support/workspace-runtime-tools-harness'

describe('HBS Harness Core workspace media, notebook, image, and artifact tools', () => {
  const harness = useWorkspaceRuntimeToolsHarness({
    beforeEach: () => {
      ownedStorage.root = ''
    },
    afterEach: () => {
      ownedStorage.root = ''
    },
  })

  describe('artifact delivery (deliver_artifact)', () => {
    it('describes image content separately from image metadata and artifact delivery previews', async () => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'pixel.png'), Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'))
      fs.writeFileSync(path.join(harness.workspaceRoot, 'report.md'), '# Report\nFinished report.\n')
      const leaf = harness.createBinding(['view_image', 'deliver_artifact']).binding
      vi.mocked(runProgrammaticCode).mockImplementation(async input => {
        const imageSpec = await input.executeTool('get', { name: 'view_image' }, input.signal, 'catalog') as { outputDescription: string }
        expect(imageSpec.outputDescription).toContain('imageAvailable')
        expect(imageSpec.outputDescription).toContain('content')
        const image = await input.executeTool('view_image', { path: 'pixel.png' }, input.signal, 'hbs') as { data: JsonObject; content: JsonObject[] }
        expect(image.data).toMatchObject({ imageAvailable: true, width: 1, height: 1, mediaType: 'image/png' })
        expect(JSON.stringify(image.data)).not.toContain(ONE_PIXEL_PNG_BASE64)
        expect(image.content.some(part => part.type === 'image')).toBe(true)
        const deliverySpec = await input.executeTool('get', { name: 'deliver_artifact' }, input.signal, 'catalog') as { outputDescription: string }
        expect(deliverySpec.outputDescription).toContain('artifact')
        expect(deliverySpec.outputDescription).toContain('previewText')
        const delivery = await input.executeTool('deliver_artifact', { path: 'report.md' }, input.signal, 'hbs') as { data: JsonObject }
        expect(delivery.data).toMatchObject({ type: 'hbs.artifact_delivery', artifact: { name: 'report.md', kind: 'md' } })
        return { status: 'completed', value: { imageAvailable: image.data.imageAvailable, artifact: delivery.data.artifact }, logs: [], pendingCalls: 0 }
      })
      let samples = 0
      const core = createHarnessCore({
        resolveTools: createHbsHarnessProgrammaticToolBinding(leaf).resolveTools,
        model: {
          async *stream() {
            if (++samples === 1) {
              yield { type: 'tool_call', call: { id: 'media-output-program', name: 'run_tool_script', arguments: { code: 'image and delivery' }, argumentsJson: '{"code":"image and delivery"}' } }
              yield { type: 'done', finishReason: 'tool_calls' }
            } else {
              yield { type: 'done' }
            }
          },
        },
      })
      for await (const _event of core.runTurn({
        sessionId: harness.sessionId,
        turnId: CORE_TURN_ID,
        message: [{ type: 'text', text: 'Inspect and deliver.' }],
      })) { /* consume */ }
      const result = (await core.getSession(harness.sessionId))!.messages.find(message => message.toolResult?.callId === 'media-output-program')!
      expect(result.toolResult?.status, JSON.stringify(result)).toBe('completed')
      expect(result.content.filter(part => part.type === 'image')).toHaveLength(1)
    })

    it('delivers a verified file through the normal Host tool and preserves its original workspace identity', async () => {
      const record = vi.fn(() => ({ append: { state: 'accepted' as const } }))
      const { binding } = harness.createBinding(['deliver_artifact'], undefined, { recordRuntimeCapabilityExecution: record })
      const tool = await harness.resolveTool(binding, 'deliver_artifact')
      const content = '# Report\nfirst\nsecond\nthird\nfourth\nfifth\n'
      fs.writeFileSync(path.join(harness.workspaceRoot, 'report.md'), content)
      const delivered = await tool.execute(harness.toolExecutionContext({ path: 'report.md', name: 'Completed report' }, { callId: 'deliver-first' }))
      expect(delivered.status).toBe('completed')
      const parsed = readChatArtifactDeliveryResult(delivered)!
      expect(parsed, JSON.stringify(delivered)).not.toBeNull()
      expect(parsed.artifact).toMatchObject({
        kind: 'md',
        path: path.join(harness.workspaceRoot, 'report.md'),
        workspacePath: harness.workspaceRoot,
        name: 'Completed report',
        byteLength: Buffer.byteLength(content),
        lineCount: 6,
        previewText: '# Report\nfirst\nsecond\nthird\nfourth',
      })
      expect(record).toHaveBeenCalledWith(expect.objectContaining({
        result: expect.objectContaining({ capabilityName: 'deliver_artifact', ok: true }),
      }))
      const live = projectProviderToolResultBridgePayload({
        type: 'tool_result',
        content: '',
        callId: 'deliver-first',
        success: true,
        result: delivered,
        resultJson: JSON.stringify(delivered),
      })
      expect(readChatArtifactDeliveryResult(live.resultJson)).toEqual(parsed)
      const rows = projectHarnessTranscriptToHbsDbMessages(harness.sessionId, [{
        id: 'delivery-call',
        role: 'assistant',
        createdAt: 1,
        content: [],
        toolCalls: [{ id: 'deliver-first', name: 'deliver_artifact', arguments: { path: 'report.md' }, argumentsJson: '{"path":"report.md"}' }],
      }, {
        id: 'delivery-result',
        role: 'tool',
        createdAt: 2,
        content: delivered.content,
        toolResult: { callId: 'deliver-first', toolName: 'deliver_artifact', status: 'completed', isError: false },
      }])
      const historical = projectRendererHistoryMessage(harness.sessionId, projectHarnessCoreMessagesForRenderer(rows)[0])
      expect(collectChatDeliveredArtifacts(historical.toolCalls ?? [])).toEqual([parsed.artifact])
      const repeated = await tool.execute(harness.toolExecutionContext({ path: 'report.md' }, { callId: 'deliver-repeat' }))
      expect(readChatArtifactDeliveryResult(repeated)!.artifact.id).toBe(parsed.artifact.id)
      fs.appendFileSync(path.join(harness.workspaceRoot, 'report.md'), 'substantive addition\n')
      const changed = await tool.execute(harness.toolExecutionContext({ path: 'report.md' }, { callId: 'deliver-changed' }))
      expect(readChatArtifactDeliveryResult(changed)!.artifact.id).not.toBe(parsed.artifact.id)
      expect(harness.authorityWriteCount).toBe(0)
    })

    it('rejects a missing file and delivers a web link without reading or fetching its target', async () => {
      const { binding } = harness.createBinding(['deliver_artifact'])
      const tool = await harness.resolveTool(binding, 'deliver_artifact')
      const missing = await tool.execute(harness.toolExecutionContext({ path: 'missing-report.md' }, { callId: 'deliver-missing' }))
      expect(missing.status).toBe('failed')
      expect(readChatArtifactDeliveryResult(missing)).toBeNull()
      const before = harness.authorityPathResolutionCount
      const web = await tool.execute(harness.toolExecutionContext({ path: 'http://localhost:4321/report', name: 'Report page' }, { callId: 'deliver-web' }))
      expect(web.status).toBe('completed')
      expect(readChatArtifactDeliveryResult(web)!.artifact).toMatchObject({ kind: 'web', path: 'http://localhost:4321/report', name: 'Report page' })
      expect(harness.authorityPathResolutionCount).toBe(before)
    })

    it('bounds only the card preview while retaining delivery and the original path of a large text artifact', async () => {
      const { binding } = harness.createBinding(['deliver_artifact'])
      const tool = await harness.resolveTool(binding, 'deliver_artifact')
      const content = '# Large report\nOne\nTwo\nThree\nFour\n' + 'Additional body\n'.repeat(25_000)
      fs.writeFileSync(path.join(harness.workspaceRoot, 'large.md'), content)
      const result = await tool.execute(harness.toolExecutionContext({ path: 'large.md' }, { callId: 'deliver-large' }))
      expect(result.status).toBe('completed')
      const artifact = readChatArtifactDeliveryResult(result)!.artifact
      expect(artifact.byteLength).toBe(Buffer.byteLength(content))
      expect(artifact.path).toBe(path.join(harness.workspaceRoot, 'large.md'))
      expect(artifact.previewText).toBe('# Large report\nOne\nTwo\nThree\nFour')
      expect(artifact.lineCount).toBeUndefined()
    })

    it.each(['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be', 'gb18030'])('preserves %s artifact bytes while decoding the card preview', async (encoding) => {
      const { encode } = await import('iconv-lite')
      const text = '# 中文报告\n第一行 😀\n'
      const bom = encoding === 'utf-8-bom' ? Buffer.from([0xef, 0xbb, 0xbf])
        : encoding === 'utf-16le' ? Buffer.from([0xff, 0xfe])
          : encoding === 'utf-16be' ? Buffer.from([0xfe, 0xff]) : Buffer.alloc(0)
      const bytes = Buffer.concat([bom, encode(text, encoding === 'utf-8-bom' ? 'utf-8' : encoding)])
      const filePath = path.join(harness.workspaceRoot, 'encoded-report.md')
      fs.writeFileSync(filePath, bytes)
      const { binding } = harness.createBinding(['deliver_artifact'])
      const tool = await harness.resolveTool(binding, 'deliver_artifact')
      const result = await tool.execute(harness.toolExecutionContext({ path: 'encoded-report.md' }, { callId: 'encoded-delivery' }))

      expect(result.status).toBe('completed')
      expect(readChatArtifactDeliveryResult(result)!.artifact).toMatchObject({
        path: filePath,
        byteLength: bytes.length,
        previewText: text,
        lineCount: 2,
      })
      expect(fs.readFileSync(filePath)).toEqual(bytes)
      expect(harness.authorityWriteCount).toBe(0)
    })

    it.each([
      { encoding: 'utf-8', prefixLength: 16_383, character: '汉', bom: Buffer.alloc(0) },
      { encoding: 'utf-16le', prefixLength: 8_190, character: '😀', bom: Buffer.from([0xff, 0xfe]) },
      { encoding: 'gb18030', prefixLength: 16_383, character: '𠀀', bom: Buffer.alloc(0) },
    ])('does not misdecode a $encoding character cut by the artifact preview boundary', async ({ encoding, prefixLength, character, bom }) => {
      const { encode } = await import('iconv-lite')
      const prefix = 'a'.repeat(prefixLength)
      const bytes = Buffer.concat([bom, encode(prefix + character + ' tail', encoding)])
      const filePath = path.join(harness.workspaceRoot, 'bounded-report.txt')
      fs.writeFileSync(filePath, bytes)
      const { binding } = harness.createBinding(['deliver_artifact'])
      const tool = await harness.resolveTool(binding, 'deliver_artifact')
      const result = await tool.execute(harness.toolExecutionContext({ path: 'bounded-report.txt' }, { callId: 'bounded-delivery' }))

      expect(result.status).toBe('completed')
      const artifact = readChatArtifactDeliveryResult(result)!.artifact
      expect(artifact.previewText).toBe(prefix)
      expect(artifact.lineCount).toBeUndefined()
      expect(fs.readFileSync(filePath)).toEqual(bytes)
    })

    it('delivers an undecodable text artifact without inventing a replacement-character preview', async () => {
      const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0xff])
      const filePath = path.join(harness.workspaceRoot, 'invalid-text.md')
      fs.writeFileSync(filePath, bytes)
      const { binding } = harness.createBinding(['deliver_artifact'])
      const tool = await harness.resolveTool(binding, 'deliver_artifact')
      const result = await tool.execute(harness.toolExecutionContext({ path: 'invalid-text.md' }, { callId: 'invalid-text-delivery' }))
      expect(result.status).toBe('completed')
      const artifact = readChatArtifactDeliveryResult(result)!.artifact
      expect(artifact.path).toBe(filePath)
      expect(artifact.previewText).toBeUndefined()
      expect(artifact.lineCount).toBeUndefined()
      expect(fs.readFileSync(filePath)).toEqual(bytes)
    })
  })

  describe('notebook reads', () => {
    it('delivers notebook cells and a selected stored image to subsequent model requests', async () => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'analysis.ipynb'), notebookFixtureBytes)
      const { binding } = harness.createBinding(['file_read'], undefined, { providerImageMediaTypes: ['image/png'] })
      let step = 0
      let cellsMessage: HarnessModelRequest['messages'][number] | undefined
      let imageMessage: HarnessModelRequest['messages'][number] | undefined
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: {
          async *stream(request) {
            ++step
            if (step === 2) cellsMessage = request.messages.find(message => message.toolResult?.callId === 'notebook-cells')
            if (step === 3) {
              imageMessage = request.messages.find(message => message.toolResult?.callId === 'notebook-image')
              yield { type: 'text_delta', delta: 'Inspected the saved notebook and its plot.' }
              yield { type: 'done' }
              return
            }
            const args: JsonObject = step === 1
              ? { path: 'analysis.ipynb', format: 'notebook', start: 1, length: 1 }
              : { path: 'analysis.ipynb', format: 'notebook', notebook_image: { cell: 1, output: 1 } }
            yield { type: 'tool_call', call: { id: step === 1 ? 'notebook-cells' : 'notebook-image', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          },
        },
      })
      let terminal = ''
      for await (const event of core.runTurn({
        sessionId: harness.sessionId,
        turnId: CORE_TURN_ID,
        message: [{ type: 'text', text: 'Read this notebook and inspect its plot.' }],
      })) {
        terminal = event.type
      }
      expect(terminal).toBe('turn_completed')
      expect(cellsMessage?.toolResult?.status).toBe('completed')
      const cellsText = cellsMessage?.content.find(part => part.type === 'text')?.text ?? ''
      expect(cellsText).toContain('中文 output')
      expect(cellsText).not.toContain(notebookImageFixture.base64)
      expect(JSON.parse(cellsText)).toMatchObject({
        data: {
          cells: [{
            outputs: [
              { text: '中文 output\n' },
              { data: { 'application/json': { toolName: 'file_read', data: { retained: true } } } },
              { traceback: 'first line\nsecond line' },
            ],
          }],
        },
      })
      expect(imageMessage?.toolResult?.status).toBe('completed')
      expect(imageMessage?.content.find(part => part.type === 'image')).toMatchObject({
        source: { mediaType: 'image/png', data: notebookImageFixture.base64 },
      })
      expect(fs.readFileSync(path.join(harness.workspaceRoot, 'analysis.ipynb'))).toEqual(notebookFixtureBytes)
    })

    it('keeps notebook pagination bound to the file version and preserves raw JSON reads', async () => {
      const file = path.join(harness.workspaceRoot, 'analysis.ipynb')
      fs.writeFileSync(file, notebookFixtureBytes)
      const { binding } = harness.createBinding(['file_read'])
      const read = await harness.resolveTool(binding, 'read')
      const first = await read.execute(harness.toolExecutionContext({ path: 'analysis.ipynb', format: 'notebook', length: 1 }))
      expect(first.status).toBe('completed')
      const page = first.metadata?.hbsProgramData as JsonObject
      expect(page).toMatchObject({ totalCells: 3, start: 0, cells: [{ id: 'intro' }] })
      const second = await read.execute(harness.toolExecutionContext(page.nextRead as JsonObject, { callId: 'notebook-next' }))
      expect(second.status).toBe('completed')
      expect(second.metadata?.hbsProgramData).toMatchObject({ start: 1, cells: [{ id: 'code' }] })
      const raw = await read.execute(harness.toolExecutionContext({ path: 'analysis.ipynb' }, { callId: 'notebook-raw' }))
      expect(JSON.stringify(raw.content)).toContain('nbformat')
      fs.writeFileSync(file, Buffer.concat([notebookFixtureBytes, Buffer.from('\n')]))
      const changed = await read.execute(harness.toolExecutionContext(page.nextRead as JsonObject, { callId: 'notebook-stale' }))
      expect(changed.status).toBe('failed')
      expect(JSON.stringify(changed.content)).toContain('workspace_file_source_version_changed')
      const noVision = await read.execute(harness.toolExecutionContext({ path: 'analysis.ipynb', format: 'notebook', notebook_image: { cell: 1, output: 1 } }, { callId: 'notebook-no-vision' }))
      expect(noVision.status).toBe('failed')
      expect(noVision.content.every(part => part.type === 'text')).toBe(true)
      const noVisionImplicitFormat = await read.execute(harness.toolExecutionContext({ path: 'analysis.ipynb', notebook_image: { cell: 1, output: 1 } }, { callId: 'notebook-no-vision-implicit' }))
      expect(noVisionImplicitFormat.status).toBe('failed')
      expect(JSON.stringify(noVisionImplicitFormat.content)).not.toContain('hongbaoshu://attachment')
    })

    it('preserves notebook numeric literals that JavaScript numbers cannot round-trip', async () => {
      const file = path.join(harness.workspaceRoot, 'precise.ipynb')
      fs.writeFileSync(file, notebookNumberFixtureBytes)
      const read = await harness.resolveTool(harness.createBinding(['file_read']).binding, 'read')
      const result = await read.execute(harness.toolExecutionContext({ path: 'precise.ipynb', format: 'notebook', start: 1, length: 1 }))
      expect(result.status).toBe('completed')
      const part = result.content.find(item => item.type === 'text')
      expect(part).toBeDefined()
      const visible = JSON.parse(part!.text).data
      expect(visible.numberPrecision).toContain('literal strings')
      expect(visible.cells[0].executionCount).toBe('9007199254740993')
      expect(visible.cells[0].outputs[1].data['application/json'].data).toEqual({
        retained: true,
        integer: '9007199254740993',
        fraction: '0.12345678901234567890',
        overflow: '1e400',
        underflow: '1e-400',
        ordinary: 1.25,
        exponent: 1000,
      })
      expect(fs.readFileSync(file)).toEqual(notebookNumberFixtureBytes)
    })

    it('rejects notebook parsing for virtual resources while retaining their ordinary reads', async () => {
      const execute = vi.fn().mockResolvedValue({ kind: 'app-resource', resource: 'help', action: 'read', content: 'manual source' })
      vi.spyOn(appResources, 'currentAppResourceService').mockReturnValue({ execute } as unknown as appResources.AppResourceService)
      const read = await harness.resolveTool(harness.createBinding(['file_read']).binding, 'read')
      const invalid = await read.execute(harness.toolExecutionContext({ path: 'hongbaoshu://help/', format: 'notebook' }, { callId: 'invalid-resource-format' }))
      expect(invalid.status).toBe('failed')
      expect(JSON.stringify(invalid.content)).toContain('Notebook')
      expect(execute).not.toHaveBeenCalled()
      const ordinary = await read.execute(harness.toolExecutionContext({ path: 'hongbaoshu://help/' }, { callId: 'ordinary-resource-read' }))
      expect(ordinary.status).toBe('completed')
      expect(JSON.stringify(ordinary.content)).toContain('manual source')
    })

    it('returns a notebook parse failure to the model and permits an exact original JSON read', async () => {
      const original = Buffer.from('{"nbformat":3,"worksheets":[],"unrecognized":{"keep":"原始内容"}}')
      const file = path.join(harness.workspaceRoot, 'older.ipynb')
      fs.writeFileSync(file, original)
      const { binding } = harness.createBinding(['file_read'])
      let step = 0
      let failure: HarnessModelRequest['messages'][number] | undefined
      let raw: HarnessModelRequest['messages'][number] | undefined
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: {
          async *stream(request) {
            ++step
            if (step === 2) failure = request.messages.find(message => message.toolResult?.callId === 'notebook-failure')
            if (step === 3) {
              raw = request.messages.find(message => message.toolResult?.callId === 'original-notebook')
              yield { type: 'text_delta', delta: 'Read the original JSON after the structured read failed.' }
              yield { type: 'done' }
              return
            }
            const args: JsonObject = { path: 'older.ipynb', ...(step === 1 ? { format: 'notebook' } : {}) }
            yield { type: 'tool_call', call: { id: step === 1 ? 'notebook-failure' : 'original-notebook', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          },
        },
      })
      let terminal = ''
      for await (const event of core.runTurn({
        sessionId: harness.sessionId,
        turnId: CORE_TURN_ID,
        message: [{ type: 'text', text: 'Inspect the notebook.' }],
      })) {
        terminal = event.type
      }
      expect(terminal).toBe('turn_completed')
      expect(failure?.toolResult?.status).toBe('failed')
      expect(JSON.stringify(failure?.content)).toContain('nbformat 4')
      expect(raw?.toolResult?.status).toBe('completed')
      const body = raw?.content.find(part => part.type === 'text')?.text ?? ''
      expect(JSON.parse(body).data.content).toBe(original.toString('utf8'))
      expect(fs.readFileSync(file)).toEqual(original)
    })
  })

  describe('image viewing (view_image)', () => {
    it('views a current session attachment through the catalog while rejecting foreign images and other app resources', async () => {
      const { closeDatabase, createSession, getDb } = await import('../../persistence/database/app-database')
      const { HbsHarnessStorage } = await import('../../persistence/database/hbs-harness-storage')
      const { HBS_HARNESS_CORE_SESSION_PROFILE } = await import('../../persistence/database/hbs-harness-core-session-profile')
      const { readSessionImageAttachments } = await import('../../persistence/database/session-file-attachments')
      const png = await encodeFixture({ create: { width: 6, height: 4, channels: 4, background: 'red' } })
      ownedStorage.root = path.join(harness.workspaceRoot, 'attachment-db')
      try {
        const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
        const seedImage = async (id: string) => {
          createSession({
            id,
            title: 'Catalog image',
            createdAt: 1,
            updatedAt: 1,
            hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
            harnessSessionTranscriptOwnerSeed: 'core_v1',
          })
          await storage.save({
            schemaVersion: 1,
            id,
            revision: 0,
            createdAt: 1,
            updatedAt: 1,
            turns: [],
            contextCheckpoints: [],
            messages: [{
              id: `upload-${id}`,
              role: 'user',
              createdAt: 1,
              content: [{
                type: 'image',
                name: 'original.png',
                source: { type: 'base64', mediaType: 'image/png', data: png.toString('base64') },
                width: 6,
                height: 4,
              }],
            }],
          }, null)
          return createChatAttachmentReadAddress(readSessionImageAttachments(id)[0]!.attachmentId)
        }
        const current = await seedImage(harness.sessionId)
        const foreign = await seedImage(`${harness.sessionId}-other`)
        const { binding } = harness.createBinding(['view_image'])
        const catalog = createHbsHarnessProgrammaticToolBinding(binding, false)
        const requests: HarnessModelRequest[] = []
        const core = createHarnessCore({
          resolveTools: catalog.resolveTools,
          model: {
            async *stream(request) {
              requests.push(request)
              if (requests.length === 1) {
                const args = {
                  name: 'view_image',
                  arguments_json: JSON.stringify({
                    path: current,
                    detail: 'original',
                    crop: { x: 1, y: 1, width: 3, height: 2, unit: 'px' },
                  }),
                }
                yield { type: 'tool_call', call: { id: 'catalog-crop', name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } }
              }
              yield { type: 'done' }
            },
          },
        })
        for await (const event of core.runTurn({
          sessionId: harness.sessionId,
          turnId: CORE_TURN_ID,
          message: [{ type: 'text', text: 'Inspect the uploaded image.' }],
        })) {
          expect(event.type).not.toBe('turn_failed')
        }
        const result = requests[1]?.messages.find(message => message.toolResult?.callId === 'catalog-crop')
        expect(result?.toolResult?.status).toBe('completed')
        expect(result?.content.filter(part => part.type === 'image')).toMatchObject([{ width: 3, height: 2 }])

        const viewImage = await harness.resolveTool(binding, 'view_image')
        const denied = await viewImage.execute(harness.toolExecutionContext({ path: foreign }, { callId: 'foreign-image' }))
        expect(denied.status).toBe('failed')
        expect(denied.content.some(part => part.type === 'image')).toBe(false)
        expect(JSON.stringify(denied.content)).toContain('当前会话中找不到此原始附件')
        const help = await viewImage.execute(harness.toolExecutionContext({ path: 'hongbaoshu://help/tool-guides/reading.md' }, { callId: 'help-resource' }))
        expect(help.status).toBe('failed')
        expect(JSON.stringify(help.content)).toContain('app_resource_read_only')
      } finally {
        await closeDatabase()
      }
    })

    it.each(validViewImageFixtures)('projects and preserves the original $name bytes through view_image', async fixture => {
      const bytes = Buffer.from(fixture.base64, 'base64')
      fs.writeFileSync(path.join(harness.workspaceRoot, fixture.name), bytes)
      const { binding } = harness.createBinding(['view_image'], undefined, {
        providerImageMediaTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
      })
      const viewImage = await harness.resolveTool(binding, 'view_image')
      const result = await viewImage.execute(harness.toolExecutionContext({ path: fixture.name }))
      expect(result.status).toBe('completed')
      expect(harness.authorityPathResolutionCount).toBeGreaterThan(0)
      expect(result.content.find((part) => part.type === 'text')?.text).toContain('"imageAvailable":true')
      expect(result.content.find(part => part.type === 'image')).toEqual({
        type: 'image',
        source: { type: 'base64', mediaType: fixture.mediaType, data: fixture.base64 },
        detail: 'auto',
        width: fixture.width,
        height: fixture.height,
      })
      expect(fs.readFileSync(path.join(harness.workspaceRoot, fixture.name))).toEqual(bytes)
    })

    it.each(invalidViewImageFixtures)('reports undecodable $name as a view_image failure without media', async fixture => {
      const bytes = Buffer.from(fixture.base64, 'base64')
      fs.writeFileSync(path.join(harness.workspaceRoot, fixture.name), bytes)
      const { binding } = harness.createBinding(['view_image'], undefined, {
        providerImageMediaTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
      })
      const viewImage = await harness.resolveTool(binding, 'view_image')
      const result = await viewImage.execute(harness.toolExecutionContext({ path: fixture.name }))
      expect(result.status).toBe('failed')
      expect(result.content.every(part => part.type === 'text')).toBe(true)
      expect(JSON.stringify(result.content)).toContain('provider_image_decode_failed')
      expect(fs.readFileSync(path.join(harness.workspaceRoot, fixture.name))).toEqual(bytes)
    })

    it('keeps the existing structural rejection for a PNG with a missing end chunk', async () => {
      const bytes = Buffer.from(validViewImageFixtures[0].base64, 'base64').subarray(0, -12)
      fs.writeFileSync(path.join(harness.workspaceRoot, 'truncated.png'), bytes)
      const { binding } = harness.createBinding(['view_image'])
      const viewImage = await harness.resolveTool(binding, 'view_image')
      const result = await viewImage.execute(harness.toolExecutionContext({ path: 'truncated.png' }))
      expect(result.status).toBe('failed')
      expect(result.content.every(part => part.type === 'text')).toBe(true)
      expect(JSON.stringify(result.content)).toContain('provider_image_truncated')
    })

    it('delivers an image decode failure to the model and permits an independent read', async () => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'broken.png'), Buffer.from(invalidViewImageFixtures[0].base64, 'base64'))
      fs.writeFileSync(path.join(harness.workspaceRoot, 'notes.txt'), 'independent observation')
      const { binding } = harness.createBinding(['view_image', 'file_read'])
      let step = 0
      let failedMessage: HarnessModelRequest['messages'][number] | undefined
      let readMessage: HarnessModelRequest['messages'][number] | undefined
      const core = createHarnessCore({
        resolveTools: binding.resolveTools,
        model: {
          async *stream(request) {
            ++step
            if (step === 2) {
              failedMessage = request.messages.find(message => message.toolResult?.callId === 'broken-image')
            }
            if (step >= 3) {
              readMessage = request.messages.find(message => message.toolResult?.callId === 'independent-read')
              yield { type: 'text_delta', delta: 'The image could not be decoded; the notes were read.' }
              yield { type: 'done' }
              return
            }
            const args = { path: step === 1 ? 'broken.png' : 'notes.txt' }
            yield {
              type: 'tool_call',
              call: {
                id: step === 1 ? 'broken-image' : 'independent-read',
                name: step === 1 ? 'view_image' : 'read',
                arguments: args,
                argumentsJson: JSON.stringify(args),
              },
            }
            yield { type: 'done', finishReason: 'tool_calls' }
          },
        },
      })
      let terminal = ''
      for await (const event of core.runTurn({
        sessionId: harness.sessionId,
        turnId: CORE_TURN_ID,
        message: [{ type: 'text', text: 'Inspect the image and notes.' }],
      })) {
        terminal = event.type
      }
      expect(terminal).toBe('turn_completed')
      expect(step).toBe(3)
      expect(failedMessage?.toolResult?.status).toBe('failed')
      expect(failedMessage?.content.every(part => part.type === 'text')).toBe(true)
      expect(JSON.stringify(failedMessage?.content)).toContain('provider_image_decode_failed')
      expect(readMessage?.toolResult?.status).toBe('completed')
      expect(JSON.stringify(readMessage?.content)).toContain('independent observation')
    })

    it('fails closed when view_image produces media outside the captured Provider subset', async () => {
      fs.writeFileSync(path.join(harness.workspaceRoot, 'pixel.png'), Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'))
      const { binding } = harness.createBinding(['view_image'], undefined, {
        providerImageMediaTypes: ['image/jpeg'],
      })
      const viewImage = await harness.resolveTool(binding, 'view_image')

      const result = await viewImage.execute(harness.toolExecutionContext({ path: 'pixel.png' }))

      expect(result).toMatchObject({
        status: 'failed',
        retryable: false,
        metadata: {
          reasonCode: 'hbs_workspace_runtime_view_image_media_type_unsupported',
        },
      })
      expect(result.content.every((part) => part.type === 'text')).toBe(true)
    })

    it('refuses to issue view_image without a captured Provider media subset', () => {
      expect(() => createHbsHarnessWorkspaceRuntimeToolBinding({
        ...harness.baseBindingInput(),
        capabilityEntries: [createBuiltinCapability('view_image')],
        executableToolNames: ['view_image'],
        recordRuntimeCapabilityExecution: () => ({
          append: { state: 'accepted' as const },
        }),
      })).toThrow('hbs_workspace_runtime_view_image_media_types_unavailable')
    })
  })

  describe('media read and multimodal stored files', () => {
    it('normalizes YouTube URLs and rejects invalid paths and conflicting slices before local staging', async () => {
      const { isAllowedRemoteGeminiFileUri } = await import('../../providers/google-generate-content/file-media')
      const resolve = (providerMediaReadRoute: 'openai' | 'google') => harness.resolveTool(
        harness.createBinding(['media_read'], undefined, { providerMediaReadRoute }).binding, 'media_read')
      const tool = await resolve('google')
      let sequence = 0
      const call = (args: JsonObject) => tool.execute(harness.toolExecutionContext(args, { callId: 'youtube-' + ++sequence }))
      const id = 'abcdeFG_123'
      const path = 'https://www.youtube.com/watch?v=' + id
      for (const url of [path, 'https://m.youtube.com/shorts/' + id + '?feature=share', 'https://youtu.be/' + id, 'https://youtube.com/watch?v=' + id]) {
        expect(isAllowedRemoteGeminiFileUri(url, false)).toBe(true)
        expect(isAllowedRemoteGeminiFileUri(url, true)).toBe(false)
        expect((await call({ path: url, tracks: ['video'], fps: 1 })).content[1]).toMatchObject({
          source: { url: path, mediaType: 'video/mp4' }, slice: { video: { contentLayers: ['frames'], fps: 1 } },
        })
      }
      for (const url of [path + '#x', path + '&v=' + id, 'https://youtube.com.evil.org/watch?v=' + id, 'https://youtu.be/foo',
        'https://me:pw@youtu.be/' + id, 'https://youtube.com/watch', 'http://youtu.be/' + id, 'https://youtube.com/embed/' + id]) {
        expect(isAllowedRemoteGeminiFileUri(url, false)).toBe(false)
        expect((await call({ path: url })).status).toBe('failed')
      }
      for (const args of [{ end_sec: 0 }, { fps: 0 }, { tracks: ['audio'], fps: 2 }, { tracks: ['video'], content_layers: ['audio'] },
        { processing: 'agentic', start_sec: 1 }] as JsonObject[]) expect((await call({ path, ...args })).status).toBe('failed')
      const openai = await resolve('openai')
      const failure = await openai.execute(harness.toolExecutionContext({ path: 'https://example.org/video.mp4' }))
      expect(failure.status).toBe('failed')
      expect(JSON.stringify(failure.content)).toMatch(/record_start.*record_stop.*attachmentUri/u)
    })

    it('routes gemini-helium on AI Studio and Vertex to Google media_read and exposes processing="auto" in schema', () => {
      expect(resolveMediaReadRoute({
        providerName: 'google-generate-content',
        provider: 'google',
        model: 'gemini-helium',
      })).toBe('google')
      expect(resolveMediaReadRoute({
        providerName: 'google-generate-content',
        provider: 'google-vertex',
        model: 'google/gemini-helium',
      })).toBe('google')
      expect(createMediaReadParameters('google').properties.processing).toMatchObject({
        type: 'string',
        enum: ['auto', 'static', 'agentic'],
      })
    })

    it('omits disabled or unsupported media routes without disabling document reads', async () => {
      for (const options of [{}, { providerMediaReadRoute: 'google' as const, providerMediaReadDisabled: true }]) {
        const { binding } = harness.createBinding(['file_read', 'media_read'], undefined, options)
        expect((await binding.resolveTools(harness.resolverContext())).map(tool => tool.name)).toEqual(['read'])
        const read = await harness.resolveTool(binding, 'read')
        const blocked = await read.execute(harness.toolExecutionContext({ path: 'movie.mp4', format: 'media' }))
        expect(blocked.status).toBe('failed')
      }
    })

    it('removes private staging if cancellation arrives after the verified workspace read', async () => {
      ownedStorage.root = path.join(harness.workspaceRoot, 'media-abort')
      const controller = new AbortController()
      fs.writeFileSync(path.join(harness.workspaceRoot, 'clip.wav'), 'RIFF....WAVE')
      const { binding } = harness.createBinding(['media_read'], undefined, {
        providerMediaReadRoute: 'google',
        dispatchSignal: controller.signal,
        recordRuntimeCapabilityExecution: () => {
          controller.abort()
          return { append: { state: 'accepted' } }
        },
      })
      const media = await harness.resolveTool(binding, 'media_read')
      const result = await media.execute(harness.toolExecutionContext({ path: 'clip.wav' }))
      expect(result.status).toBe('cancelled')
      expect(fs.readdirSync(path.join(ownedStorage.root, 'chat-original-files'))).toEqual([])
    })

    it('reports basic metadata only for a missing ffprobe executable and never bypasses a required decode', async () => {
      ownedStorage.root = path.join(harness.workspaceRoot, 'media-metadata')
      const wav = Buffer.concat([
        Buffer.from('52494646247d000057415645666d74201000000001000100803e0000007d00000200100064617461007d0000', 'hex'),
        Buffer.alloc(32_000),
      ])
      fs.writeFileSync(path.join(harness.workspaceRoot, 'clip.wav'), wav)
      const { binding } = harness.createBinding(['media_read'], undefined, { providerMediaReadRoute: 'openai' })
      const media = await harness.resolveTool(binding, 'media_read')
      const probe = vi.spyOn(mediaReadSource, 'probeMediaReadSource')
      const missing = Object.assign(new Error('spawn ffprobe ENOENT'), {
        code: 'ENOENT', syscall: 'spawn ffprobe', path: 'ffprobe',
      })
      let nextCall = 0
      const read = (metadataOnly: boolean) => media.execute(harness.toolExecutionContext({
        path: 'clip.wav', start_sec: 0.25, end_sec: 0.75, tracks: ['audio'], metadata_only: metadataOnly,
      }, { callId: `metadata-${++nextCall}` }))
      try {
        probe.mockRejectedValue(missing)
        const metadata = await read(true)
        expect(metadata.status).toBe('completed')
        expect(metadata.content).toHaveLength(1)
        const part = metadata.content[0]
        if (part?.type !== 'text') throw new Error('Expected a text-only metadata receipt')
        const receipt: unknown = JSON.parse(part.text)
        expect(receipt).toMatchObject({
          transfer: 'metadata_only', name: 'clip.wav', category: 'audio', byteLength: wav.length,
          sourceVersion: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
          probeUnavailable: expect.stringContaining('ffprobe'),
        })
        for (const field of ['durationSec', 'hasAudio', 'hasVideo', 'slice']) expect(receipt).not.toHaveProperty(field)
        expect((await read(false)).status).toBe('failed')
        probe.mockRejectedValueOnce(Object.assign(new Error('source missing'), { code: 'ENOENT', syscall: 'open', path: 'clip.wav' }))
        expect((await read(true)).status).toBe('failed')
        probe.mockRejectedValueOnce(Object.assign(new Error('access denied'), { code: 'EACCES', syscall: 'spawn ffprobe', path: 'ffprobe' }))
        expect((await read(true)).status).toBe('failed')
      } finally {
        probe.mockRestore()
      }
    })

    it.skipIf(['ffmpeg', 'ffprobe'].some(cmd => spawnSync(cmd, ['-version'], { windowsHide: true }).status !== 0))(
      'reads versioned media, isolates tracks and keeps old Gemini calls out of the read declaration',
      async () => {
        ownedStorage.root = path.join(harness.workspaceRoot, 'media-storage')
        let nextCall = 0
        const invocation = (args: JsonObject) => harness.toolExecutionContext(args, { callId: `read-media-${++nextCall}` })
        const pathArg = 'scene.mp4'
        const source = path.join(harness.workspaceRoot, pathArg)
        const make = (audio: boolean) => execFileSync('ffmpeg', [
          '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:d=1:r=10',
          ...(audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=1', '-c:a', 'aac'] : []),
          '-c:v', 'mpeg4', source,
        ], { windowsHide: true })
        make(true)
        const before = fs.readFileSync(source)
        const { binding } = harness.createBinding(['file_read', 'media_read'], undefined, { providerMediaReadRoute: 'google' })
        const tool = await harness.resolveTool(binding, 'media_read')
        const read = await harness.resolveTool(binding, 'read')
        expect(JSON.stringify(tool.inputSchema)).toContain('"fps"')
        expect(JSON.stringify(read.inputSchema)).not.toContain('"video"')
        const args = { path: pathArg, start_sec: 0.25, end_sec: 0.75, tracks: ['audio'] }
        const v1 = await tool.execute(invocation(args))
        expect(v1, JSON.stringify(v1.content)).toMatchObject({ status: 'completed' })
        const original = v1.content.find(part => part.type === 'file')
        expect(original).toMatchObject({
          source: { type: 'url', mediaType: 'video/mp4' },
          slice: { video: { startOffsetSeconds: 0.25, endOffsetSeconds: 0.75, contentLayers: ['audio'] } },
        })
        expect(JSON.stringify(v1.content[0])).toContain('whole_original_for_native_analysis')
        expect(JSON.stringify(v1.content[0])).not.toContain('hbsMultimodalStoredFile')
        if (original?.source.type !== 'url') throw new Error('Expected a versioned URL')
        expect(readHbsStoredMediaRoute(original.source.url)).toBe('google')
        const old = { path: pathArg, format: 'media', slice: { video: { fps: 4, start_offset_seconds: 0.25 } } }
        expect(await read.validate?.(old)).toMatchObject({ valid: true })
        expect(await read.execute(invocation(old))).toMatchObject({ status: 'completed' })
        expect((await tool.execute(invocation({ path: pathArg, processing: 'agentic' }))).content[1])
          .toMatchObject({ slice: { video: { processing: 'agentic' } } })
        expect((await tool.execute(invocation({ path: pathArg, processing: 'auto' }))).content[1])
          .toMatchObject({ slice: { video: { processing: 'auto' } } })
        expect((await tool.execute(invocation({ ...args, processing: 'agentic' }))).status).toBe('failed')
        expect((await tool.execute(invocation({ ...args, processing: 'auto' }))).status).toBe('failed')
        make(false)
        expect(await readChatAttachmentBytes({ content: '', storedFile: parseHbsStoredFileContentUrl(original.source.url)! })).toEqual(before)
        expect((await tool.execute(invocation(args))).status).toBe('failed')
        const whole = await tool.execute(invocation({ path: pathArg }))
        expect(whole.content[1]).not.toHaveProperty('slice')
        const v2 = whole.content.find(part => part.type === 'file')
        expect(v2?.source.type === 'url' && v2.source.sha256).not.toBe(original.source.sha256)
        const openai = await harness.resolveTool(
          harness.createBinding(['media_read'], undefined, { providerMediaReadRoute: 'openai' }).binding,
          'media_read',
        )
        expect(JSON.stringify(openai.inputSchema)).not.toContain('"fps"')
        const selected = await openai.execute(invocation({ path: pathArg, tracks: ['video'] }))
        expect(selected.content[1]).toMatchObject({ slice: { video: { contentLayers: ['frames'] } } })
        expect(JSON.stringify(selected.content[1])).toContain('mediaReadRoute=openai')
        expect((await openai.execute(invocation({ path: pathArg, fps: 1 }))).status).toBe('failed')
        const blocked = await harness.resolveTool(
          harness.createBinding(['file_read'], undefined, { providerMediaReadRoute: 'google' }).binding,
          'read',
        )
        expect((await blocked.execute(invocation(old))).status).toBe('failed')
      },
    )

    it('admits a large workspace document on Vertex while preserving the Developer API limit', async () => {
      ownedStorage.root = path.join(harness.workspaceRoot, 'media-storage')
      const file = path.join(harness.workspaceRoot, 'large.xlsx')
      const byteLength = 50 * 1024 * 1024 + 1
      fs.writeFileSync(file, 'PK')
      fs.truncateSync(file, byteLength)
      const read = async (apiProvider: string) => {
        const { binding } = harness.createBinding(['file_read'], undefined, { apiProvider, providerMultimodalFileSupport: true })
        const tool = await harness.resolveTool(binding, 'read')
        return tool.execute(harness.toolExecutionContext({ path: 'large.xlsx', format: 'media' }))
      }
      expect((await read('google')).status).toBe('failed')
      const accepted = await read('google-vertex')
      expect(accepted.status).toBe('completed')
      expect(accepted.content.find(part => part.type === 'file')).toMatchObject({ source: { type: 'url', byteLength } })
    })

    it('retains workspace files as stored-file URLs with slicing metadata on format="media" only when providerMultimodalFileSupport is enabled', async () => {
      ownedStorage.root = path.join(harness.workspaceRoot, 'media-storage')
      const xlsxBytes = Buffer.from('PK\x03\x04fake-xlsx-payload')
      fs.writeFileSync(path.join(harness.workspaceRoot, 'budget.xlsx'), xlsxBytes)

      const disabledRead = await harness.resolveTool(harness.createBinding(['file_read']).binding, 'read')
      const rejected = await disabledRead.execute(harness.toolExecutionContext({
        path: 'budget.xlsx',
        format: 'media',
      }))
      expect(rejected.status).toBe('failed')

      const enabledBinding = harness.createBinding(['file_read'], undefined, {
        providerMultimodalFileSupport: true,
      }).binding
      const enabledRead = await harness.resolveTool(enabledBinding, 'read')
      const completed = await enabledRead.execute(harness.toolExecutionContext({
        path: 'budget.xlsx',
        format: 'media',
        detail: 'high',
        slice: {
          spreadsheet: {
            sheet_index: 1,
            visible_cells: 'A1:D10',
            content_layers: ['data', 'formulas'],
          },
        },
      }))
      expect(completed.status).toBe('completed')
      const textPart = completed.content.find(part => part.type === 'text')
      expect(textPart?.type).toBe('text')
      if (textPart?.type === 'text') {
        expect(textPart.text).not.toContain('hbsMultimodalStoredFile')
        expect(JSON.parse(textPart.text)).toMatchObject({
          ok: true,
          toolName: 'file_read',
          data: {
            format: 'media',
            mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            byteLength: xlsxBytes.byteLength,
          },
        })
      }
      const filePart = completed.content.find(part => part.type === 'file')
      expect(filePart).toMatchObject({
        type: 'file',
        name: 'budget.xlsx',
        detail: 'high',
        source: {
          type: 'url',
          url: expect.stringMatching(/^hongbaoshu:\/\/stored-file\//u),
          mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        slice: {
          spreadsheet: {
            sheetIndex: 1,
            visibleCells: 'A1:D10',
            contentLayers: ['data', 'formulas'],
          },
        },
      })
    })
  })
})
